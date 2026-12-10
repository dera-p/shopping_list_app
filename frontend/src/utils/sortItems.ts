import { Item } from '../types.js';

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
 * 未チェック（done: false）を上部、チェック済み（done: true）を下部に並べ替える。
 * 同一ステータス内は createdAt の新しい順、同時刻または欠損時は itemId 昇順で安定ソートする。
 */
export function sortItems(items: readonly Item[] | null | undefined): Item[] {
  if (!items || items.length === 0) {
    return [];
  }

  return [...items].sort((a, b) => {
    // 未チェックを先頭に配置
    if (a.done !== b.done) {
      return a.done ? 1 : -1;
    }

    // 同一ステータス内は作成日時の新しい順
    const timeDiff = parseTimestamp(b.createdAt) - parseTimestamp(a.createdAt);
    if (timeDiff !== 0) {
      return timeDiff;
    }

    // フォールバックとして itemId 昇順で安定した順序を維持
    return a.itemId.localeCompare(b.itemId);
  });
}
