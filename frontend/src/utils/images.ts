import { LibraryImage } from '../types.js';
import { normalizeSearchText } from './searchItems.js';

export const MAX_UPLOAD_DIMENSION = 1200;
export const JPEG_QUALITY = 0.8;
export const MAX_COMPRESSED_BYTES = 5 * 1024 * 1024;
export const IMAGE_URL_REFRESH_BUFFER_MS = 5 * 60 * 1000;

/**
 * アスペクト比を保ったまま長辺を maxDimension 以内へ縮小する（元が小さい場合は拡大しない）
 */
export function computeScaledDimensions(
  width: number,
  height: number,
  maxDimension: number = MAX_UPLOAD_DIMENSION
): { width: number; height: number } {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(maxDimension) ||
    width <= 0 ||
    height <= 0 ||
    maxDimension <= 0
  ) {
    return { width: 1, height: 1 };
  }

  const longest = Math.max(width, height);
  if (longest <= maxDimension) {
    return { width: Math.round(width), height: Math.round(height) };
  }

  const ratio = maxDimension / longest;
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
  };
}

/**
 * 過去画像ライブラリをラベル（表記ゆれ吸収）で絞り込む
 */
export function filterLibraryImages(
  images: readonly LibraryImage[],
  query: string
): LibraryImage[] {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) {
    return [...images];
  }
  const tokens = normalizedQuery.split(' ').filter(Boolean);
  return images.filter((img) => {
    const normalizedLabel = normalizeSearchText(img.label || '');
    return tokens.every((token) => normalizedLabel.includes(token));
  });
}

/**
 * Presigned GET URL の期限切れが近い（または未取得）かどうかを判定する
 */
export function isImageLibraryRefreshNeeded(
  urlExpiresAtIso: string | null | undefined,
  nowMs: number,
  bufferMs: number = IMAGE_URL_REFRESH_BUFFER_MS
): boolean {
  if (!urlExpiresAtIso) return true;
  const expiresAtMs = Date.parse(urlExpiresAtIso);
  if (Number.isNaN(expiresAtMs)) return true;
  return expiresAtMs - nowMs <= bufferMs;
}

/**
 * 180 日保存の残り日数を日本語ラベルで返す
 */
export function formatRemainingDays(expiresAtSec: number, nowMs: number): string {
  const diffSec = expiresAtSec - Math.floor(nowMs / 1000);
  if (diffSec <= 0) return '期限切れ';
  const days = Math.ceil(diffSec / (24 * 60 * 60));
  return `残り${days}日`;
}

/**
 * 画像 API エラー時の表示メッセージをユーザー向けに整形する
 */
export function resolveImageErrorMessage(status: number, serverMessage?: string): string {
  if (serverMessage && serverMessage.trim()) {
    return serverMessage.trim();
  }
  if (status === 401) {
    return 'LINE ログイン状態を確認できませんでした。LINE アプリから開き直してお試しください。';
  }
  if (status === 403) {
    return '登録済みの家族アカウント（LINE内ブラウザ）からのみ画像機能を利用できます。';
  }
  if (status === 404) {
    return '対象の画像が見つかりませんでした（期限切れまたは削除済みの可能性があります）。';
  }
  if (status === 503) {
    return '画像機能の設定が完了していません。管理者に連絡してください。';
  }
  return '画像の処理に失敗しました。時間をおいて再度お試しください。';
}

/**
 * ブラウザ側でスマホ写真を長辺 1200px / JPEG に自動圧縮する（EXIF 向き考慮・メモリリーク防止）
 */
export async function compressImageFile(
  file: File
): Promise<{ blob: Blob; contentType: 'image/jpeg' }> {
  let width = 0;
  let height = 0;
  let drawSource: CanvasImageSource | null = null;
  let cleanup: (() => void) | null = null;

  try {
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(file);
      width = bitmap.width;
      height = bitmap.height;
      drawSource = bitmap;
      cleanup = () => bitmap.close();
    } else {
      const objectUrl = URL.createObjectURL(file);
      cleanup = () => URL.revokeObjectURL(objectUrl);
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('画像の読み込みに失敗しました。'));
        el.src = objectUrl;
      });
      width = img.naturalWidth || img.width;
      height = img.naturalHeight || img.height;
      drawSource = img;
    }

    const scaled = computeScaledDimensions(width, height, MAX_UPLOAD_DIMENSION);
    const canvas = document.createElement('canvas');
    canvas.width = scaled.width;
    canvas.height = scaled.height;

    const ctx = canvas.getContext('2d');
    if (!ctx || !drawSource) {
      throw new Error('画像の変換処理を開始できませんでした。');
    }

    // 透過 PNG 変換時の黒背景を防ぐため白で塗りつぶす
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, scaled.width, scaled.height);
    ctx.drawImage(drawSource, 0, 0, scaled.width, scaled.height);

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY)
    );
    if (!blob || blob.size === 0) {
      throw new Error('画像の圧縮に失敗しました。');
    }
    if (blob.size > MAX_COMPRESSED_BYTES) {
      throw new Error('圧縮後の画像サイズが上限（5MB）を超えています。別の画像をお試しください。');
    }

    return { blob, contentType: 'image/jpeg' };
  } finally {
    cleanup?.();
  }
}
