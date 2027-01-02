import { isLocalMode } from './mode';
import { ApiError, apiDelete, apiGet, apiPost, apiPut } from './api';
import { getSupabase } from './supabase';
import type { Drink, Profile } from './bac';
import type { DrinkPreset } from './sanitize';

export interface AuthUser {
  id: string;
  email: string;
}

export interface RemoteUserData {
  profile?: unknown;
  drinks?: unknown;
  presets?: unknown;
}

export interface UserDataWritePayload {
  profile: Profile;
  drinks: Drink[];
  presets: DrinkPreset[];
  is_sober: boolean;
}

export interface ErrorLogPayload {
  error_message: string;
  stack_trace?: string;
  source: string;
  context?: Record<string, unknown>;
}

export interface BackendAdapter {
  auth: {
    getUser: () => Promise<AuthUser | null>;
    onAuthStateChange: (cb: (user: AuthUser | null) => void) => () => void;
    signIn: (email: string, password: string) => Promise<void>;
    signUp: (email: string, password: string) => Promise<void>;
    signOut: () => Promise<void>;
  };
  userData: {
    get: (userId: string) => Promise<RemoteUserData | null>;
    put: (userId: string, payload: UserDataWritePayload) => Promise<void>;
  };
  push: {
    checkSynced: (endpoint: string) => Promise<boolean>;
    upsert: (subscription: PushSubscription) => Promise<boolean>;
    remove: (endpoint: string) => Promise<boolean>;
  };
  logs: {
    sendError: (payload: ErrorLogPayload) => Promise<void>;
  };
}

const localAdapter: BackendAdapter = {
  auth: {
    async getUser() {
      try {
        const { user } = await apiGet<{ user: AuthUser }>('/api/v1/auth/me');
        return user ?? null;
      } catch {
        return null;
      }
    },
    onAuthStateChange(cb) {
      let active = true;
      void localAdapter.auth.getUser().then((u) => {
        if (active) cb(u);
      });
      return () => {
        active = false;
      };
    },
    async signIn(email, password) {
      await apiPost('/api/v1/auth/login', { email, password });
    },
    async signUp(email, password) {
      await apiPost('/api/v1/auth/signup', { email, password });
    },
    async signOut() {
      await apiPost('/api/v1/auth/logout', {});
    },
  },
  userData: {
    async get() {
      try {
        return await apiGet<RemoteUserData>('/api/v1/data');
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    async put(_userId, payload) {
      await apiPut('/api/v1/data', payload);
    },
  },
  push: {
    async checkSynced(endpoint) {
      try {
        const data = await apiGet<{ synced: boolean }>(
          `/api/v1/push-subscriptions/check?endpoint=${encodeURIComponent(endpoint)}`,
        );
        return Boolean(data.synced);
      } catch {
        return false;
      }
    },
    async upsert(subscription) {
      try {
        await apiPost('/api/v1/push-subscriptions', {
          endpoint: subscription.endpoint,
          subscription: subscription.toJSON(),
        });
        return true;
      } catch (err) {
        console.error('Error syncing push subscription to server:', err);
        return false;
      }
    },
    async remove(endpoint) {
      try {
        await apiDelete(`/api/v1/push-subscriptions?endpoint=${encodeURIComponent(endpoint)}`);
        return true;
      } catch (err) {
        console.error('Error deleting push subscription from server:', err);
        return false;
      }
    },
  },
  logs: {
    async sendError(payload) {
      await apiPost('/api/v1/logs', payload);
    },
  },
};

const supabaseAdapter: BackendAdapter = {
  auth: {
    async getUser() {
      const supabase = await getSupabase();
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.user) return null;
      return { id: session.user.id, email: session.user.email || '' };
    },
    onAuthStateChange(cb) {
      let unsubscribe: (() => void) | null = null;
      let cancelled = false;

      void getSupabase().then((supabase) => {
        if (cancelled) return;
        void supabase.auth.getSession().then(({ data: { session } }) => {
          if (!cancelled) {
            cb(session?.user ? { id: session.user.id, email: session.user.email || '' } : null);
          }
        });
        const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
          cb(session?.user ? { id: session.user.id, email: session.user.email || '' } : null);
        });
        unsubscribe = () => subscription.unsubscribe();
      });

      return () => {
        cancelled = true;
        unsubscribe?.();
      };
    },
    async signIn(email, password) {
      const supabase = await getSupabase();
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) {
        throw new ApiError('Invalid email or password. Please try again.', 401);
      }
    },
    async signUp(email, password) {
      const supabase = await getSupabase();
      const { error } = await supabase.auth.signUp({ email, password });
      if (error) {
        throw new ApiError('Could not create account. The email may already be registered.', 400);
      }
    },
    async signOut() {
      const supabase = await getSupabase();
      const { error } = await supabase.auth.signOut();
      if (error) throw error;
    },
  },
  userData: {
    async get(userId) {
      const supabase = await getSupabase();
      const { data, error } = await supabase
        .from('user_data')
        .select('*')
        .eq('id', userId)
        .maybeSingle();
      if (error) throw new Error(error.message || 'Failed to pull from cloud.');
      return data;
    },
    async put(userId, payload) {
      const supabase = await getSupabase();
      const { error } = await supabase.from('user_data').upsert({
        id: userId,
        ...payload,
        updated_at: new Date().toISOString(),
      });
      if (error) throw new Error(error.message || 'Failed to sync. Please try again.');
    },
  },
  push: {
    async checkSynced(endpoint) {
      const supabase = await getSupabase();
      const { data, error } = await supabase
        .from('push_subscriptions')
        .select('endpoint')
        .eq('endpoint', endpoint)
        .maybeSingle();
      return Boolean(data) && !error;
    },
    async upsert(subscription) {
      try {
        const supabase = await getSupabase();
        const { data: { session } } = await supabase.auth.getSession();
        const { error } = await supabase
          .from('push_subscriptions')
          .upsert(
            {
              endpoint: subscription.endpoint,
              user_id: session?.user?.id || null,
              subscription: subscription.toJSON(),
              updated_at: new Date().toISOString(),
            },
            { onConflict: 'endpoint' },
          );
        if (error) {
          console.warn('Could not sync push subscription to Supabase cloud:', error.message);
          return false;
        }
        return true;
      } catch (err) {
        console.error('Error syncing push subscription to Supabase:', err);
        return false;
      }
    },
    async remove(endpoint) {
      try {
        const supabase = await getSupabase();
        const { error } = await supabase
          .from('push_subscriptions')
          .delete()
          .eq('endpoint', endpoint);
        if (error) {
          console.warn('Could not delete push subscription from Supabase:', error.message);
          return false;
        }
        return true;
      } catch (err) {
        console.error('Error deleting push subscription from Supabase:', err);
        return false;
      }
    },
  },
  logs: {
    async sendError(payload) {
      const supabase = await getSupabase();
      const { data: { session } } = await supabase.auth.getSession();
      await supabase.from('error_logs').insert({
        user_id: session?.user?.id ?? null,
        error_message: payload.error_message,
        stack_trace: payload.stack_trace ?? null,
        source: payload.source,
        context: payload.context ?? null,
      });
    },
  },
};

export const backend: BackendAdapter = isLocalMode ? localAdapter : supabaseAdapter;
