export type FeedbackCategory = 'feature' | 'usability' | 'bug';

export const MAX_FEEDBACK_TITLE_LENGTH = 100;
export const MAX_FEEDBACK_DESCRIPTION_LENGTH = 1000;

export interface FeedbackCategoryOption {
  value: FeedbackCategory;
  label: string;
  placeholder: string;
}

export const FEEDBACK_CATEGORIES: readonly FeedbackCategoryOption[] = [
  {
    value: 'feature',
    label: '機能追加',
    placeholder: 'ほしい機能やアイデアを自由に書いてください（例：よく買うものをワンタップで追加したい）',
  },
  {
    value: 'usability',
    label: '使いやすさ',
    placeholder: '操作しづらい点や見た目の改善案を教えてください（例：文字をもう少し大きくしてほしい）',
  },
  {
    value: 'bug',
    label: '不具合',
    placeholder: '困っている現象や発生したタイミングを教えてください（例：シートを切り替えたときに…）',
  },
];

export interface FeedbackFormInput {
  category: FeedbackCategory;
  title: string;
  description: string;
}

export interface FeedbackSubmitPayload {
  category: FeedbackCategory;
  title?: string;
  description: string;
}

export interface FeedbackSubmitResult {
  issueNumber: number | null;
  message: string;
}

/**
 * 改善提案フォームの入力値を検証し、API 送信用のペイロードへ整形する
 */
export function validateFeedbackForm(
  input: FeedbackFormInput
): { ok: true; payload: FeedbackSubmitPayload } | { ok: false; error: string } {
  const title = input.title.trim();
  const description = input.description.trim();

  if (!description) {
    return { ok: false, error: '内容を入力してください。' };
  }
  if (description.length > MAX_FEEDBACK_DESCRIPTION_LENGTH) {
    return {
      ok: false,
      error: `内容は${MAX_FEEDBACK_DESCRIPTION_LENGTH}文字以内で入力してください。`,
    };
  }
  if (title.length > MAX_FEEDBACK_TITLE_LENGTH) {
    return {
      ok: false,
      error: `タイトルは${MAX_FEEDBACK_TITLE_LENGTH}文字以内で入力してください。`,
    };
  }

  return {
    ok: true,
    payload: {
      category: input.category,
      ...(title ? { title } : {}),
      description,
    },
  };
}

/**
 * API エラー時の表示メッセージをユーザー向けに整形する
 */
export function resolveFeedbackErrorMessage(status: number, serverMessage?: string): string {
  if (serverMessage && serverMessage.trim()) {
    return serverMessage.trim();
  }
  if (status === 401) {
    return 'LINE ログイン状態を確認できませんでした。LINE アプリから開き直してお試しください。';
  }
  if (status === 403) {
    return '登録済みの家族アカウント（LINE内ブラウザ）からのみ送信できます。';
  }
  if (status === 429) {
    return '送信間隔が短すぎるか、本日の送信上限に達しました。少し時間をおいてお試しください。';
  }
  if (status === 503) {
    return '改善提案機能の設定が完了していません。管理者に連絡してください。';
  }
  return '送信に失敗しました。時間をおいて再度お試しください。';
}
