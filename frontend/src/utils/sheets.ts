import { Item, Sheet } from '../types.js';

export const DEFAULT_SHEET_ID = 'myFamilyList';
export const DEFAULT_SHEET_NAME = 'メイン';
export const SHEETS_META_LIST_ID = '__sheets__';
export const MAX_SHEET_NAME_LENGTH = 20;

export type SwipeDirection = 'left' | 'right';

/**
 * ISO 日時文字列を安全にエポックミリ秒へ変換する（未設定・不正値は 0）
 */
function parseTimestamp(value?: string): number {
  if (!value) {
    return 0;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? 0 : time;
}

/**
 * シート名をトリムし、最大文字数以内へ正規化する（空文字の場合は空文字を返す）
 */
export function sanitizeSheetName(rawName: string | null | undefined): string {
  if (!rawName || typeof rawName !== 'string') {
    return '';
  }
  return rawName.trim().slice(0, MAX_SHEET_NAME_LENGTH);
}

/**
 * メタデータ API（__sheets__）のレスポンスをアプリ用のシート配列へ正規化する。
 * - デフォルトシート（myFamilyList）は常に先頭（index 0）に存在することを保証する
 * - 追加シートは作成日時（createdAt）昇順、同時刻・欠損時は id 昇順で安定ソートする
 */
export function normalizeSheets(rawItems: readonly Item[] | null | undefined): Sheet[] {
  let defaultSheet: Sheet = {
    id: DEFAULT_SHEET_ID,
    name: DEFAULT_SHEET_NAME,
    isDefault: true,
  };

  const extraSheetsMap = new Map<string, Sheet>();

  if (Array.isArray(rawItems)) {
    for (const raw of rawItems) {
      if (!raw || typeof raw.itemId !== 'string' || !raw.itemId.trim()) {
        continue;
      }
      const id = raw.itemId.trim();
      const name = sanitizeSheetName(raw.text);

      if (id === DEFAULT_SHEET_ID) {
        defaultSheet = {
          id: DEFAULT_SHEET_ID,
          name: name || DEFAULT_SHEET_NAME,
          isDefault: true,
          createdAt: raw.createdAt,
          updatedAt: raw.updatedAt,
        };
        continue;
      }

      // メタデータ自身の予約 ID はシートとして扱わない
      if (id === SHEETS_META_LIST_ID || !name) {
        continue;
      }

      extraSheetsMap.set(id, {
        id,
        name,
        isDefault: false,
        createdAt: raw.createdAt,
        updatedAt: raw.updatedAt,
      });
    }
  }

  const extraSheets = Array.from(extraSheetsMap.values()).sort((a, b) => {
    const timeDiff = parseTimestamp(a.createdAt) - parseTimestamp(b.createdAt);
    if (timeDiff !== 0) {
      return timeDiff;
    }
    return a.id.localeCompare(b.id);
  });

  return [defaultSheet, ...extraSheets];
}

/**
 * タッチ移動量から左右スワイプ方向を判定する。
 * 縦スクロールとの誤判定を防ぐため、水平移動量が最小閾値を超え、かつ垂直移動量の 1.5 倍以上の場合のみ反応する。
 */
export function detectSwipeDirection(
  deltaX: number,
  deltaY: number,
  minDistance = 50
): SwipeDirection | null {
  if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) {
    return null;
  }
  const absX = Math.abs(deltaX);
  const absY = Math.abs(deltaY);
  if (absX < minDistance || absX < absY * 1.5) {
    return null;
  }
  // 左へスワイプ（deltaX < 0）→ 次のシート、右へスワイプ（deltaX > 0）→ 前のシート
  return deltaX < 0 ? 'left' : 'right';
}

/**
 * スワイプ方向に応じた次のシートインデックスを計算する（範囲外にならないようクランプ）。
 */
export function resolveNextSheetIndex(
  currentIndex: number,
  totalSheets: number,
  direction: SwipeDirection
): number {
  if (totalSheets <= 1) {
    return 0;
  }
  const safeCurrent = Math.max(0, Math.min(currentIndex, totalSheets - 1));
  if (direction === 'left') {
    return Math.min(safeCurrent + 1, totalSheets - 1);
  }
  return Math.max(safeCurrent - 1, 0);
}
