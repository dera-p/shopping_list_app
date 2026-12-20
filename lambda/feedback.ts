import { createHash } from 'node:crypto';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';

export type FeedbackCategory = 'feature' | 'usability' | 'bug';

export const FEEDBACK_RATE_LIMIT_LIST_ID = '__feedback_rate_limit__';
export const MAX_FEEDBACK_TITLE_LENGTH = 100;
export const MAX_FEEDBACK_DESCRIPTION_LENGTH = 1000;
export const RATE_LIMIT_COOLDOWN_MS = 60 * 1000;
export const RATE_LIMIT_DAILY_MAX = 10;

const DEFAULT_GITHUB_REPO = 'dera-p/shopping_list_app';
const DEFAULT_SSM_GITHUB_TOKEN_PARAM = '/kaimono-list/github-issue-token';
const DEFAULT_SSM_ALLOWED_USERS_PARAM = '/kaimono-list/allowed-feedback-user-ids';
const LINE_PROFILE_API_URL = 'https://api.line.me/v2/profile';
const SSM_CACHE_TTL_MS = 60 * 1000;
const LINE_API_TIMEOUT_MS = 5000;
const GITHUB_API_TIMEOUT_MS = 8000;
const LINE_USER_ID_PATTERN = /^U[0-9a-fA-F]{32}$/;

const CATEGORY_META: Record<FeedbackCategory, { labelJa: string; githubLabel: string }> = {
  feature: { labelJa: '機能追加', githubLabel: 'enhancement' },
  usability: { labelJa: '使いやすさ', githubLabel: 'enhancement' },
  bug: { labelJa: '不具合', githubLabel: 'bug' },
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Content-Type': 'application/json',
};

interface CachedParam {
  value: string;
  expiresAt: number;
}

const ssmCache = new Map<string, CachedParam>();
const defaultSsmClient = new SSMClient({});

export interface FeedbackDependencies {
  docClient: DynamoDBDocumentClient;
  tableName: string;
  ssmClient?: Pick<SSMClient, 'send'>;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  githubRepo?: string;
  githubTokenParamName?: string;
  allowedUsersParamName?: string;
}

export interface ValidatedFeedbackInput {
  category: FeedbackCategory;
  title: string;
  description: string;
}

export function resetFeedbackCacheForTest(): void {
  ssmCache.clear();
}

export interface ParsedAllowedUserIds {
  validIds: Set<string>;
  invalidIndices: number[];
}

/**
 * 許可ユーザー一覧文字列（"U111...,U222..." または "名前:U111...,名前2：U222..."）を解析し、
 * 有効な LINE ユーザー ID 集合と不正形式エントリのインデックス一覧を返す
 */
export function parseAllowedUserIdsDetailed(raw: string): ParsedAllowedUserIds {
  const validIds = new Set<string>();
  const invalidIndices: number[] = [];

  const tokens = raw.split(',');
  for (let i = 0; i < tokens.length; i += 1) {
    const trimmed = tokens[i].trim();
    if (!trimmed) continue;

    // 半角コロン ":" と全角コロン "：" の両方に対応（ラベル内にコロンがあっても末尾区切りを優先）
    const colonIdx = Math.max(trimmed.lastIndexOf(':'), trimmed.lastIndexOf('：'));
    const id = (colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed).trim();

    if (LINE_USER_ID_PATTERN.test(id)) {
      validIds.add(id);
    } else {
      invalidIndices.push(i);
    }
  }

  return { validIds, invalidIndices };
}

/**
 * 許可ユーザー一覧文字列（"U111...,U222..." または "名前:U111...,名前2：U222..."）から
 * 有効な LINE ユーザー ID 集合を抽出する
 */
export function parseAllowedUserIds(raw: string): Set<string> {
  return parseAllowedUserIdsDetailed(raw).validIds;
}

/**
 * 改行・制御文字を安全に整形する（単一行テキスト用）
 */
function sanitizeSingleLine(value: string): string {
  return value.replace(/[\r\n\t\x00-\x1F\x7F]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * 制御文字を除去する（複数行本文用・改行とタブは保持）
 */
function sanitizeMultiline(value: string): string {
  return value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim();
}

/**
 * タイトル未入力時に本文先頭から短いタイトルを自動生成する
 */
export function buildAutoTitle(description: string): string {
  const firstLine = description
    .split(/\r?\n/)
    .map((line) => sanitizeSingleLine(line))
    .find((line) => line.length > 0);
  const base = firstLine || '改善提案';
  if (base.length <= 40) return base;
  return `${base.slice(0, 40)}...`;
}

/**
 * リクエストボディを検証・正規化する
 */
export function validateFeedbackPayload(
  rawBody: string | null | undefined
): { ok: true; data: ValidatedFeedbackInput } | { ok: false; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody || '');
  } catch {
    return { ok: false, message: 'リクエストの形式が正しくありません。' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: 'リクエストの形式が正しくありません。' };
  }

  const record = parsed as Record<string, unknown>;
  const rawCategory = record.category === undefined ? 'feature' : record.category;
  if (
    typeof rawCategory !== 'string' ||
    !Object.prototype.hasOwnProperty.call(CATEGORY_META, rawCategory)
  ) {
    return { ok: false, message: 'カテゴリの指定が正しくありません。' };
  }
  const category = rawCategory as FeedbackCategory;

  if (typeof record.description !== 'string') {
    return { ok: false, message: '内容を入力してください。' };
  }
  const description = sanitizeMultiline(record.description);
  if (!description) {
    return { ok: false, message: '内容を入力してください。' };
  }
  if (description.length > MAX_FEEDBACK_DESCRIPTION_LENGTH) {
    return {
      ok: false,
      message: `内容は${MAX_FEEDBACK_DESCRIPTION_LENGTH}文字以内で入力してください。`,
    };
  }

  if (record.title !== undefined && typeof record.title !== 'string') {
    return { ok: false, message: 'タイトルの形式が正しくありません。' };
  }
  const rawTitle = typeof record.title === 'string' ? sanitizeSingleLine(record.title) : '';
  if (rawTitle.length > MAX_FEEDBACK_TITLE_LENGTH) {
    return {
      ok: false,
      message: `タイトルは${MAX_FEEDBACK_TITLE_LENGTH}文字以内で入力してください。`,
    };
  }
  const title = rawTitle || buildAutoTitle(description);

  return { ok: true, data: { category, title, description } };
}

/**
 * JST（UTC+9）の日付キー（YYYY-MM-DD）と表示用タイムスタンプを生成する
 */
export function formatJstDate(nowMs: number): { dayKey: string; display: string } {
  const jst = new Date(nowMs + 9 * 60 * 60 * 1000);
  const y = jst.getUTCFullYear();
  const m = String(jst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(jst.getUTCDate()).padStart(2, '0');
  const hh = String(jst.getUTCHours()).padStart(2, '0');
  const mm = String(jst.getUTCMinutes()).padStart(2, '0');
  return {
    dayKey: `${y}-${m}-${d}`,
    display: `${y}-${m}-${d} ${hh}:${mm} JST`,
  };
}

/**
 * 生の LINE ユーザー ID を DynamoDB に保存しないよう SHA-256 ハッシュ化する
 */
export function hashUserIdForRateLimit(lineUserId: string): string {
  return createHash('sha256').update(lineUserId).digest('hex');
}

async function getSsmParameterValue(
  ssmClient: Pick<SSMClient, 'send'>,
  paramName: string,
  nowMs: number
): Promise<string | null> {
  const cached = ssmCache.get(paramName);
  if (cached && cached.expiresAt > nowMs) {
    return cached.value;
  }

  try {
    const res = await ssmClient.send(
      new GetParameterCommand({
        Name: paramName,
        WithDecryption: true,
      })
    );
    const value = res.Parameter?.Value?.trim() || '';
    if (!value) {
      return null;
    }
    ssmCache.set(paramName, { value, expiresAt: nowMs + SSM_CACHE_TTL_MS });
    return value;
  } catch (err: any) {
    if (err?.name === 'ParameterNotFound') {
      return null;
    }
    throw err;
  }
}

/**
 * DynamoDB の条件付き更新で連投制限（60秒）と日次上限（10件/日）を原子的にチェック・記録する
 */
async function consumeRateLimit(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  userKey: string,
  nowMs: number,
  dayKey: string
): Promise<boolean> {
  const cooldownCutoff = nowMs - RATE_LIMIT_COOLDOWN_MS;

  // 1. 同日の2回目以降: クールダウン経過かつ日次上限未満ならカウント加算
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: tableName,
        Key: {
          listId: FEEDBACK_RATE_LIMIT_LIST_ID,
          itemId: userKey,
        },
        UpdateExpression: 'SET lastSubmittedAt = :now, dailyCount = dailyCount + :one',
        ConditionExpression:
          'dayKey = :today AND dailyCount < :maxDaily AND lastSubmittedAt <= :cutoff',
        ExpressionAttributeValues: {
          ':now': nowMs,
          ':one': 1,
          ':today': dayKey,
          ':maxDaily': RATE_LIMIT_DAILY_MAX,
          ':cutoff': cooldownCutoff,
        },
      })
    );
    return true;
  } catch (err: any) {
    if (err?.name !== 'ConditionalCheckFailedException') {
      throw err;
    }
  }

  // 2. 初回または日付が変わった場合: クールダウン経過（または未記録）ならカウントを 1 にリセット
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: tableName,
        Key: {
          listId: FEEDBACK_RATE_LIMIT_LIST_ID,
          itemId: userKey,
        },
        UpdateExpression: 'SET lastSubmittedAt = :now, dayKey = :today, dailyCount = :one',
        ConditionExpression:
          'attribute_not_exists(listId) OR (dayKey <> :today AND (attribute_not_exists(lastSubmittedAt) OR lastSubmittedAt <= :cutoff))',
        ExpressionAttributeValues: {
          ':now': nowMs,
          ':today': dayKey,
          ':one': 1,
          ':cutoff': cooldownCutoff,
        },
      })
    );
    return true;
  } catch (err: any) {
    if (err?.name === 'ConditionalCheckFailedException') {
      return false;
    }
    throw err;
  }
}

/**
 * GitHub API 失敗時に日次カウントのみベストエフォートで戻す（連投クールダウンは維持）
 */
async function rollbackDailyCountBestEffort(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  userKey: string,
  dayKey: string
): Promise<void> {
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: tableName,
        Key: {
          listId: FEEDBACK_RATE_LIMIT_LIST_ID,
          itemId: userKey,
        },
        UpdateExpression: 'SET dailyCount = dailyCount - :one',
        ConditionExpression: 'dayKey = :today AND dailyCount > :zero',
        ExpressionAttributeValues: {
          ':one': 1,
          ':today': dayKey,
          ':zero': 0,
        },
      })
    );
  } catch {
    // ベストエフォートのため失敗しても握りつぶす
  }
}

/**
 * GitHub Issue 本文・タイトル・ラベルを生成する（LINE ユーザー ID 等の個人情報は含めない）
 */
export function buildGitHubIssuePayload(
  input: ValidatedFeedbackInput,
  jstDisplay: string
): { title: string; body: string; labels: string[] } {
  const meta = CATEGORY_META[input.category];
  return {
    title: `[アプリ要望][${meta.labelJa}] ${input.title}`,
    body: [
      '## アプリ内改善提案フォームからの投稿',
      '',
      `- **カテゴリ**: ${meta.labelJa}`,
      `- **投稿日時**: ${jstDisplay}`,
      '',
      '## 内容',
      input.description,
    ].join('\n'),
    labels: ['from-app', meta.githubLabel],
  };
}

/**
 * Authorization ヘッダーから Bearer トークンを大文字小文字区別せず抽出する
 */
export function extractBearerToken(
  headers?: Record<string, string | undefined> | null
): string | null {
  if (!headers) return null;
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === 'authorization');
  const raw = entry?.[1]?.trim();
  if (!raw) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(raw);
  return match ? match[1] : null;
}

type LineVerifyResult =
  | { ok: true; userId: string }
  | { ok: false; statusCode: 401 | 502; message: string };

/**
 * LIFF アクセストークンを LINE 公式 Profile API でサーバー側検証し、改ざん不可能な userId を取得する
 */
async function verifyLineAccessToken(
  accessToken: string,
  fetchFn: typeof fetch
): Promise<LineVerifyResult> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), LINE_API_TIMEOUT_MS);
  try {
    const response = await fetchFn(LINE_PROFILE_API_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        statusCode: 401,
        message: 'LINE ログイン状態を確認できませんでした。LINE アプリから開き直してお試しください。',
      };
    }

    if (!response.ok) {
      console.error(`LINE Profile API failed with status ${response.status}`);
      return {
        ok: false,
        statusCode: 502,
        message: 'LINE 認証の確認に失敗しました。時間をおいて再度お試しください。',
      };
    }

    const data = (await response.json()) as { userId?: unknown };
    const userId = typeof data?.userId === 'string' ? data.userId.trim() : '';
    if (!userId) {
      return {
        ok: false,
        statusCode: 401,
        message: 'LINE ログイン状態を確認できませんでした。LINE アプリから開き直してお試しください。',
      };
    }

    return { ok: true, userId };
  } catch (err) {
    console.error('LINE Profile API request threw an error:', (err as Error)?.name || 'Unknown');
    return {
      ok: false,
      statusCode: 502,
      message: 'LINE 認証の確認に失敗しました。時間をおいて再度お試しください。',
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * POST /feedback のメインハンドラ
 */
export async function handleFeedbackRequest(
  event: APIGatewayProxyEvent,
  deps: FeedbackDependencies
): Promise<APIGatewayProxyResult> {
  const ssmClient = deps.ssmClient ?? defaultSsmClient;
  const fetchFn = deps.fetchFn ?? fetch;
  const nowMs = (deps.nowFn ?? Date.now)();
  const githubRepo = deps.githubRepo ?? process.env.GITHUB_REPO ?? DEFAULT_GITHUB_REPO;
  const githubTokenParamName =
    deps.githubTokenParamName ??
    process.env.SSM_GITHUB_TOKEN_PARAM ??
    DEFAULT_SSM_GITHUB_TOKEN_PARAM;
  const allowedUsersParamName =
    deps.allowedUsersParamName ??
    process.env.SSM_ALLOWED_USERS_PARAM ??
    DEFAULT_SSM_ALLOWED_USERS_PARAM;

  // 1. 入力値の事前検証（不正入力で SSM / 外部 API / DynamoDB を消費しない）
  const validated = validateFeedbackPayload(event.body);
  if (!validated.ok) {
    return {
      statusCode: 400,
      headers: CORS_HEADERS,
      body: JSON.stringify({ message: validated.message }),
    };
  }

  // 2. Bearer トークンの存在確認（未認証アクセスを最速で拒否）
  const accessToken = extractBearerToken(event.headers);
  if (!accessToken) {
    return {
      statusCode: 401,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        message: 'LINE ログイン状態を確認できませんでした。LINE アプリから開き直してお試しください。',
      }),
    };
  }

  // 3. SSM から許可ユーザー一覧と GitHub トークンを取得
  const [allowedUsersRaw, githubToken] = await Promise.all([
    getSsmParameterValue(ssmClient, allowedUsersParamName, nowMs),
    getSsmParameterValue(ssmClient, githubTokenParamName, nowMs),
  ]);

  if (!allowedUsersRaw || !githubToken) {
    console.error('Feedback SSM parameters are not configured.');
    return {
      statusCode: 503,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        message: '改善提案機能の設定が完了していません。管理者に連絡してください。',
      }),
    };
  }

  // 4. LIFF アクセストークンを LINE 公式 API でサーバー側検証し、検証済み userId を取得
  const verified = await verifyLineAccessToken(accessToken, fetchFn);
  if (!verified.ok) {
    return {
      statusCode: verified.statusCode,
      headers: CORS_HEADERS,
      body: JSON.stringify({ message: verified.message }),
    };
  }

  // 5. 家族限定認可（検証済み userId のみを許可リストと照合）
  const lineUserId = verified.userId;
  const { validIds: allowedUsers, invalidIndices } = parseAllowedUserIdsDetailed(allowedUsersRaw);
  if (invalidIndices.length > 0) {
    console.warn(
      `Invalid allowed-feedback-user-ids entries detected: count=${invalidIndices.length}, validCount=${allowedUsers.size}, indices=[${invalidIndices.join(',')}]`
    );
  }
  if (!allowedUsers.has(lineUserId)) {
    return {
      statusCode: 403,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        message: '登録済みの家族アカウント（LINE内ブラウザ）からのみ送信できます。',
      }),
    };
  }

  // 6. レート制限チェック（60秒クールダウン + 1日10件上限）
  const { dayKey, display: jstDisplay } = formatJstDate(nowMs);
  const userKey = hashUserIdForRateLimit(lineUserId);
  const allowedByRateLimit = await consumeRateLimit(
    deps.docClient,
    deps.tableName,
    userKey,
    nowMs,
    dayKey
  );
  if (!allowedByRateLimit) {
    return {
      statusCode: 429,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        message: '送信間隔が短すぎるか、本日の送信上限に達しました。少し時間をおいて再度お試しください。',
      }),
    };
  }

  // 5. GitHub Issue 作成
  const issuePayload = buildGitHubIssuePayload(validated.data, jstDisplay);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), GITHUB_API_TIMEOUT_MS);
  try {
    const response = await fetchFn(`https://api.github.com/repos/${githubRepo}/issues`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${githubToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'kaimono-list-app-feedback',
      },
      body: JSON.stringify(issuePayload),
      signal: controller.signal,
    });

    if (!response.ok) {
      console.error(`GitHub Issues API failed with status ${response.status}`);
      await rollbackDailyCountBestEffort(deps.docClient, deps.tableName, userKey, dayKey);
      return {
        statusCode: 502,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          message: '改善提案の登録に失敗しました。時間をおいて再度お試しください。',
        }),
      };
    }

    const created = (await response.json()) as { number?: number };
    return {
      statusCode: 201,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        issueNumber: created.number ?? null,
        message: '改善提案を送信しました！ありがとうございます。',
      }),
    };
  } catch (err) {
    console.error('GitHub Issues API request threw an error:', (err as Error)?.name || 'Unknown');
    await rollbackDailyCountBestEffort(deps.docClient, deps.tableName, userKey, dayKey);
    return {
      statusCode: 502,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        message: '改善提案の登録に失敗しました。時間をおいて再度お試しください。',
      }),
    };
  } finally {
    clearTimeout(timeoutId);
  }
}
