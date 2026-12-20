import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import type { APIGatewayProxyEvent } from 'aws-lambda';

export const DEFAULT_SSM_ALLOWED_USERS_PARAM = '/kaimono-list/allowed-feedback-user-ids';
const LINE_PROFILE_API_URL = 'https://api.line.me/v2/profile';
const SSM_CACHE_TTL_MS = 60 * 1000;
const LINE_API_TIMEOUT_MS = 5000;
const LINE_USER_ID_PATTERN = /^U[0-9a-fA-F]{32}$/;

interface CachedParam {
  value: string;
  expiresAt: number;
}

const ssmCache = new Map<string, CachedParam>();
export const defaultSsmClient = new SSMClient({});

export function resetAuthCacheForTest(): void {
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
 * 許可ユーザー一覧文字列から有効な LINE ユーザー ID 集合を抽出する
 */
export function parseAllowedUserIds(raw: string): Set<string> {
  return parseAllowedUserIdsDetailed(raw).validIds;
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

/**
 * SSM Parameter Store（SecureString）を短時間キャッシュ付きで取得する
 */
export async function getSsmParameterValue(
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

export type LineVerifyResult =
  | { ok: true; userId: string }
  | { ok: false; statusCode: 401 | 502; message: string };

/**
 * LIFF アクセストークンを LINE 公式 Profile API でサーバー側検証し、改ざん不可能な userId を取得する
 */
export async function verifyLineAccessToken(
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

export type FamilyAuthResult =
  | { ok: true; userId: string }
  | { ok: false; statusCode: 401 | 403 | 502 | 503; message: string };

export interface FamilyAuthOptions {
  ssmClient?: Pick<SSMClient, 'send'>;
  fetchFn?: typeof fetch;
  nowMs?: number;
  allowedUsersParamName?: string;
}

/**
 * LIFF Bearer トークンのサーバー側検証と SSM 許可家族ユーザー一覧の照合を一括実行する
 */
export async function authenticateFamilyRequest(
  event: APIGatewayProxyEvent,
  options: FamilyAuthOptions = {}
): Promise<FamilyAuthResult> {
  const ssmClient = options.ssmClient ?? defaultSsmClient;
  const fetchFn = options.fetchFn ?? fetch;
  const nowMs = options.nowMs ?? Date.now();
  const allowedUsersParamName =
    options.allowedUsersParamName ??
    process.env.SSM_ALLOWED_USERS_PARAM ??
    DEFAULT_SSM_ALLOWED_USERS_PARAM;

  const accessToken = extractBearerToken(event.headers);
  if (!accessToken) {
    return {
      ok: false,
      statusCode: 401,
      message: 'LINE ログイン状態を確認できませんでした。LINE アプリから開き直してお試しください。',
    };
  }

  const allowedUsersRaw = await getSsmParameterValue(ssmClient, allowedUsersParamName, nowMs);
  if (!allowedUsersRaw) {
    console.error('Allowed family user IDs SSM parameter is not configured.');
    return {
      ok: false,
      statusCode: 503,
      message: '認証設定が完了していません。管理者に連絡してください。',
    };
  }

  const verified = await verifyLineAccessToken(accessToken, fetchFn);
  if (!verified.ok) {
    return verified;
  }

  const { validIds: allowedUsers, invalidIndices } = parseAllowedUserIdsDetailed(allowedUsersRaw);
  if (invalidIndices.length > 0) {
    console.warn(
      `Ignored ${invalidIndices.length} malformed entry/entries in ${allowedUsersParamName} (indices: ${invalidIndices.join(',')}).`
    );
  }

  if (!allowedUsers.has(verified.userId)) {
    return {
      ok: false,
      statusCode: 403,
      message: '登録済みの家族アカウント（LINE内ブラウザ）からのみ利用できます。',
    };
  }

  return { ok: true, userId: verified.userId };
}
