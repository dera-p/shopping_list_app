import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { LibraryImage } from './types';
import {
  compressImageFile,
  filterLibraryImages,
  formatRemainingDays,
} from './utils/images';

interface ImagePickerModalProps {
  isOpen: boolean;
  isLineLoggedIn: boolean;
  defaultLabel: string;
  currentImageId?: string;
  libraryImages: LibraryImage[];
  isLoadingLibrary: boolean;
  libraryError: string;
  onRefreshLibrary: () => void;
  onUploadImage: (blob: Blob, contentType: string, label: string) => Promise<LibraryImage>;
  onSelectImage: (imageId: string) => void;
  onDetachImage?: () => void;
  onDeleteLibraryImage: (imageId: string) => Promise<void>;
  onClose: () => void;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.getAttribute('aria-hidden') !== 'true'
  );
}

const ImagePickerModal: React.FC<ImagePickerModalProps> = ({
  isOpen,
  isLineLoggedIn,
  defaultLabel,
  currentImageId,
  libraryImages,
  isLoadingLibrary,
  libraryError,
  onRefreshLibrary,
  onUploadImage,
  onSelectImage,
  onDetachImage,
  onDeleteLibraryImage,
  onClose,
}) => {
  const [activeTab, setActiveTab] = useState<'upload' | 'library'>('upload');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string>('');
  const [label, setLabel] = useState<string>('');
  const [libraryQuery, setLibraryQuery] = useState<string>('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string>('');

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // モーダルを開いたときに状態を初期化し、フォーカスをダイアログ内へ移動・閉鎖時に復元
  useEffect(() => {
    if (!isOpen) return;
    setActiveTab('upload');
    setSelectedFile(null);
    setLabel(defaultLabel.trim().slice(0, 50));
    setLibraryQuery('');
    setConfirmDeleteId(null);
    setErrorMessage('');

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const timer = window.requestAnimationFrame(() => {
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusables = getFocusableElements(dialog);
      (focusables[0] ?? dialog).focus();
    });

    return () => {
      window.cancelAnimationFrame(timer);
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, defaultLabel]);

  // プレビュー用 ObjectURL のライフサイクル管理（メモリリーク防止）
  useEffect(() => {
    if (!selectedFile) {
      setPreviewUrl('');
      return;
    }
    const url = URL.createObjectURL(selectedFile);
    setPreviewUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [selectedFile]);

  // Esc キー閉鎖と Tab/Shift+Tab フォーカストラップ
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isBusy) {
        onClose();
        return;
      }
      if (e.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;

      const focusables = getFocusableElements(dialog);
      if (focusables.length === 0) {
        e.preventDefault();
        dialog.focus();
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;

      if (!active || active === dialog || !dialog.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isBusy, onClose]);

  const filteredLibrary = useMemo(
    () => filterLibraryImages(libraryImages, libraryQuery),
    [libraryImages, libraryQuery]
  );

  if (!isOpen) return null;

  const nowMs = Date.now();

  const handleClose = () => {
    if (isBusy) return;
    onClose();
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    setErrorMessage('');
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setErrorMessage('画像ファイルを選択してください。');
      return;
    }
    setSelectedFile(file);
  };

  const handleUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile || isBusy) return;

    setErrorMessage('');
    setIsBusy(true);
    try {
      const { blob, contentType } = await compressImageFile(selectedFile);
      const uploaded = await onUploadImage(blob, contentType, label.trim() || defaultLabel.trim() || '写真');
      onSelectImage(uploaded.imageId);
      onClose();
    } catch (err) {
      setErrorMessage(
        err instanceof Error && err.message
          ? err.message
          : '画像のアップロードに失敗しました。時間をおいて再度お試しください。'
      );
    } finally {
      setIsBusy(false);
    }
  };

  const handleDeleteFromLibrary = async (imageId: string) => {
    if (isBusy) return;
    setErrorMessage('');
    setIsBusy(true);
    try {
      await onDeleteLibraryImage(imageId);
      setConfirmDeleteId(null);
    } catch (err) {
      setErrorMessage(
        err instanceof Error && err.message
          ? err.message
          : '画像の削除に失敗しました。時間をおいて再度お試しください。'
      );
    } finally {
      setIsBusy(false);
    }
  };

  const modal = (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-4"
      onClick={handleClose}
      role="presentation"
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="image-picker-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md bg-white rounded-2xl shadow-2xl border border-slate-100 p-5 space-y-4 max-h-[90vh] overflow-y-auto focus:outline-none"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 id="image-picker-title" className="text-lg font-bold text-slate-900">
            画像を添付
          </h2>
          <button
            type="button"
            onClick={handleClose}
            disabled={isBusy}
            aria-label="閉じる"
            className="w-8 h-8 flex items-center justify-center rounded-full text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors disabled:opacity-50 cursor-pointer"
          >
            ✕
          </button>
        </div>

        {!isLineLoggedIn && (
          <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
            LINE アプリ内からログインした登録済み家族アカウントのみ画像のアップロード・ライブラリ閲覧が可能です。
          </div>
        )}

        {/* タブ切替（新規アップロード / 過去ライブラリ） */}
        <div role="tablist" aria-label="画像の選択方法" className="grid grid-cols-2 gap-2">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'upload'}
            onClick={() => {
              setActiveTab('upload');
              setErrorMessage('');
            }}
            disabled={isBusy}
            className={`py-2 px-3 text-xs font-semibold rounded-xl border transition-colors cursor-pointer ${
              activeTab === 'upload'
                ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
            }`}
          >
            新しく選ぶ・撮影
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'library'}
            onClick={() => {
              setActiveTab('library');
              setErrorMessage('');
              if (isLineLoggedIn) {
                onRefreshLibrary();
              }
            }}
            disabled={isBusy}
            className={`py-2 px-3 text-xs font-semibold rounded-xl border transition-colors cursor-pointer ${
              activeTab === 'library'
                ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
            }`}
          >
            過去ライブラリ（{libraryImages.length}）
          </button>
        </div>

        {activeTab === 'upload' ? (
          <form onSubmit={handleUploadSubmit} className="space-y-4">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              onChange={handleFileChange}
              disabled={isBusy}
              className="hidden"
            />

            {previewUrl ? (
              <div className="space-y-2">
                <div className="relative rounded-xl overflow-hidden border border-slate-200 bg-slate-100 aspect-video flex items-center justify-center">
                  <img
                    src={previewUrl}
                    alt="アップロード予定のプレビュー"
                    className="max-h-56 w-full object-contain"
                  />
                </div>
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isBusy}
                    className="text-xs font-medium text-indigo-600 hover:text-indigo-700 cursor-pointer"
                  >
                    別の画像を選び直す
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isBusy}
                className="w-full py-8 px-4 rounded-xl border-2 border-dashed border-slate-300 hover:border-indigo-400 hover:bg-indigo-50/40 text-center space-y-1.5 transition-colors cursor-pointer"
              >
                <p className="text-sm font-semibold text-slate-700">タップして写真を選ぶ / 撮影</p>
                <p className="text-xs text-slate-400">
                  自動で軽量化され、180日間ライブラリに保存されます
                </p>
              </button>
            )}

            <div className="space-y-1">
              <label htmlFor="image-label-input" className="text-xs font-semibold text-slate-600">
                ライブラリのラベル（任意・あとから探しやすくなります）
              </label>
              <input
                id="image-label-input"
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                maxLength={50}
                disabled={isBusy}
                placeholder="例：いつもの牛乳、洗剤つめかえ"
                className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-200"
              />
            </div>

            {errorMessage && (
              <p
                role="alert"
                className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700"
              >
                {errorMessage}
              </p>
            )}

            <div className="flex items-center justify-between gap-2 pt-1">
              <div>
                {currentImageId && onDetachImage && (
                  <button
                    type="button"
                    onClick={() => {
                      onDetachImage();
                      onClose();
                    }}
                    disabled={isBusy}
                    className="px-3 py-2 text-xs font-medium text-red-600 bg-red-50 hover:bg-red-100 rounded-xl transition-colors disabled:opacity-50 cursor-pointer"
                  >
                    添付を外す
                  </button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleClose}
                  disabled={isBusy}
                  className="px-4 py-2 text-sm font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-xl transition-colors disabled:opacity-50 cursor-pointer"
                >
                  キャンセル
                </button>
                <button
                  type="submit"
                  disabled={!selectedFile || isBusy}
                  className="px-4 py-2 text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {isBusy ? 'アップロード中...' : '添付する'}
                </button>
              </div>
            </div>
          </form>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={libraryQuery}
                onChange={(e) => setLibraryQuery(e.target.value)}
                placeholder="過去の画像をラベルで検索..."
                aria-label="過去ライブラリを検索"
                className="flex-grow min-w-0 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-800 placeholder:text-slate-400 focus:border-indigo-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-200"
              />
              {libraryQuery && (
                <button
                  type="button"
                  onClick={() => setLibraryQuery('')}
                  aria-label="検索をクリア"
                  className="px-2.5 py-2 text-xs text-slate-500 hover:text-slate-700 cursor-pointer"
                >
                  ✕
                </button>
              )}
            </div>

            {libraryError && (
              <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800 flex items-center justify-between gap-2">
                <span>{libraryError}</span>
                <button
                  type="button"
                  onClick={onRefreshLibrary}
                  disabled={isLoadingLibrary}
                  className="px-2 py-1 text-[11px] font-semibold bg-amber-100 hover:bg-amber-200 rounded-md cursor-pointer flex-shrink-0"
                >
                  再試行
                </button>
              </div>
            )}

            {errorMessage && (
              <p
                role="alert"
                className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700"
              >
                {errorMessage}
              </p>
            )}

            {isLoadingLibrary && libraryImages.length === 0 ? (
              <p className="text-center text-slate-400 text-sm py-8">ライブラリを読み込み中...</p>
            ) : filteredLibrary.length === 0 ? (
              <p className="text-center text-slate-400 text-sm py-8">
                {libraryImages.length === 0
                  ? 'まだ保存された画像はありません'
                  : '一致する画像が見つかりませんでした'}
              </p>
            ) : (
              <div className="grid grid-cols-3 gap-2.5 max-h-72 overflow-y-auto pr-0.5">
                {filteredLibrary.map((img) => {
                  const isSelected = img.imageId === currentImageId;
                  const isConfirmingDelete = confirmDeleteId === img.imageId;
                  return (
                    <div
                      key={img.imageId}
                      className={`rounded-xl border overflow-hidden bg-slate-50 flex flex-col ${
                        isSelected ? 'border-indigo-500 ring-2 ring-indigo-200' : 'border-slate-200'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          onSelectImage(img.imageId);
                          onClose();
                        }}
                        disabled={isBusy}
                        aria-label={`${img.label}を選択`}
                        className="relative aspect-square w-full overflow-hidden bg-slate-100 cursor-pointer group"
                      >
                        <img
                          src={img.url}
                          alt={img.label}
                          loading="lazy"
                          className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-150"
                        />
                        {isSelected && (
                          <span className="absolute top-1 left-1 px-1.5 py-0.5 text-[10px] font-bold bg-indigo-600 text-white rounded">
                            選択中
                          </span>
                        )}
                      </button>

                      <div className="p-1.5 space-y-1">
                        <p className="text-[11px] font-medium text-slate-700 truncate" title={img.label}>
                          {img.label}
                        </p>
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-[10px] text-slate-400">
                            {formatRemainingDays(img.expiresAt, nowMs)}
                          </span>
                          {isConfirmingDelete ? (
                            <button
                              type="button"
                              onClick={() => void handleDeleteFromLibrary(img.imageId)}
                              disabled={isBusy}
                              className="px-1.5 py-0.5 text-[10px] font-semibold bg-red-600 text-white rounded cursor-pointer"
                            >
                              削除確定
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(img.imageId)}
                              disabled={isBusy}
                              aria-label={`${img.label}をライブラリから削除`}
                              className="text-[10px] text-slate-400 hover:text-red-600 cursor-pointer"
                            >
                              削除
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="flex items-center justify-between gap-2 pt-1">
              <div>
                {currentImageId && onDetachImage && (
                  <button
                    type="button"
                    onClick={() => {
                      onDetachImage();
                      onClose();
                    }}
                    disabled={isBusy}
                    className="px-3 py-2 text-xs font-medium text-red-600 bg-red-50 hover:bg-red-100 rounded-xl transition-colors disabled:opacity-50 cursor-pointer"
                  >
                    添付を外す
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={handleClose}
                disabled={isBusy}
                className="px-4 py-2 text-sm font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-xl transition-colors disabled:opacity-50 cursor-pointer"
              >
                閉じる
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
};

export default ImagePickerModal;
