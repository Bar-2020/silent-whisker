import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import {
  BatchGetCommand,
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactGetCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import spotIndex from '../../../shared/constants/spot-index.json';
import { SPOT_ID_MAX_LENGTH } from '../../../shared/constants/spot';
import {
  applyUpdate,
  type ExpressionContext,
  meetsCondition,
  type StoredItem as Item,
} from './fake-dynamodb-expressions';
import { dbMock, MAP_INDEX, SEARCH_INDEX, SPOTS, USERS } from './read-spots-fakes';

/**
 * The four tables the spot routes touch, as an in-memory DynamoDB: `Get`, `Put`, `Update` and `Query` of the two
 * indexes of `spots`, with the conditions really applied (so two requests at once cannot both pass, as in
 * docs/TESTING.md "Races are tests"). A command the docs do not allow the spot routes (scan, delete, batch,
 * transaction) throws. Each command runs in one step, as DynamoDB does one item, so a handler that reads and then writes
 * can be overtaken by another request, and one that writes conditionally cannot.
 */

// `users`, `spots` and the two indexes of `spots` (docs/DATA.md) are named in `read-spots-fakes.ts`
export const COUNTERS = 'daily_usage_counters';
export const CACHE = 'geocode_cache';

const KEY_OF_TABLE: Partial<Record<string, string>> = {
  [USERS]: 'user_id',
  [SPOTS]: 'spot_id',
  [COUNTERS]: 'key',
  [CACHE]: 'query',
};

function keyNameOf(table: string): string {
  const name = KEY_OF_TABLE[table];
  if (name === undefined) throw new Error(`the table ${table} is not one these routes use`);
  return name;
}

export type CommandKind = 'get' | 'put' | 'update' | 'query';

export interface CommandRecord {
  kind: CommandKind;
  table: string;
  index?: string;
  input: DatabaseInput;
}

/** A fault: the first (or every) command it matches throws `error` and changes nothing. */
export interface Fault {
  when: (command: CommandRecord) => boolean;
  error: Error;
  /** Throw once and then stop matching. */
  once?: boolean;
}

export interface FakeDatabase {
  users: Map<string, Item>;
  spots: Map<string, Item>;
  counters: Map<string, Item>;
  cache: Map<string, Item>;
  /** Every command that was sent, in order, and the table it was for. */
  commands: CommandRecord[];
  /** Commands that fail as the test says (a crash, a table that is gone). */
  faults: Fault[];
  /** Rows an index query answers with at most; every row at once when `undefined`. */
  pageSize: number | undefined;
}

export interface DatabaseInput {
  TableName?: string;
  IndexName?: string;
  Key?: Record<string, unknown>;
  Item?: Item;
  ConsistentRead?: boolean;
  ScanIndexForward?: boolean;
  Limit?: number;
  ExclusiveStartKey?: Record<string, unknown>;
  ConditionExpression?: string;
  UpdateExpression?: string;
  FilterExpression?: string;
  KeyConditionExpression?: string;
  ProjectionExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Record<string, unknown>;
  ReturnValues?: string;
}

class FakeValidationError extends Error {
  override name = 'ValidationException';
}

const conditionFailed = () =>
  new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} });

/** A copy, as the real service gives one, with no attribute that is `undefined`. */
function copyOf<T>(value: T): T {
  if (value instanceof Set) return new Set(value) as T;
  if (Array.isArray(value)) return value.map((entry: unknown) => copyOf(entry)) as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .map(([name, entry]) => [name, copyOf(entry)])
    ) as T;
  }
  return value;
}

const MAP_FIELDS = new Set(['spot_id', 'geo_cell', ...spotIndex.map_fields]);
const STATUS_FIELDS = new Set(['spot_id', 'spot_status', 'created_at', ...spotIndex.search_fields]);
interface IndexShape {
  keyField: string;
  fields: Set<string>;
  sortField: string;
}
const INDEXES: Partial<Record<string, IndexShape>> = {
  [MAP_INDEX]: { keyField: 'geo_cell', fields: MAP_FIELDS, sortField: 'spot_id' },
  [SEARCH_INDEX]: { keyField: 'spot_status', fields: STATUS_FIELDS, sortField: 'created_at' },
};

function tableOf(db: FakeDatabase, name: unknown): Map<string, Item> {
  if (name === USERS) return db.users;
  if (name === SPOTS) return db.spots;
  if (name === COUNTERS) return db.counters;
  if (name === CACHE) return db.cache;
  throw new Error(`a command for the table ${String(name)}, which these routes do not use`);
}

/** DynamoDB's refusals of a key: empty, not a text, or (for a spot) too long to be an id. */
function keyOf(table: string, key: Record<string, unknown> | undefined): string {
  const keyName = keyNameOf(table);
  const entries = Object.entries(key ?? {});
  if (entries.length !== 1 || entries[0][0] !== keyName) {
    throw new FakeValidationError(`the key of ${table} is ${keyName}`);
  }
  const value = entries[0][1];
  if (typeof value !== 'string' || value === '') {
    throw new FakeValidationError('a key attribute cannot hold an empty or non-text value');
  }
  if (table === SPOTS && value.length > SPOT_ID_MAX_LENGTH) {
    throw new FakeValidationError('the key is longer than a spot id may be');
  }
  return value;
}

const contextOf = (input: DatabaseInput): ExpressionContext => ({
  names: input.ExpressionAttributeNames,
  values: input.ExpressionAttributeValues,
});

function returned(input: DatabaseInput, old: Item | undefined, next: Item): { Attributes?: Item } {
  if (input.ReturnValues === 'ALL_OLD') return old === undefined ? {} : { Attributes: copyOf(old) };
  if (input.ReturnValues === 'ALL_NEW' || input.ReturnValues === 'UPDATED_NEW') {
    return { Attributes: copyOf(next) };
  }
  return {};
}

function runGet(db: FakeDatabase, input: DatabaseInput) {
  const table = String(input.TableName);
  const rows = tableOf(db, table);
  const found = rows.get(keyOf(table, input.Key));
  return { Item: found === undefined ? undefined : copyOf(found) };
}

function runPut(db: FakeDatabase, input: DatabaseInput) {
  const table = String(input.TableName);
  const rows = tableOf(db, table);
  const item = input.Item;
  if (item === undefined) throw new FakeValidationError('a put with no item');
  const key = keyOf(table, { [keyNameOf(table)]: item[keyNameOf(table)] });
  const old = rows.get(key);
  if (!meetsCondition(input.ConditionExpression, old, contextOf(input))) throw conditionFailed();
  rows.set(key, copyOf(item));
  return returned(input, old, item);
}

function runUpdate(db: FakeDatabase, input: DatabaseInput) {
  const table = String(input.TableName);
  const rows = tableOf(db, table);
  const key = keyOf(table, input.Key);
  const old = rows.get(key);
  if (!meetsCondition(input.ConditionExpression, old, contextOf(input))) throw conditionFailed();
  const keyName = keyNameOf(table);
  const next = {
    ...applyUpdate(input.UpdateExpression ?? '', old ?? { [keyName]: key }, contextOf(input)),
    [keyName]: key,
  };
  rows.set(key, copyOf(next));
  return returned(input, old, next);
}

/** The attributes a projection expression names, or `undefined` for all of them. */
function projectionOf(input: DatabaseInput): Set<string> | undefined {
  if (input.ProjectionExpression === undefined) return undefined;
  return new Set(
    input.ProjectionExpression.split(',').map((token) => {
      const name = token.trim();
      return name.startsWith('#') ? (input.ExpressionAttributeNames?.[name] ?? name) : name;
    })
  );
}

function indexOfQuery(input: DatabaseInput): IndexShape {
  const index = INDEXES[input.IndexName ?? ''];
  if (input.TableName !== SPOTS || index === undefined) {
    throw new Error(
      `the docs allow no query of ${String(input.TableName)} by "${String(input.IndexName)}"`
    );
  }
  // DynamoDB refuses a strongly consistent read of an index
  if (input.ConsistentRead === true) throw new FakeValidationError('ConsistentRead on an index');
  return index;
}

/** The rows of the index the key condition selects, as the index holds them (only its projected fields), in order. */
function rowsOfIndex(db: FakeDatabase, input: DatabaseInput, index: IndexShape): Item[] {
  const context = contextOf(input);
  const rows = [...db.spots.values()]
    .filter((row) => row[index.keyField] !== undefined)
    .map((row) =>
      copyOf(Object.fromEntries(Object.entries(row).filter(([field]) => index.fields.has(field))))
    )
    .filter((row) => meetsCondition(input.KeyConditionExpression, row, context))
    .toSorted(
      (a, b) =>
        String(a[index.sortField]).localeCompare(String(b[index.sortField])) ||
        String(a.spot_id).localeCompare(String(b.spot_id))
    );
  return input.ScanIndexForward === false ? rows.reverse() : rows;
}

function runQuery(db: FakeDatabase, input: DatabaseInput) {
  const index = indexOfQuery(input);
  const matching = rowsOfIndex(db, input, index);
  const startAfter = input.ExclusiveStartKey?.spot_id;
  const from =
    startAfter === undefined ? 0 : matching.findIndex((row) => row.spot_id === startAfter) + 1;
  const sizes = [input.Limit, db.pageSize].filter((size): size is number => size !== undefined);
  const page = matching.slice(from, sizes.length === 0 ? undefined : from + Math.min(...sizes));
  const last = page.at(-1);
  const kept = projectionOf(input);
  // A filter works on what the page read, after the limit, as DynamoDB's does
  const items = page
    .filter((row) => meetsCondition(input.FilterExpression, row, contextOf(input)))
    .map((row) =>
      kept === undefined
        ? row
        : Object.fromEntries(Object.entries(row).filter(([field]) => kept.has(field)))
    );
  return {
    Items: items,
    Count: items.length,
    ScannedCount: page.length,
    ...(from + page.length < matching.length && last !== undefined
      ? {
          LastEvaluatedKey: {
            spot_id: last.spot_id,
            [index.keyField]: last[index.keyField],
            created_at: last.created_at,
          },
        }
      : {}),
  };
}

/**
 * Installs the fake tables on the shared `dbMock` and gives them back empty. Anything but `Get`, `Put`, `Update` and the
 * two index `Query`s makes the call throw, so a handler that does more than the docs allow it fails.
 */
export function installFakeDatabase(): FakeDatabase {
  dbMock.reset();
  const db: FakeDatabase = {
    users: new Map(),
    spots: new Map(),
    counters: new Map(),
    cache: new Map(),
    commands: [],
    faults: [],
    pageSize: undefined,
  };

  /** Runs one command in one step: records it, lets a fault take it, then answers or throws as the table would. */
  const handle =
    <R>(kind: CommandKind, run: (input: DatabaseInput) => R) =>
    (input: DatabaseInput): Promise<R> => {
      const record: CommandRecord = {
        kind,
        table: String(input.TableName),
        index: input.IndexName,
        input,
      };
      db.commands.push(record);
      try {
        const fault = db.faults.find((candidate) => candidate.when(record));
        if (fault !== undefined) {
          if (fault.once === true) db.faults.splice(db.faults.indexOf(fault), 1);
          throw fault.error;
        }
        return Promise.resolve(run(input));
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    };

  dbMock.on(GetCommand).callsFake(handle('get', (input) => runGet(db, input)));
  dbMock.on(PutCommand).callsFake(handle('put', (input) => runPut(db, input)));
  dbMock.on(UpdateCommand).callsFake(handle('update', (input) => runUpdate(db, input)));
  dbMock.on(QueryCommand).callsFake(handle('query', (input) => runQuery(db, input)));
  const refuse = (what: string) => () =>
    Promise.reject(new Error(`${what}: the docs allow these routes none`));
  dbMock.on(ScanCommand).callsFake(refuse('a scan'));
  dbMock.on(DeleteCommand).callsFake(refuse('a delete'));
  dbMock.on(BatchWriteCommand).callsFake(refuse('a batch write'));
  dbMock.on(BatchGetCommand).callsFake(refuse('a batch read'));
  dbMock.on(TransactWriteCommand).callsFake(refuse('a transaction write'));
  dbMock.on(TransactGetCommand).callsFake(refuse('a transaction read'));
  return db;
}

/** The commands of one kind sent to one table, in order. */
export const commandsOf = (db: FakeDatabase, kind: CommandKind, table: string): CommandRecord[] =>
  db.commands.filter((command) => command.kind === kind && command.table === table);

/** A snapshot of a table, to compare before and after a refused request. */
export const snapshotOf = (rows: Map<string, Item>): string =>
  JSON.stringify([...rows.entries()].toSorted(([a], [b]) => a.localeCompare(b)));
