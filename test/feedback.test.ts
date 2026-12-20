jest.mock('uuid', () => ({
  v4: () => 'mock-uuid',
}));

import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { GetParameterCommand } from '@aws-sdk/client-ssm';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import {
  FEEDBACK_RATE_LIMIT_LIST_ID,
  MAX_FEEDBACK_DESCRIPTION_LENGTH,
  MAX_FEEDBACK_TITLE_LENGTH,
  buildGitHubIssuePayload,
  extractBearerToken,
  handleFeedbackRequest,
  hashUserIdForRateLimit,
  parseAllowedUserIds,
  parseAllowedUserIdsDetailed,
  resetFeedbackCacheForTest,
  validateFeedbackPayload,
} from '../lambda/feedback.js';
import { handler } from '../lambda/index.js';
import {
  resolveFeedbackErrorMessage,
  validateFeedbackForm,
} from '../frontend/src/utils/feedback.js';

function createFeedbackEvent(
  body: unknown,
  headers: Record<string, string> = {}
): APIGatewayProxyEvent {
  return {
    path: '/feedback',
    httpMethod: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  } as unknown as APIGatewayProxyEvent;
}

describe('feedback バリデーション・ユーティリティ', () => {
  test('extractBearerToken が大文字小文字を区別せず Bearer トークンを抽出できること', () => {
    expect(extractBearerToken({ Authorization: 'Bearer token-123' })).toBe('token-123');
    expect(extractBearerToken({ authorization: 'bearer token-abc' })).toBe('token-abc');
    expect(extractBearerToken({ Authorization: 'Basic abc' })).toBeNull();
    expect(extractBearerToken({})).toBeNull();
  });

  test('parseAllowedUserIds がプレーン形式・半角コロン形式・全角コロン形式を解釈できること', () => {
    const ids = parseAllowedUserIds(
      '自分:U11111111111111111111111111111111, 家族：U22222222222222222222222222222222, 家族:母:U33333333333333333333333333333333, U44444444444444444444444444444444 , '
    );
    expect(ids.has('U11111111111111111111111111111111')).toBe(true);
    expect(ids.has('U22222222222222222222222222222222')).toBe(true);
    expect(ids.has('U33333333333333333333333333333333')).toBe(true);
    expect(ids.has('U44444444444444444444444444444444')).toBe(true);
    expect(ids.size).toBe(4);
  });

  test('parseAllowedUserIdsDetailed が不正形式エントリのインデックスを検知し有効な ID のみ抽出すること', () => {
    const parsed = parseAllowedUserIdsDetailed(
      '文字化け・U11111111111111111111111111111111, 自分:, U22222222222222222222222222222222, U12345, '
    );
    expect(Array.from(parsed.validIds)).toEqual(['U22222222222222222222222222222222']);
    expect(parsed.invalidIndices).toEqual([0, 1, 3]);
  });

  test('validateFeedbackPayload がタイトル省略時に本文先頭から自動タイトルを生成すること', () => {
    const res = validateFeedbackPayload(
      JSON.stringify({
        category: 'usability',
        description: '文字サイズをもう少し大きくしてほしいです\n2行目の詳細',
      })
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.category).toBe('usability');
      expect(res.data.title).toBe('文字サイズをもう少し大きくしてほしいです');
    }
  });

  test('validateFeedbackPayload が文字数超過・空本文・不正カテゴリ・不正 JSON を拒否すること', () => {
    expect(validateFeedbackPayload('not-json').ok).toBe(false);
    expect(validateFeedbackPayload(JSON.stringify({ description: '   ' })).ok).toBe(false);
    expect(
      validateFeedbackPayload(JSON.stringify({ category: 'other', description: 'テスト' })).ok
    ).toBe(false);
    expect(
      validateFeedbackPayload(
        JSON.stringify({
          title: 'a'.repeat(MAX_FEEDBACK_TITLE_LENGTH + 1),
          description: 'テスト',
        })
      ).ok
    ).toBe(false);
    expect(
      validateFeedbackPayload(
        JSON.stringify({
          description: 'あ'.repeat(MAX_FEEDBACK_DESCRIPTION_LENGTH + 1),
        })
      ).ok
    ).toBe(false);
  });

  test('buildGitHubIssuePayload が個人情報を含めず適切なラベルを付与すること', () => {
    const payload = buildGitHubIssuePayload(
      { category: 'bug', title: '画面が真っ白', description: '再読み込みすると直る' },
      '2026-12-12 10:00 JST'
    );
    expect(payload.title).toBe('[アプリ要望][不具合] 画面が真っ白');
    expect(payload.labels).toEqual(['from-app', 'bug']);
    expect(payload.body).toContain('再読み込みすると直る');
    expect(payload.body).toContain('2026-12-12 10:00 JST');
  });

  test('フロントエンド validateFeedbackForm と resolveFeedbackErrorMessage が境界値を正しく処理すること', () => {
    expect(validateFeedbackForm({ category: 'feature', title: '', description: '  ' }).ok).toBe(
      false
    );
    const valid = validateFeedbackForm({
      category: 'feature',
      title: '  履歴機能  ',
      description: '  よく買うものを候補表示してほしい  ',
    });
    expect(valid).toEqual({
      ok: true,
      payload: {
        category: 'feature',
        title: '履歴機能',
        description: 'よく買うものを候補表示してほしい',
      },
    });
    expect(resolveFeedbackErrorMessage(401)).toContain('LINE ログイン状態');
    expect(resolveFeedbackErrorMessage(403)).toContain('家族アカウント');
    expect(resolveFeedbackErrorMessage(429)).toContain('送信間隔');
    expect(resolveFeedbackErrorMessage(500, 'サーバー固有メッセージ')).toBe(
      'サーバー固有メッセージ'
    );
  });
});

describe('handleFeedbackRequest（LIFF トークン検証・認可・レート制限・GitHub 連携）', () => {
  const ALLOWED_ID = 'Uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const OTHER_ID = 'Ubbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const VALID_TOKEN = 'liff-access-token-valid';
  const FIXED_NOW = Date.parse('2026-12-12T01:00:00.000Z'); // 2026-12-12 10:00 JST

  beforeEach(() => {
    resetFeedbackCacheForTest();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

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

  test('Bearer トークン未提示の場合は X-Line-User-Id を偽装しても 401 で即拒否すること', async () => {
    const docSend = jest.fn();
    const fetchFn = jest.fn();
    const ssmClient = createMockSsm({
      '/kaimono-list/allowed-feedback-user-ids': `自分:${ALLOWED_ID}`,
      '/kaimono-list/github-issue-token': 'github_pat_dummy',
    });

    const res = await handleFeedbackRequest(
      createFeedbackEvent(
        { category: 'feature', description: 'なりすまし投稿' },
        { 'X-Line-User-Id': ALLOWED_ID }
      ),
      {
        docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
        tableName: 'KaimonoList',
        ssmClient: ssmClient as never,
        fetchFn: fetchFn as never,
        nowFn: () => FIXED_NOW,
      }
    );

    expect(res.statusCode).toBe(401);
    expect(ssmClient.send).not.toHaveBeenCalled();
    expect(docSend).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test('SSM パラメータ未設定時は 503 を返すこと', async () => {
    const docSend = jest.fn();
    const fetchFn = jest.fn();
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await handleFeedbackRequest(
      createFeedbackEvent(
        { category: 'feature', description: '新機能案' },
        { Authorization: `Bearer ${VALID_TOKEN}` }
      ),
      {
        docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
        tableName: 'KaimonoList',
        ssmClient: createMockSsm({}) as never,
        fetchFn: fetchFn as never,
        nowFn: () => FIXED_NOW,
      }
    );

    expect(res.statusCode).toBe(503);
    expect(docSend).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalled();
  });

  test('LINE Profile API でトークンが無効（401）と判定された場合は 401 を返すこと', async () => {
    const docSend = jest.fn();
    const fetchFn = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 401,
    });
    const ssmClient = createMockSsm({
      '/kaimono-list/allowed-feedback-user-ids': `自分:${ALLOWED_ID}`,
      '/kaimono-list/github-issue-token': 'github_pat_dummy',
    });

    const res = await handleFeedbackRequest(
      createFeedbackEvent(
        { category: 'feature', description: '期限切れトークン' },
        { Authorization: 'Bearer expired-token' }
      ),
      {
        docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
        tableName: 'KaimonoList',
        ssmClient: ssmClient as never,
        fetchFn: fetchFn as never,
        nowFn: () => FIXED_NOW,
      }
    );

    expect(res.statusCode).toBe(401);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0][0]).toBe('https://api.line.me/v2/profile');
    expect(docSend).not.toHaveBeenCalled();
  });

  test('検証済み LINE userId が許可リストにない場合は X-Line-User-Id を偽装しても 403 を返すこと', async () => {
    const docSend = jest.fn();
    const fetchFn = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ userId: OTHER_ID }),
    });
    const ssmClient = createMockSsm({
      '/kaimono-list/allowed-feedback-user-ids': `自分:${ALLOWED_ID}`,
      '/kaimono-list/github-issue-token': 'github_pat_dummy',
    });

    const res = await handleFeedbackRequest(
      createFeedbackEvent(
        { category: 'feature', description: '未登録ユーザーからの投稿' },
        {
          Authorization: `Bearer ${VALID_TOKEN}`,
          'X-Line-User-Id': ALLOWED_ID,
        }
      ),
      {
        docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
        tableName: 'KaimonoList',
        ssmClient: ssmClient as never,
        fetchFn: fetchFn as never,
        nowFn: () => FIXED_NOW,
      }
    );

    expect(res.statusCode).toBe(403);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(docSend).not.toHaveBeenCalled();
  });

  test('SSM 許可ユーザー一覧に不正形式エントリがある場合は生の ID を露出せずに警告ログを出力すること', async () => {
    const docSend = jest.fn();
    const fetchFn = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ userId: ALLOWED_ID }),
    });
    const brokenEntry = `閾ｪ蛻・${ALLOWED_ID}`;
    const ssmClient = createMockSsm({
      '/kaimono-list/allowed-feedback-user-ids': brokenEntry,
      '/kaimono-list/github-issue-token': 'github_pat_dummy',
    });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await handleFeedbackRequest(
      createFeedbackEvent(
        { category: 'feature', description: '文字化け設定時の確認' },
        { Authorization: `Bearer ${VALID_TOKEN}` }
      ),
      {
        docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
        tableName: 'KaimonoList',
        ssmClient: ssmClient as never,
        fetchFn: fetchFn as never,
        nowFn: () => FIXED_NOW,
      }
    );

    expect(res.statusCode).toBe(403);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const warnMessage = warnSpy.mock.calls[0].join(' ');
    expect(warnMessage).toContain('count=1');
    expect(warnMessage).toContain('validCount=0');
    expect(warnMessage).toContain('indices=[0]');
    expect(warnMessage).not.toContain(ALLOWED_ID);
    expect(warnMessage).not.toContain('閾ｪ蛻');
  });

  test('SSM 許可ユーザー一覧が全角コロン区切りでも正常に認可して GitHub Issue を作成できること', async () => {
    const docSend = jest.fn().mockResolvedValue({});
    const fetchFn = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ userId: ALLOWED_ID }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({ number: 100 }),
      });
    const ssmClient = createMockSsm({
      '/kaimono-list/allowed-feedback-user-ids': `家族：${ALLOWED_ID}`,
      '/kaimono-list/github-issue-token': 'github_pat_dummy',
    });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await handleFeedbackRequest(
      createFeedbackEvent(
        { category: 'usability', description: '全角コロン区切り設定での送信確認' },
        { Authorization: `Bearer ${VALID_TOKEN}` }
      ),
      {
        docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
        tableName: 'KaimonoList',
        ssmClient: ssmClient as never,
        fetchFn: fetchFn as never,
        nowFn: () => FIXED_NOW,
      }
    );

    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body)).toMatchObject({ issueNumber: 100 });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test('検証済み許可ユーザーからの正常投稿でハッシュ化キーにレート制限記録し GitHub Issue を作成すること', async () => {
    const docSend = jest.fn().mockResolvedValue({});
    const fetchFn = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ userId: ALLOWED_ID }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({ number: 99 }),
      });
    const ssmClient = createMockSsm({
      '/kaimono-list/allowed-feedback-user-ids': `自分:${ALLOWED_ID}`,
      '/kaimono-list/github-issue-token': 'github_pat_dummy',
    });

    const res = await handleFeedbackRequest(
      createFeedbackEvent(
        { category: 'feature', title: '並び替え機能', description: 'カテゴリ別に並び替えたい' },
        { authorization: `Bearer ${VALID_TOKEN}` }
      ),
      {
        docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
        tableName: 'KaimonoList',
        ssmClient: ssmClient as never,
        fetchFn: fetchFn as never,
        nowFn: () => FIXED_NOW,
      }
    );

    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body)).toMatchObject({ issueNumber: 99 });

    // DynamoDB キーが生の LINE ID ではなく SHA-256 ハッシュであることを検証
    expect(docSend).toHaveBeenCalledTimes(1);
    const updateCmd = docSend.mock.calls[0][0] as UpdateCommand;
    expect(updateCmd.input.Key).toEqual({
      listId: FEEDBACK_RATE_LIMIT_LIST_ID,
      itemId: hashUserIdForRateLimit(ALLOWED_ID),
    });

    // 1回目: LINE Profile API、2回目: GitHub Issues API（本文に LINE ID を含めない）
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls[0][0]).toBe('https://api.line.me/v2/profile');
    const [url, init] = fetchFn.mock.calls[1];
    expect(url).toBe('https://api.github.com/repos/dera-p/shopping_list_app/issues');
    expect(init.body).not.toContain(ALLOWED_ID);
    expect(JSON.parse(init.body)).toMatchObject({
      title: '[アプリ要望][機能追加] 並び替え機能',
      labels: ['from-app', 'enhancement'],
    });
  });

  test('連投または日次上限超過時は 429 を返し GitHub API を呼ばないこと', async () => {
    const condErr = new Error('Conditional check failed');
    condErr.name = 'ConditionalCheckFailedException';
    const docSend = jest.fn().mockRejectedValue(condErr);
    const fetchFn = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ userId: ALLOWED_ID }),
    });
    const ssmClient = createMockSsm({
      '/kaimono-list/allowed-feedback-user-ids': ALLOWED_ID,
      '/kaimono-list/github-issue-token': 'github_pat_dummy',
    });

    const res = await handleFeedbackRequest(
      createFeedbackEvent(
        { category: 'feature', description: '連続投稿テスト' },
        { Authorization: `Bearer ${VALID_TOKEN}` }
      ),
      {
        docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
        tableName: 'KaimonoList',
        ssmClient: ssmClient as never,
        fetchFn: fetchFn as never,
        nowFn: () => FIXED_NOW,
      }
    );

    expect(res.statusCode).toBe(429);
    expect(docSend).toHaveBeenCalledTimes(2);
    expect(fetchFn).toHaveBeenCalledTimes(1); // LINE Profile API のみ、GitHub API は未呼び出し
  });

  test('GitHub API エラー時は 502 を返し日次カウントのロールバックを試みること', async () => {
    const docSend = jest.fn().mockResolvedValue({});
    const fetchFn = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ userId: ALLOWED_ID }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
      });
    const ssmClient = createMockSsm({
      '/kaimono-list/allowed-feedback-user-ids': ALLOWED_ID,
      '/kaimono-list/github-issue-token': 'github_pat_dummy',
    });

    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await handleFeedbackRequest(
      createFeedbackEvent(
        { category: 'bug', description: 'エラー発生テスト' },
        { Authorization: `Bearer ${VALID_TOKEN}` }
      ),
      {
        docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
        tableName: 'KaimonoList',
        ssmClient: ssmClient as never,
        fetchFn: fetchFn as never,
        nowFn: () => FIXED_NOW,
      }
    );

    expect(res.statusCode).toBe(502);
    // 1回目: レート制限加算, 2回目: 失敗時の日次カウント戻し
    expect(docSend).toHaveBeenCalledTimes(2);
    expect(consoleSpy).toHaveBeenCalled();
  });
});

describe('lambda handler /feedback ルーティング・CORS・ログマスキング・予約キー保護', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('OPTIONS /feedback は Authorization を含む CORS ヘッダー付きで 200 を返すこと', async () => {
    const res = await handler({
      path: '/feedback',
      httpMethod: 'OPTIONS',
      headers: {},
    } as unknown as APIGatewayProxyEvent);

    expect(res.statusCode).toBe(200);
    expect(res.headers?.['Access-Control-Allow-Headers']).toContain('X-Line-User-Id');
    expect(res.headers?.['Access-Control-Allow-Headers']).toContain('Authorization');
  });

  test('Authorization ヘッダーが CloudWatch ログ出力時に [REDACTED] へマスクされること', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    await handler({
      path: '/feedback',
      httpMethod: 'GET',
      headers: { Authorization: 'Bearer super-secret-liff-token' },
    } as unknown as APIGatewayProxyEvent);

    const loggedText = logSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(loggedText).not.toContain('super-secret-liff-token');
    expect(loggedText).toContain('[REDACTED]');
  });

  test('GET /feedback は 405 を返すこと', async () => {
    const res = await handler({
      path: '/feedback',
      httpMethod: 'GET',
      headers: {},
    } as unknown as APIGatewayProxyEvent);

    expect(res.statusCode).toBe(405);
  });

  test('GET /lists/__feedback_rate_limit__ は 403 で遮断されること', async () => {
    const res = await handler({
      path: `/lists/${FEEDBACK_RATE_LIMIT_LIST_ID}`,
      httpMethod: 'GET',
      headers: {},
    } as unknown as APIGatewayProxyEvent);

    expect(res.statusCode).toBe(403);
  });
});
