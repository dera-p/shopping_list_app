import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  FEEDBACK_CATEGORIES,
  FeedbackCategory,
  FeedbackSubmitPayload,
  FeedbackSubmitResult,
  MAX_FEEDBACK_DESCRIPTION_LENGTH,
  MAX_FEEDBACK_TITLE_LENGTH,
  validateFeedbackForm,
} from './utils/feedback';

interface FeedbackModalProps {
  isOpen: boolean;
  isLineLoggedIn: boolean;
  onSubmit: (payload: FeedbackSubmitPayload) => Promise<FeedbackSubmitResult>;
  onClose: () => void;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.getAttribute('aria-hidden') !== 'true'
  );
}

const FeedbackModal: React.FC<FeedbackModalProps> = ({
  isOpen,
  isLineLoggedIn,
  onSubmit,
  onClose,
}) => {
  const [category, setCategory] = useState<FeedbackCategory>('feature');
  const [title, setTitle] = useState<string>('');
  const [description, setDescription] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [submittedResult, setSubmittedResult] = useState<FeedbackSubmitResult | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  // モーダル開閉時の状態リセット・フォーカス移動・閉鎖時のフォーカス復元
  useEffect(() => {
    if (!isOpen) return;
    setErrorMessage('');
    setSubmittedResult(null);

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const focusTimer = window.requestAnimationFrame(() => {
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusables = getFocusableElements(dialog);
      (focusables[0] ?? dialog).focus();
    });

    return () => {
      window.cancelAnimationFrame(focusTimer);
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, [isOpen]);

  // 送信完了画面へ切り替わった際にフォーカスが失われないようダイアログ内へ移動
  useEffect(() => {
    if (!isOpen || !submittedResult) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusables = getFocusableElements(dialog);
    (focusables[focusables.length - 1] ?? dialog).focus();
  }, [isOpen, submittedResult]);

  // Esc キー閉鎖と Tab キーのダイアログ内フォーカストラップ
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSubmitting) {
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
  }, [isOpen, isSubmitting, onClose]);

  if (!isOpen) return null;

  const currentCategoryOption =
    FEEDBACK_CATEGORIES.find((opt) => opt.value === category) ?? FEEDBACK_CATEGORIES[0];

  const handleClose = () => {
    if (isSubmitting) return;
    if (submittedResult) {
      setCategory('feature');
      setTitle('');
      setDescription('');
      setSubmittedResult(null);
    }
    setErrorMessage('');
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;

    const validated = validateFeedbackForm({ category, title, description });
    if (!validated.ok) {
      setErrorMessage(validated.error);
      return;
    }

    setErrorMessage('');
    setIsSubmitting(true);
    try {
      const result = await onSubmit(validated.payload);
      setSubmittedResult(result);
      setCategory('feature');
      setTitle('');
      setDescription('');
    } catch (err) {
      setErrorMessage(
        err instanceof Error && err.message
          ? err.message
          : '送信に失敗しました。時間をおいて再度お試しください。'
      );
    } finally {
      setIsSubmitting(false);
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
        aria-labelledby="feedback-modal-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md bg-white rounded-2xl shadow-2xl border border-slate-100 p-6 space-y-4 max-h-[90vh] overflow-y-auto focus:outline-none"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 id="feedback-modal-title" className="text-lg font-bold text-slate-900">
            改善提案を送る
          </h2>
          <button
            type="button"
            onClick={handleClose}
            disabled={isSubmitting}
            aria-label="閉じる"
            className="w-8 h-8 flex items-center justify-center rounded-full text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors disabled:opacity-50 cursor-pointer"
          >
            ✕
          </button>
        </div>

        {submittedResult ? (
          <div className="space-y-4 py-2">
            <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-4 text-emerald-900 space-y-1">
              <p className="font-semibold text-sm">{submittedResult.message}</p>
              {submittedResult.issueNumber !== null && (
                <p className="text-xs text-emerald-700">
                  受付番号: #{submittedResult.issueNumber}
                </p>
              )}
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={handleClose}
                className="px-5 py-2 text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl transition-colors cursor-pointer"
              >
                閉じる
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            {!isLineLoggedIn && (
              <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
                LINE アプリ内からログインした登録済み家族アカウントで送信できます。
              </div>
            )}

            <div className="space-y-1.5">
              <span className="block text-xs font-semibold text-slate-600">カテゴリ</span>
              <div className="grid grid-cols-3 gap-2">
                {FEEDBACK_CATEGORIES.map((opt) => {
                  const selected = category === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setCategory(opt.value)}
                      disabled={isSubmitting}
                      className={`py-2 px-2 text-xs font-semibold rounded-xl border transition-colors cursor-pointer ${
                        selected
                          ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                          : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="feedback-title-input"
                  className="text-xs font-semibold text-slate-600"
                >
                  タイトル（任意）
                </label>
                <span className="text-[11px] text-slate-400">
                  {title.trim().length} / {MAX_FEEDBACK_TITLE_LENGTH}
                </span>
              </div>
              <input
                id="feedback-title-input"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                maxLength={MAX_FEEDBACK_TITLE_LENGTH}
                disabled={isSubmitting}
                placeholder="未入力の場合は内容の先頭から自動設定されます"
                className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-200"
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="feedback-description-input"
                  className="text-xs font-semibold text-slate-600"
                >
                  内容（必須）
                </label>
                <span className="text-[11px] text-slate-400">
                  {description.trim().length} / {MAX_FEEDBACK_DESCRIPTION_LENGTH}
                </span>
              </div>
              <textarea
                id="feedback-description-input"
                rows={4}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                maxLength={MAX_FEEDBACK_DESCRIPTION_LENGTH}
                disabled={isSubmitting}
                placeholder={currentCategoryOption.placeholder}
                className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-200 resize-y"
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

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={handleClose}
                disabled={isSubmitting}
                className="px-4 py-2 text-sm font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-xl transition-colors disabled:opacity-50 cursor-pointer"
              >
                キャンセル
              </button>
              <button
                type="submit"
                disabled={isSubmitting || !description.trim()}
                className="px-5 py-2 text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl transition-colors disabled:opacity-50 cursor-pointer"
              >
                {isSubmitting ? '送信中...' : '送信する'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
};

export default FeedbackModal;
