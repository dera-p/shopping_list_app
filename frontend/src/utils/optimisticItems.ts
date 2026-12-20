import { Item } from '../types.js';

/**
 * 指定アイテムの完了状態（done）を非破壊で楽観的更新する。
 */
export function applyOptimisticToggle(
  items: readonly Item[] | null | undefined,
  itemId: string,
  done: boolean
): Item[] {
  if (!items || items.length === 0) {
    return [];
  }
  return items.map((item) => (item.itemId === itemId ? { ...item, done } : item));
}

/**
 * 指定アイテムを非破壊で楽観的削除する。
 */
export function applyOptimisticDelete(
  items: readonly Item[] | null | undefined,
  itemId: string
): Item[] {
  if (!items || items.length === 0) {
    return [];
  }
  return items.filter((item) => item.itemId !== itemId);
}

/**
 * 指定アイテムの添付画像（imageId）を非破壊で楽観的更新する。
 */
export function applyOptimisticImage(
  items: readonly Item[] | null | undefined,
  itemId: string,
  imageId: string | null
): Item[] {
  if (!items || items.length === 0) {
    return [];
  }
  return items.map((item) => {
    if (item.itemId !== itemId) return item;
    if (!imageId) {
      const { imageId: _removed, ...rest } = item;
      return rest;
    }
    return { ...item, imageId };
  });
}

/**
 * サーバーから返却されたアイテムを非破壊で追加または上書きする。
 */
export function upsertItem(
  items: readonly Item[] | null | undefined,
  target: Item
): Item[] {
  const list = items ? [...items] : [];
  const index = list.findIndex((item) => item.itemId === target.itemId);
  if (index >= 0) {
    list[index] = target;
    return list;
  }
  return [target, ...list];
}
