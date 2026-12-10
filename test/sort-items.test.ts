import { sortItems } from '../frontend/src/utils/sortItems.js';
import type { Item } from '../frontend/src/types.js';

describe('sortItems', () => {
  test('未チェック（done: false）がチェック済み（done: true）より上に並ぶこと', () => {
    const input: Item[] = [
      { itemId: '1', text: '牛乳', done: true, createdAt: '2026-01-03T00:00:00.000Z' },
      { itemId: '2', text: '卵', done: false, createdAt: '2026-01-01T00:00:00.000Z' },
      { itemId: '3', text: 'パン', done: true, createdAt: '2026-01-02T00:00:00.000Z' },
      { itemId: '4', text: 'りんご', done: false, createdAt: '2026-01-04T00:00:00.000Z' },
    ];

    const result = sortItems(input);

    expect(result.map((item) => item.itemId)).toEqual(['4', '2', '1', '3']);
  });

  test('元の配列を破壊しないこと', () => {
    const input: Item[] = [
      { itemId: '1', text: '牛乳', done: true },
      { itemId: '2', text: '卵', done: false },
    ];
    const snapshot = [...input];

    const result = sortItems(input);

    expect(input).toEqual(snapshot);
    expect(result).not.toBe(input);
  });

  test('createdAt が欠損または不正な日時文字列でもエラーにならず itemId 昇順で安定ソートされること', () => {
    const input: Item[] = [
      { itemId: 'b', text: 'バナナ', done: false, createdAt: 'invalid-date' },
      { itemId: 'a', text: 'りんご', done: false },
      { itemId: 'c', text: 'みかん', done: false, createdAt: '2026-01-05T00:00:00.000Z' },
    ];

    const result = sortItems(input);

    expect(result.map((item) => item.itemId)).toEqual(['c', 'a', 'b']);
  });

  test('空配列・null・undefined に対して空配列を返すこと', () => {
    expect(sortItems([])).toEqual([]);
    expect(sortItems(null)).toEqual([]);
    expect(sortItems(undefined)).toEqual([]);
  });
});
