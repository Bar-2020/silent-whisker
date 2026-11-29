import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import aws from '../../shared/constants/aws.json';
import { WRITES_PER_DAY } from '../../shared/constants/limits';

// DATA-07, D-90, D-92: DynamoDB Local refuses a conditional write as the daily limits and claim rows need

const client = new DynamoDBClient({
  endpoint: 'http://localhost:8000',
  region: aws.selected_region,
  credentials: { accessKeyId: 'localtest', secretAccessKey: 'localtest' },
});
const db = DynamoDBDocumentClient.from(client);
const TableName = `conditional-write-${process.pid}-${Date.now()}`;

beforeAll(async () => {
  await client.send(
    new CreateTableCommand({
      TableName,
      KeySchema: [{ AttributeName: 'key', KeyType: 'HASH' }],
      AttributeDefinitions: [{ AttributeName: 'key', AttributeType: 'S' }],
      BillingMode: 'PAY_PER_REQUEST',
    })
  );
  await waitUntilTableExists({ client, maxWaitTime: 30 }, { TableName });
});

afterAll(async () => {
  await client.send(new DeleteTableCommand({ TableName }));
  client.destroy();
});

const read = async (key: string) =>
  (await db.send(new GetCommand({ TableName, Key: { key }, ConsistentRead: true }))).Item;

/** A daily counter: the amount is added only if the result stays within the limit, in the same write. */
const add = (key: string, amount: number, limit: number, expires_at: number) =>
  db.send(
    new UpdateCommand({
      TableName,
      Key: { key },
      UpdateExpression: 'ADD #count :amount SET expires_at = :expires',
      ConditionExpression: 'attribute_not_exists(#count) OR #count <= :room',
      ExpressionAttributeNames: { '#count': 'count' },
      ExpressionAttributeValues: {
        ':amount': amount,
        ':room': limit - amount,
        ':expires': expires_at,
      },
    })
  );

/** A claim row: written only if absent. */
const claim = (key: string, expires_at: number) =>
  db.send(
    new PutCommand({
      TableName,
      Item: { key, expires_at },
      ConditionExpression: 'attribute_not_exists(#key)',
      ExpressionAttributeNames: { '#key': 'key' },
    })
  );

const REFUSED = { name: 'ConditionalCheckFailedException' };

function outcomes(results: PromiseSettledResult<unknown>[]) {
  const refusals = results.flatMap((result) =>
    result.status === 'rejected' ? [result.reason as unknown] : []
  );
  for (const reason of refusals) expect(reason).toMatchObject(REFUSED);
  return { passed: results.length - refusals.length, refused: refusals.length };
}

describe('a daily counter', () => {
  it('passes up to the limit, then refuses every later write and changes nothing', async () => {
    const key = 'writes#member-one#2026-11-29';
    await add(key, WRITES_PER_DAY - 1, WRITES_PER_DAY, 1);
    await add(key, 1, WRITES_PER_DAY, 2);
    const full = await read(key);
    expect(full).toEqual({ key, count: WRITES_PER_DAY, expires_at: 2 });

    await expect(add(key, 1, WRITES_PER_DAY, 3)).rejects.toMatchObject(REFUSED);
    await expect(add(key, 1, WRITES_PER_DAY, 4)).rejects.toMatchObject(REFUSED);

    expect(await read(key)).toEqual(full);
  });

  it('lets exactly the limit pass out of many at once', async () => {
    const key = 'writes#member-two#2026-11-29';
    const limit = 5;

    const results = await Promise.allSettled(
      Array.from({ length: limit * 4 }, () => add(key, 1, limit, 1))
    );

    expect(outcomes(results)).toEqual({ passed: limit, refused: limit * 3 });
    expect(await read(key)).toMatchObject({ count: limit });
  });
});

describe('a claim row', () => {
  it('passes once, then refuses every later write and changes nothing', async () => {
    const key = 'photo#one-after-another';
    await claim(key, 1);

    await expect(claim(key, 2)).rejects.toMatchObject(REFUSED);
    await expect(claim(key, 3)).rejects.toMatchObject(REFUSED);

    expect(await read(key)).toEqual({ key, expires_at: 1 });
  });

  it('lets exactly one pass out of many at once', async () => {
    const key = 'photo#many-at-once';
    const tries = 20;

    const results = await Promise.allSettled(
      Array.from({ length: tries }, (_, index) => claim(key, index))
    );

    expect(outcomes(results)).toEqual({ passed: 1, refused: tries - 1 });
    const winner = results.findIndex((result) => result.status === 'fulfilled');
    expect(await read(key)).toEqual({ key, expires_at: winner });
  });
});
