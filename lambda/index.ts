import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, GetCommand, UpdateCommand, QueryCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { v4 as uuidv4 } from 'uuid'; // itemId生成用
import { FEEDBACK_RATE_LIMIT_LIST_ID, handleFeedbackRequest } from './feedback.js';
import { IMAGES_META_LIST_ID, handleImagesRequest, isValidImageId } from './images.js';
import {
    NOTIFY_QUEUE_LIST_ID,
    NOTIFY_STATE_LIST_ID,
    ScheduledNotificationEvent,
    enqueueItemNotificationBestEffort,
    flushNotificationQueue,
    isScheduledNotificationEvent,
} from './notifications.js';
import { extractBearerToken } from './auth.js';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

// DynamoDBテーブル名 (環境変数で渡される想定)
const TABLE_NAME = process.env.TABLE_NAME || 'KaimonoList';

/**
 * CloudWatch Logs に Authorization トークン等の機密ヘッダーが出力されないようマスクする
 */
function redactSensitiveHeaders(
    headers?: Record<string, string | undefined> | null
): Record<string, string | undefined> {
    if (!headers) return {};
    const sanitized: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(headers)) {
        sanitized[key] = key.toLowerCase() === 'authorization' ? '[REDACTED]' : value;
    }
    return sanitized;
}

export const handler = async (
    event: APIGatewayProxyEvent | ScheduledNotificationEvent
): Promise<APIGatewayProxyResult> => {
    // EventBridge 定期起動による LINE まとめ通知フラッシュ
    if (isScheduledNotificationEvent(event)) {
        const result = await flushNotificationQueue({
            docClient,
            tableName: TABLE_NAME,
        });
        console.log('Notification flush result:', JSON.stringify(result));
        return {
            statusCode: 200,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(result),
        };
    }

    const sanitizedHeaders = redactSensitiveHeaders(event.headers);
    console.log("Received request:", JSON.stringify({
        path: event.path,
        httpMethod: event.httpMethod,
        headers: sanitizedHeaders,
    }));

    // Log LINE User ID if present
    const lineUserId = event.headers?.['X-Line-User-Id'] || event.headers?.['x-line-user-id'];
    if (lineUserId) {
        console.log("LINE User ID:", lineUserId);
    }

    try {
        const path = event.path;
        const httpMethod = event.httpMethod;

        // URLパスからリストIDと項目IDを抽出
        const pathParts = path.split('/').filter(part => part !== '');
        let listId: string | undefined;
        let itemId: string | undefined;

        // CORS プリフライト（/lists, /feedback 共通）
        if (httpMethod === 'OPTIONS') {
            return {
                statusCode: 200,
                headers: {
                    'Access-Control-Allow-Origin': '*',
                    'Access-Control-Allow-Headers': 'Content-Type,X-Line-User-Id,Authorization',
                    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS'
                },
                body: ''
            };
        }

        // アプリ内改善提案フォーム（POST /feedback）
        if (pathParts[0] === 'feedback' && pathParts.length === 1) {
            if (httpMethod === 'POST') {
                return await handleFeedbackRequest(event, {
                    docClient,
                    tableName: TABLE_NAME,
                });
            }
            return {
                statusCode: 405,
                headers: { 'Access-Control-Allow-Origin': '*' },
                body: JSON.stringify({ message: 'Method Not Allowed' }),
            };
        }

        // 画像ライブラリ・アップロード API（/images, /images/upload-url, /images/{imageId}, /images/{imageId}/confirm）
        if (pathParts[0] === 'images') {
            return await handleImagesRequest(event, pathParts, {
                docClient,
                tableName: TABLE_NAME,
            });
        }

        // パス構造: /lists (GET, POST)
        //            /lists/{listId} (GET, DELETE)
        //            /lists/{listId}/items (POST)
        //            /lists/{listId}/items/{itemId} (GET, PUT, DELETE)

        if (pathParts[0] === 'lists') {
            if (pathParts.length > 1) {
                listId = pathParts[1];
            }
            if (pathParts.length > 3 && pathParts[2] === 'items') {
                itemId = pathParts[3];
            }
            // 内部予約 listId（レート制限・画像メタデータ・通知キュー/状態）への無認証外部アクセスを遮断
            if (
                listId === FEEDBACK_RATE_LIMIT_LIST_ID ||
                listId === IMAGES_META_LIST_ID ||
                listId === NOTIFY_QUEUE_LIST_ID ||
                listId === NOTIFY_STATE_LIST_ID
            ) {
                return {
                    statusCode: 403,
                    headers: { 'Access-Control-Allow-Origin': '*' },
                    body: JSON.stringify({ message: 'Forbidden' }),
                };
            }
        } else {
            return {
                statusCode: 404,
                headers: { 'Access-Control-Allow-Origin': '*' },
                body: JSON.stringify({ message: 'Not Found' }),
            };
        }

        switch (httpMethod) {
            // --- リスト全体または特定のリストの全項目を取得 ---
            case 'GET':
                if (listId && !itemId) {
                    // 特定のリストの全項目を取得
                    const command = new QueryCommand({
                        TableName: TABLE_NAME,
                        KeyConditionExpression: "listId = :listId",
                        ExpressionAttributeValues: {
                            ":listId": listId
                        }
                    });
                    const { Items } = await docClient.send(command);
                    return {
                        statusCode: 200,
                        headers: { 'Access-Control-Allow-Origin': '*' },
                        body: JSON.stringify(Items || []),
                    };
                } else if (!listId && !itemId) {
                    // 全てのリストを識別するAPIは今回は作成しない (listIdを固定するか、ユーザーIDを使う想定のため)
                    // ここは空で返すか、400エラーが適切
                    return {
                        statusCode: 400,
                        headers: { 'Access-Control-Allow-Origin': '*' },
                        body: JSON.stringify({ message: 'Missing listId for GET operation' }),
                    };
                } else if (listId && itemId) {
                    // 特定の項目を取得 (GET /lists/{listId}/items/{itemId})
                    const command = new GetCommand({
                        TableName: TABLE_NAME,
                        Key: { listId, itemId }
                    });
                    const { Item } = await docClient.send(command);
                    if (Item) {
                        return {
                            statusCode: 200,
                            headers: { 'Access-Control-Allow-Origin': '*' },
                            body: JSON.stringify(Item),
                        };
                    } else {
                        return {
                            statusCode: 404,
                            headers: { 'Access-Control-Allow-Origin': '*' },
                            body: JSON.stringify({ message: 'Item not found' }),
                        };
                    }
                }
                break;

            // --- 項目をリストに追加 ---
            case 'POST':
                if (listId && pathParts[2] === 'items' && !itemId) {
                    const body = JSON.parse(event.body || '{}');
                    if (
                        body.imageId !== undefined &&
                        body.imageId !== null &&
                        body.imageId !== '' &&
                        !isValidImageId(body.imageId)
                    ) {
                        return {
                            statusCode: 400,
                            headers: { 'Access-Control-Allow-Origin': '*' },
                            body: JSON.stringify({ message: 'Invalid imageId format' }),
                        };
                    }
                    const newItem: Record<string, unknown> = {
                        listId,
                        itemId: uuidv4(), // 新しい項目IDを生成
                        text: body.text,
                        done: false,
                        ...(isValidImageId(body.imageId) ? { imageId: body.imageId } : {}),
                        createdAt: new Date().toISOString(),
                        updatedAt: new Date().toISOString(),
                    };
                    const command = new PutCommand({
                        TableName: TABLE_NAME,
                        Item: newItem,
                    });
                    await docClient.send(command);

                    // 家族認証付きの新規アイテム追加は LINE まとめ通知キューへ登録（ベストエフォート）
                    await enqueueItemNotificationBestEffort(event, {
                        docClient,
                        tableName: TABLE_NAME,
                        sheetId: listId,
                        targetItemId: String(newItem.itemId),
                        action: 'added',
                    });

                    return {
                        statusCode: 201,
                        headers: { 'Access-Control-Allow-Origin': '*' },
                        body: JSON.stringify(newItem),
                    };
                } else if (!listId) {
                    // リストの新規作成は今回対象外
                    return {
                        statusCode: 400,
                        headers: { 'Access-Control-Allow-Origin': '*' },
                        body: JSON.stringify({ message: 'Missing listId for POST operation on items' }),
                    };
                }
                break;

            // --- 項目を更新 ---
            case 'PUT':
                if (listId && itemId) {
                    const body = JSON.parse(event.body || '{}');
                    const setParts: string[] = [];
                    const removeParts: string[] = [];
                    const expressionAttributeNames: { [key: string]: string } = {
                        '#U': 'updatedAt',
                    };
                    const expressionAttributeValues: { [key: string]: any } = {};

                    if (body.text !== undefined) {
                        setParts.push('#T = :text');
                        expressionAttributeValues[':text'] = body.text;
                        expressionAttributeNames['#T'] = 'text';
                    }
                    if (body.done !== undefined) {
                        setParts.push('#D = :done');
                        expressionAttributeValues[':done'] = body.done;
                        expressionAttributeNames['#D'] = 'done';
                    }
                    if (body.imageId !== undefined) {
                        if (body.imageId === null || body.imageId === '') {
                            removeParts.push('#I');
                            expressionAttributeNames['#I'] = 'imageId';
                        } else if (isValidImageId(body.imageId)) {
                            setParts.push('#I = :imageId');
                            expressionAttributeNames['#I'] = 'imageId';
                            expressionAttributeValues[':imageId'] = body.imageId;
                        } else {
                            return {
                                statusCode: 400,
                                headers: { 'Access-Control-Allow-Origin': '*' },
                                body: JSON.stringify({ message: 'Invalid imageId format' }),
                            };
                        }
                    }

                    setParts.push('#U = :updatedAt');
                    expressionAttributeValues[':updatedAt'] = new Date().toISOString();

                    const updateExpression = [
                        `SET ${setParts.join(', ')}`,
                        ...(removeParts.length > 0 ? [`REMOVE ${removeParts.join(', ')}`] : []),
                    ].join(' ');

                    // 購入済み（done=true）から未購入（done=false）への復活かを判定するため事前状態を確認
                    let wasPreviouslyDone = false;
                    if (
                        listId !== '__sheets__' &&
                        body.done === false &&
                        extractBearerToken(event.headers)
                    ) {
                        try {
                            const prevRes = await docClient.send(
                                new GetCommand({
                                    TableName: TABLE_NAME,
                                    Key: { listId, itemId },
                                })
                            );
                            wasPreviouslyDone = prevRes.Item?.done === true;
                        } catch {
                            wasPreviouslyDone = false;
                        }
                    }

                    // デフォルトシート（__sheets__/myFamilyList）の初回 Upsert を除き、存在しないキーへの更新で削除済み項目が復活するのを防ぐ
                    const allowUpsert = listId === '__sheets__' && itemId === 'myFamilyList';

                    const command = new UpdateCommand({
                        TableName: TABLE_NAME,
                        Key: { listId, itemId },
                        UpdateExpression: updateExpression,
                        ExpressionAttributeNames: expressionAttributeNames,
                        ExpressionAttributeValues: expressionAttributeValues,
                        ...(!allowUpsert
                            ? { ConditionExpression: 'attribute_exists(listId) AND attribute_exists(itemId)' }
                            : {}),
                        ReturnValues: "ALL_NEW", // 更新後のアイテムを返す
                    });
                    try {
                        const { Attributes } = await docClient.send(command);
                        if (wasPreviouslyDone && body.done === false) {
                            await enqueueItemNotificationBestEffort(event, {
                                docClient,
                                tableName: TABLE_NAME,
                                sheetId: listId,
                                targetItemId: itemId,
                                action: 'reactivated',
                            });
                        }
                        return {
                            statusCode: 200,
                            headers: { 'Access-Control-Allow-Origin': '*' },
                            body: JSON.stringify(Attributes),
                        };
                    } catch (updateError: any) {
                        if (updateError?.name === 'ConditionalCheckFailedException') {
                            return {
                                statusCode: 404,
                                headers: { 'Access-Control-Allow-Origin': '*' },
                                body: JSON.stringify({ message: 'Item not found' }),
                            };
                        }
                        throw updateError;
                    }
                }
                break;

            // --- 項目を削除 ---
            case 'DELETE':
                if (listId && itemId) {
                    const command = new DeleteCommand({
                        TableName: TABLE_NAME,
                        Key: { listId, itemId },
                    });
                    await docClient.send(command);
                    return {
                        statusCode: 204, // No Content
                        headers: { 'Access-Control-Allow-Origin': '*' },
                        body: '',
                    };
                } else if (listId && !itemId) {
                    // リストID指定でリスト全体を削除 (今回は未実装、必要なら追加)
                    return {
                        statusCode: 400,
                        headers: { 'Access-Control-Allow-Origin': '*' },
                        body: JSON.stringify({ message: 'Delete entire list not supported in this version' }),
                    };
                }
                break;

            default:
                return {
                    statusCode: 405,
                    headers: { 'Access-Control-Allow-Origin': '*' },
                    body: JSON.stringify({ message: 'Method Not Allowed' }),
                };
        }
    } catch (error: any) {
        console.error("Error:", error);
        return {
            statusCode: 500,
            headers: { 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({ message: error.message || 'Internal Server Error' }),
        };
    }

    // ここに到達しないはずだが、念のため
    return {
        statusCode: 500,
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ message: 'Unhandled API path or method' }),
    };
};
