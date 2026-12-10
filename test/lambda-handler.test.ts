jest.mock('uuid', () => ({
  v4: () => 'mock-uuid',
}));

import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { handler } from '../lambda/index.js';

function createPutEvent(path: string, body: Record<string, unknown>): APIGatewayProxyEvent {
  return {
    path,
    httpMethod: 'PUT',
    headers: {},
    body: JSON.stringify(body),
  } as unknown as APIGatewayProxyEvent;
}

describe('lambda handler PUT __sheets__ 保護', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('削除済みの追加シートへの名前変更は ConditionExpression 付きで 404 を返すこと', async () => {
    const sendSpy = jest.spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command: unknown) => {
      const updateCmd = command as UpdateCommand;
      expect(updateCmd.input.ConditionExpression).toBe(
        'attribute_exists(listId) AND attribute_exists(itemId)'
      );
      const err = new Error('The conditional request failed');
      err.name = 'ConditionalCheckFailedException';
      throw err;
    });

    const result = await handler(createPutEvent('/lists/__sheets__/items/deleted-sheet-id', { text: '薬局' }));

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(result.statusCode).toBe(404);
  });

  test('デフォルトシート（myFamilyList）の名前変更は初回 Upsert のため ConditionExpression なしで 200 を返すこと', async () => {
    const sendSpy = jest.spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command: unknown) => {
      const updateCmd = command as UpdateCommand;
      expect(updateCmd.input.ConditionExpression).toBeUndefined();
      return { Attributes: { listId: '__sheets__', itemId: 'myFamilyList', text: 'スーパー' } } as never;
    });

    const result = await handler(createPutEvent('/lists/__sheets__/items/myFamilyList', { text: 'スーパー' }));

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(result.statusCode).toBe(200);
  });

  test('削除済みの通常アイテムへの PUT は ConditionExpression 付きで 404 を返すこと', async () => {
    const sendSpy = jest.spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command: unknown) => {
      const updateCmd = command as UpdateCommand;
      expect(updateCmd.input.ConditionExpression).toBe(
        'attribute_exists(listId) AND attribute_exists(itemId)'
      );
      const err = new Error('The conditional request failed');
      err.name = 'ConditionalCheckFailedException';
      throw err;
    });

    const result = await handler(createPutEvent('/lists/myFamilyList/items/deleted-item', { done: true }));

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(result.statusCode).toBe(404);
  });
});
