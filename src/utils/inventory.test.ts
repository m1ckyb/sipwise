import { describe, it, expect } from 'vitest';
import {
  createInventoryItem,
  deductInventory,
  hasActiveContainer,
  needsReplenishment,
  recreditInventory,
} from './inventory';

describe('Inventory Accounting Helpers', () => {
  it('treats a newly added single full container bottle as active (not empty)', () => {
    const item = createInventoryItem({
      name: 'Whisky',
      abv: 40,
      type: 'container',
      unitVolume: 700,
      quantity: 1,
    });
    expect(item.quantity).toBe(0);
    expect(item.remainingVolume).toBe(700);
    expect(hasActiveContainer(item)).toBe(true);
    expect(needsReplenishment([item])).toBe(false);
  });

  it('does not trigger replenish banner on a full 350ml bottle', () => {
    const smallBottle = createInventoryItem({
      name: 'Small Spirit',
      abv: 40,
      type: 'container',
      unitVolume: 350,
      quantity: 1,
    });
    expect(needsReplenishment([smallBottle])).toBe(false);
  });

  it('deducts from containers across bottle boundaries and recredits safely', () => {
    const item = createInventoryItem({
      name: 'Gin',
      abv: 40,
      type: 'container',
      unitVolume: 700,
      quantity: 2,
    });
    const { next, ok } = deductInventory([item], item.id, 750);
    expect(ok).toBe(true);
    expect(next[0].quantity).toBe(0);
    expect(next[0].remainingVolume).toBe(650);

    const { next: recredited, changed } = recreditInventory(next, { inventoryItemId: item.id }, 100);
    expect(changed).toBe(true);
    expect(recredited[0].quantity).toBe(1);
    expect(recredited[0].remainingVolume).toBe(50);
  });

  it('guards against zero unitVolume without hanging', () => {
    const brokenItem = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Bad',
      abv: 5,
      type: 'individual' as const,
      unitVolume: 0,
      quantity: 1,
      remainingVolume: 0,
    };
    const { ok } = deductInventory([brokenItem], brokenItem.id, 330);
    expect(ok).toBe(false);
    const { changed } = recreditInventory([brokenItem], { inventoryItemId: brokenItem.id }, 330);
    expect(changed).toBe(false);
  });
});
