import {
  DEFAULT_SHEET_ID,
  DEFAULT_SHEET_NAME,
  MAX_SHEET_NAME_LENGTH,
  SHEETS_META_LIST_ID,
  detectSwipeDirection,
  normalizeSheets,
  resolveNextSheetIndex,
  sanitizeSheetName,
} from '../frontend/src/utils/sheets.js';
import type { Item } from '../frontend/src/types.js';

describe('sheets utils', () => {
  describe('sanitizeSheetName', () => {
    test('前後の空白を除去し最大文字数以内に切り詰めること', () => {
      expect(sanitizeSheetName('  スーパー  ')).toBe('スーパー');
      expect(sanitizeSheetName('a'.repeat(30)).length).toBe(MAX_SHEET_NAME_LENGTH);
    });

    test('null・undefined・空白のみの場合は空文字を返すこと', () => {
      expect(sanitizeSheetName(null)).toBe('');
      expect(sanitizeSheetName(undefined)).toBe('');
      expect(sanitizeSheetName('   ')).toBe('');
    });
  });

  describe('normalizeSheets', () => {
    test('空配列・null・undefined でもデフォルトシートが先頭に生成されること', () => {
      for (const input of [[], null, undefined] as const) {
        const result = normalizeSheets(input);
        expect(result).toHaveLength(1);
        expect(result[0]).toEqual({
          id: DEFAULT_SHEET_ID,
          name: DEFAULT_SHEET_NAME,
          isDefault: true,
        });
      }
    });

    test('デフォルトシートのリネームを反映しつつ先頭に維持し、追加シートを作成日時昇順で並べること', () => {
      const raw: Item[] = [
        { itemId: 'sheet-2', text: 'ドラッグストア', done: false, createdAt: '2026-01-03T00:00:00.000Z' },
        { itemId: DEFAULT_SHEET_ID, text: 'いつものスーパー', done: false, updatedAt: '2026-01-05T00:00:00.000Z' },
        { itemId: 'sheet-1', text: '100均', done: false, createdAt: '2026-01-01T00:00:00.000Z' },
        { itemId: SHEETS_META_LIST_ID, text: '予約IDは無視', done: false },
        { itemId: 'sheet-empty', text: '   ', done: false },
      ];

      const result = normalizeSheets(raw);

      expect(result.map((s) => ({ id: s.id, name: s.name, isDefault: s.isDefault }))).toEqual([
        { id: DEFAULT_SHEET_ID, name: 'いつものスーパー', isDefault: true },
        { id: 'sheet-1', name: '100均', isDefault: false },
        { id: 'sheet-2', name: 'ドラッグストア', isDefault: false },
      ]);
    });
  });

  describe('detectSwipeDirection', () => {
    test('閾値を超える水平スワイプで左右方向を正しく判定すること', () => {
      expect(detectSwipeDirection(-80, 10)).toBe('left');
      expect(detectSwipeDirection(80, -15)).toBe('right');
    });

    test('閾値未満・縦スクロール優勢・非有限値では null を返すこと', () => {
      expect(detectSwipeDirection(-30, 0)).toBeNull();
      expect(detectSwipeDirection(-70, 60)).toBeNull();
      expect(detectSwipeDirection(Number.NaN, 0)).toBeNull();
      expect(detectSwipeDirection(Number.POSITIVE_INFINITY, 0)).toBeNull();
    });
  });

  describe('resolveNextSheetIndex', () => {
    test('左スワイプで次、右スワイプで前へ移動し範囲外にクランプされること', () => {
      expect(resolveNextSheetIndex(0, 3, 'left')).toBe(1);
      expect(resolveNextSheetIndex(2, 3, 'left')).toBe(2);
      expect(resolveNextSheetIndex(2, 3, 'right')).toBe(1);
      expect(resolveNextSheetIndex(0, 3, 'right')).toBe(0);
    });

    test('シートが1枚以下の場合は常に 0 を返すこと', () => {
      expect(resolveNextSheetIndex(0, 1, 'left')).toBe(0);
      expect(resolveNextSheetIndex(0, 0, 'right')).toBe(0);
    });
  });
});
