jest.mock('uuid', () => ({
  v4: () => '11111111-2222-3333-4444-555555555555',
}));

import {
  DeleteObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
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
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  IMAGES_META_LIST_ID,
  IMAGE_RETENTION_SECONDS,
  MAX_IMAGE_BYTES,
  createDefaultS3Client,
  handleImagesRequest,
  isValidImageId,
  validateUploadUrlPayload,
} from '../lambda/images.js';
import { handler } from '../lambda/index.js';
import {
  computeScaledDimensions,
  filterLibraryImages,
  formatRemainingDays,
  isImageLibraryRefreshNeeded,
  resolveImageErrorMessage,
} from '../frontend/src/utils/images.js';
import { applyOptimisticImage } from '../frontend/src/utils/optimisticItems.js';

const ALLOWED_ID = 'Uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_ID = 'Ubbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const VALID_TOKEN = 'liff-access-token-valid';
const FIXED_NOW = Date.parse('2026-12-20T12:00:00.000Z');
const FIXED_NOW_SEC = Math.floor(FIXED_NOW / 1000);

function createEvent(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
): APIGatewayProxyEvent {
  return {
    httpMethod: method,
    path,
    headers,
    body: body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body),
  } as unknown as APIGatewayProxyEvent;
}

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

describe('images バリデーション・フロントエンドユーティリティ', () => {
  test('isValidImageId が UUID 形式のみ許可しパストラバーサル等を拒否すること', () => {
    expect(isValidImageId('11111111-2222-3333-4444-555555555555')).toBe(true);
    expect(isValidImageId('../etc/passwd')).toBe(false);
    expect(isValidImageId('short')).toBe(false);
    expect(isValidImageId('')).toBe(false);
    expect(isValidImageId(null)).toBe(false);
  });

  test('validateUploadUrlPayload が JPEG/PNG/WebP を許可し SVG やサイズ超過を拒否すること', () => {
    expect(
      validateUploadUrlPayload(
        JSON.stringify({ contentType: 'image/jpeg', contentLength: 102400, label: '  牛乳  ' })
      )
    ).toEqual({
      ok: true,
      data: {
        contentType: 'image/jpeg',
        extension: 'jpg',
        contentLength: 102400,
        label: '牛乳',
      },
    });

    expect(
      validateUploadUrlPayload(
        JSON.stringify({ contentType: 'image/svg+xml', contentLength: 100 })
      ).ok
    ).toBe(false);
    expect(
      validateUploadUrlPayload(
        JSON.stringify({ contentType: 'image/png', contentLength: 0 })
      ).ok
    ).toBe(false);
    expect(
      validateUploadUrlPayload(
        JSON.stringify({ contentType: 'image/webp', contentLength: MAX_IMAGE_BYTES + 1 })
      ).ok
    ).toBe(false);
  });

  test('computeScaledDimensions がアスペクト比を維持し小さい画像を拡大しないこと', () => {
    expect(computeScaledDimensions(2400, 1200, 1200)).toEqual({ width: 1200, height: 600 });
    expect(computeScaledDimensions(1000, 2000, 1200)).toEqual({ width: 600, height: 1200 });
    expect(computeScaledDimensions(800, 600, 1200)).toEqual({ width: 800, height: 600 });
    expect(computeScaledDimensions(0, -10, 1200)).toEqual({ width: 1, height: 1 });
  });

  test('filterLibraryImages / isImageLibraryRefreshNeeded / formatRemainingDays / applyOptimisticImage が正しく動作すること', () => {
    const library = [
      {
        imageId: 'img-1',
        label: 'ボックスティッシュ',
        contentType: 'image/jpeg',
        createdAt: '2026-12-20T00:00:00.000Z',
        expiresAt: FIXED_NOW_SEC + 10 * 24 * 60 * 60,
        url: 'https://example.com/1',
      },
      {
        imageId: 'img-2',
        label: '牛乳',
        contentType: 'image/jpeg',
        createdAt: '2026-12-19T00:00:00.000Z',
        expiresAt: FIXED_NOW_SEC - 10,
        url: 'https://example.com/2',
      },
    ];

    expect(filterLibraryImages(library, 'てぃっしゅ').map((i) => i.imageId)).toEqual(['img-1']);
    expect(formatRemainingDays(library[0].expiresAt, FIXED_NOW)).toBe('残り10日');
    expect(formatRemainingDays(library[1].expiresAt, FIXED_NOW)).toBe('期限切れ');
    expect(isImageLibraryRefreshNeeded(null, FIXED_NOW)).toBe(true);
    expect(
      isImageLibraryRefreshNeeded(new Date(FIXED_NOW + 4 * 60 * 1000).toISOString(), FIXED_NOW)
    ).toBe(true);
    expect(
      isImageLibraryRefreshNeeded(new Date(FIXED_NOW + 20 * 60 * 1000).toISOString(), FIXED_NOW)
    ).toBe(false);
    expect(resolveImageErrorMessage(403)).toContain('家族アカウント');

    const attached = applyOptimisticImage(
      [{ itemId: 'i1', text: '牛乳', done: false }],
      'i1',
      'img-2'
    );
    expect(attached[0].imageId).toBe('img-2');
    const detached = applyOptimisticImage(attached, 'i1', null);
    expect(detached[0].imageId).toBeUndefined();
  });
});

describe('handleImagesRequest（認証・Presigned URL・180日期限・削除）', () => {
  beforeEach(() => {
    resetAuthCacheForTest();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('createDefaultS3Client で生成した Presigned PUT URL に空ボディ用 CRC32 チェックサムが混入しないこと', async () => {
    const client = createDefaultS3Client({
      region: 'ap-northeast-1',
      credentials: { accessKeyId: 'test-key', secretAccessKey: 'test-secret' },
    });
    const url = await getSignedUrl(
      client,
      new PutObjectCommand({
        Bucket: 'kaimono-list-images-test',
        Key: 'images/sample.jpg',
        ContentType: 'image/jpeg',
        ContentLength: 1024,
      }),
      { expiresIn: 300 }
    );
    expect(url).not.toContain('x-amz-checksum-crc32');
    expect(url).not.toContain('x-amz-sdk-checksum-algorithm');
  });

  test('Bearer トークンなしは 401、未許可ユーザーは 403 を返すこと', async () => {
    const ssmClient = createMockSsm({
      '/kaimono-list/allowed-feedback-user-ids': ALLOWED_ID,
    });
    const docSend = jest.fn();

    const unauthRes = await handleImagesRequest(createEvent('GET', '/images'), ['images'], {
      docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
      tableName: 'KaimonoList',
      imagesBucketName: 'kaimono-list-images-test',
      ssmClient: ssmClient as never,
      nowFn: () => FIXED_NOW,
    });
    expect(unauthRes.statusCode).toBe(401);

    const forbiddenRes = await handleImagesRequest(
      createEvent('GET', '/images', undefined, { Authorization: `Bearer ${VALID_TOKEN}` }),
      ['images'],
      {
        docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
        tableName: 'KaimonoList',
        imagesBucketName: 'kaimono-list-images-test',
        ssmClient: ssmClient as never,
        fetchFn: jest.fn().mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ userId: OTHER_ID }),
        }) as never,
        nowFn: () => FIXED_NOW,
      }
    );
    expect(forbiddenRes.statusCode).toBe(403);
    expect(docSend).not.toHaveBeenCalled();
  });

  test('POST /images/upload-url が 180 日 TTL 付き pending メタデータと署名付き PUT URL を返すこと', async () => {
    const ssmClient = createMockSsm({
      '/kaimono-list/allowed-feedback-user-ids': ALLOWED_ID,
    });
    const docSend = jest.fn().mockResolvedValue({});
    const presignFn = jest.fn().mockResolvedValue('https://s3.example.com/presigned-put');

    const res = await handleImagesRequest(
      createEvent(
        'POST',
        '/images/upload-url',
        { contentType: 'image/jpeg', contentLength: 123456, label: 'いつもの牛乳' },
        { Authorization: `Bearer ${VALID_TOKEN}` }
      ),
      ['images', 'upload-url'],
      {
        docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
        tableName: 'KaimonoList',
        imagesBucketName: 'kaimono-list-images-test',
        ssmClient: ssmClient as never,
        s3Client: { send: jest.fn() } as never,
        fetchFn: jest.fn().mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ userId: ALLOWED_ID }),
        }) as never,
        presignFn: presignFn as never,
        nowFn: () => FIXED_NOW,
      }
    );

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body).toMatchObject({
      imageId: '11111111-2222-3333-4444-555555555555',
      uploadUrl: 'https://s3.example.com/presigned-put',
      expiresAt: FIXED_NOW_SEC + IMAGE_RETENTION_SECONDS,
    });

    const putCmd = docSend.mock.calls[0][0] as PutCommand;
    expect(putCmd.input.Item).toMatchObject({
      listId: IMAGES_META_LIST_ID,
      itemId: '11111111-2222-3333-4444-555555555555',
      status: 'pending',
      label: 'いつもの牛乳',
      s3Key: 'images/11111111-2222-3333-4444-555555555555.jpg',
    });

    const signedPutCmd = presignFn.mock.calls[0][1] as PutObjectCommand;
    expect(signedPutCmd.input).toMatchObject({
      Bucket: 'kaimono-list-images-test',
      Key: 'images/11111111-2222-3333-4444-555555555555.jpg',
      ContentType: 'image/jpeg',
      ContentLength: 123456,
    });
  });

  test('POST /images/{id}/confirm が S3 実在確認後に ready へ更新し GET URL を返すこと', async () => {
    const imageId = '11111111-2222-3333-4444-555555555555';
    const ssmClient = createMockSsm({
      '/kaimono-list/allowed-feedback-user-ids': ALLOWED_ID,
    });
    const docSend = jest
      .fn()
      .mockResolvedValueOnce({
        Item: {
          listId: IMAGES_META_LIST_ID,
          itemId: imageId,
          s3Key: `images/${imageId}.jpg`,
          contentType: 'image/jpeg',
          label: '洗剤',
          status: 'pending',
          createdAt: '2026-12-20T12:00:00.000Z',
          expiresAt: FIXED_NOW_SEC + IMAGE_RETENTION_SECONDS,
        },
      })
      .mockResolvedValueOnce({});
    const s3Send = jest.fn().mockResolvedValueOnce({ ContentLength: 120000 });
    const presignFn = jest.fn().mockResolvedValue('https://s3.example.com/presigned-get');

    const res = await handleImagesRequest(
      createEvent('POST', `/images/${imageId}/confirm`, undefined, {
        Authorization: `Bearer ${VALID_TOKEN}`,
      }),
      ['images', imageId, 'confirm'],
      {
        docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
        tableName: 'KaimonoList',
        imagesBucketName: 'kaimono-list-images-test',
        ssmClient: ssmClient as never,
        s3Client: { send: s3Send } as never,
        fetchFn: jest.fn().mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ userId: ALLOWED_ID }),
        }) as never,
        presignFn: presignFn as never,
        nowFn: () => FIXED_NOW,
      }
    );

    expect(res.statusCode).toBe(200);
    expect(s3Send.mock.calls[0][0]).toBeInstanceOf(HeadObjectCommand);
    expect(docSend.mock.calls[1][0]).toBeInstanceOf(UpdateCommand);
    expect(JSON.parse(res.body).image).toMatchObject({
      imageId,
      label: '洗剤',
      url: 'https://s3.example.com/presigned-get',
    });
  });

  test('GET /images が pending と期限切れを除外し ready 画像のみ新着順で返すこと', async () => {
    const ssmClient = createMockSsm({
      '/kaimono-list/allowed-feedback-user-ids': ALLOWED_ID,
    });
    const docSend = jest.fn().mockResolvedValueOnce({
      Items: [
        {
          listId: IMAGES_META_LIST_ID,
          itemId: 'old-ready-id',
          s3Key: 'images/old-ready-id.jpg',
          contentType: 'image/jpeg',
          label: '古い画像',
          status: 'ready',
          createdAt: '2026-12-01T00:00:00.000Z',
          expiresAt: FIXED_NOW_SEC + 1000,
        },
        {
          listId: IMAGES_META_LIST_ID,
          itemId: 'new-ready-id',
          s3Key: 'images/new-ready-id.jpg',
          contentType: 'image/jpeg',
          label: '新しい画像',
          status: 'ready',
          createdAt: '2026-12-20T00:00:00.000Z',
          expiresAt: FIXED_NOW_SEC + 1000,
        },
        {
          listId: IMAGES_META_LIST_ID,
          itemId: 'pending-id',
          s3Key: 'images/pending-id.jpg',
          contentType: 'image/jpeg',
          label: '未完了',
          status: 'pending',
          createdAt: '2026-12-20T01:00:00.000Z',
          expiresAt: FIXED_NOW_SEC + 1000,
        },
        {
          listId: IMAGES_META_LIST_ID,
          itemId: 'expired-id',
          s3Key: 'images/expired-id.jpg',
          contentType: 'image/jpeg',
          label: '期限切れ',
          status: 'ready',
          createdAt: '2026-06-01T00:00:00.000Z',
          expiresAt: FIXED_NOW_SEC - 1,
        },
      ],
    });
    const presignFn = jest
      .fn()
      .mockImplementation(async (_client: unknown, cmd: { input: { Key: string } }) => `https://signed/${cmd.input.Key}`);

    const res = await handleImagesRequest(
      createEvent('GET', '/images', undefined, { Authorization: `Bearer ${VALID_TOKEN}` }),
      ['images'],
      {
        docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
        tableName: 'KaimonoList',
        imagesBucketName: 'kaimono-list-images-test',
        ssmClient: ssmClient as never,
        s3Client: { send: jest.fn() } as never,
        fetchFn: jest.fn().mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ userId: ALLOWED_ID }),
        }) as never,
        presignFn: presignFn as never,
        nowFn: () => FIXED_NOW,
      }
    );

    expect(res.statusCode).toBe(200);
    expect(docSend.mock.calls[0][0]).toBeInstanceOf(QueryCommand);
    const body = JSON.parse(res.body);
    expect(body.images.map((i: { imageId: string }) => i.imageId)).toEqual([
      'new-ready-id',
      'old-ready-id',
    ]);
  });

  test('DELETE /images/{id} が S3 と DynamoDB の両方から削除して 204 を返すこと', async () => {
    const imageId = '11111111-2222-3333-4444-555555555555';
    const ssmClient = createMockSsm({
      '/kaimono-list/allowed-feedback-user-ids': ALLOWED_ID,
    });
    const docSend = jest
      .fn()
      .mockResolvedValueOnce({
        Item: {
          listId: IMAGES_META_LIST_ID,
          itemId: imageId,
          s3Key: `images/${imageId}.jpg`,
        },
      })
      .mockResolvedValueOnce({});
    const s3Send = jest.fn().mockResolvedValueOnce({});

    const res = await handleImagesRequest(
      createEvent('DELETE', `/images/${imageId}`, undefined, {
        Authorization: `Bearer ${VALID_TOKEN}`,
      }),
      ['images', imageId],
      {
        docClient: { send: docSend } as unknown as DynamoDBDocumentClient,
        tableName: 'KaimonoList',
        imagesBucketName: 'kaimono-list-images-test',
        ssmClient: ssmClient as never,
        s3Client: { send: s3Send } as never,
        fetchFn: jest.fn().mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ userId: ALLOWED_ID }),
        }) as never,
        nowFn: () => FIXED_NOW,
      }
    );

    expect(res.statusCode).toBe(204);
    expect(docSend.mock.calls[0][0]).toBeInstanceOf(GetCommand);
    expect(s3Send.mock.calls[0][0]).toBeInstanceOf(DeleteObjectCommand);
    expect(docSend.mock.calls[1][0]).toBeInstanceOf(DeleteCommand);
  });
});

describe('lambda handler /lists の画像メタ保護と imageId 更新', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('GET /lists/__images__ は無認証外部アクセスを 403 で遮断すること', async () => {
    const res = await handler(createEvent('GET', `/lists/${IMAGES_META_LIST_ID}`));
    expect(res.statusCode).toBe(403);
  });

  test('PUT /lists/{listId}/items/{itemId} で imageId の設定と null による解除ができること', async () => {
    const imageId = '11111111-2222-3333-4444-555555555555';
    const sendSpy = jest
      .spyOn(DynamoDBDocumentClient.prototype, 'send')
      .mockImplementation(async (command: unknown) => {
        const updateCmd = command as UpdateCommand;
        return { Attributes: { itemId: 'item-1', expr: updateCmd.input.UpdateExpression } } as never;
      });

    const attachRes = await handler(
      createEvent('PUT', '/lists/myFamilyList/items/item-1', { imageId })
    );
    expect(attachRes.statusCode).toBe(200);
    expect(JSON.parse(attachRes.body).expr).toContain('#I = :imageId');

    const detachRes = await handler(
      createEvent('PUT', '/lists/myFamilyList/items/item-1', { imageId: null })
    );
    expect(detachRes.statusCode).toBe(200);
    expect(JSON.parse(detachRes.body).expr).toContain('REMOVE #I');

    const invalidRes = await handler(
      createEvent('PUT', '/lists/myFamilyList/items/item-1', { imageId: '../bad' })
    );
    expect(invalidRes.statusCode).toBe(400);
    expect(sendSpy).toHaveBeenCalledTimes(2);
  });
});
