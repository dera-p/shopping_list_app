import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { SSMClient } from '@aws-sdk/client-ssm';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { v4 as uuidv4 } from 'uuid';
import { authenticateFamilyRequest } from './auth.js';

export const IMAGES_META_LIST_ID = '__images__';
export const IMAGE_RETENTION_DAYS = 180;
export const IMAGE_RETENTION_SECONDS = IMAGE_RETENTION_DAYS * 24 * 60 * 60;
export const PRESIGNED_PUT_EXPIRES_SECONDS = 300;
export const PRESIGNED_GET_EXPIRES_SECONDS = 1800;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGE_LABEL_LENGTH = 50;
export const IMAGE_ID_PATTERN = /^[0-9a-fA-F-]{8,64}$/;

const CONTENT_TYPE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Content-Type': 'application/json',
};

/**
 * ブラウザからの Presigned PUT アップロードが AWS SDK v3 の自動 CRC32 署名（空ボディ扱い）で
 * 失敗しないよう、チェックサム計算を必須時のみに限定した S3Client を生成する
 */
export function createDefaultS3Client(
  overrides: ConstructorParameters<typeof S3Client>[0] = {}
): S3Client {
  return new S3Client({
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    ...overrides,
  });
}

const defaultS3Client = createDefaultS3Client();

export interface ImageRecord {
  listId: string;
  itemId: string;
  s3Key: string;
  contentType: string;
  label: string;
  status: 'pending' | 'ready';
  createdAt: string;
  expiresAt: number;
}

export interface ImageHandlerDependencies {
  docClient: DynamoDBDocumentClient;
  tableName: string;
  imagesBucketName?: string;
  s3Client?: Pick<S3Client, 'send'>;
  ssmClient?: Pick<SSMClient, 'send'>;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  presignFn?: typeof getSignedUrl;
  allowedUsersParamName?: string;
}

export interface ValidatedUploadRequest {
  contentType: string;
  extension: string;
  contentLength: number;
  label: string;
}

function sanitizeLabel(raw: string): string {
  return raw.replace(/[\r\n\t\x00-\x1F\x7F]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * imageId の形式を検証する（S3 キー・DynamoDB キーへの不正値混入を防止）
 */
export function isValidImageId(value: unknown): value is string {
  return typeof value === 'string' && IMAGE_ID_PATTERN.test(value);
}

/**
 * POST /images/upload-url のリクエストボディを検証する
 */
export function validateUploadUrlPayload(
  rawBody: string | null | undefined
): { ok: true; data: ValidatedUploadRequest } | { ok: false; message: string } {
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
  const contentType =
    typeof record.contentType === 'string' ? record.contentType.trim().toLowerCase() : '';
  const extension = Object.prototype.hasOwnProperty.call(CONTENT_TYPE_EXTENSIONS, contentType)
    ? CONTENT_TYPE_EXTENSIONS[contentType]
    : '';
  if (!extension) {
    return {
      ok: false,
      message: '対応している画像形式は JPEG / PNG / WebP のみです。',
    };
  }

  const contentLength = record.contentLength;
  if (
    typeof contentLength !== 'number' ||
    !Number.isInteger(contentLength) ||
    contentLength < 1 ||
    contentLength > MAX_IMAGE_BYTES
  ) {
    return {
      ok: false,
      message: `画像サイズは 1 バイト〜${Math.floor(MAX_IMAGE_BYTES / (1024 * 1024))}MB 以内にしてください。`,
    };
  }

  if (record.label !== undefined && typeof record.label !== 'string') {
    return { ok: false, message: '画像ラベルの形式が正しくありません。' };
  }
  const cleanedLabel = typeof record.label === 'string' ? sanitizeLabel(record.label) : '';
  if (cleanedLabel.length > MAX_IMAGE_LABEL_LENGTH) {
    return {
      ok: false,
      message: `画像ラベルは${MAX_IMAGE_LABEL_LENGTH}文字以内で指定してください。`,
    };
  }

  return {
    ok: true,
    data: {
      contentType,
      extension,
      contentLength,
      label: cleanedLabel || '写真',
    },
  };
}

/**
 * /images 系エンドポイントのルーティング・認証・S3/DynamoDB 連携を処理する
 * - GET    /images
 * - POST   /images/upload-url
 * - POST   /images/{imageId}/confirm
 * - DELETE /images/{imageId}
 */
export async function handleImagesRequest(
  event: APIGatewayProxyEvent,
  pathParts: string[],
  deps: ImageHandlerDependencies
): Promise<APIGatewayProxyResult> {
  const bucketName = (deps.imagesBucketName ?? process.env.IMAGES_BUCKET_NAME ?? '').trim();
  if (!bucketName) {
    console.error('IMAGES_BUCKET_NAME environment variable is not configured.');
    return {
      statusCode: 503,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        message: '画像機能の設定が完了していません。管理者に連絡してください。',
      }),
    };
  }

  const s3Client = deps.s3Client ?? defaultS3Client;
  const presignFn = deps.presignFn ?? getSignedUrl;
  const nowMs = (deps.nowFn ?? Date.now)();
  const nowSec = Math.floor(nowMs / 1000);

  // 全画像操作は家族限定（LIFF トークン検証＋SSM 許可 ID 照合）
  const auth = await authenticateFamilyRequest(event, {
    ssmClient: deps.ssmClient,
    fetchFn: deps.fetchFn,
    nowMs,
    allowedUsersParamName: deps.allowedUsersParamName,
  });
  if (!auth.ok) {
    return {
      statusCode: auth.statusCode,
      headers: CORS_HEADERS,
      body: JSON.stringify({ message: auth.message }),
    };
  }

  const method = event.httpMethod;

  // 1. GET /images — 過去 180 日以内の画像ライブラリ一覧と短寿命閲覧 URL を返す
  if (pathParts.length === 1 && method === 'GET') {
    const { Items } = await deps.docClient.send(
      new QueryCommand({
        TableName: deps.tableName,
        KeyConditionExpression: 'listId = :listId',
        ExpressionAttributeValues: {
          ':listId': IMAGES_META_LIST_ID,
        },
      })
    );

    const readyImages = ((Items ?? []) as ImageRecord[])
      .filter(
        (item) =>
          item.status === 'ready' &&
          typeof item.s3Key === 'string' &&
          item.s3Key.startsWith('images/') &&
          typeof item.expiresAt === 'number' &&
          item.expiresAt > nowSec
      )
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

    const images = await Promise.all(
      readyImages.map(async (item) => {
        const url = await presignFn(
          s3Client as S3Client,
          new GetObjectCommand({
            Bucket: bucketName,
            Key: item.s3Key,
          }),
          { expiresIn: PRESIGNED_GET_EXPIRES_SECONDS }
        );
        return {
          imageId: item.itemId,
          label: item.label || '写真',
          contentType: item.contentType,
          createdAt: item.createdAt,
          expiresAt: item.expiresAt,
          url,
        };
      })
    );

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        images,
        urlExpiresAt: new Date(nowMs + PRESIGNED_GET_EXPIRES_SECONDS * 1000).toISOString(),
      }),
    };
  }

  // 2. POST /images/upload-url — Presigned PUT URL を発行し pending メタデータを記録
  if (pathParts.length === 2 && pathParts[1] === 'upload-url' && method === 'POST') {
    const validated = validateUploadUrlPayload(event.body);
    if (!validated.ok) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({ message: validated.message }),
      };
    }

    const imageId = uuidv4();
    const s3Key = `images/${imageId}.${validated.data.extension}`;
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = nowSec + IMAGE_RETENTION_SECONDS;

    const record: ImageRecord = {
      listId: IMAGES_META_LIST_ID,
      itemId: imageId,
      s3Key,
      contentType: validated.data.contentType,
      label: validated.data.label,
      status: 'pending',
      createdAt,
      expiresAt,
    };

    await deps.docClient.send(
      new PutCommand({
        TableName: deps.tableName,
        Item: record,
      })
    );

    const uploadUrl = await presignFn(
      s3Client as S3Client,
      new PutObjectCommand({
        Bucket: bucketName,
        Key: s3Key,
        ContentType: validated.data.contentType,
        ContentLength: validated.data.contentLength,
      }),
      { expiresIn: PRESIGNED_PUT_EXPIRES_SECONDS }
    );

    return {
      statusCode: 201,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        imageId,
        uploadUrl,
        contentType: validated.data.contentType,
        expiresAt,
      }),
    };
  }

  // 3. POST /images/{imageId}/confirm — S3 実在確認のうえライブラリへ公開（ready）
  if (pathParts.length === 3 && pathParts[2] === 'confirm' && method === 'POST') {
    const imageId = pathParts[1];
    if (!isValidImageId(imageId)) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({ message: '不正な画像 ID です。' }),
      };
    }

    const { Item } = await deps.docClient.send(
      new GetCommand({
        TableName: deps.tableName,
        Key: { listId: IMAGES_META_LIST_ID, itemId: imageId },
      })
    );
    const existing = Item as ImageRecord | undefined;
    if (!existing || !existing.s3Key || existing.expiresAt <= nowSec) {
      return {
        statusCode: 404,
        headers: CORS_HEADERS,
        body: JSON.stringify({ message: '対象の画像が見つかりません。' }),
      };
    }

    // S3 への実アップロード完了とサイズ上限を確認してから ready へ遷移
    try {
      const head = await s3Client.send(
        new HeadObjectCommand({
          Bucket: bucketName,
          Key: existing.s3Key,
        })
      );
      if (typeof head.ContentLength === 'number' && head.ContentLength > MAX_IMAGE_BYTES) {
        return {
          statusCode: 400,
          headers: CORS_HEADERS,
          body: JSON.stringify({ message: '画像サイズが上限を超えています。' }),
        };
      }
    } catch {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({ message: '画像のアップロードが完了していません。' }),
      };
    }

    try {
      await deps.docClient.send(
        new UpdateCommand({
          TableName: deps.tableName,
          Key: { listId: IMAGES_META_LIST_ID, itemId: imageId },
          UpdateExpression: 'SET #S = :ready',
          ConditionExpression: 'attribute_exists(listId) AND attribute_exists(itemId)',
          ExpressionAttributeNames: { '#S': 'status' },
          ExpressionAttributeValues: { ':ready': 'ready' },
        })
      );
    } catch (err: any) {
      if (err?.name === 'ConditionalCheckFailedException') {
        return {
          statusCode: 404,
          headers: CORS_HEADERS,
          body: JSON.stringify({ message: '対象の画像が見つかりません。' }),
        };
      }
      throw err;
    }

    const url = await presignFn(
      s3Client as S3Client,
      new GetObjectCommand({
        Bucket: bucketName,
        Key: existing.s3Key,
      }),
      { expiresIn: PRESIGNED_GET_EXPIRES_SECONDS }
    );

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        image: {
          imageId: existing.itemId,
          label: existing.label || '写真',
          contentType: existing.contentType,
          createdAt: existing.createdAt,
          expiresAt: existing.expiresAt,
          url,
        },
        urlExpiresAt: new Date(nowMs + PRESIGNED_GET_EXPIRES_SECONDS * 1000).toISOString(),
      }),
    };
  }

  // 4. DELETE /images/{imageId} — ライブラリから画像を削除（S3 + DynamoDB）
  if (pathParts.length === 2 && method === 'DELETE') {
    const imageId = pathParts[1];
    if (!isValidImageId(imageId)) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({ message: '不正な画像 ID です。' }),
      };
    }

    const { Item } = await deps.docClient.send(
      new GetCommand({
        TableName: deps.tableName,
        Key: { listId: IMAGES_META_LIST_ID, itemId: imageId },
      })
    );
    const existing = Item as ImageRecord | undefined;
    if (!existing) {
      return {
        statusCode: 404,
        headers: CORS_HEADERS,
        body: JSON.stringify({ message: '対象の画像が見つかりません。' }),
      };
    }

    if (existing.s3Key && existing.s3Key.startsWith('images/')) {
      await s3Client.send(
        new DeleteObjectCommand({
          Bucket: bucketName,
          Key: existing.s3Key,
        })
      );
    }

    await deps.docClient.send(
      new DeleteCommand({
        TableName: deps.tableName,
        Key: { listId: IMAGES_META_LIST_ID, itemId: imageId },
      })
    );

    return {
      statusCode: 204,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: '',
    };
  }

  return {
    statusCode: 405,
    headers: CORS_HEADERS,
    body: JSON.stringify({ message: 'Method Not Allowed' }),
  };
}
