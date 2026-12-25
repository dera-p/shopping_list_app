import { createHash } from 'node:crypto';
import type { SSMClient } from '@aws-sdk/client-ssm';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { v4 as uuidv4 } from 'uuid';
import {
  DEFAULT_SSM_ALLOWED_USERS_PARAM,
  authenticateFamilyRequest,
  defaultSsmClient,
  extractBearerToken,
  getSsmParameterValue,
  parseAllowedUserIdsDetailed,
} from './auth.js';

export const NOTIFY_QUEUE_LIST_ID = '__notify_queue__';
export const NOTIFY_STATE_LIST_ID = '__notify_state__';
export const SHEETS_META_LIST_ID = '__sheets__';
export const DEFAULT_SHEET_ID = 'myFamilyList';
export const DEFAULT_SHEET_NAME = '買い物リスト';

export const DEFAULT_SSM_LINE_TOKEN_PARAM = '/kaimono-list/line-channel-access-token';
export const DEFAULT_APP_URL = 'https://d2ram4vmfrjog4.cloudfront.net';
export const LINE_PUSH_API_URL = 'https://api.line.me/v2/bot/message/push';

export const DEBOUNCE_WINDOW_MS = 2 * 60 * 1000;
export const MAX_BATCH_WAIT_MS = 10 * 60 * 1000;
export const QUEUE_TTL_SECONDS = 24 * 60 * 60;
export const MONTHLY_COUNTER_TTL_SECONDS = 45 * 24 * 60 * 60;
export const MONTHLY_QUOTA_SAFETY_LIMIT = 180;
export const FLUSH_LOCK_TTL_MS = 60 * 1000;
export const LINE_API_TIMEOUT_MS = 5000;
export const MAX_LINE_TEXT_LENGTH = 5000;

export type NotificationAction = 'added' | 'reactivated';

export interface NotificationQueueRecord {
  listId: string;
  itemId: string; // `${sheetId}#${targetItemId}`
  sheetId: string;
  targetItemId: string;
  action: NotificationAction;
  actorHash: string;
  queuedAt: number;
  firstQueuedAt?: number;
  notifiedHashes?: string[];
  expiresAt: number;
}

export interface VerifiedNotificationItem {
  queueKey: string;
  queuedAt: number;
  sheetId: string;
  sheetName: string;
  targetItemId: string;
  text: string;
  action: NotificationAction;
  actorHash: string;
  notifiedHashes: Set<string>;
}

export interface NotificationDependencies {
  docClient: DynamoDBDocumentClient;
  tableName: string;
  ssmClient?: Pick<SSMClient, 'send'>;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  lineTokenParamName?: string;
  allowedUsersParamName?: string;
  appUrl?: string;
  debounceWindowMs?: number;
  maxBatchWaitMs?: number;
  monthlyLimit?: number;
}

export interface ScheduledNotificationEvent {
  source?: string;
  'detail-type'?: string;
  action?: string;
}

export interface FlushResult {
  status:
    | 'empty'
    | 'debouncing'
    | 'locked'
    | 'unconfigured'
    | 'quota_reached'
    | 'sent'
    | 'no_active_items'
    | 'partial_failure';
  sentMessages: number;
  deliveredItems: number;
  droppedItems: number;
}

/**
 * EventBridge スケジュールイベントかどうかを判定する
 */
export function isScheduledNotificationEvent(event: unknown): event is ScheduledNotificationEvent {
  if (!event || typeof event !== 'object') return false;
  const e = event as Record<string, unknown>;
  if (typeof e.httpMethod === 'string' && typeof e.path === 'string') {
    return false;
  }
  return (
    e.source === 'kaimono-list.notifications' ||
    e.source === 'aws.events' ||
    e['detail-type'] === 'Scheduled Event'
  );
}

/**
 * 生の LINE ユーザー ID を DynamoDB に保存しないよう SHA-256 ハッシュ化する
 */
export function hashLineUserId(lineUserId: string): string {
  return createHash('sha256').update(lineUserId).digest('hex');
}

/**
 * JST（UTC+9）の年月キー（YYYY-MM）を生成する
 */
export function formatJstMonthKey(nowMs: number): string {
  const jst = new Date(nowMs + 9 * 60 * 60 * 1000);
  const y = jst.getUTCFullYear();
  const m = String(jst.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

/**
 * まとめ送信の準備が整っているか（デバウンス経過または最大待機時間到達）を判定する
 */
export function isBatchReadyToFlush(
  records: readonly Pick<NotificationQueueRecord, 'queuedAt' | 'firstQueuedAt'>[],
  nowMs: number,
  debounceWindowMs: number = DEBOUNCE_WINDOW_MS,
  maxBatchWaitMs: number = MAX_BATCH_WAIT_MS
): boolean {
  if (records.length === 0) return false;

  let latestQueuedAt = -Infinity;
  let oldestQueuedAt = Infinity;
  for (const r of records) {
    if (r.queuedAt > latestQueuedAt) latestQueuedAt = r.queuedAt;
    const first = typeof r.firstQueuedAt === 'number' ? r.firstQueuedAt : r.queuedAt;
    if (first < oldestQueuedAt) oldestQueuedAt = first;
  }

  if (nowMs - latestQueuedAt >= debounceWindowMs) {
    return true;
  }
  if (nowMs - oldestQueuedAt >= maxBatchWaitMs) {
    return true;
  }
  return false;
}

/**
 * シート別に整理された LINE まとめ通知メッセージを生成する
 */
export function buildBatchNotificationMessage(
  items: readonly Pick<VerifiedNotificationItem, 'sheetId' | 'sheetName' | 'text' | 'action'>[],
  appUrl: string = DEFAULT_APP_URL
): string {
  const bySheet = new Map<string, { sheetName: string; lines: string[] }>();

  for (const item of items) {
    const group = bySheet.get(item.sheetId) ?? { sheetName: item.sheetName, lines: [] };
    const actionLabel = item.action === 'reactivated' ? 'リストに戻す' : '追加';
    group.lines.push(`・${item.text}（${actionLabel}）`);
    bySheet.set(item.sheetId, group);
  }

  const sections: string[] = [];
  for (const { sheetName, lines } of bySheet.values()) {
    sections.push(`【${sheetName}】\n${lines.join('\n')}`);
  }

  const footer = `\n\n▼ アプリを開く\n${appUrl}`;
  const header = '🛒 買い物リストが更新されました\n\n';
  const body = sections.join('\n\n');
  const full = `${header}${body}${footer}`;

  if (full.length <= MAX_LINE_TEXT_LENGTH) {
    return full;
  }

  const available = Math.max(100, MAX_LINE_TEXT_LENGTH - header.length - footer.length - 10);
  return `${header}${body.slice(0, available)}…${footer}`;
}

/**
 * 家族認証を通過したアイテム追加・復活イベントのみ通知キューへベストエフォート登録する
 * （通知処理のエラーで買い物リスト本体の追加・更新を失敗させない）
 */
export async function enqueueItemNotificationBestEffort(
  event: APIGatewayProxyEvent,
  params: {
    docClient: DynamoDBDocumentClient;
    tableName: string;
    sheetId: string;
    targetItemId: string;
    action: NotificationAction;
    ssmClient?: Pick<SSMClient, 'send'>;
    fetchFn?: typeof fetch;
    nowFn?: () => number;
    allowedUsersParamName?: string;
  }
): Promise<boolean> {
  // 予約パーティション（シート定義等）は通知対象外
  if (params.sheetId.startsWith('__')) {
    return false;
  }

  // LIFF Bearer トークンがない通常ブラウザ操作等は即スキップ
  if (!extractBearerToken(event.headers)) {
    return false;
  }

  const nowMs = (params.nowFn ?? Date.now)();
  try {
    const auth = await authenticateFamilyRequest(event, {
      ssmClient: params.ssmClient,
      fetchFn: params.fetchFn,
      nowMs,
      allowedUsersParamName: params.allowedUsersParamName,
    });
    if (!auth.ok) {
      return false;
    }

    const queueKey = `${params.sheetId}#${params.targetItemId}`;
    const record: NotificationQueueRecord = {
      listId: NOTIFY_QUEUE_LIST_ID,
      itemId: queueKey,
      sheetId: params.sheetId,
      targetItemId: params.targetItemId,
      action: params.action,
      actorHash: hashLineUserId(auth.userId),
      queuedAt: nowMs,
      firstQueuedAt: nowMs,
      expiresAt: Math.floor(nowMs / 1000) + QUEUE_TTL_SECONDS,
    };

    await params.docClient.send(
      new PutCommand({
        TableName: params.tableName,
        Item: record,
      })
    );
    return true;
  } catch (err) {
    console.error(
      'Failed to enqueue LINE item notification (non-fatal):',
      (err as Error)?.name || 'Unknown'
    );
    return false;
  }
}

async function acquireFlushLock(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  nowMs: number,
  lockOwner: string
): Promise<boolean> {
  try {
    await docClient.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          listId: NOTIFY_STATE_LIST_ID,
          itemId: 'flush_lock',
          lockOwner,
          lockUntil: nowMs + FLUSH_LOCK_TTL_MS,
          expiresAt: Math.floor((nowMs + FLUSH_LOCK_TTL_MS) / 1000) + 60,
        },
        ConditionExpression: 'attribute_not_exists(listId) OR lockUntil <= :now',
        ExpressionAttributeValues: {
          ':now': nowMs,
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

async function releaseFlushLockBestEffort(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  lockOwner: string
): Promise<void> {
  try {
    await docClient.send(
      new DeleteCommand({
        TableName: tableName,
        Key: {
          listId: NOTIFY_STATE_LIST_ID,
          itemId: 'flush_lock',
        },
        ConditionExpression: 'lockOwner = :owner',
        ExpressionAttributeValues: {
          ':owner': lockOwner,
        },
      })
    );
  } catch {
    // 別フラッシュへ所有権が移っている場合や期限切れ時は安全に無視
  }
}

async function tryReserveMonthlyQuota(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  monthKey: string,
  nowMs: number,
  limit: number
): Promise<boolean> {
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: tableName,
        Key: {
          listId: NOTIFY_STATE_LIST_ID,
          itemId: `monthly-${monthKey}`,
        },
        UpdateExpression:
          'SET sentCount = if_not_exists(sentCount, :zero) + :one, expiresAt = :ttl',
        ConditionExpression: 'attribute_not_exists(sentCount) OR sentCount < :limit',
        ExpressionAttributeValues: {
          ':zero': 0,
          ':one': 1,
          ':limit': limit,
          ':ttl': Math.floor(nowMs / 1000) + MONTHLY_COUNTER_TTL_SECONDS,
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

async function rollbackMonthlyQuotaBestEffort(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  monthKey: string
): Promise<void> {
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: tableName,
        Key: {
          listId: NOTIFY_STATE_LIST_ID,
          itemId: `monthly-${monthKey}`,
        },
        UpdateExpression: 'SET sentCount = sentCount - :one',
        ConditionExpression: 'sentCount > :zero',
        ExpressionAttributeValues: {
          ':one': 1,
          ':zero': 0,
        },
      })
    );
  } catch {
    // ベストエフォート
  }
}

async function deleteQueueRecordIfUnchanged(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  queueKey: string,
  queuedAt: number
): Promise<void> {
  try {
    await docClient.send(
      new DeleteCommand({
        TableName: tableName,
        Key: {
          listId: NOTIFY_QUEUE_LIST_ID,
          itemId: queueKey,
        },
        ConditionExpression: 'queuedAt = :queuedAt',
        ExpressionAttributeValues: {
          ':queuedAt': queuedAt,
        },
      })
    );
  } catch (err: any) {
    if (err?.name !== 'ConditionalCheckFailedException') {
      throw err;
    }
  }
}

async function recordNotifiedRecipientBestEffort(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  queueKey: string,
  queuedAt: number,
  notifiedHashes: string[]
): Promise<void> {
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: tableName,
        Key: {
          listId: NOTIFY_QUEUE_LIST_ID,
          itemId: queueKey,
        },
        UpdateExpression: 'SET notifiedHashes = :hashes',
        ConditionExpression: 'queuedAt = :queuedAt',
        ExpressionAttributeValues: {
          ':hashes': notifiedHashes,
          ':queuedAt': queuedAt,
        },
      })
    );
  } catch {
    // 競合更新時は最新レコード優先のため無視
  }
}

async function sendLinePushMessage(
  channelAccessToken: string,
  toUserId: string,
  text: string,
  fetchFn: typeof fetch
): Promise<boolean> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), LINE_API_TIMEOUT_MS);
  try {
    const response = await fetchFn(LINE_PUSH_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${channelAccessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        to: toUserId,
        messages: [{ type: 'text', text }],
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      console.error(`LINE Push API failed with status ${response.status}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error('LINE Push API request threw an error:', (err as Error)?.name || 'Unknown');
    return false;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * EventBridge から定期起動され、落ち着いた通知キューを本人以外の家族へまとめて LINE 送信する
 */
export async function flushNotificationQueue(
  deps: NotificationDependencies
): Promise<FlushResult> {
  const ssmClient = deps.ssmClient ?? defaultSsmClient;
  const fetchFn = deps.fetchFn ?? fetch;
  const nowMs = (deps.nowFn ?? Date.now)();
  const nowSec = Math.floor(nowMs / 1000);
  const debounceWindowMs = deps.debounceWindowMs ?? DEBOUNCE_WINDOW_MS;
  const maxBatchWaitMs = deps.maxBatchWaitMs ?? MAX_BATCH_WAIT_MS;
  const monthlyLimit = deps.monthlyLimit ?? MONTHLY_QUOTA_SAFETY_LIMIT;
  const lineTokenParamName =
    deps.lineTokenParamName ?? process.env.SSM_LINE_TOKEN_PARAM ?? DEFAULT_SSM_LINE_TOKEN_PARAM;
  const allowedUsersParamName =
    deps.allowedUsersParamName ??
    process.env.SSM_ALLOWED_USERS_PARAM ??
    DEFAULT_SSM_ALLOWED_USERS_PARAM;
  const appUrl = deps.appUrl ?? process.env.APP_URL ?? DEFAULT_APP_URL;

  // 1. まずキューが空か軽量確認（空なら SSM もロックも消費しない）
  const { Items: rawQueue } = await deps.docClient.send(
    new QueryCommand({
      TableName: deps.tableName,
      KeyConditionExpression: 'listId = :listId',
      ExpressionAttributeValues: {
        ':listId': NOTIFY_QUEUE_LIST_ID,
      },
    })
  );

  const queueRecords = ((rawQueue ?? []) as NotificationQueueRecord[]).filter(
    (r) => typeof r.queuedAt === 'number' && (typeof r.expiresAt !== 'number' || r.expiresAt > nowSec)
  );

  if (queueRecords.length === 0) {
    return { status: 'empty', sentMessages: 0, deliveredItems: 0, droppedItems: 0 };
  }

  // 2. デバウンス判定（入力が落ち着くまで待機）
  if (!isBatchReadyToFlush(queueRecords, nowMs, debounceWindowMs, maxBatchWaitMs)) {
    return { status: 'debouncing', sentMessages: 0, deliveredItems: 0, droppedItems: 0 };
  }

  // 3. 多重実行による二重送信を防ぐため所有者トークン付きロックを取得（Lambda 30s < ロック 60s）
  const lockOwner = uuidv4();
  const lockAcquired = await acquireFlushLock(deps.docClient, deps.tableName, nowMs, lockOwner);
  if (!lockAcquired) {
    return { status: 'locked', sentMessages: 0, deliveredItems: 0, droppedItems: 0 };
  }

  try {
    // 4. SSM から LINE チャネルトークンと許可家族 ID 一覧を取得
    const [lineToken, allowedUsersRaw] = await Promise.all([
      getSsmParameterValue(ssmClient, lineTokenParamName, nowMs),
      getSsmParameterValue(ssmClient, allowedUsersParamName, nowMs),
    ]);

    if (!lineToken || !allowedUsersRaw) {
      console.warn('LINE notification SSM parameters are not configured; skipping flush.');
      return { status: 'unconfigured', sentMessages: 0, deliveredItems: 0, droppedItems: 0 };
    }

    const { validIds: familyIds } = parseAllowedUserIdsDetailed(allowedUsersRaw);
    const recipients = Array.from(familyIds).map((userId) => ({
      userId,
      hash: hashLineUserId(userId),
    }));

    // 5. シート名マップと実アイテムの最新状態を確認（削除済み・購入済みは誤タップ除外）
    const { Items: sheetItems } = await deps.docClient.send(
      new QueryCommand({
        TableName: deps.tableName,
        KeyConditionExpression: 'listId = :listId',
        ExpressionAttributeValues: {
          ':listId': SHEETS_META_LIST_ID,
        },
      })
    );
    const sheetNameById = new Map<string, string>([[DEFAULT_SHEET_ID, DEFAULT_SHEET_NAME]]);
    for (const s of sheetItems ?? []) {
      if (typeof s.itemId === 'string' && typeof s.text === 'string' && s.text.trim()) {
        sheetNameById.set(s.itemId, s.text.trim());
      }
    }

    const activeItems: VerifiedNotificationItem[] = [];
    let droppedItems = 0;

    for (const rec of queueRecords) {
      const { Item } = await deps.docClient.send(
        new GetCommand({
          TableName: deps.tableName,
          Key: { listId: rec.sheetId, itemId: rec.targetItemId },
        })
      );

      // 削除済み・購入済み（done=true）・空テキストは通知せずキューから除去
      if (!Item || Item.done === true || typeof Item.text !== 'string' || !Item.text.trim()) {
        droppedItems += 1;
        await deleteQueueRecordIfUnchanged(deps.docClient, deps.tableName, rec.itemId, rec.queuedAt);
        continue;
      }

      activeItems.push({
        queueKey: rec.itemId,
        queuedAt: rec.queuedAt,
        sheetId: rec.sheetId,
        sheetName: sheetNameById.get(rec.sheetId) ?? DEFAULT_SHEET_NAME,
        targetItemId: rec.targetItemId,
        text: Item.text.trim(),
        action: rec.action === 'reactivated' ? 'reactivated' : 'added',
        actorHash: rec.actorHash,
        notifiedHashes: new Set(Array.isArray(rec.notifiedHashes) ? rec.notifiedHashes : []),
      });
    }

    if (activeItems.length === 0) {
      return { status: 'no_active_items', sentMessages: 0, deliveredItems: 0, droppedItems };
    }

    // 6. 受信者ごとに月間上限を事前確保したうえで並列に LINE 送信（タイムアウト超過を防止）
    const monthKey = formatJstMonthKey(nowMs);
    let sentMessages = 0;
    let quotaReached = false;
    let hasFailure = false;

    const dispatchPlan: Array<{
      recipient: { userId: string; hash: string };
      items: VerifiedNotificationItem[];
      messageText: string;
    }> = [];

    for (const recipient of recipients) {
      const itemsForRecipient = activeItems.filter(
        (item) => item.actorHash !== recipient.hash && !item.notifiedHashes.has(recipient.hash)
      );
      if (itemsForRecipient.length === 0) {
        continue;
      }

      const reserved = await tryReserveMonthlyQuota(
        deps.docClient,
        deps.tableName,
        monthKey,
        nowMs,
        monthlyLimit
      );
      if (!reserved) {
        console.warn(`Monthly LINE notification safety limit (${monthlyLimit}) reached for ${monthKey}.`);
        quotaReached = true;
        break;
      }

      dispatchPlan.push({
        recipient,
        items: itemsForRecipient,
        messageText: buildBatchNotificationMessage(itemsForRecipient, appUrl),
      });
    }

    const dispatchResults = await Promise.all(
      dispatchPlan.map(async (plan) => {
        const ok = await sendLinePushMessage(
          lineToken,
          plan.recipient.userId,
          plan.messageText,
          fetchFn
        );
        return { plan, ok };
      })
    );

    for (const { plan, ok } of dispatchResults) {
      if (ok) {
        sentMessages += 1;
        for (const item of plan.items) {
          item.notifiedHashes.add(plan.recipient.hash);
        }
      } else {
        hasFailure = true;
        await rollbackMonthlyQuotaBestEffort(deps.docClient, deps.tableName, monthKey);
      }
    }

    // 7. 必要な全受信者（本人以外）へ届いた項目のみキューから削除（上限到達・一部失敗時は未達項目を保持し既送信宛先のみ記録）
    let deliveredItems = 0;
    for (const item of activeItems) {
      const requiredRecipients = recipients.filter((r) => r.hash !== item.actorHash);
      const allDelivered = requiredRecipients.every((r) => item.notifiedHashes.has(r.hash));

      if (allDelivered) {
        await deleteQueueRecordIfUnchanged(
          deps.docClient,
          deps.tableName,
          item.queueKey,
          item.queuedAt
        );
        if (requiredRecipients.length > 0) {
          deliveredItems += 1;
        }
      } else if (item.notifiedHashes.size > 0) {
        await recordNotifiedRecipientBestEffort(
          deps.docClient,
          deps.tableName,
          item.queueKey,
          item.queuedAt,
          Array.from(item.notifiedHashes)
        );
      }
    }

    if (quotaReached) {
      return { status: 'quota_reached', sentMessages, deliveredItems, droppedItems };
    }
    if (hasFailure) {
      return { status: 'partial_failure', sentMessages, deliveredItems, droppedItems };
    }
    return { status: 'sent', sentMessages, deliveredItems, droppedItems };
  } finally {
    await releaseFlushLockBestEffort(deps.docClient, deps.tableName, lockOwner);
  }
}
