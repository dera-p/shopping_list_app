import { Item, Sheet } from '../types.js';

export const OTHER_SHEET_CACHE_TTL_MS = 30 * 1000;

export interface SearchMatch {
  item: Item;
  sheetId: string;
  sheetName: string;
  isCurrentSheet: boolean;
  isExactMatch: boolean;
}

/**
 * 検索用に文字列を正規化する
 * - NFKC 正規化（全角英数・全角スペース・半角カナを統一）
 * - カタカナ（ァ〜ヶ）をひらがなへ変換
 * - 英字を小文字化し、連続空白を単一スペースに圧縮
 */
export function normalizeSearchText(value: string): string {
  const nfkc = value.normalize('NFKC');
  let converted = '';
  for (let i = 0; i < nfkc.length; i++) {
    const code = nfkc.charCodeAt(i);
    if (code >= 0x30a1 && code <= 0x30f6) {
      converted += String.fromCharCode(code - 0x60);
    } else {
      converted += nfkc[i];
    }
  }
  return converted.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * 全シートを横断して登録済みアイテムを検索し、重複確認しやすい順に並べて返す
 * - 複数キーワード（空白区切り）の場合は AND 部分一致
 * - 優先順: 未購入の完全一致 → 未購入 → 完全一致 → 現在シート → シート定義順 → 更新日時降順
 */
export function searchItemsAcrossSheets(
  query: string,
  sheets: readonly Sheet[],
  itemsBySheet: Readonly<Record<string, readonly Item[] | undefined>>,
  activeSheetId: string
): SearchMatch[] {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) {
    return [];
  }

  const tokens = normalizedQuery.split(' ').filter(Boolean);
  if (tokens.length === 0) {
    return [];
  }

  interface RankedMatch extends SearchMatch {
    sheetOrder: number;
    timestamp: number;
  }

  const matches: RankedMatch[] = [];

  sheets.forEach((sheet, sheetOrder) => {
    const list = itemsBySheet[sheet.id];
    if (!list || list.length === 0) return;

    const isCurrentSheet = sheet.id === activeSheetId;
    for (const item of list) {
      const normalizedItemText = normalizeSearchText(item.text || '');
      if (!normalizedItemText) continue;

      const isMatched = tokens.every((token) => normalizedItemText.includes(token));
      if (!isMatched) continue;

      const parsedTime = Date.parse(item.updatedAt || item.createdAt || '');
      matches.push({
        item,
        sheetId: sheet.id,
        sheetName: sheet.name,
        isCurrentSheet,
        isExactMatch: normalizedItemText === normalizedQuery,
        sheetOrder,
        timestamp: Number.isNaN(parsedTime) ? 0 : parsedTime,
      });
    }
  });

  matches.sort((a, b) => {
    // 1. 未購入の完全一致を最優先
    const aExactUnchecked = !a.item.done && a.isExactMatch ? 1 : 0;
    const bExactUnchecked = !b.item.done && b.isExactMatch ? 1 : 0;
    if (aExactUnchecked !== bExactUnchecked) return bExactUnchecked - aExactUnchecked;

    // 2. 未購入を購入済みより前へ
    if (a.item.done !== b.item.done) return a.item.done ? 1 : -1;

    // 3. 完全一致を部分一致より前へ
    if (a.isExactMatch !== b.isExactMatch) return a.isExactMatch ? -1 : 1;

    // 4. 現在表示中のシートを別シートより前へ
    if (a.isCurrentSheet !== b.isCurrentSheet) return a.isCurrentSheet ? -1 : 1;

    // 5. シート順
    if (a.sheetOrder !== b.sheetOrder) return a.sheetOrder - b.sheetOrder;

    // 6. 新しい更新順
    if (a.timestamp !== b.timestamp) return b.timestamp - a.timestamp;

    return a.item.text.localeCompare(b.item.text, 'ja');
  });

  return matches.map(({ item, sheetId, sheetName, isCurrentSheet, isExactMatch }) => ({
    item,
    sheetId,
    sheetName,
    isCurrentSheet,
    isExactMatch,
  }));
}

/**
 * 検索結果に「未購入の完全一致（表記ゆれ含む）」が含まれるかを判定する
 */
export function hasExactUncheckedDuplicate(matches: readonly SearchMatch[]): boolean {
  return matches.some((match) => match.isExactMatch && !match.item.done);
}

/**
 * 他シートのキャッシュが未読込または TTL 超過かを判定する
 */
export function isSheetCacheStale(
  lastLoadedAt: number | undefined,
  nowMs: number,
  ttlMs: number = OTHER_SHEET_CACHE_TTL_MS
): boolean {
  if (typeof lastLoadedAt !== 'number' || !Number.isFinite(lastLoadedAt)) {
    return true;
  }
  return nowMs - lastLoadedAt >= ttlMs;
}

export type SearchCoverageStatus = 'complete' | 'loading' | 'error';

export interface SearchCoverageParams {
  hasLoadedSheets: boolean;
  sheetsLoadError: boolean;
  sheets: readonly Sheet[];
  loadedSheetIds: Readonly<Record<string, boolean | undefined>>;
  failedSheetIds: Readonly<Record<string, boolean | undefined>>;
  isLoadingAnySheet: boolean;
}

/**
 * 全シートの重複確認カバレッジ状態を判定する
 * - 全シート（シート一覧含む）の取得が成功したときのみ 'complete' を返す
 * - 取得失敗がある場合は 'error'、未完了・通信中は 'loading' を返す
 */
export function resolveSearchCoverageStatus(
  params: SearchCoverageParams
): SearchCoverageStatus {
  if (params.isLoadingAnySheet) {
    return 'loading';
  }
  if (params.sheetsLoadError) {
    return 'error';
  }
  if (!params.hasLoadedSheets) {
    return 'loading';
  }

  let hasUnloaded = false;
  for (const sheet of params.sheets) {
    if (params.failedSheetIds[sheet.id]) {
      return 'error';
    }
    if (!params.loadedSheetIds[sheet.id]) {
      hasUnloaded = true;
    }
  }

  return hasUnloaded ? 'loading' : 'complete';
}

/**
 * シート一覧の中身（ID・名前・デフォルト属性の並び）が同一か判定する
 */
export function areSheetsEqual(a: readonly Sheet[], b: readonly Sheet[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].id !== b[i].id || a[i].name !== b[i].name || a[i].isDefault !== b[i].isDefault) {
      return false;
    }
  }
  return true;
}
