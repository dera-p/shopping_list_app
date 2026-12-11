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

const SheetTabs: React.FC<SheetTabsProps> = ({
  sheets,
  activeSheetId,
  uncheckedCounts,
  onSelectSheet,
  onAddSheet,
  onRenameSheet,
  onDeleteSheet,
}) => {
  const [isManageOpen, setIsManageOpen] = useState(false);
  const [newSheetName, setNewSheetName] = useState('');
  const [renamingSheetId, setRenamingSheetId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deletingSheetId, setDeletingSheetId] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const activeTabRef = useRef<HTMLButtonElement | null>(null);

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

  // 別端末でシートが削除された場合、存在しなくなった編集・削除対象状態を安全にリセット
  useEffect(() => {
    if (renamingSheetId && !sheets.some((s) => s.id === renamingSheetId)) {
      setRenamingSheetId(null);
      setRenameValue('');
    }
    if (deletingSheetId && !sheets.some((s) => s.id === deletingSheetId)) {
      setDeletingSheetId(null);
    }
  }, [sheets, renamingSheetId, deletingSheetId]);

  const closeManagePanel = () => {
    setIsManageOpen(false);
    setRenamingSheetId(null);
    setRenameValue('');
    setDeletingSheetId(null);
    setNewSheetName('');
  };

  const toggleManagePanel = () => {
    if (isManageOpen) {
      closeManagePanel();
    } else {
      setIsManageOpen(true);
    }
  };

  const handleSelectTab = (sheetId: string) => {
    onSelectSheet(sheetId);
    if (isManageOpen) {
      closeManagePanel();
    }
  };

  const handleAddSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const submittedValue = newSheetName;
    const cleaned = sanitizeSheetName(submittedValue);
    if (!cleaned || isSubmitting) return;

    setIsSubmitting(true);
    try {
      await onAddSheet(cleaned);
      // 通信中に次の店舗名を入力し始めていた場合は消さない
      setNewSheetName((prev) => (prev === submittedValue ? '' : prev));
    } finally {
      setIsSubmitting(false);
    }
  };

  const startRename = (sheet: Sheet) => {
    setDeletingSheetId(null);
    setRenamingSheetId(sheet.id);
    setRenameValue(sheet.name);
  };

  const handleRenameSubmit = async (e: React.FormEvent, sheetId: string) => {
    e.preventDefault();
    const cleaned = sanitizeSheetName(renameValue);
    if (!cleaned || isSubmitting) return;

    setIsSubmitting(true);
    try {
      await onRenameSheet(sheetId, cleaned);
      setRenamingSheetId(null);
      setRenameValue('');
    } finally {
      setIsSubmitting(false);
    }
  };

  const startDelete = (sheet: Sheet) => {
    if (sheet.isDefault) return;
    setRenamingSheetId(null);
    setRenameValue('');
    setDeletingSheetId(deletingSheetId === sheet.id ? null : sheet.id);
  };

  const handleConfirmDelete = async (sheetId: string) => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    try {
      await onDeleteSheet(sheetId);
      setDeletingSheetId(null);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="mb-6">
      {/* 横スクロール対応シートタブバー + シート管理ボタン */}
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
                onClick={() => handleSelectTab(sheet.id)}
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

        {/* シート管理パネル開閉ボタン */}
        <button
          type="button"
          onClick={toggleManagePanel}
          aria-expanded={isManageOpen}
          aria-label="シート管理"
          title="シートの追加・名前変更・削除"
          className={`flex-shrink-0 inline-flex items-center gap-1 px-3 py-2 rounded-full text-xs font-semibold border transition-colors duration-200 cursor-pointer ${
            isManageOpen
              ? 'bg-indigo-100 border-indigo-300 text-indigo-700'
              : 'bg-white border-slate-200 text-slate-600 hover:bg-indigo-50 hover:text-indigo-600 hover:border-indigo-200'
          }`}
        >
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
            />
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
            />
          </svg>
          <span>シート管理</span>
        </button>
      </div>

      {/* 複数シート時のみスワイプ切替ヒントを控えめに表示 */}
      {!isManageOpen && sheets.length > 1 && (
        <p className="mt-1.5 px-1 text-xs text-slate-400">
          左右スワイプでシートを切り替えられます
        </p>
      )}

      {/* シート管理パネル（全シートの名前変更・削除・新規追加） */}
      {isManageOpen && (
        <section
          aria-label="シート管理パネル"
          className="mt-3 p-4 bg-slate-50 rounded-2xl border border-slate-200 space-y-4"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-slate-700">シート管理</h2>
            <button
              type="button"
              onClick={closeManagePanel}
              className="text-xs text-slate-500 hover:text-slate-700 cursor-pointer"
            >
              閉じる
            </button>
          </div>

          {/* 登録済みシート一覧 */}
          <ul className="space-y-2">
            {sheets.map((sheet) => {
              const isRenaming = renamingSheetId === sheet.id;
              const isDeleting = deletingSheetId === sheet.id;
              const isActive = sheet.id === activeSheetId;

              return (
                <li
                  key={sheet.id}
                  className="p-2.5 bg-white rounded-xl border border-slate-200 space-y-2"
                >
                  {isRenaming ? (
                    <form
                      onSubmit={(e) => handleRenameSubmit(e, sheet.id)}
                      className="flex items-center gap-2"
                    >
                      <input
                        type="text"
                        value={renameValue}
                        onChange={(e) => setRenameValue(e.target.value)}
                        maxLength={MAX_SHEET_NAME_LENGTH}
                        placeholder="新しいシート名"
                        autoFocus
                        className="flex-grow min-w-0 px-2.5 py-1.5 text-sm bg-slate-50 rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                      <button
                        type="submit"
                        disabled={!sanitizeSheetName(renameValue) || isSubmitting}
                        className="flex-shrink-0 px-3 py-1.5 text-xs font-semibold bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50 cursor-pointer"
                      >
                        保存
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setRenamingSheetId(null);
                          setRenameValue('');
                        }}
                        disabled={isSubmitting}
                        className="flex-shrink-0 px-2 py-1.5 text-xs text-slate-500 hover:text-slate-700 cursor-pointer"
                      >
                        戻る
                      </button>
                    </form>
                  ) : (
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-sm font-medium text-slate-700 truncate">
                          {sheet.name}
                        </span>
                        {sheet.isDefault && (
                          <span className="flex-shrink-0 px-1.5 py-0.5 text-[10px] font-medium bg-slate-100 text-slate-500 rounded">
                            標準
                          </span>
                        )}
                        {isActive && (
                          <span className="flex-shrink-0 px-1.5 py-0.5 text-[10px] font-semibold bg-indigo-100 text-indigo-700 rounded">
                            表示中
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 flex-shrink-0">
                        <button
                          type="button"
                          onClick={() => startRename(sheet)}
                          disabled={isSubmitting}
                          className="px-2.5 py-1 text-xs font-medium text-indigo-600 bg-indigo-50 hover:bg-indigo-100 rounded-lg transition-colors disabled:opacity-50 cursor-pointer"
                          aria-label={`${sheet.name}の名前を変更`}
                        >
                          名前変更
                        </button>
                        {!sheet.isDefault && (
                          <button
                            type="button"
                            onClick={() => startDelete(sheet)}
                            disabled={isSubmitting}
                            className="px-2.5 py-1 text-xs font-medium text-red-600 bg-red-50 hover:bg-red-100 rounded-lg transition-colors disabled:opacity-50 cursor-pointer"
                            aria-label={`${sheet.name}を削除`}
                          >
                            削除
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* 行内削除確認 */}
                  {isDeleting && !sheet.isDefault && (
                    <div className="p-2.5 bg-red-50 rounded-lg border border-red-200 flex items-center justify-between gap-2 text-xs">
                      <span className="text-red-700 font-medium">
                        中のアイテムも一緒に削除しますか？
                      </span>
                      <div className="flex items-center gap-1.5 flex-shrink-0">
                        <button
                          type="button"
                          onClick={() => handleConfirmDelete(sheet.id)}
                          disabled={isSubmitting}
                          className="px-2.5 py-1 bg-red-600 text-white rounded-md font-semibold hover:bg-red-700 disabled:opacity-50 cursor-pointer"
                        >
                          削除する
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeletingSheetId(null)}
                          disabled={isSubmitting}
                          className="px-2 py-1 text-slate-600 hover:text-slate-800 cursor-pointer"
                        >
                          キャンセル
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>

          {/* 新しいシートの追加フォーム */}
          <form onSubmit={handleAddSubmit} className="pt-2 border-t border-slate-200">
            <label htmlFor="new-sheet-name" className="block text-xs font-semibold text-slate-600 mb-1.5">
              新しい店舗シートを追加
            </label>
            <div className="flex items-center gap-2">
              <input
                id="new-sheet-name"
                type="text"
                value={newSheetName}
                onChange={(e) => setNewSheetName(e.target.value)}
                maxLength={MAX_SHEET_NAME_LENGTH}
                placeholder="店舗名（例: スーパー、薬局、100均）"
                className="flex-grow min-w-0 px-3 py-2 text-sm bg-white rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
              <button
                type="submit"
                disabled={!sanitizeSheetName(newSheetName) || isSubmitting}
                className="flex-shrink-0 px-4 py-2 text-sm font-medium bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50 transition-colors cursor-pointer"
              >
                追加
              </button>
            </div>
          </form>
        </section>
      )}
    </div>
  );
};

export default SheetTabs;
