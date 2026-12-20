import type { Item, Sheet } from '../frontend/src/types.js';
import {
  OTHER_SHEET_CACHE_TTL_MS,
  areSheetsEqual,
  hasExactUncheckedDuplicate,
  isSheetCacheStale,
  normalizeSearchText,
  resolveSearchCoverageStatus,
  searchItemsAcrossSheets,
} from '../frontend/src/utils/searchItems.js';

function createItem(
  itemId: string,
  text: string,
  done = false,
  updatedAt = '2026-12-20T00:00:00.000Z'
): Item {
  return {
    itemId,
    text,
    done,
    createdAt: updatedAt,
    updatedAt,
  };
}

describe('normalizeSearchText', () => {
  test('ひらがな・カタカナ・半角カナ・全角英数・大小文字・空白を統一できること', () => {
    expect(normalizeSearchText('タマゴ')).toBe(normalizeSearchText('たまご'));
    expect(normalizeSearchText('ﾃｨｯｼｭ')).toBe(normalizeSearchText('てぃっしゅ'));
    expect(normalizeSearchText('ティッシュ')).toBe(normalizeSearchText('てぃっしゅ'));
    expect(normalizeSearchText('Ａ４　ノート')).toBe('a4 のーと');
    expect(normalizeSearchText('  Milk   2L  ')).toBe('milk 2l');
    expect(normalizeSearchText('   　  ')).toBe('');
  });
});

describe('searchItemsAcrossSheets', () => {
  const sheets: Sheet[] = [
    { id: 'myFamilyList', name: 'スーパー', isDefault: true },
    { id: 'pharmacy', name: '薬局', isDefault: false },
    { id: 'daiso', name: '100均', isDefault: false },
  ];

  const itemsBySheet: Record<string, Item[]> = {
    myFamilyList: [
      createItem('i1', '低脂肪牛乳', false, '2026-12-20T01:00:00.000Z'),
      createItem('i2', '牛乳', true, '2026-12-20T02:00:00.000Z'),
      createItem('i3', 'タマゴ 10個入り', false, '2026-12-20T03:00:00.000Z'),
    ],
    pharmacy: [
      createItem('p1', '牛乳', false, '2026-12-20T01:30:00.000Z'),
      createItem('p2', 'ボックスティッシュ', false, '2026-12-20T01:40:00.000Z'),
      createItem('p3', 'ﾃｨｯｼｭ', true, '2026-12-20T01:50:00.000Z'),
    ],
    daiso: [
      createItem('d1', 'Ａ４クリアファイル', false, '2026-12-20T02:00:00.000Z'),
    ],
    deletedSheet: [
      createItem('x1', '牛乳', false, '2026-12-20T05:00:00.000Z'),
    ],
  };

  test('空文字または空白のみのクエリでは空配列を返すこと', () => {
    expect(searchItemsAcrossSheets('', sheets, itemsBySheet, 'myFamilyList')).toEqual([]);
    expect(searchItemsAcrossSheets('  　 ', sheets, itemsBySheet, 'myFamilyList')).toEqual([]);
  });

  test('全シートを横断検索し、未購入完全一致 → 未購入部分一致 → 購入済み の優先順で並ぶこと', () => {
    const matches = searchItemsAcrossSheets('牛乳', sheets, itemsBySheet, 'myFamilyList');

    // 削除済みシート（deletedSheet）は除外されること
    expect(matches.map((m) => `${m.sheetId}:${m.item.itemId}`)).toEqual([
      'pharmacy:p1',     // 未購入 & 完全一致（別シートでも最優先）
      'myFamilyList:i1', // 未購入 & 部分一致
      'myFamilyList:i2', // 購入済み & 完全一致
    ]);
    expect(matches[0].isExactMatch).toBe(true);
    expect(matches[0].isCurrentSheet).toBe(false);
    expect(matches[0].sheetName).toBe('薬局');
    expect(hasExactUncheckedDuplicate(matches)).toBe(true);
  });

  test('ひらがな・カタカナ・半角カナ・全角英数の表記ゆれを吸収してヒットすること', () => {
    const tissueMatches = searchItemsAcrossSheets('てぃっしゅ', sheets, itemsBySheet, 'myFamilyList');
    expect(tissueMatches.map((m) => m.item.itemId)).toEqual(['p2', 'p3']);
    // p3 は購入済みの完全一致のため、未購入重複フラグは false
    expect(hasExactUncheckedDuplicate(tissueMatches)).toBe(false);

    const a4Matches = searchItemsAcrossSheets('a4', sheets, itemsBySheet, 'myFamilyList');
    expect(a4Matches.map((m) => m.item.itemId)).toEqual(['d1']);
  });

  test('空白区切りの複数キーワードで AND 部分一致検索できること', () => {
    const matches = searchItemsAcrossSheets('たまご 10個', sheets, itemsBySheet, 'myFamilyList');
    expect(matches.map((m) => m.item.itemId)).toEqual(['i3']);

    const noMatch = searchItemsAcrossSheets('たまご 6個', sheets, itemsBySheet, 'myFamilyList');
    expect(noMatch).toEqual([]);
  });
});

describe('isSheetCacheStale', () => {
  test('未読込・NaN・TTL 超過時は true、TTL 内は false を返すこと', () => {
    const now = 1_000_000;
    expect(isSheetCacheStale(undefined, now)).toBe(true);
    expect(isSheetCacheStale(Number.NaN, now)).toBe(true);
    expect(isSheetCacheStale(now - (OTHER_SHEET_CACHE_TTL_MS - 1), now)).toBe(false);
    expect(isSheetCacheStale(now - OTHER_SHEET_CACHE_TTL_MS, now)).toBe(true);
  });
});

describe('resolveSearchCoverageStatus と areSheetsEqual', () => {
  const sheets: Sheet[] = [
    { id: 'myFamilyList', name: 'スーパー', isDefault: true },
    { id: 'pharmacy', name: '薬局', isDefault: false },
  ];

  test('全シート取得成功時のみ complete を返し、未完了・失敗時は loading / error を返すこと', () => {
    expect(
      resolveSearchCoverageStatus({
        hasLoadedSheets: true,
        sheetsLoadError: false,
        sheets,
        loadedSheetIds: { myFamilyList: true, pharmacy: true },
        failedSheetIds: {},
        isLoadingAnySheet: false,
      })
    ).toBe('complete');

    // 初回シート一覧未取得
    expect(
      resolveSearchCoverageStatus({
        hasLoadedSheets: false,
        sheetsLoadError: false,
        sheets,
        loadedSheetIds: { myFamilyList: true, pharmacy: true },
        failedSheetIds: {},
        isLoadingAnySheet: false,
      })
    ).toBe('loading');

    // 一部シート未読込
    expect(
      resolveSearchCoverageStatus({
        hasLoadedSheets: true,
        sheetsLoadError: false,
        sheets,
        loadedSheetIds: { myFamilyList: true },
        failedSheetIds: {},
        isLoadingAnySheet: false,
      })
    ).toBe('loading');

    // 一部シート取得失敗
    expect(
      resolveSearchCoverageStatus({
        hasLoadedSheets: true,
        sheetsLoadError: false,
        sheets,
        loadedSheetIds: { myFamilyList: true },
        failedSheetIds: { pharmacy: true },
        isLoadingAnySheet: false,
      })
    ).toBe('error');

    // シート一覧取得失敗
    expect(
      resolveSearchCoverageStatus({
        hasLoadedSheets: false,
        sheetsLoadError: true,
        sheets,
        loadedSheetIds: {},
        failedSheetIds: {},
        isLoadingAnySheet: false,
      })
    ).toBe('error');

    // 通信中は loading
    expect(
      resolveSearchCoverageStatus({
        hasLoadedSheets: true,
        sheetsLoadError: false,
        sheets,
        loadedSheetIds: { myFamilyList: true },
        failedSheetIds: { pharmacy: true },
        isLoadingAnySheet: true,
      })
    ).toBe('loading');
  });

  test('areSheetsEqual が同一内容のシート一覧を正しく比較できること', () => {
    expect(
      areSheetsEqual(sheets, [
        { id: 'myFamilyList', name: 'スーパー', isDefault: true },
        { id: 'pharmacy', name: '薬局', isDefault: false },
      ])
    ).toBe(true);
    expect(
      areSheetsEqual(sheets, [
        { id: 'myFamilyList', name: 'スーパー改', isDefault: true },
        { id: 'pharmacy', name: '薬局', isDefault: false },
      ])
    ).toBe(false);
    expect(areSheetsEqual(sheets, [sheets[0]])).toBe(false);
  });
});
