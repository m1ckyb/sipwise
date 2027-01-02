import { createContext, useContext, useState, useEffect, useCallback, useRef, useMemo, type ReactNode } from 'react';
import {
  calculateTimeToZero,
  isUserSober,
  normalizeTimestamp,
  type Drink,
  type Profile,
  type InventoryItem,
} from '../utils/bac';
import { supabase } from '../utils/supabase';
import type { User } from '@supabase/supabase-js';
import { isLocalMode } from '../utils/mode';
import { ApiError, apiGet, apiPost, apiPut } from '../utils/api';
import {
  DEFAULT_PROFILE,
  sanitizeDrink,
  sanitizeInventoryList,
  sanitizePreset,
  sanitizeProfile,
  type DrinkPreset,
} from '../utils/sanitize';
import {
  applyInventoryUpdate,
  createInventoryItem,
  deductInventory,
  recreditInventory,
} from '../utils/inventory';

export type ToastType = 'success' | 'error' | 'info';

export interface ToastEntry {
  id: number;
  message: string;
  type: ToastType;
}

interface AppContextType {
  profile: Profile;
  setProfile: (profile: Profile) => void;
  drinks: Drink[];
  addDrink: (drink: Omit<Drink, 'id'>) => void;
  logDrinkWithInventory: (drink: Omit<Drink, 'id'>) => void;
  removeDrink: (id: string) => void;
  updateDrink: (id: string, updates: Partial<Drink>) => void;
  presets: DrinkPreset[];
  addPreset: (preset: DrinkPreset) => void;
  removePreset: (name: string) => void;
  updatePreset: (name: string, updates: Partial<DrinkPreset>) => void;
  inventory: InventoryItem[];
  addInventoryItem: (item: Omit<InventoryItem, 'id' | 'remainingVolume'>) => void;
  removeInventoryItem: (id: string) => void;
  updateInventoryItem: (id: string, updates: Partial<InventoryItem>) => void;
  consumeFromInventory: (id: string, volume: number) => boolean;
  clearHistory: () => void;
  importData: (data: { profile?: Profile; drinks?: Drink[]; presets?: DrinkPreset[] }) => void;
  user: User | null;
  refreshUser: () => Promise<void>;
  lastSynced: string | null;
  isSyncing: boolean;
  pushError: string | null;
  signOut: () => Promise<void>;
  pullFromCloud: () => Promise<void>;
  pushToCloud: () => Promise<boolean>;
  syncNow: () => Promise<void>;
  storageWarning: string | null;
  showToast: (message: string, type?: ToastType) => void;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

const DEFAULT_PRESETS: DrinkPreset[] = [
  { name: 'Beer', volume: 330, abv: 5, calories: 137 },
  { name: 'Large Beer', volume: 500, abv: 5, calories: 207 },
  { name: 'Wine', volume: 150, abv: 12, calories: 119 },
  { name: 'Spirit', volume: 40, abv: 40, calories: 88 },
];

const AppContext = createContext<AppContextType | undefined>(undefined);
const ToastContext = createContext<ToastEntry[]>([]);

function safeGetItem(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeRemoveItem(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore storage errors in restricted environments
  }
}

function safeSetItem(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (e) {
    console.error('[SipWise] Failed to persist localStorage key:', key, e);
    return false;
  }
}

/** One-time 365→375ml legacy volume repair (gated on sipwise_repaired_365) */
function applyLegacyVolumeRepair<T extends { name?: string; volume: number }>(items: T[]): T[] {
  if (safeGetItem('sipwise_repaired_365') === 'true') return items;
  let changed = false;
  const result = items.map((d) => {
    if (d.name?.toLowerCase().includes('black') && d.volume === 365) {
      changed = true;
      return { ...d, volume: 375 };
    }
    return d;
  });
  return changed ? result : items;
}

/** Merge local and cloud drink arrays: union by id, local wins for matching ids */
function mergeDrinkArrays(local: Drink[], cloud: Drink[]): Drink[] {
  const map = new Map<string, Drink>();
  for (const d of cloud) map.set(d.id, d);
  for (const d of local) map.set(d.id, d);
  return [...map.values()].sort((a, b) => a.timestamp - b.timestamp);
}

/** Merge local and cloud preset arrays: union by trimmed lowercase name, local wins */
function mergePresetArrays(local: DrinkPreset[], cloud: DrinkPreset[]): DrinkPreset[] {
  const map = new Map<string, DrinkPreset>();
  for (const p of cloud) map.set((p.name ?? '').trim().toLowerCase(), p);
  for (const p of local) map.set((p.name ?? '').trim().toLowerCase(), p);
  return [...map.values()];
}

const migrateLocalStorageKeys = () => {
  if (typeof window === 'undefined') return;
  const keys = ['profile', 'drinks', 'presets', 'last_synced', 'repaired_365'];
  keys.forEach((k) => {
    const oldKey = `alcoclone_${k}`;
    const newKey = `sipwise_${k}`;
    const value = safeGetItem(oldKey);
    if (value && !safeGetItem(newKey)) {
      if (safeSetItem(newKey, value)) {
        safeRemoveItem(oldKey);
      }
    }
  });
};

migrateLocalStorageKeys();

function hydrateInitialProfile(): Profile {
  let base: Profile = DEFAULT_PROFILE;
  const saved = safeGetItem('sipwise_profile');
  if (saved) {
    try {
      const parsed = sanitizeProfile(JSON.parse(saved));
      if (parsed) base = parsed;
    } catch {
      // fallback to DEFAULT_PROFILE
    }
  }

  // One-time migration from legacy sipwise_inventory key into profile.inventory (single source of truth)
  const legacyInvRaw = safeGetItem('sipwise_inventory');
  if (legacyInvRaw && (!base.inventory || base.inventory.length === 0)) {
    try {
      const migrated = sanitizeInventoryList(JSON.parse(legacyInvRaw));
      if (migrated.length > 0) {
        base = { ...base, inventory: migrated };
      }
    } catch {
      // ignore corrupted legacy inventory
    }
  }
  if (legacyInvRaw !== null) {
    safeRemoveItem('sipwise_inventory');
  }
  return base;
}

function hydrateInitialDrinks(): Drink[] {
  const saved = safeGetItem('sipwise_drinks');
  if (!saved) return [];
  try {
    const parsed: unknown = JSON.parse(saved);
    if (!Array.isArray(parsed)) return [];
    const clean = parsed.map(sanitizeDrink).filter((d): d is Drink => d !== null);
    return applyLegacyVolumeRepair(clean);
  } catch {
    return [];
  }
}

function hydrateInitialPresets(): DrinkPreset[] {
  const saved = safeGetItem('sipwise_presets');
  if (!saved) return DEFAULT_PRESETS;
  try {
    const parsed: unknown = JSON.parse(saved);
    if (!Array.isArray(parsed)) return DEFAULT_PRESETS;
    const clean = parsed.map(sanitizePreset).filter((p): p is DrinkPreset => p !== null);
    return applyLegacyVolumeRepair(clean);
  } catch {
    return DEFAULT_PRESETS;
  }
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [lastSynced, setLastSynced] = useState<string | null>(() => safeGetItem('sipwise_last_synced'));
  const [isSyncing, setIsSyncing] = useState(false);
  const [pushError, setPushError] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastEntry[]>([]);

  const [profile, setProfileState] = useState<Profile>(hydrateInitialProfile);
  const [drinks, setDrinks] = useState<Drink[]>(hydrateInitialDrinks);
  const [presets, setPresets] = useState<DrinkPreset[]>(hydrateInitialPresets);

  // Single source of truth for inventory derived from profile.inventory
  const inventory = useMemo<InventoryItem[]>(() => profile.inventory ?? [], [profile.inventory]);

  const initialPullDone = useRef(false);
  const profileRef = useRef(profile);
  const drinksRef = useRef(drinks);
  const presetsRef = useRef(presets);
  const skipNextPushRef = useRef(false);
  const mutationVersionRef = useRef(0);
  const syncChainRef = useRef<Promise<void>>(Promise.resolve());
  const toastTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  useEffect(() => {
    profileRef.current = profile;
  }, [profile]);

  useEffect(() => {
    drinksRef.current = drinks;
  }, [drinks]);

  useEffect(() => {
    presetsRef.current = presets;
  }, [presets]);

  // Clear pending toast timers on unmount
  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
    };
  }, []);

  // Mark legacy repair flag once on mount
  useEffect(() => {
    if (safeGetItem('sipwise_repaired_365') !== 'true') {
      safeSetItem('sipwise_repaired_365', 'true');
    }
  }, []);

  const showToast = useCallback((message: string, type: ToastType = 'info') => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev, { id, message, type }]);
    const timer = setTimeout(() => {
      toastTimersRef.current.delete(timer);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4000);
    toastTimersRef.current.add(timer);
  }, []);

  const storageWarning = useMemo(() => {
    if (drinks.length > 500) {
      return `You have ${drinks.length} drink entries. Consider exporting and clearing old history to keep the app running smoothly.`;
    }
    return null;
  }, [drinks.length]);

  const enqueueSync = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    const next = syncChainRef.current.then(fn, fn);
    syncChainRef.current = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }, []);

  const pushToCloudInternal = useCallback(async (): Promise<boolean> => {
    if (!user) return false;
    setIsSyncing(true);
    try {
      const isSober = isUserSober(drinksRef.current, profileRef.current);

      if (isLocalMode) {
        await apiPut('/api/v1/data', {
          profile: profileRef.current,
          drinks: drinksRef.current,
          presets: presetsRef.current,
          is_sober: isSober,
        });
      } else {
        const payload = {
          id: user.id,
          profile: profileRef.current,
          drinks: drinksRef.current,
          presets: presetsRef.current,
          is_sober: isSober,
          updated_at: new Date().toISOString(),
        };

        const { error } = await supabase.from('user_data').upsert(payload);
        if (error) {
          setPushError(error.message || 'Failed to sync. Please try again.');
          return false;
        }
      }
      const now = new Date().toLocaleString();
      setLastSynced(now);
      safeSetItem('sipwise_last_synced', now);
      setPushError(null);
      return true;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      setPushError(`Push failed: ${message}. Please try again.`);
      console.error('Push to cloud failed:', err);
      return false;
    } finally {
      setIsSyncing(false);
    }
  }, [user]);

  const pullFromCloudInternal = useCallback(async (): Promise<void> => {
    if (!user) return;
    setIsSyncing(true);
    const startVersion = mutationVersionRef.current;

    try {
      let data: { profile?: unknown; drinks?: unknown; presets?: unknown } | null = null;

      if (isLocalMode) {
        try {
          data = await apiGet<{ profile?: unknown; drinks?: unknown; presets?: unknown }>('/api/v1/data');
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) {
            data = null;
          } else {
            throw err;
          }
        }
      } else {
        const { data: cloudData, error } = await supabase
          .from('user_data')
          .select('*')
          .eq('id', user.id)
          .maybeSingle();

        if (error) {
          setPushError(error.message || 'Failed to pull from cloud.');
          throw new Error(error.message || 'Failed to pull from cloud.');
        }
        data = cloudData;
      }

      // If user mutated local state while pull was in flight, do not overwrite their fresh changes
      if (mutationVersionRef.current !== startVersion) {
        initialPullDone.current = true;
        return;
      }

      if (data && typeof data === 'object' && (data.profile || data.drinks || data.presets)) {
        let changed = false;
        const isInitial = !initialPullDone.current;

        const cleanCloudProfile = data.profile ? sanitizeProfile(data.profile) : null;
        if (cleanCloudProfile && JSON.stringify(cleanCloudProfile) !== JSON.stringify(profileRef.current)) {
          profileRef.current = cleanCloudProfile;
          setProfileState(cleanCloudProfile);
          changed = true;
        }

        const validCloudDrinks = Array.isArray(data.drinks)
          ? data.drinks.map(sanitizeDrink).filter((d): d is Drink => d !== null)
          : null;

        const mergedDrinks =
          isInitial && validCloudDrinks
            ? mergeDrinkArrays(drinksRef.current, validCloudDrinks)
            : (validCloudDrinks ?? drinksRef.current);

        if (JSON.stringify(mergedDrinks) !== JSON.stringify(drinksRef.current)) {
          drinksRef.current = mergedDrinks;
          setDrinks(mergedDrinks);
          changed = true;
        }

        const validCloudPresets = Array.isArray(data.presets)
          ? data.presets.map(sanitizePreset).filter((p): p is DrinkPreset => p !== null)
          : null;

        const mergedPresets =
          isInitial && validCloudPresets
            ? mergePresetArrays(presetsRef.current, validCloudPresets)
            : (validCloudPresets ?? presetsRef.current);

        if (JSON.stringify(mergedPresets) !== JSON.stringify(presetsRef.current)) {
          presetsRef.current = mergedPresets;
          setPresets(mergedPresets);
          changed = true;
        }

        if (changed) {
          skipNextPushRef.current = true;
        }

        initialPullDone.current = true;

        const localHadExtra =
          isInitial &&
          ((validCloudDrinks && JSON.stringify(mergedDrinks) !== JSON.stringify(validCloudDrinks)) ||
            (validCloudPresets && JSON.stringify(mergedPresets) !== JSON.stringify(validCloudPresets)) ||
            !cleanCloudProfile);

        if (localHadExtra) {
          await pushToCloudInternal();
        }
      } else {
        // Brand-new account with no server data yet — mark initial pull done and seed cloud state
        initialPullDone.current = true;
        await pushToCloudInternal();
      }

      const now = new Date().toLocaleString();
      setLastSynced(now);
      safeSetItem('sipwise_last_synced', now);
      setPushError(null);
    } catch (err) {
      console.error('Pull from cloud failed:', err);
      if (err instanceof Error) {
        setPushError(err.message);
      }
      throw err;
    } finally {
      setIsSyncing(false);
    }
  }, [user, pushToCloudInternal]);

  const pushToCloud = useCallback(() => enqueueSync(() => pushToCloudInternal()), [enqueueSync, pushToCloudInternal]);
  const pullFromCloud = useCallback(() => enqueueSync(() => pullFromCloudInternal()), [enqueueSync, pullFromCloudInternal]);

  const syncNow = useCallback(async () => {
    if (!user) {
      showToast('Sign in on the Profile page to enable cloud sync', 'error');
      return;
    }
    showToast('Syncing data...', 'info');
    const pushed = await pushToCloud();
    if (!pushed) {
      showToast('Push failed — local changes kept safely without overwriting.', 'error');
      return;
    }
    try {
      await pullFromCloud();
      showToast('Sync complete!', 'success');
    } catch {
      showToast('Sync completed (push succeeded, pull failed)', 'info');
    }
  }, [user, pushToCloud, pullFromCloud, showToast]);

  const bumpMutation = () => {
    mutationVersionRef.current += 1;
  };

  const setProfile = useCallback((newProfile: Profile) => {
    bumpMutation();
    profileRef.current = newProfile;
    setProfileState(newProfile);
  }, []);

  const addDrink = useCallback((drink: Omit<Drink, 'id'>) => {
    bumpMutation();
    const newDrink: Drink = { ...drink, id: crypto.randomUUID() };
    setDrinks((prev) => {
      const next = [...prev, newDrink];
      drinksRef.current = next;
      return next;
    });
  }, []);

  const consumeFromInventory = useCallback((id: string, volume: number): boolean => {
    const currentInv = profileRef.current.inventory ?? [];
    const { next, ok } = deductInventory(currentInv, id, volume);
    if (!ok) return false;
    bumpMutation();
    const updatedProfile: Profile = { ...profileRef.current, inventory: next };
    profileRef.current = updatedProfile;
    setProfileState(updatedProfile);
    return true;
  }, []);

  const logDrinkWithInventory = useCallback((drink: Omit<Drink, 'id'>) => {
    let linkedInventoryId = drink.inventoryItemId;

    if (profileRef.current.appMode === 'inventory') {
      const currentInv = profileRef.current.inventory ?? [];
      const matchedItem = linkedInventoryId
        ? currentInv.find((item) => item.id === linkedInventoryId)
        : currentInv.find(
            (item) => item.name.trim().toLowerCase() === (drink.name || '').trim().toLowerCase(),
          );

      if (matchedItem) {
        linkedInventoryId = matchedItem.id;
        const ok = consumeFromInventory(matchedItem.id, drink.volume);
        if (!ok) {
          showToast(`Warning: Not enough stock for ${matchedItem.name}. Drink logged anyway!`, 'error');
        } else {
          showToast(`Logged drink and deducted from ${matchedItem.name}`, 'success');
        }
      }
    }

    addDrink({
      ...drink,
      ...(linkedInventoryId ? { inventoryItemId: linkedInventoryId } : {}),
    });
  }, [addDrink, consumeFromInventory, showToast]);

  const removeDrink = useCallback((id: string) => {
    const drinkToRemove = drinksRef.current.find((d) => d.id === id);
    bumpMutation();
    setDrinks((prev) => {
      const next = prev.filter((d) => d.id !== id);
      drinksRef.current = next;
      return next;
    });

    if (drinkToRemove && profileRef.current.appMode === 'inventory') {
      const { next, changed } = recreditInventory(
        profileRef.current.inventory ?? [],
        { inventoryItemId: drinkToRemove.inventoryItemId, name: drinkToRemove.name },
        drinkToRemove.volume,
      );
      if (changed) {
        const updatedProfile: Profile = { ...profileRef.current, inventory: next };
        profileRef.current = updatedProfile;
        setProfileState(updatedProfile);
      }
    }
    showToast('Drink deleted', 'info');
  }, [showToast]);

  const updateDrink = useCallback((id: string, updates: Partial<Drink>) => {
    const existing = drinksRef.current.find((d) => d.id === id);
    bumpMutation();
    setDrinks((prev) => {
      const next = prev.map((d) => (d.id === id ? { ...d, ...updates } : d));
      drinksRef.current = next;
      return next;
    });

    // Adjust inventory delta if drink volume changed in inventory mode
    if (existing && profileRef.current.appMode === 'inventory' && updates.volume !== undefined && updates.volume !== existing.volume) {
      const delta = updates.volume - existing.volume;
      const inv = profileRef.current.inventory ?? [];
      const matched = existing.inventoryItemId
        ? inv.find((item) => item.id === existing.inventoryItemId)
        : inv.find((item) => item.name.trim().toLowerCase() === (existing.name || '').trim().toLowerCase());
      if (matched) {
        if (delta > 0) {
          const { next, ok } = deductInventory(inv, matched.id, delta);
          if (ok) {
            const updatedProfile: Profile = { ...profileRef.current, inventory: next };
            profileRef.current = updatedProfile;
            setProfileState(updatedProfile);
          }
        } else if (delta < 0) {
          const { next, changed } = recreditInventory(inv, { inventoryItemId: matched.id }, Math.abs(delta));
          if (changed) {
            const updatedProfile: Profile = { ...profileRef.current, inventory: next };
            profileRef.current = updatedProfile;
            setProfileState(updatedProfile);
          }
        }
      }
    }
  }, []);

  const addPreset = useCallback((preset: DrinkPreset) => {
    const trimmedName = (preset.name || '').trim();
    if (!trimmedName) return;
    bumpMutation();
    setPresets((prev) => {
      const exists = prev.some((p) => (p.name || '').trim().toLowerCase() === trimmedName.toLowerCase());
      const next = exists
        ? prev.map((p) => ((p.name || '').trim().toLowerCase() === trimmedName.toLowerCase() ? { ...preset, name: trimmedName } : p))
        : [...prev, { ...preset, name: trimmedName }];
      presetsRef.current = next;
      return next;
    });
  }, []);

  const removePreset = useCallback((name: string) => {
    bumpMutation();
    setPresets((prev) => {
      const next = prev.filter((p) => p.name !== name);
      presetsRef.current = next;
      return next;
    });
  }, []);

  const updatePreset = useCallback((name: string, updates: Partial<DrinkPreset>) => {
    bumpMutation();
    setPresets((prev) => {
      const next = prev.map((p) => (p.name === name ? { ...p, ...updates } : p));
      presetsRef.current = next;
      return next;
    });
    // Keep profile.quickDrink synchronized if this preset is the active Quick Drink
    if (profileRef.current.quickDrink?.name === name) {
      const updatedQuick = {
        ...profileRef.current.quickDrink,
        ...updates,
        name: updates.name ?? profileRef.current.quickDrink.name,
      };
      const updatedProfile: Profile = { ...profileRef.current, quickDrink: updatedQuick };
      profileRef.current = updatedProfile;
      setProfileState(updatedProfile);
    }
  }, []);

  const addInventoryItem = useCallback((item: Omit<InventoryItem, 'id' | 'remainingVolume'>) => {
    bumpMutation();
    const newItem = createInventoryItem(item);
    const next = [...(profileRef.current.inventory ?? []), newItem];
    const updatedProfile: Profile = { ...profileRef.current, inventory: next };
    profileRef.current = updatedProfile;
    setProfileState(updatedProfile);
  }, []);

  const removeInventoryItem = useCallback((id: string) => {
    bumpMutation();
    const next = (profileRef.current.inventory ?? []).filter((item) => item.id !== id);
    const updatedProfile: Profile = { ...profileRef.current, inventory: next };
    profileRef.current = updatedProfile;
    setProfileState(updatedProfile);
  }, []);

  const updateInventoryItem = useCallback((id: string, updates: Partial<InventoryItem>) => {
    bumpMutation();
    const next = applyInventoryUpdate(profileRef.current.inventory ?? [], id, updates);
    const updatedProfile: Profile = { ...profileRef.current, inventory: next };
    profileRef.current = updatedProfile;
    setProfileState(updatedProfile);
  }, []);

  const clearHistory = useCallback(() => {
    bumpMutation();
    drinksRef.current = [];
    setDrinks([]);
    showToast('Drink history cleared', 'info');
  }, [showToast]);

  const importData = useCallback((data: { profile?: Profile; drinks?: Drink[]; presets?: DrinkPreset[] }) => {
    bumpMutation();
    if (data.profile) {
      const cleanProfile = sanitizeProfile(data.profile);
      if (cleanProfile) {
        profileRef.current = cleanProfile;
        setProfileState(cleanProfile);
      }
    }
    if (data.drinks) {
      const cleanDrinks = data.drinks.map(sanitizeDrink).filter((d): d is Drink => d !== null);
      drinksRef.current = cleanDrinks;
      setDrinks(cleanDrinks);
    }
    if (data.presets) {
      const cleanPresets = data.presets.map(sanitizePreset).filter((p): p is DrinkPreset => p !== null);
      presetsRef.current = cleanPresets;
      setPresets(cleanPresets);
    }
  }, []);

  const refreshUser = useCallback(async () => {
    if (isLocalMode) {
      try {
        const { user: u } = await apiGet<{ user: { id: string; email: string } }>('/api/v1/auth/me');
        setUser(u as unknown as User);
      } catch {
        setUser(null);
      }
    } else {
      const { data: { session } } = await supabase.auth.getSession();
      setUser(session?.user ?? null);
    }
  }, []);

  const signOut = useCallback(async () => {
    try {
      if (isLocalMode) {
        await apiPost('/api/v1/auth/logout', {});
      } else {
        await supabase.auth.signOut();
      }
    } catch (err) {
      console.error('Sign out request failed:', err);
      showToast('Signed out locally (server session could not be reached)', 'info');
    }

    // Wipe local user data on sign out to prevent cross-account data leakage/contamination
    bumpMutation();
    initialPullDone.current = false;
    setUser(null);
    setLastSynced(null);
    setPushError(null);
    profileRef.current = DEFAULT_PROFILE;
    drinksRef.current = [];
    presetsRef.current = DEFAULT_PRESETS;
    setProfileState(DEFAULT_PROFILE);
    setDrinks([]);
    setPresets(DEFAULT_PRESETS);

    [
      'sipwise_profile',
      'sipwise_drinks',
      'sipwise_presets',
      'sipwise_inventory',
      'sipwise_last_synced',
      'sipwise_last_sober_notified_time',
    ].forEach(safeRemoveItem);
  }, [showToast]);

  // Persist to localStorage (warn user on quota error without crashing)
  useEffect(() => {
    if (!safeSetItem('sipwise_profile', JSON.stringify(profile))) {
      queueMicrotask(() => showToast('Storage full — profile changes may not persist locally.', 'error'));
    }
  }, [profile, showToast]);

  useEffect(() => {
    if (!safeSetItem('sipwise_drinks', JSON.stringify(drinks))) {
      queueMicrotask(() => showToast('Storage full — consider exporting and clearing old drink history.', 'error'));
    }
  }, [drinks, showToast]);

  useEffect(() => {
    safeSetItem('sipwise_presets', JSON.stringify(presets));
  }, [presets]);

  // Auth Listener
  useEffect(() => {
    if (isLocalMode) {
      apiGet<{ user: { id: string; email: string } }>('/api/v1/auth/me')
        .then(({ user: u }) => setUser(u as unknown as User))
        .catch(() => setUser(null));
      return;
    }

    void supabase.auth.getSession().then(({ data: { session } }) => {
      setUser(session?.user ?? null);
    });

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setUser(session?.user ?? null);
    });

    return () => subscription.unsubscribe();
  }, []);

  // Pull from cloud on mount or fresh login
  useEffect(() => {
    if (!user || initialPullDone.current) return;
    void pullFromCloud().catch(() => {
      // Error state is already recorded in pushError by pullFromCloud
    });
  }, [user, pullFromCloud]);

  // Auto-push on data changes with serialized push→pull convergence
  const pushToCloudRef = useRef(pushToCloud);
  const pullFromCloudRef = useRef(pullFromCloud);
  useEffect(() => {
    pushToCloudRef.current = pushToCloud;
  }, [pushToCloud]);
  useEffect(() => {
    pullFromCloudRef.current = pullFromCloud;
  }, [pullFromCloud]);

  useEffect(() => {
    if (!user || !initialPullDone.current) return;
    if (skipNextPushRef.current) {
      skipNextPushRef.current = false;
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const pushed = await pushToCloudRef.current();
        if (pushed) {
          await pullFromCloudRef.current();
        }
      } catch {
        // Errors are captured in pushError
      }
    }, 500);
    return () => clearTimeout(timer);
  }, [user, profile, drinks, presets]);

  // Schedule local sober notification whenever drinks or profile changes
  const soberTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (soberTimerRef.current) {
      clearTimeout(soberTimerRef.current);
      soberTimerRef.current = null;
    }

    if (drinks.length === 0) return;

    const now = Date.now();
    const soberNow = isUserSober(drinks, profile, now);
    const timeToZero = calculateTimeToZero(drinks, profile, now);

    const mostRecentDrinkTime = drinks.reduce((max, d) => {
      const ts = normalizeTimestamp(d.timestamp as number | string);
      return ts !== null && ts > max ? ts : max;
    }, 0);

    if (mostRecentDrinkTime === 0) return;

    const lastNotifiedSession = Number(safeGetItem('sipwise_last_sober_notified_time') || 0);

    const triggerAlert = async () => {
      try {
        safeSetItem('sipwise_last_sober_notified_time', String(Date.now()));
        const canNotify = 'Notification' in window && Notification.permission === 'granted';
        if (canNotify && 'serviceWorker' in navigator) {
          const reg = await navigator.serviceWorker.ready;
          await reg.showNotification('Sober Alert! 🎉', {
            body: 'Your estimated BAC is now back to 0.00%. You are sober!',
            icon: '/favicon.svg',
            badge: '/favicon.svg',
            vibrate: [100, 50, 100],
            data: { url: window.location.origin + '/' },
          } as NotificationOptions);
        } else if (canNotify) {
          new Notification('Sober Alert! 🎉', {
            body: 'Your estimated BAC is now back to 0.00%. You are sober!',
            icon: '/favicon.svg',
          });
        }
        showToast('Sober Alert! Your estimated BAC is back to 0.00%. 🎉', 'success');
      } catch (e) {
        console.error('Failed to trigger local sober notification:', e);
      }
    };

    const isRecentDrink = now - mostRecentDrinkTime < 24 * 3_600_000;
    if (soberNow && isRecentDrink && mostRecentDrinkTime > lastNotifiedSession) {
      void triggerAlert();
      return;
    }

    if (!soberNow && timeToZero > 0) {
      // Add +2s buffer to absorb timer jitter/floating-point epsilon
      const rawDelayMs = Math.ceil(timeToZero * 3_600_000) + 2000;
      const delayMs = Math.min(rawDelayMs, MAX_TIMEOUT_MS);

      if (delayMs > 0) {
        soberTimerRef.current = setTimeout(() => {
          if (isUserSober(drinksRef.current, profileRef.current, Date.now())) {
            void triggerAlert();
          }
        }, delayMs);
      }
    }

    return () => {
      if (soberTimerRef.current) {
        clearTimeout(soberTimerRef.current);
        soberTimerRef.current = null;
      }
    };
  }, [drinks, profile, showToast]);

  const contextValue = useMemo<AppContextType>(
    () => ({
      profile,
      setProfile,
      drinks,
      addDrink,
      logDrinkWithInventory,
      removeDrink,
      updateDrink,
      presets,
      addPreset,
      removePreset,
      updatePreset,
      inventory,
      addInventoryItem,
      removeInventoryItem,
      updateInventoryItem,
      consumeFromInventory,
      clearHistory,
      importData,
      user,
      refreshUser,
      lastSynced,
      isSyncing,
      pushError,
      signOut,
      pullFromCloud,
      pushToCloud,
      syncNow,
      storageWarning,
      showToast,
    }),
    [
      profile,
      setProfile,
      drinks,
      addDrink,
      logDrinkWithInventory,
      removeDrink,
      updateDrink,
      presets,
      addPreset,
      removePreset,
      updatePreset,
      inventory,
      addInventoryItem,
      removeInventoryItem,
      updateInventoryItem,
      consumeFromInventory,
      clearHistory,
      importData,
      user,
      refreshUser,
      lastSynced,
      isSyncing,
      pushError,
      signOut,
      pullFromCloud,
      pushToCloud,
      syncNow,
      storageWarning,
      showToast,
    ],
  );

  return (
    <AppContext.Provider value={contextValue}>
      <ToastContext.Provider value={toasts}>{children}</ToastContext.Provider>
    </AppContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAppContext() {
  const context = useContext(AppContext);
  if (context === undefined) {
    throw new Error('useAppContext must be used within an AppProvider');
  }
  return context;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useToasts() {
  return useContext(ToastContext);
}
