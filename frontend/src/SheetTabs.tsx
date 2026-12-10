import React, { useEffect, useRef, useState } from 'react';
import { Sheet } from './types';
import { MAX_SHEET_NAME_LENGTH, sanitizeSheetName } from './utils/sheets';

interface SheetTabsProps {
  sheets: Sheet[];
  activeSheetId: string;
  uncheckedCounts: Record<string, number>;
  onSelectSheet: (sheetId: string) => void;
  onAddSheet: (name: string) => Promise<void>;
  onRenameSheet: (sheetId: string, name: string) => Promise<void>;
  onDeleteSheet: (sheetId: string) => Promise<void>;
}

type EditorMode = 'none' | 'add' | 'rename' | 'confirm-delete';

const SheetTabs: React.FC<SheetTabsProps> = ({
  sheets,
  activeSheetId,
  uncheckedCounts,
  onSelectSheet,
  onAddSheet,
  onRenameSheet,
  onDeleteSheet,
}) => {
  const [editorMode, setEditorMode] = useState<EditorMode>('none');
  const [inputValue, setInputValue] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const activeTabRef = useRef<HTMLButtonElement | null>(null);

  const activeSheet = sheets.find((s) => s.id === activeSheetId) ?? sheets[0];

  // アクティブタブが変更されたらタブバー内で見える位置へ自動スクロール
  useEffect(() => {
    if (activeTabRef.current && typeof activeTabRef.current.scrollIntoView === 'function') {
      activeTabRef.current.scrollIntoView({
        behavior: 'smooth',
        inline: 'center',
        block: 'nearest',
      });
    }
  }, [activeSheetId]);

  // シートを切り替えたら編集中・削除確認中の UI を閉じる
  useEffect(() => {
    setEditorMode('none');
    setInputValue('');
  }, [activeSheetId]);

  const openAddForm = () => {
    setInputValue('');
    setEditorMode(editorMode === 'add' ? 'none' : 'add');
  };

  const openRenameForm = () => {
    if (!activeSheet) return;
    setInputValue(activeSheet.name);
    setEditorMode(editorMode === 'rename' ? 'none' : 'rename');
  };

  const openDeleteConfirm = () => {
    if (!activeSheet || activeSheet.isDefault) return;
    setEditorMode(editorMode === 'confirm-delete' ? 'none' : 'confirm-delete');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = sanitizeSheetName(inputValue);
    if (!cleaned || isSubmitting) return;

    setIsSubmitting(true);
    try {
      if (editorMode === 'add') {
        await onAddSheet(cleaned);
      } else if (editorMode === 'rename' && activeSheet) {
        await onRenameSheet(activeSheet.id, cleaned);
      }
      setEditorMode('none');
      setInputValue('');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!activeSheet || activeSheet.isDefault || isSubmitting) return;
    setIsSubmitting(true);
    try {
      await onDeleteSheet(activeSheet.id);
      setEditorMode('none');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="mb-6">
      {/* 横スクロール対応シートタブバー */}
      <div className="flex items-center gap-2">
        <div
          role="tablist"
          aria-label="店舗別買い物シート"
          className="flex items-center gap-1.5 overflow-x-auto pb-1 flex-grow no-scrollbar"
        >
          {sheets.map((sheet) => {
            const isActive = sheet.id === activeSheetId;
            const unchecked = uncheckedCounts[sheet.id];
            return (
              <button
                key={sheet.id}
                ref={isActive ? activeTabRef : null}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => onSelectSheet(sheet.id)}
                className={`flex-shrink-0 inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-sm font-semibold transition-all duration-200 cursor-pointer ${
                  isActive
                    ? 'bg-indigo-600 text-white shadow-sm'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                <span>{sheet.name}</span>
                {typeof unchecked === 'number' && unchecked > 0 && (
                  <span
                    className={`inline-flex items-center justify-center min-w-[1.25rem] h-5 px-1.5 rounded-full text-xs font-bold ${
                      isActive
                        ? 'bg-white/25 text-white'
                        : 'bg-indigo-100 text-indigo-700'
                    }`}
                  >
                    {unchecked}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* シート追加ボタン */}
        <button
          type="button"
          onClick={openAddForm}
          aria-label="シートを追加"
          title="新しい店舗シートを追加"
          className={`flex-shrink-0 w-9 h-9 rounded-full flex items-center justify-center border transition-colors duration-200 cursor-pointer ${
            editorMode === 'add'
              ? 'bg-indigo-100 border-indigo-300 text-indigo-700'
              : 'bg-white border-slate-200 text-slate-600 hover:bg-indigo-50 hover:text-indigo-600 hover:border-indigo-200'
          }`}
        >
          <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
          </svg>
        </button>
      </div>

      {/* アクティブシートの操作バー（名前変更・削除・スワイプ案内） */}
      {activeSheet && (
        <div className="flex items-center justify-between mt-2 px-1 text-xs text-slate-500">
          <div className="flex items-center gap-2">
            <span className="font-medium text-slate-600">{activeSheet.name}</span>
            {sheets.length > 1 && (
              <span className="text-slate-400">（左右スワイプで切替）</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={openRenameForm}
              className="hover:text-indigo-600 transition-colors cursor-pointer"
              aria-label="シート名を変更"
            >
              名前変更
            </button>
            {!activeSheet.isDefault && (
              <button
                type="button"
                onClick={openDeleteConfirm}
                className="hover:text-red-500 transition-colors cursor-pointer"
                aria-label="シートを削除"
              >
                削除
              </button>
            )}
          </div>
        </div>
      )}

      {/* シート追加 / 名前変更インラインフォーム */}
      {(editorMode === 'add' || editorMode === 'rename') && (
        <form
          onSubmit={handleSubmit}
          className="mt-3 p-3 bg-indigo-50/70 rounded-xl border border-indigo-100 flex items-center gap-2"
        >
          <input
            type="text"
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            maxLength={MAX_SHEET_NAME_LENGTH}
            placeholder={editorMode === 'add' ? '店舗名（例: スーパー、薬局）' : '新しいシート名'}
            autoFocus
            className="flex-grow min-w-0 px-3 py-2 text-sm bg-white rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
          <button
            type="submit"
            disabled={!sanitizeSheetName(inputValue) || isSubmitting}
            className="flex-shrink-0 px-3 py-2 text-sm font-medium bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50 transition-colors cursor-pointer"
          >
            {editorMode === 'add' ? '作成' : '保存'}
          </button>
          <button
            type="button"
            onClick={() => setEditorMode('none')}
            className="flex-shrink-0 px-2.5 py-2 text-sm text-slate-500 hover:text-slate-700 cursor-pointer"
          >
            閉じる
          </button>
        </form>
      )}

      {/* シート削除確認バー */}
      {editorMode === 'confirm-delete' && activeSheet && !activeSheet.isDefault && (
        <div className="mt-3 p-3 bg-red-50 rounded-xl border border-red-200 flex items-center justify-between gap-2 text-sm">
          <span className="text-red-700 font-medium">
            「{activeSheet.name}」と中のアイテムを削除しますか？
          </span>
          <div className="flex items-center gap-1.5 flex-shrink-0">
            <button
              type="button"
              onClick={handleConfirmDelete}
              disabled={isSubmitting}
              className="px-3 py-1.5 bg-red-600 text-white rounded-lg text-xs font-semibold hover:bg-red-700 disabled:opacity-50 cursor-pointer"
            >
              削除する
            </button>
            <button
              type="button"
              onClick={() => setEditorMode('none')}
              className="px-2.5 py-1.5 text-slate-600 hover:text-slate-800 text-xs cursor-pointer"
            >
              キャンセル
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export default SheetTabs;
