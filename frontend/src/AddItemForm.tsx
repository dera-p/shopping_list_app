import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Item, LibraryImage, Sheet } from './types';
import {
  SearchCoverageStatus,
  hasExactUncheckedDuplicate,
  normalizeSearchText,
  searchItemsAcrossSheets,
} from './utils/searchItems';

interface AddItemFormProps {
  onAddItem: (text: string, imageId?: string) => void;
  sheets: Sheet[];
  itemsBySheet: Record<string, Item[]>;
  activeSheetId: string;
  searchCoverageStatus: SearchCoverageStatus;
  pendingImage: LibraryImage | null;
  onOpenImagePicker: (draftText: string) => void;
  onClearPendingImage: () => void;
  onSearchActivate: () => void;
  onRetrySearchLoad: () => void;
  onSelectSheet: (sheetId: string) => void;
  onRestoreItem: (sheetId: string, itemId: string) => void;
}

const AddItemForm: React.FC<AddItemFormProps> = ({
  onAddItem,
  sheets,
  itemsBySheet,
  activeSheetId,
  searchCoverageStatus,
  pendingImage,
  onOpenImagePicker,
  onClearPendingImage,
  onSearchActivate,
  onRetrySearchLoad,
  onSelectSheet,
  onRestoreItem,
}) => {
  const [text, setText] = useState('');
  const knownSheetIdsRef = useRef<Set<string>>(new Set(sheets.map((s) => s.id)));

  const hasQuery = useMemo(() => normalizeSearchText(text).length > 0, [text]);

  const matches = useMemo(
    () => searchItemsAcrossSheets(text, sheets, itemsBySheet, activeSheetId),
    [text, sheets, itemsBySheet, activeSheetId]
  );

  const hasExactDuplicate = useMemo(() => hasExactUncheckedDuplicate(matches), [matches]);

  // 入力中に「新しいシート ID」が実際に増えた場合のみ未読込シートを追加取得する（同一一覧の再取得を防止）
  useEffect(() => {
    let hasNewSheet = false;
    for (const sheet of sheets) {
      if (!knownSheetIdsRef.current.has(sheet.id)) {
        hasNewSheet = true;
        break;
      }
    }
    knownSheetIdsRef.current = new Set(sheets.map((s) => s.id));

    if (hasQuery && hasNewSheet) {
      onSearchActivate();
    }
  }, [sheets, hasQuery, onSearchActivate]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (trimmed) {
      onAddItem(trimmed, pendingImage?.imageId);
      setText('');
      onClearPendingImage();
    }
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextValue = e.target.value;
    setText(nextValue);
    if (nextValue.trim()) {
      onSearchActivate();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape' && text) {
      e.preventDefault();
      setText('');
    }
  };

  const handleJumpToSheet = (sheetId: string) => {
    onSelectSheet(sheetId);
    setText('');
  };

  return (
    <form onSubmit={handleSubmit} className="relative space-y-2.5">
      <div
        className={`flex items-center shadow-sm rounded-xl overflow-hidden ring-1 transition-all duration-200 bg-white ${
          hasExactDuplicate
            ? 'ring-amber-400 focus-within:ring-2 focus-within:ring-amber-500'
            : 'ring-slate-200 focus-within:ring-2 focus-within:ring-indigo-500'
        }`}
      >
        <span className="pl-3.5 pr-1 text-slate-400 flex-shrink-0" aria-hidden="true">
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M21 21l-4.35-4.35M17 11a6 6 0 11-12 0 6 6 0 0112 0z"
            />
          </svg>
        </span>

        <input
          type="text"
          value={text}
          onFocus={onSearchActivate}
          onChange={handleInputChange}
          onKeyDown={handleKeyDown}
          placeholder="検索・買うものを追加..."
          aria-label="検索または買うものを追加"
          className="flex-grow min-w-0 px-2 py-3 text-slate-700 placeholder-slate-400 bg-white border-none outline-none focus:ring-0"
        />

        {text && (
          <button
            type="button"
            onClick={() => setText('')}
            aria-label="入力をクリア"
            className="px-2.5 py-2 text-slate-400 hover:text-slate-600 transition-colors cursor-pointer flex-shrink-0"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        )}

        <button
          type="button"
          onClick={() => onOpenImagePicker(text)}
          aria-label={pendingImage ? '添付画像を変更' : '画像を添付'}
          title={pendingImage ? '添付画像を変更' : '画像を添付'}
          className={`px-2.5 py-2 transition-colors cursor-pointer flex-shrink-0 ${
            pendingImage
              ? 'text-indigo-600 hover:text-indigo-700'
              : 'text-slate-400 hover:text-indigo-600'
          }`}
        >
          <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z"
            />
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M15 13a3 3 0 11-6 0 3 3 0 016 0z"
            />
          </svg>
        </button>

        <button
          type="submit"
          disabled={!text.trim()}
          className={`font-medium px-5 py-3 text-white transition-colors duration-200 disabled:opacity-50 disabled:cursor-not-allowed flex-shrink-0 cursor-pointer ${
            hasExactDuplicate
              ? 'bg-amber-600 hover:bg-amber-700'
              : 'bg-indigo-600 hover:bg-indigo-700'
          }`}
        >
          追加
        </button>
      </div>

      {/* 追加予定の添付画像プレビューチップ */}
      {pendingImage && (
        <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-indigo-50/80 border border-indigo-200">
          <div className="flex items-center gap-2.5 min-w-0">
            <img
              src={pendingImage.url}
              alt={pendingImage.label}
              className="w-10 h-10 rounded-lg object-cover border border-indigo-200 flex-shrink-0 bg-white"
            />
            <div className="min-w-0">
              <p className="text-xs font-semibold text-indigo-900 truncate">
                添付予定: {pendingImage.label}
              </p>
              <button
                type="button"
                onClick={() => onOpenImagePicker(text)}
                className="text-[11px] text-indigo-600 hover:text-indigo-700 cursor-pointer"
              >
                画像を変更
              </button>
            </div>
          </div>
          <button
            type="button"
            onClick={onClearPendingImage}
            aria-label="添付予定の画像を解除"
            className="px-2 py-1 text-xs text-slate-500 hover:text-red-600 cursor-pointer flex-shrink-0"
          >
            外す
          </button>
        </div>
      )}

      {/* 入力中のリアルタイム全シート横断検索・重複チェック結果 */}
      {hasQuery && (
        <section
          aria-label="検索・重複チェック結果"
          className={`rounded-xl border p-3 space-y-2.5 text-sm ${
            hasExactDuplicate
              ? 'bg-amber-50/90 border-amber-300'
              : searchCoverageStatus === 'error' && matches.length === 0
                ? 'bg-amber-50/70 border-amber-200'
                : matches.length > 0 || searchCoverageStatus !== 'complete'
                  ? 'bg-slate-50 border-slate-200'
                  : 'bg-emerald-50/70 border-emerald-200'
          }`}
        >
          <div
            role="status"
            aria-live="polite"
            className="flex items-center justify-between gap-2 text-xs font-semibold"
          >
            {hasExactDuplicate ? (
              <span className="text-amber-800">
                同じ商品がすでに未購入リストにあります（{matches.length}件一致）
              </span>
            ) : matches.length > 0 ? (
              <span className="text-slate-700">
                登録済みの似た商品（{matches.length}件）
              </span>
            ) : searchCoverageStatus === 'error' ? (
              <span className="text-amber-800">
                一部シートの確認に失敗しました（未確認のシートがあります）
              </span>
            ) : searchCoverageStatus === 'loading' ? (
              <span className="text-slate-600">全シートを含めて確認中...</span>
            ) : (
              <span className="text-emerald-700">
                重複する登録はありません。このまま追加できます
              </span>
            )}

            <div className="flex items-center gap-1.5 flex-shrink-0">
              {matches.length > 0 && searchCoverageStatus === 'loading' && (
                <span className="text-[11px] font-normal text-slate-500">
                  他シート確認中...
                </span>
              )}
              {searchCoverageStatus === 'error' && (
                <button
                  type="button"
                  onClick={onRetrySearchLoad}
                  className="px-2 py-0.5 text-[11px] font-semibold text-amber-800 bg-amber-100 hover:bg-amber-200 rounded-md transition-colors cursor-pointer"
                >
                  再試行
                </button>
              )}
            </div>
          </div>

          {matches.length > 0 && (
            <ul className="space-y-1.5 max-h-60 overflow-y-auto pr-0.5">
              {matches.map((match) => {
                const isExactUnchecked = match.isExactMatch && !match.item.done;
                return (
                  <li
                    key={`${match.sheetId}:${match.item.itemId}`}
                    className={`flex items-center justify-between gap-2 px-3 py-2 rounded-lg border bg-white ${
                      isExactUnchecked ? 'border-amber-300' : 'border-slate-200/80'
                    }`}
                  >
                    <div className="min-w-0 flex-grow space-y-1">
                      <p
                        className={`text-sm truncate ${
                          match.item.done
                            ? 'text-slate-400 line-through'
                            : 'text-slate-800 font-medium'
                        }`}
                      >
                        {match.item.text}
                      </p>
                      <div className="flex items-center flex-wrap gap-1.5">
                        <span
                          className={`inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-medium ${
                            match.isCurrentSheet
                              ? 'bg-indigo-100 text-indigo-700'
                              : 'bg-slate-100 text-slate-600'
                          }`}
                        >
                          {match.sheetName}
                        </span>
                        <span
                          className={`inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-medium ${
                            match.item.done
                              ? 'bg-slate-100 text-slate-500'
                              : isExactUnchecked
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-emerald-100 text-emerald-700'
                          }`}
                        >
                          {match.item.done ? '購入済み' : '未購入'}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 flex-shrink-0">
                      {match.item.done && (
                        <button
                          type="button"
                          onClick={() => onRestoreItem(match.sheetId, match.item.itemId)}
                          aria-label={`${match.sheetName}の${match.item.text}をリストに戻す`}
                          className="px-2.5 py-1 text-xs font-semibold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 rounded-lg transition-colors cursor-pointer"
                        >
                          リストに戻す
                        </button>
                      )}
                      {!match.isCurrentSheet && (
                        <button
                          type="button"
                          onClick={() => handleJumpToSheet(match.sheetId)}
                          aria-label={`${match.sheetName}シートへ移動`}
                          className="px-2.5 py-1 text-xs font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer"
                        >
                          開く
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
    </form>
  );
};

export default AddItemForm;
