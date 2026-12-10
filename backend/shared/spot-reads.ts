import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient, QueryCommandInput } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';

/** Every item a query finds, page after page. */
export async function queryAll(
  db: DynamoDBDocumentClient,
  input: QueryCommandInput
): Promise<unknown[]> {
  const items: unknown[] = [];
  let startKey: QueryCommandInput['ExclusiveStartKey'];
  do {
    const page = await db.send(new QueryCommand({ ...input, ExclusiveStartKey: startKey }));
    items.push(...(page.Items ?? []));
    startKey = page.LastEvaluatedKey;
  } while (startKey !== undefined);
  return items;
}

/** A row read from the `spots` table, checked by its schema; a broken one names every wrong field. */
export function parseSpotItem<S extends z.ZodType>(schema: S, item: unknown): z.infer<S> {
  const result = schema.safeParse(item);
  if (!result.success) {
    const id = z.object({ spot_id: z.string() }).safeParse(item).data?.spot_id ?? '(no spot_id)';
    throw new Error(`The spots row ${id} is broken:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
