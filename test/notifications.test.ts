jest.mock('uuid', () => ({
  v4: () => '11111111-2222-3333-4444-555555555555',
}));

import { GetParameterCommand } from '@aws-sdk/client-ssm';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { resetAuthCacheForTest } from '../lambda/auth.js';
import {
  DEBOUNCE_WINDOW_MS,
  MAX_BATCH_WAIT_MS,
  NOTIFY_QUEUE_LIST_ID,
  NOTIFY_STATE_LIST_ID,
  SHEETS_META_LIST_ID,
  buildBatchNotificationMessage,
  enqueueItemNotificationBestEffort,
  flushNotificationQueue,
  formatJstMonthKey,
  hashLineUserId,
  isBatchReadyToFlush,
  isScheduledNotificationEvent,
} from '../lambda/notifications.js';
import { handler } from '../lambda/index.js';

const USER_A = 'Uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const USER_B = 'Ubbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const FIXED_NOW = Date.parse('2026-12-25T12:00:00.000Z'); // 2026-12-25 21:00 JST

function createMockSsm(params: Record<string, string>) {
  return {
    send: jest.fn(async (cmd: unknown) => {
      const getCmd = cmd as GetParameterCommand;
      const name = getCmd.input.Name || '';
      if (Object.prototype.hasOwnProperty.call(params, name)) {
        return { Parameter: { Value: params[name] } };
      }
      const err = new Error('Parameter not found');
      err.name = 'ParameterNotFound';
      throw err;
    }),
  };
}

describe('notifications ユーティリティ', () => {
  test('isBatchReadyToFlush がデバウンス時間と最大待機時間を正しく判定すること', () => {
    expect(isBatchReadyToFlush([], FIXED_NOW)).toBe(false);
    expect(isBatchReadyToFlush([{ queuedAt: FIXED_NOW - 60_000 }], FIXED_NOW)).toBe(false);
    expect(
      isBatchReadyToFlush([{ queuedAt: FIXED_NOW - DEBOUNCE_WINDOW_MS }], FIXED_NOW)
    ).toBe(true);
    // 連続追加中でも最古アイテムから最大待機時間（10分）経過すれば送信対象になる
    expect(
      isBatchReadyToFlush(
        [{ queuedAt: FIXED_NOW - 10_000, firstQueuedAt: FIXED_NOW - MAX_BATCH_WAIT_MS }],
        FIXED_NOW
      )
    ).toBe(true);
  });

  test('buildBatchNotificationMessage がシート別・差分のみでメッセージを整形すること', () => {
    const msg = buildBatchNotificationMessage(
      [
        { sheetId: 'myFamilyList', sheetName: 'スーパー', text: '牛乳', action: 'added' },
        { sheetId: 'myFamilyList', sheetName: 'スーパー', text: 'たまご', action: 'reactivated' },
        { sheetId: 'pharmacy', sheetName: '薬局', text: 'ティッシュ', action: 'added' },
      ],
      'https://example.cloudfront.net'
    );
    expect(msg).toContain('【スーパー】\n・牛乳（追加）\n・たまご（リストに戻す）');
    expect(msg).toContain('【薬局】\n・ティッシュ（追加）');
    expect(msg).toContain('https://example.cloudfront.net');
  });

  test('formatJstMonthKey と isScheduledNotificationEvent が正しく判定すること', () => {
    // 2026-12-31T15:00:00Z = 2027-01-01 00:00 JST
    expect(formatJstMonthKey(Date.parse('2026-12-31T15:00:00.000Z'))).toBe('2027-01');
    expect(isScheduledNotificationEvent({ source: 'kaimono-list.notifications', action: 'flush' })).toBe(
      true
    );
    expect(isScheduledNotificationEvent({ httpMethod: 'GET', path: '/lists/a' })).toBe(false);
  });
});

describe('enqueueItemNotificationBestEffort', () => {
  beforeEach(() => {
    resetAuthCacheForTest();
  });

  test('認証済み家族の追加操作のみハッシュ化 actorHash 付きでキュー登録し、生 LINE ID を保存しないこと', async () => {
    const docSend = jest.fn().mockResolvedValue({});
    const ssmClient = createMockSsm({
      '/kaimono-list/allowed-feedback-user-ids': `${USER_A},${USER_B}`,
    });

    // 1. 予約パーティション（__sheets__）はスキップ
    const skippedMeta = await enqueueItemNotificationBestEffort(
      { headers: { Authorization: 'Bearer valid-token' } } as unknown as APIGatewayProxyEvent,
      {
        docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
        tableName: 'KaimonoList',
        sheetId: SHEETS_META_LIST_ID,
        targetItemId: 'sheet-1',
        action: 'added',
        ssmClient: ssmClient as never,
      }
    );
    expect(skippedMeta).toBe(false);

    // 2. Bearer なし（通常ブラウザ等）はスキップ
    const skippedNoAuth = await enqueueItemNotificationBestEffort(
      { headers: {} } as unknown as APIGatewayProxyEvent,
      {
        docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
        tableName: 'KaimonoList',
        sheetId: 'myFamilyList',
        targetItemId: 'item-1',
        action: 'added',
        ssmClient: ssmClient as never,
      }
    );
    expect(skippedNoAuth).toBe(false);
    expect(docSend).not.toHaveBeenCalled();

    // 3. 許可家族からの操作はハッシュ化 ID でキュー登録
    const enqueued = await enqueueItemNotificationBestEffort(
      { headers: { Authorization: 'Bearer valid-token' } } as unknown as APIGatewayProxyEvent,
      {
        docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
        tableName: 'KaimonoList',
        sheetId: 'myFamilyList',
        targetItemId: 'item-1',
        action: 'added',
        ssmClient: ssmClient as never,
        fetchFn: jest.fn().mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ userId: USER_A }),
        }) as never,
        nowFn: () => FIXED_NOW,
      }
    );
    expect(enqueued).toBe(true);
    expect(docSend).toHaveBeenCalledTimes(1);
    const putCmd = docSend.mock.calls[0][0] as PutCommand;
    expect(putCmd.input.Item).toMatchObject({
      listId: NOTIFY_QUEUE_LIST_ID,
      itemId: 'myFamilyList#item-1',
      actorHash: hashLineUserId(USER_A),
      action: 'added',
    });
    expect(JSON.stringify(putCmd.input.Item)).not.toContain(USER_A);
  });
});

describe('flushNotificationQueue（まとめ送信・本人除外・誤タップ除外・月間上限）', () => {
  beforeEach(() => {
    resetAuthCacheForTest();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('キューが空またはデバウンス中の場合は SSM や LINE API を呼ばずに終了すること', async () => {
    const ssmClient = createMockSsm({});
    const fetchFn = jest.fn();

    const emptyRes = await flushNotificationQueue({
      docClient: {
        send: jest.fn().mockResolvedValueOnce({ Items: [] }),
      } as unknown as DynamoDBDocumentClient,
      tableName: 'KaimonoList',
      ssmClient: ssmClient as never,
      fetchFn: fetchFn as never,
      nowFn: () => FIXED_NOW,
    });
    expect(emptyRes.status).toBe('empty');

    const debounceRes = await flushNotificationQueue({
      docClient: {
        send: jest.fn().mockResolvedValueOnce({
          Items: [
            {
              listId: NOTIFY_QUEUE_LIST_ID,
              itemId: 'myFamilyList#i1',
              sheetId: 'myFamilyList',
              targetItemId: 'i1',
              action: 'added',
              actorHash: hashLineUserId(USER_A),
              queuedAt: FIXED_NOW - 30_000,
            },
          ],
        }),
      } as unknown as DynamoDBDocumentClient,
      tableName: 'KaimonoList',
      ssmClient: ssmClient as never,
      fetchFn: fetchFn as never,
      nowFn: () => FIXED_NOW,
    });
    expect(debounceRes.status).toBe('debouncing');
    expect(ssmClient.send).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test('操作者本人を除外して相手家族へまとめ送信し、購入済み・削除済み（誤タップ）を自動除外すること', async () => {
    const queuedAt = FIXED_NOW - 180_000;
    const ssmClient = createMockSsm({
      '/kaimono-list/line-channel-access-token': 'line-channel-token',
      '/kaimono-list/allowed-feedback-user-ids': `${USER_A},${USER_B}`,
    });

    const docSend = jest.fn(async (cmd: unknown) => {
      if (cmd instanceof QueryCommand) {
        if (cmd.input.ExpressionAttributeValues?.[':listId'] === NOTIFY_QUEUE_LIST_ID) {
          return {
            Items: [
              {
                listId: NOTIFY_QUEUE_LIST_ID,
                itemId: 'myFamilyList#i1',
                sheetId: 'myFamilyList',
                targetItemId: 'i1',
                action: 'added',
                actorHash: hashLineUserId(USER_A),
                queuedAt,
              },
              {
                listId: NOTIFY_QUEUE_LIST_ID,
                itemId: 'myFamilyList#i2-done',
                sheetId: 'myFamilyList',
                targetItemId: 'i2-done',
                action: 'added',
                actorHash: hashLineUserId(USER_A),
                queuedAt,
              },
              {
                listId: NOTIFY_QUEUE_LIST_ID,
                itemId: 'pharmacy#p1',
                sheetId: 'pharmacy',
                targetItemId: 'p1',
                action: 'reactivated',
                actorHash: hashLineUserId(USER_B),
                queuedAt,
              },
            ],
          };
        }
        if (cmd.input.ExpressionAttributeValues?.[':listId'] === SHEETS_META_LIST_ID) {
          return {
            Items: [
              { listId: SHEETS_META_LIST_ID, itemId: 'myFamilyList', text: 'スーパー' },
              { listId: SHEETS_META_LIST_ID, itemId: 'pharmacy', text: '薬局' },
            ],
          };
        }
      }
      if (cmd instanceof GetCommand) {
        const key = cmd.input.Key as { listId: string; itemId: string };
        if (key.itemId === 'i1') {
          return { Item: { listId: 'myFamilyList', itemId: 'i1', text: '牛乳', done: false } };
        }
        if (key.itemId === 'i2-done') {
          // 送信前に購入済みへ戻っていた（誤タップ）
          return { Item: { listId: 'myFamilyList', itemId: 'i2-done', text: '誤登録', done: true } };
        }
        if (key.itemId === 'p1') {
          return { Item: { listId: 'pharmacy', itemId: 'p1', text: 'ティッシュ', done: false } };
        }
      }
      return {};
    });

    const fetchFn = jest.fn().mockResolvedValue({ ok: true, status: 200 });

    const res = await flushNotificationQueue({
      docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
      tableName: 'KaimonoList',
      ssmClient: ssmClient as never,
      fetchFn: fetchFn as never,
      nowFn: () => FIXED_NOW,
    });

    expect(res).toEqual({
      status: 'sent',
      sentMessages: 2,
      deliveredItems: 2,
      droppedItems: 1,
    });

    // USER_A には USER_B が復活させた「ティッシュ」だけ、USER_B には USER_A が追加した「牛乳」だけが届く
    expect(fetchFn).toHaveBeenCalledTimes(2);
    const payloads = fetchFn.mock.calls.map((c) => JSON.parse(c[1].body));
    const toA = payloads.find((p) => p.to === USER_A);
    const toB = payloads.find((p) => p.to === USER_B);
    expect(toA.messages[0].text).toContain('ティッシュ（リストに戻す）');
    expect(toA.messages[0].text).not.toContain('牛乳');
    expect(toA.messages[0].text).not.toContain('誤登録');
    expect(toB.messages[0].text).toContain('牛乳（追加）');
    expect(toB.messages[0].text).not.toContain('ティッシュ');
    expect(toB.messages[0].text).not.toContain('誤登録');

    // キュー削除と所有者条件付きロック解放が行われていること
    const deleteCalls = docSend.mock.calls.filter((c) => c[0] instanceof DeleteCommand);
    expect(deleteCalls.length).toBeGreaterThanOrEqual(4);
    const lockDelete = deleteCalls.find(
      (c) => (c[0] as DeleteCommand).input.Key?.itemId === 'flush_lock'
    )?.[0] as DeleteCommand | undefined;
    expect(lockDelete?.input.ConditionExpression).toBe('lockOwner = :owner');
    expect(lockDelete?.input.ExpressionAttributeValues?.[':owner']).toBe(
      '11111111-2222-3333-4444-555555555555'
    );
  });

  test('月間上限（180通）に到達した場合は LINE Push API を呼ばず安全停止すること', async () => {
    const queuedAt = FIXED_NOW - 180_000;
    const ssmClient = createMockSsm({
      '/kaimono-list/line-channel-access-token': 'line-channel-token',
      '/kaimono-list/allowed-feedback-user-ids': `${USER_A},${USER_B}`,
    });

    const docSend = jest.fn(async (cmd: unknown) => {
      if (cmd instanceof QueryCommand) {
        if (cmd.input.ExpressionAttributeValues?.[':listId'] === NOTIFY_QUEUE_LIST_ID) {
          return {
            Items: [
              {
                listId: NOTIFY_QUEUE_LIST_ID,
                itemId: 'myFamilyList#i1',
                sheetId: 'myFamilyList',
                targetItemId: 'i1',
                action: 'added',
                actorHash: hashLineUserId(USER_A),
                queuedAt,
              },
            ],
          };
        }
        return { Items: [] };
      }
      if (cmd instanceof GetCommand) {
        return { Item: { listId: 'myFamilyList', itemId: 'i1', text: '牛乳', done: false } };
      }
      if (cmd instanceof UpdateCommand) {
        const err = new Error('Limit reached');
        err.name = 'ConditionalCheckFailedException';
        throw err;
      }
      return {};
    });

    const fetchFn = jest.fn();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await flushNotificationQueue({
      docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
      tableName: 'KaimonoList',
      ssmClient: ssmClient as never,
      fetchFn: fetchFn as never,
      nowFn: () => FIXED_NOW,
    });

    expect(res.status).toBe('quota_reached');
    expect(res.sentMessages).toBe(0);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();

    // 未達のキュー項目は削除されず保持されること（flush_lock 以外の削除が呼ばれない）
    const queueDeletes = docSend.mock.calls.filter(
      (c) =>
        c[0] instanceof DeleteCommand &&
        (c[0] as DeleteCommand).input.Key?.listId === NOTIFY_QUEUE_LIST_ID
    );
    expect(queueDeletes).toHaveLength(0);
  });
});

describe('lambda handler /lists の通知予約キー保護と EventBridge ルーティング', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('__notify_queue__ と __notify_state__ への外部 /lists アクセスを 403 で遮断すること', async () => {
    const qRes = await handler({
      path: `/lists/${NOTIFY_QUEUE_LIST_ID}`,
      httpMethod: 'GET',
      headers: {},
    } as unknown as APIGatewayProxyEvent);
    expect(qRes.statusCode).toBe(403);

    const sRes = await handler({
      path: `/lists/${NOTIFY_STATE_LIST_ID}`,
      httpMethod: 'GET',
      headers: {},
    } as unknown as APIGatewayProxyEvent);
    expect(sRes.statusCode).toBe(403);
  });

  test('EventBridge スケジュールイベントを受け取ると通知フラッシュを実行して 200 を返すこと', async () => {
    const sendSpy = jest
      .spyOn(DynamoDBDocumentClient.prototype, 'send')
      .mockResolvedValueOnce({ Items: [] } as never);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const res = await handler({
      source: 'kaimono-list.notifications',
      action: 'flush',
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ status: 'empty' });
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalled();
  });
});
