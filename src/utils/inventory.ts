import type { InventoryItem } from './bac';

/**
 * Pure domain helpers for stock & inventory accounting.
 */

export function hasActiveContainer(item: InventoryItem): boolean {
  return item.type === 'container' && item.remainingVolume > 0;
}

export function needsReplenishment(inventory: InventoryItem[]): boolean {
  return inventory.some((item) => {
    if (item.type === 'container') {
      const capacity = item.activeContainerVolume ?? item.unitVolume;
      const threshold = Math.min(400, capacity * 0.25);
      return item.quantity === 0 && item.remainingVolume < threshold;
    }
    return item.quantity < 4;
  });
}

export function createInventoryItem(
  item: Omit<InventoryItem, 'id' | 'remainingVolume'>,
): InventoryItem {
  const safeQty = Math.max(0, Math.floor(item.quantity));
  const unopenedCount = item.type === 'container' ? Math.max(0, safeQty - 1) : safeQty;
  return {
    ...item,
    id: crypto.randomUUID(),
    quantity: unopenedCount,
    remainingVolume: item.type === 'container' && safeQty > 0 ? item.unitVolume : 0,
    activeContainerVolume: item.unitVolume,
    bottles: Array<number>(unopenedCount).fill(item.unitVolume),
  };
}

export function applyInventoryUpdate(
  inventory: InventoryItem[],
  id: string,
  updates: Partial<InventoryItem>,
): InventoryItem[] {
  return inventory.map((item) => {
    if (item.id !== id) return item;

    const currentBottles = [...(item.bottles || Array<number>(item.quantity).fill(item.unitVolume))];
    const updatedItem: InventoryItem = { ...item, ...updates };

    if (updates.bottles !== undefined) {
      updatedItem.quantity = updates.bottles.length;
    } else if (updates.quantity !== undefined) {
      const newQty = Math.max(0, Math.floor(updates.quantity));
      if (newQty > currentBottles.length) {
        const diff = newQty - currentBottles.length;
        const sizeToAdd = updates.unitVolume ?? item.unitVolume;
        for (let i = 0; i < diff; i++) {
          currentBottles.push(sizeToAdd);
        }
      } else if (newQty < currentBottles.length) {
        currentBottles.splice(newQty);
      }
      updatedItem.bottles = currentBottles;
      updatedItem.quantity = currentBottles.length;
    }

    const activeCap = updatedItem.activeContainerVolume ?? updatedItem.unitVolume;
    if (updates.unitVolume !== undefined || updates.type !== undefined) {
      updatedItem.remainingVolume = Math.min(updatedItem.remainingVolume, Math.max(activeCap, updatedItem.unitVolume));
      if (updatedItem.activeContainerVolume === undefined) {
        updatedItem.activeContainerVolume = updatedItem.unitVolume;
      }
    }

    return updatedItem;
  });
}

export function deductInventory(
  inventory: InventoryItem[],
  id: string,
  volume: number,
): { next: InventoryItem[]; ok: boolean } {
  if (!Number.isFinite(volume) || volume <= 0) {
    return { next: inventory, ok: false };
  }

  const item = inventory.find((i) => i.id === id);
  if (!item || !Number.isFinite(item.unitVolume) || item.unitVolume <= 0) {
    return { next: inventory, ok: false };
  }

  const bottles = [...(item.bottles || Array<number>(item.quantity).fill(item.unitVolume))];

  if (item.type === 'individual') {
    const unitsNeeded = Math.max(1, Math.round(volume / item.unitVolume));
    if (bottles.length < unitsNeeded) {
      return { next: inventory, ok: false };
    }
    for (let u = 0; u < unitsNeeded; u++) {
      let idx = bottles.findIndex((b) => Math.abs(b - item.unitVolume) < 10);
      if (idx === -1) idx = 0;
      bottles.splice(idx, 1);
    }
    const next = inventory.map((i) =>
      i.id === id ? { ...i, quantity: bottles.length, bottles } : i,
    );
    return { next, ok: true };
  }

  const totalAvailable = item.remainingVolume + bottles.reduce((sum, v) => sum + v, 0);
  if (totalAvailable < volume) {
    return { next: inventory, ok: false };
  }

  let currentActiveVolume = item.activeContainerVolume ?? item.unitVolume;
  let currentRemainingVolume = item.remainingVolume;

  if (currentRemainingVolume === 0 && bottles.length > 0) {
    currentActiveVolume = bottles.shift()!;
    currentRemainingVolume = currentActiveVolume;
  }

  let remainingToDeduct = volume;
  if (currentRemainingVolume >= remainingToDeduct) {
    currentRemainingVolume -= remainingToDeduct;
  } else {
    remainingToDeduct -= currentRemainingVolume;
    currentRemainingVolume = 0;

    while (remainingToDeduct > 0 && bottles.length > 0) {
      currentActiveVolume = bottles.shift()!;
      currentRemainingVolume = currentActiveVolume;
      if (currentRemainingVolume >= remainingToDeduct) {
        currentRemainingVolume -= remainingToDeduct;
        remainingToDeduct = 0;
      } else {
        remainingToDeduct -= currentRemainingVolume;
        currentRemainingVolume = 0;
      }
    }
  }

  const next = inventory.map((i) =>
    i.id === id
      ? {
          ...i,
          quantity: bottles.length,
          remainingVolume: currentRemainingVolume,
          activeContainerVolume: currentActiveVolume,
          bottles,
        }
      : i,
  );
  return { next, ok: true };
}

export function recreditInventory(
  inventory: InventoryItem[],
  matcher: { inventoryItemId?: string; name?: string },
  volume: number,
): { next: InventoryItem[]; changed: boolean } {
  if (!Number.isFinite(volume) || volume <= 0) {
    return { next: inventory, changed: false };
  }

  const normalizedName = matcher.name?.trim().toLowerCase();
  let changed = false;

  const next = inventory.map((item) => {
    const matchesById = matcher.inventoryItemId && item.id === matcher.inventoryItemId;
    const matchesByName = !matcher.inventoryItemId && normalizedName && item.name.trim().toLowerCase() === normalizedName;
    if (!matchesById && !matchesByName) return item;
    if (!Number.isFinite(item.unitVolume) || item.unitVolume <= 0) return item;

    changed = true;
    const bottles = [...(item.bottles || Array<number>(item.quantity).fill(item.unitVolume))];
    const activeVolume = item.activeContainerVolume ?? item.unitVolume;

    if (item.type === 'individual') {
      const unitsToRecredit = Math.min(50, Math.max(1, Math.round(volume / item.unitVolume)));
      for (let i = 0; i < unitsToRecredit; i++) {
        bottles.push(item.unitVolume);
      }
      return { ...item, quantity: bottles.length, bottles };
    }

    let currentRemaining = item.remainingVolume + volume;
    if (activeVolume > 0) {
      let guard = 0;
      while (currentRemaining > activeVolume && guard < 100) {
        bottles.push(activeVolume);
        currentRemaining -= activeVolume;
        guard++;
      }
    }

    return {
      ...item,
      quantity: bottles.length,
      remainingVolume: currentRemaining,
      bottles,
    };
  });

  return { next, changed };
}
