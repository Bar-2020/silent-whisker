import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import {
  BINARY_RADIX,
  EARTH_RADIUS_M,
  GEO_CELL_LENGTH,
  GEOHASH_ALPHABET,
  GEOHASH_AXES,
  MAX_LATITUDE,
  MAX_LONGITUDE,
} from '../../../shared/constants/geo';
import { TERMS_VERSION } from '../../../shared/constants/profile';
import {
  CUSTOM_SPOT_DATA_SOURCE,
  FOOD_WINDOW_HOURS,
  MS_PER_HOUR,
  ORANGE_FROM_WINDOW_FRACTION,
  SPOT_ID_MAX_LENGTH,
  SPOT_STATUSES,
} from '../../../shared/constants/spot';
import spotIndex from '../../../shared/constants/spot-index.json';
import { geoCellOfPoint } from '../../../shared/geo/geo-cells';
import { msAgo, NOW } from '../../../shared/__tests__/need-colors-table';
import type { ApiEvent } from '../api.types';
import type { SpotRow } from '../schemas/spot-row.schema';
import type { UserRow } from '../schemas/user-row.schema';

/**
 * The fakes of the three read routes (docs/API.md "The read routes"): a `users` table and a `spots` table with the
 * two indexes the routes read, answering as DynamoDB does (projections, pages, key limits), and the events and rows
 * the tests build. The made-up data is Hebrew, Arabic, Russian, emoji and direction marks, as TESTING.md asks.
 */

export const dbMock = mockClient(DynamoDBDocumentClient);

export const USERS = 'users';
export const SPOTS = 'spots';
/** The two indexes of the `spots` table (docs/DATA.md): the map reads one, search the other. */
export const MAP_INDEX = 'geo_cell';
export const SEARCH_INDEX = 'spot_status';

/** The time of the golden tables (`need-colors-table.ts`): every age in the tests counts back from it. */
export { msAgo, NOW };
export const NOW_MS = Date.parse(NOW);

export const MEMBER_ID = 'member-1';
export const OTHER_MEMBER_ID = 'member-2';
export const ADMIN_ID = 'admin-1';

export type Item = Record<string, unknown>;

// ---- who asks

export const memberRow = (over: Partial<UserRow> = {}): UserRow => ({
  user_id: MEMBER_ID,
  status: 'active',
  show_google_photo: false,
  is_admin: false,
  cats_helped: 0,
  feedings: 0,
  waters: 0,
  created_at: '2026-10-01T08:00:00.000Z',
  display_name: 'דנה לוי',
  terms_version: TERMS_VERSION,
  terms_accepted_at: '2026-10-01T08:00:00.000Z',
  ...over,
});

export const adminRow = (over: Partial<UserRow> = {}): UserRow =>
  memberRow({ user_id: ADMIN_ID, is_admin: true, ...over });

/** What the authorizer puts on an event for a valid ID token. */
export const claimsOf = (sub = MEMBER_ID, extra: Record<string, string> = {}) => ({
  sub,
  token_use: 'id',
  ...extra,
});

export interface EventOptions {
  /** The verified claims; `null` is a call that arrives with none. */
  claims?: Record<string, string> | null;
  query?: Record<string, string>;
  /** The query as it was sent, when it is not what `query` gives (a parameter sent twice). */
  rawQuery?: string;
  /** The `{id}` of `GET /spots/{id}`. */
  id?: string;
}

/** An API Gateway HTTP API event of one of the read routes, signed in as `MEMBER_ID` unless told otherwise. */
export function readEvent({
  claims = claimsOf(),
  query,
  rawQuery,
  id,
}: EventOptions = {}): ApiEvent {
  const event = {
    requestContext: { authorizer: claims === null ? undefined : { jwt: { claims } } },
    ...(query === undefined
      ? {}
      : {
          queryStringParameters: query,
          rawQueryString: rawQuery ?? new URLSearchParams(query).toString(),
        }),
    ...(id === undefined ? {} : { pathParameters: { id } }),
  };
  return event;
}

export const bodyOf = (result: { body: string }): unknown => JSON.parse(result.body);

// ---- the tables

export interface IndexQuery {
  index: string;
  /** The value the key condition asked for: a cell, or a `spot_status`. */
  key: string;
}

export interface FakeTables {
  users: Map<string, Item>;
  spots: Map<string, Item>;
  /** Every query of an index, in order. */
  queries: IndexQuery[];
  /** Rows an index query answers with at most; every row at once when `undefined`. */
  pageSize: number | undefined;
}

class FakeValidationError extends Error {
  override name = 'ValidationException';
}

/**
 * DynamoDB's refusals of a key: empty, not a text, or too long. The real limit is far above a spot id, but an id
 * longer than `SPOT_ID_MAX_LENGTH` is no spot (D-142), so the fake refuses it: a handler must not send it to the table.
 */
function checkedKey(value: unknown): string {
  if (typeof value !== 'string' || value === '') {
    throw new FakeValidationError('a key attribute cannot hold an empty or non-text value');
  }
  if (value.length > SPOT_ID_MAX_LENGTH) {
    throw new FakeValidationError('the key is longer than a spot id may be');
  }
  return value;
}

interface GetInput {
  TableName?: string;
  Key?: Record<string, unknown>;
}

interface QueryInput {
  TableName?: string;
  IndexName?: string;
  ConsistentRead?: boolean;
  ScanIndexForward?: boolean;
  ExpressionAttributeValues?: Record<string, unknown>;
  ExclusiveStartKey?: Record<string, unknown>;
}

const MAP_FIELDS = new Set(['spot_id', 'geo_cell', ...spotIndex.map_fields]);
const SEARCH_FIELDS = new Set(['spot_id', 'spot_status', 'created_at', ...spotIndex.search_fields]);

/** What an index holds of a row: only its projection, and no field that is unset. */
function projected(row: Item, fields: Set<string>): Item {
  const kept = Object.fromEntries(Object.entries(row).filter(([name]) => fields.has(name)));
  return JSON.parse(JSON.stringify(kept)) as Item;
}

/** The value a key condition asks for: the one text in the values that can be a cell, or a spot status. */
function keyOfQuery(index: string, values: Record<string, unknown> = {}): string {
  const texts = Object.values(values).filter((value): value is string => typeof value === 'string');
  const isCell = (text: string) =>
    text.length === GEO_CELL_LENGTH &&
    Array.from(text).every((letter) => GEOHASH_ALPHABET.includes(letter));
  const candidates = texts.filter((text) =>
    index === MAP_INDEX ? isCell(text) : SPOT_STATUSES.some((status) => status === text)
  );
  if (candidates.length !== 1) {
    throw new Error(`cannot tell what the query of ${index} asks for: ${JSON.stringify(values)}`);
  }
  return candidates[0];
}

/**
 * Installs the fake tables on `dbMock` and gives them back empty: a `Get` of `users` or `spots` by its key, a `Query` of
 * the two indexes of `spots`. Anything else (a scan, a write, another table) makes the call throw, so a handler that
 * reads or writes more than the docs allow fails.
 */
export function installFakeTables(): FakeTables {
  dbMock.reset();
  const state: FakeTables = {
    users: new Map(),
    spots: new Map(),
    queries: [],
    pageSize: undefined,
  };
  dbMock.on(GetCommand).callsFake((input: GetInput) => getItem(state, input));
  dbMock.on(QueryCommand).callsFake((input: QueryInput) => queryIndex(state, input));
  return state;
}

function getItem(state: FakeTables, input: GetInput) {
  if (input.TableName !== USERS && input.TableName !== SPOTS) {
    throw new Error(`a read of the table ${String(input.TableName)}`);
  }
  const table = input.TableName === USERS ? state.users : state.spots;
  const keyName = input.TableName === USERS ? 'user_id' : 'spot_id';
  const entries = Object.entries(input.Key ?? {});
  if (entries.length !== 1 || entries[0][0] !== keyName) {
    throw new FakeValidationError(`the key of ${input.TableName} is ${keyName}`);
  }
  const found = table.get(checkedKey(entries[0][1]));
  return { Item: found === undefined ? undefined : (JSON.parse(JSON.stringify(found)) as Item) };
}

/** What each index keys on and holds of a row. */
const INDEXES = {
  [MAP_INDEX]: { keyField: 'geo_cell', fields: MAP_FIELDS },
  [SEARCH_INDEX]: { keyField: 'spot_status', fields: SEARCH_FIELDS },
};

/** The index a query asks for, or a throw for a query the docs do not allow. */
function indexOfQuery(input: QueryInput) {
  const name = input.IndexName;
  if (input.TableName !== SPOTS || (name !== MAP_INDEX && name !== SEARCH_INDEX)) {
    throw new Error(`a query of ${String(input.TableName)} / ${String(name)}`);
  }
  if (input.ConsistentRead === true) {
    throw new FakeValidationError('a consistent read of an index');
  }
  return { name, ...INDEXES[name] };
}

/** The rows after `startAfter`, at most `pageSize` of them, and whether more follow. */
function pageOf(rows: Item[], startAfter: unknown, pageSize: number | undefined) {
  const from =
    startAfter === undefined ? 0 : rows.findIndex((row) => row.spot_id === startAfter) + 1;
  const page = rows.slice(from, pageSize === undefined ? undefined : from + pageSize);
  return { page, more: from + page.length < rows.length };
}

function queryIndex(state: FakeTables, input: QueryInput) {
  const { name, keyField, fields } = indexOfQuery(input);
  const key = keyOfQuery(name, input.ExpressionAttributeValues);
  state.queries.push({ index: name, key });
  const matching = [...state.spots.values()].filter((row) => row[keyField] === key);
  if (name === SEARCH_INDEX) {
    matching.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    if (input.ScanIndexForward === false) matching.reverse();
  }
  const { page, more } = pageOf(matching, input.ExclusiveStartKey?.spot_id, state.pageSize);
  const last = page.at(-1);
  return {
    Items: page.map((row) => projected(row, fields)),
    Count: page.length,
    ...(more && last !== undefined
      ? { LastEvaluatedKey: projected(last, new Set(['spot_id', keyField, 'created_at'])) }
      : {}),
  };
}

export const putUser = (tables: FakeTables, row: UserRow): void => {
  tables.users.set(row.user_id, { ...row });
};

export const putSpot = (tables: FakeTables, row: SpotRow): void => {
  tables.spots.set(row.spot_id, { ...row });
};

/** Every call of the fake that read the `spots` table, by `Get` or by `Query`. */
export const spotsTableCalls = (): number =>
  [...dbMock.commandCalls(GetCommand), ...dbMock.commandCalls(QueryCommand)].filter(
    (call) => call.args[0].input.TableName === SPOTS
  ).length;

/** Calls that were neither a `Get` nor a `Query`: none may happen on a read route (a write, a scan, a batch). */
export const callsOtherThanReads = (): number =>
  dbMock.calls().length -
  dbMock.commandCalls(GetCommand).length -
  dbMock.commandCalls(QueryCommand).length;

/** The names of the tables the routes touched. */
export const tablesTouched = (): string[] =>
  [
    ...new Set(
      [...dbMock.commandCalls(GetCommand), ...dbMock.commandCalls(QueryCommand)].map((call) =>
        String(call.args[0].input.TableName)
      )
    ),
  ].toSorted();

// ---- the spots

let counter = 0;
const ULID_PREFIX = '01JE';

/** A new id each time, with no dot and no slash, as the ids the app makes. */
function newSpotId(): string {
  counter += 1;
  return ULID_PREFIX + String(counter);
}

export interface Point {
  lat: number;
  lng: number;
}

/** A spot in the middle of Tel Aviv: the others are put relative to it. */
export const HERE: Point = { lat: 32.0853, lng: 34.7818 };

export type Timers = Pick<
  SpotRow,
  'last_fed_at' | 'last_fed_amount' | 'last_watered_at' | 'food_empty_at' | 'water_empty_at'
>;

/** The need colours of D-14, as the timers of a row (an unset one is absent in a row). */
export const GREY: Partial<Timers> = {};
export const GREEN: Partial<Timers> = {
  last_fed_at: msAgo(MS_PER_HOUR),
  last_fed_amount: 'full',
  last_watered_at: msAgo(MS_PER_HOUR),
};
export const ORANGE: Partial<Timers> = {
  ...GREEN,
  last_fed_at: msAgo(FOOD_WINDOW_HOURS.full * ORANGE_FROM_WINDOW_FRACTION * MS_PER_HOUR),
};
export const RED: Partial<Timers> = {
  ...GREEN,
  last_fed_at: msAgo((FOOD_WINDOW_HOURS.full + 1) * MS_PER_HOUR),
};

/** A stored row; `geo_cell` is that of its point, as the writers make it. */
export function spotRow(over: Partial<SpotRow> = {}): SpotRow {
  const base: SpotRow = {
    spot_id: newSpotId(),
    spot_name: 'רחוב הרצל',
    address: 'הרצל 1, תל אביב-יפו',
    lat: HERE.lat,
    lng: HERE.lng,
    active: true,
    data_source: CUSTOM_SPOT_DATA_SOURCE,
    spot_status: 'approved',
    geo_cell: geoCellOfPoint(HERE),
    created_at: '2026-11-01T08:00:00.000Z',
    inactive_requested: false,
    chat_paused: false,
    removed_photo_keys: [],
    ...over,
  };
  const point = { lat: base.lat, lng: base.lng };
  return { ...base, geo_cell: over.geo_cell ?? geoCellOfPoint(point) };
}

/** A city station: a municipal source id and a point, no creator. */
export const stationRow = (over: Partial<SpotRow> = {}): SpotRow =>
  spotRow({
    spot_id: `tel_aviv-${newSpotId()}`,
    data_source: 'tel_aviv',
    point_precision: 'source_point',
    ...over,
  });

/** A custom spot of `created_by` (the member of the test unless told otherwise). */
export const customRow = (over: Partial<SpotRow> = {}): SpotRow =>
  spotRow({ created_by: MEMBER_ID, ...over });

// ---- places on the ground

const METRES_PER_DEGREE = (EARTH_RADIUS_M * Math.PI) / MAX_LONGITUDE;

/** The point `north` and `east` metres from `from` (a metre is a hundred-thousandth of a degree, near enough). */
export function moved(from: Point, north: number, east = 0): Point {
  const shrink = Math.cos((from.lat * Math.PI) / MAX_LONGITUDE);
  return {
    lat: from.lat + north / METRES_PER_DEGREE,
    lng: from.lng + east / (METRES_PER_DEGREE * shrink),
  };
}

/** The phone's position as the query parameters of a read. */
export function positionQuery(position?: { lat: number; lng: number; accuracy_m?: number }) {
  if (position === undefined) return {};
  return {
    lat: String(position.lat),
    lng: String(position.lng),
    ...(position.accuracy_m === undefined ? {} : { accuracy_m: String(position.accuracy_m) }),
  };
}

// ---- the cell grid (docs/DATA.md: a geohash cut to `GEO_CELL_LENGTH`)

// The bits of a geohash are shared by the two axes, longitude first
const BITS_PER_CHARACTER = Math.log2(GEOHASH_ALPHABET.length);
const TOTAL_BITS = GEO_CELL_LENGTH * BITS_PER_CHARACTER;
const LONGITUDE_BITS = Math.ceil(TOTAL_BITS / GEOHASH_AXES);
const LATITUDE_BITS = Math.floor(TOTAL_BITS / GEOHASH_AXES);

export const CELL_WIDTH = (MAX_LONGITUDE + MAX_LONGITUDE) / BINARY_RADIX ** LONGITUDE_BITS;
export const CELL_HEIGHT = (MAX_LATITUDE + MAX_LATITUDE) / BINARY_RADIX ** LATITUDE_BITS;
/** The south edge of a grid row and the west edge of a grid column; both are exact numbers. */
export const latAt = (row: number): number => -MAX_LATITUDE + row * CELL_HEIGHT;
export const lngAt = (column: number): number => -MAX_LONGITUDE + column * CELL_WIDTH;
export const rowOf = (lat: number): number => Math.floor((lat + MAX_LATITUDE) / CELL_HEIGHT);
export const columnOf = (lng: number): number => Math.floor((lng + MAX_LONGITUDE) / CELL_WIDTH);

/** Half a cell: the middle of a cell. */
const HALF = 1 / BINARY_RADIX;

/** From the middle of one cell to the middle of another: exactly `rows` by `columns` cells, and the cells it covers. */
export function boxOfCells(rows: number, columns: number, from: Point = HERE) {
  const row = rowOf(from.lat);
  const column = columnOf(from.lng);
  const centres = Array.from({ length: rows }, (_, down) =>
    Array.from({ length: columns }, (__, across) => ({
      lat: latAt(row + down + HALF),
      lng: lngAt(column + across + HALF),
    }))
  ).flat();
  return {
    bbox: [
      latAt(row + HALF),
      lngAt(column + HALF),
      latAt(row + rows - HALF),
      lngAt(column + columns - HALF),
    ].join(','),
    centres,
    cells: centres.map((centre) => geoCellOfPoint(centre)),
  };
}

/** A box of `degrees` around a point (by default half a cell, so at most 2 by 2 cells), as the query text `south,west,north,east`. */
export function bboxAround(point: Point, degrees = CELL_HEIGHT * HALF): string {
  return [point.lat - degrees, point.lng - degrees, point.lat + degrees, point.lng + degrees].join(
    ','
  );
}
