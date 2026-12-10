import {
  applyOptimisticDelete,
  applyOptimisticToggle,
  upsertItem,
} from '../frontend/src/utils/optimisticItems.js';
import type { Item } from '../frontend/src/types.js';

describe('optimisticItems utils', () => {
  const sampleItems: Item[] = [
    { itemId: '1', text: '牛乳', done: false, createdAt: '2026-01-01T00:00:00.000Z' },
    { itemId: '2', text: '卵', done: true, createdAt: '2026-01-02T00:00:00.000Z' },
  ];

  test('applyOptimisticToggle は対象アイテムのみ非破壊で done を更新すること', () => {
    const result = applyOptimisticToggle(sampleItems, '1', true);

    expect(result).toEqual([
      { itemId: '1', text: '牛乳', done: true, createdAt: '2026-01-01T00:00:00.000Z' },
      { itemId: '2', text: '卵', done: true, createdAt: '2026-01-02T00:00:00.000Z' },
    ]);
    expect(sampleItems[0].done).toBe(false);
    expect(applyOptimisticToggle(null, '1', true)).toEqual([]);
  });

  test('applyOptimisticDelete は対象アイテムのみ非破壊で除外すること', () => {
    const result = applyOptimisticDelete(sampleItems, '2');

    expect(result.map((i) => i.itemId)).toEqual(['1']);
    expect(sampleItems).toHaveLength(2);
    expect(applyOptimisticDelete(undefined, '2')).toEqual([]);
  });

  test('upsertItem は新規アイテムを追加し、既存アイテムは重複なく上書きすること', () => {
    const added = upsertItem(sampleItems, { itemId: '3', text: 'パン', done: false });
    expect(added.map((i) => i.itemId)).toEqual(['3', '1', '2']);

    const updated = upsertItem(sampleItems, {
      itemId: '1',
      text: '低脂肪牛乳',
      done: true,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(updated).toHaveLength(2);
    expect(updated[0]).toMatchObject({ itemId: '1', text: '低脂肪牛乳', done: true });

    expect(upsertItem(undefined, { itemId: '9', text: '水', done: false })).toEqual([
      { itemId: '9', text: '水', done: false },
    ]);
  });
});
