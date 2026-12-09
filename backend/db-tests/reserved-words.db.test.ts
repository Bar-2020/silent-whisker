import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import aws from '../../shared/constants/aws.json';
import spotIndex from '../../shared/constants/spot-index.json';
import { spotSchema } from '../../shared/schemas/spot.schema';
import { spotRowSchema } from '../shared/schemas/spot-row.schema';

// DATA-06, D-119: DynamoDB Local accepts every field and key name of `spots` in an expression with no alias

const TERRAFORM_DIR = resolve(__dirname, '../../infra/app');

/** The attribute and key names of the `spots` table and its indexes, as Terraform writes them. */
function spotsTableNames(): string[] {
  const terraform = readdirSync(TERRAFORM_DIR)
    .filter((file) => file.endsWith('.tf'))
    .map((file) => readFileSync(join(TERRAFORM_DIR, file), 'utf8'))
    .join('\n');
  const body = /resource "aws_dynamodb_table" "spots" \{([\s\S]*?)\n\}/.exec(terraform)?.[1] ?? '';
  return [
    ...body.matchAll(/\b(?:hash_key|range_key|attribute_name)\s*=\s*"([^"]+)"/g),
    ...body.matchAll(/\battribute\s*\{[^}]*?\bname\s*=\s*"([^"]+)"/g),
  ].map((match) => match[1]);
}

const client = new DynamoDBClient({
  endpoint: 'http://localhost:8000',
  region: aws.selected_region,
  credentials: { accessKeyId: 'localtest', secretAccessKey: 'localtest' },
});
const db = DynamoDBDocumentClient.from(client);
const TableName = `reserved-words-${process.pid}-${Date.now()}`;

beforeAll(async () => {
  await client.send(
    new CreateTableCommand({
      TableName,
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
      AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
      BillingMode: 'PAY_PER_REQUEST',
    })
  );
  await waitUntilTableExists({ client, maxWaitTime: 30 }, { TableName });
});

afterAll(async () => {
  await client.send(new DeleteTableCommand({ TableName }));
  client.destroy();
});

// No ExpressionAttributeNames: the name stands in the expression as the code would write it
const setWithoutAlias = (name: string) =>
  db.send(
    new UpdateCommand({
      TableName,
      Key: { pk: 'reserved-words' },
      UpdateExpression: `SET ${name} = :v`,
      ExpressionAttributeValues: { ':v': 'x' },
    })
  );

const names = [
  ...new Set([
    ...Object.keys(spotRowSchema.shape),
    ...Object.keys(spotSchema.shape),
    ...spotIndex.map_fields,
    ...spotsTableNames(),
  ]),
];

describe('the names of the spots table, its schemas and its index', () => {
  it('finds the keys of the table and its indexes', () => {
    expect(spotsTableNames()).toEqual(
      expect.arrayContaining(['spot_id', 'geo_cell', 'spot_status', 'created_at'])
    );
  });

  it.each(names)('%s is accepted with no alias', async (name) => {
    await expect(setWithoutAlias(name)).resolves.toBeDefined();
  });

  // Shows the engine enforces the rule, so the check above cannot pass for nothing
  it.each(['name', 'status', 'source'])('%s is refused as a reserved word', async (name) => {
    await expect(setWithoutAlias(name)).rejects.toMatchObject({ name: 'ValidationException' });
    await expect(setWithoutAlias(name)).rejects.toThrow(/reserved keyword/i);
  });
});
