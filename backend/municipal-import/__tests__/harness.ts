import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { GetObjectCommandOutput } from '@aws-sdk/client-s3';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { UpdateCommandInput } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, expect, vi } from 'vite-plus/test';
import { z } from 'zod';
import api from '../../../shared/constants/api.json';
import { MS_PER_SECOND } from '../../../shared/constants/cost';
import { EARTH_RADIUS_M, MAX_LONGITUDE } from '../../../shared/constants/geo';
import { STATUS_OK } from '../../../shared/constants/http';
import {
  MUNICIPAL_MATCH_DISTANCE_M,
  MUNICIPAL_MAX_STATIONS,
  MUNICIPAL_WRITE_INTERVAL_MS,
} from '../../../shared/constants/municipal';
import municipal from '../../../shared/constants/municipal.json';
import type { handler as handlerOfModule } from '../handler';

// The outside of the municipal import, faked (docs/SOURCES.md, "Running it"): the cities (`fetch`), the private bucket
// (S3), the spots table, the geocode cache and the counters (DynamoDB), the clock and the Lambda's time left. The
// list of sources is the default export of `sources.json`, swapped here for the one each scenario wants.

const listHolder = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('../sources.json', () => ({ default: listHolder.list }));

export const NOW = new Date('2026-12-02T03:00:00.000Z');

export const SETTINGS = {
  SPOTS_TABLE: 'sw-spots',
  IMPORT_BUCKET: 'sw-municipal-import',
  GEOCODE_CACHE_TABLE: 'sw-geocode-cache',
  COUNTERS_TABLE: 'sw-counters',
} as const;
export const FILES_PREFIX = municipal.files_prefix;
export const BASELINE_KEY = municipal.baseline_key;

/** The Lambda's own timeout, which is what a run has when it starts (infra/app, `api.json`). */
const DEFAULT_TIME_LEFT_MS = api.municipal_import.timeout_seconds * MS_PER_SECOND;
/** The longest a fake run may last before it is called stuck: every station written, one a second, and a full timeout more. */
const MAX_FAKE_RUN_MS = MUNICIPAL_MAX_STATIONS * MUNICIPAL_WRITE_INTERVAL_MS + DEFAULT_TIME_LEFT_MS;

export const s3Mock = mockClient(S3Client);
export const dbMock = mockClient(DynamoDBDocumentClient);

// ---- the world the faked services share

export interface Assignment {
  value: unknown;
  /** `if_not_exists(attribute, value)`: kept when the row already has it. */
  onlyIfAbsent: boolean;
}
export interface UpdateRecord {
  id: string;
  at: number;
  remaining: number;
  set: Record<string, Assignment>;
}
export interface RequestRecord {
  url: string;
  at: number;
  remaining: number;
  headers: Headers;
  signal: AbortSignal | null | undefined;
}
export type Reply = (url: URL, init?: RequestInit) => Response | Promise<Response>;
export type Row = Record<string, unknown>;

export interface World {
  /** The text of `municipal-spots.geojson`, or none yet (`NoSuchKey`). */
  storedFile: string | undefined;
  /** An S3 error other than `NoSuchKey` when the stored file is read. */
  storedFileError: Error | undefined;
  /** What the owner dropped under `files/`, by file name. */
  files: Map<string, Uint8Array>;
  /** The bucket's answer for a dropped file has no `ContentLength` field, as S3's may not (IMP-03). */
  leaveOutContentLength: boolean;
  /** The `spots` table, as the import's own `UpdateCommand`s leave it. */
  table: Map<string, Row>;
  cache: Map<string, Row>;
  cachePuts: Row[];
  updates: UpdateRecord[];
  gets: { Bucket: string | undefined; Key: string | undefined }[];
  puts: { at: number }[];
  requests: RequestRecord[];
  /** `update` and `file`, in the order they happened. */
  order: string[];
  /** A call that no scenario expects (another bucket, another table, a route nobody served). */
  unexpected: string[];
  remaining: () => number;
  routes: { prefix: string; reply: Reply }[];
}

const freshWorld = (): World => ({
  storedFile: undefined,
  storedFileError: undefined,
  files: new Map(),
  leaveOutContentLength: false,
  table: new Map(),
  cache: new Map(),
  cachePuts: [],
  updates: [],
  gets: [],
  puts: [],
  requests: [],
  order: [],
  unexpected: [],
  remaining: () => Number.POSITIVE_INFINITY,
  routes: [],
});
export const world: World = freshWorld();

/** Forgets what the last run did, keeps what the services hold (the stored file, the table, the cache). */
export function clearLogs(): void {
  world.updates = [];
  world.gets = [];
  world.puts = [];
  world.requests = [];
  world.order = [];
  world.cachePuts = [];
  dbMock.resetHistory();
  s3Mock.resetHistory();
}

// ---- DynamoDB: an UpdateCommand is read and applied to a map

/** The text after `SET`, or a finding when the update is anything else. */
function setBody(expression: string): string {
  const keyword = 'SET';
  const trimmed = expression.trim();
  const afterKeyword = trimmed.slice(keyword.length);
  const isSet =
    trimmed.slice(0, keyword.length).toUpperCase() === keyword &&
    afterKeyword.trimStart() !== afterKeyword;
  if (!isSet) throw new Error(`the update is not a plain SET: ${expression}`);
  return afterKeyword;
}

/** The comma-separated parts of a `SET`, leaving the commas inside brackets alone. */
function topLevelParts(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at < text.length; at++) {
    if (text[at] === '(') depth++;
    else if (text[at] === ')') depth--;
    else if (text[at] === ',' && depth === 0) {
      parts.push(text.slice(start, at));
      start = at + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((each) => each.trim()).filter((each) => each !== '');
}

/** One `#name = :value` or `#name = if_not_exists(#name, :value)`. */
function readAssignment(
  part: string,
  nameOf: (token: string) => string,
  valueOf: (token: string) => unknown
): [string, Assignment] {
  const equals = part.indexOf('=');
  const attribute = nameOf(part.slice(0, equals).trim());
  const right = part.slice(equals + 1).trim();
  const call = 'if_not_exists(';
  if (right.toLowerCase().startsWith(call) && right.endsWith(')')) {
    const [path, token, ...rest] = right
      .slice(call.length, -1)
      .split(',')
      .map((piece) => piece.trim());
    expect(rest, `if_not_exists of ${attribute} has two arguments`).toEqual([]);
    expect(nameOf(path), `if_not_exists of ${attribute}`).toBe(attribute);
    return [attribute, { value: valueOf(token), onlyIfAbsent: true }];
  }
  if (right.startsWith(':')) return [attribute, { value: valueOf(right), onlyIfAbsent: false }];
  throw new Error(`the update sets ${attribute} to something unreadable: ${right}`);
}

/** The `SET` of an update, by attribute: a plain value or `if_not_exists`. Anything else is a finding. */
function assignmentsOf(input: UpdateCommandInput): Record<string, Assignment> {
  const body = setBody(input.UpdateExpression ?? '');
  const names = input.ExpressionAttributeNames ?? {};
  const values = input.ExpressionAttributeValues ?? {};
  const nameOf = (token: string): string => names[token] ?? token;
  const valueOf = (token: string): unknown => {
    if (!(token in values)) throw new Error(`the update has no value ${token}`);
    return values[token];
  };
  return Object.fromEntries(
    topLevelParts(body).map((part) => readAssignment(part, nameOf, valueOf))
  );
}

function fakeDynamo(): void {
  dbMock.reset();
  dbMock.on(UpdateCommand).callsFake((input: UpdateCommandInput) => {
    if (input.TableName !== SETTINGS.SPOTS_TABLE) {
      world.unexpected.push(`an update of ${String(input.TableName)}`);
      return {};
    }
    const id = String(input.Key?.spot_id);
    let set: Record<string, Assignment>;
    try {
      set = assignmentsOf(input);
    } catch (error) {
      world.unexpected.push(error instanceof Error ? error.message : String(error));
      throw error;
    }
    world.updates.push({ id, at: Date.now(), remaining: world.remaining(), set });
    world.order.push('update');
    const row = world.table.get(id) ?? { spot_id: id };
    for (const [attribute, { value, onlyIfAbsent }] of Object.entries(set)) {
      if (!(onlyIfAbsent && attribute in row)) row[attribute] = value;
    }
    world.table.set(id, row);
    return {};
  });
  dbMock.on(GetCommand).callsFake((input: { TableName?: string; Key?: Row }) => {
    if (input.TableName !== SETTINGS.GEOCODE_CACHE_TABLE) {
      world.unexpected.push(`a read of ${String(input.TableName)}`);
      return {};
    }
    return { Item: world.cache.get(String(input.Key?.query)) };
  });
  dbMock.on(PutCommand).callsFake((input: { TableName?: string; Item?: Row }) => {
    if (input.TableName === SETTINGS.GEOCODE_CACHE_TABLE && input.Item !== undefined) {
      world.cache.set(String(input.Item.query), input.Item);
      world.cachePuts.push(input.Item);
    } else if (input.TableName !== SETTINGS.COUNTERS_TABLE) {
      world.unexpected.push(`a write to ${String(input.TableName)}`);
    }
    return {};
  });
}

// ---- S3: the private bucket

const missingKey = () =>
  new NoSuchKey({ message: 'The specified key does not exist.', $metadata: {} });

function answerWith(bytes: Uint8Array): GetObjectCommandOutput {
  const Body = {
    transformToByteArray: () => Promise.resolve(bytes),
    transformToString: () => Promise.resolve(new TextDecoder().decode(bytes)),
  } as unknown as GetObjectCommandOutput['Body'];
  return world.leaveOutContentLength
    ? { Body, $metadata: {} }
    : { Body, ContentLength: bytes.length, $metadata: {} };
}

function fakeS3(): void {
  s3Mock.reset();
  s3Mock.on(GetObjectCommand).callsFake((input: { Bucket?: string; Key?: string }) => {
    world.gets.push({ Bucket: input.Bucket, Key: input.Key });
    if (input.Bucket !== SETTINGS.IMPORT_BUCKET) {
      world.unexpected.push(`a read from the bucket ${String(input.Bucket)}`);
      throw missingKey();
    }
    if (input.Key === BASELINE_KEY) {
      if (world.storedFileError !== undefined) throw world.storedFileError;
      if (world.storedFile === undefined) throw missingKey();
      return answerWith(new TextEncoder().encode(world.storedFile));
    }
    const name = input.Key?.startsWith(FILES_PREFIX)
      ? input.Key.slice(FILES_PREFIX.length)
      : undefined;
    const bytes = name === undefined ? undefined : world.files.get(name);
    if (bytes === undefined) throw missingKey();
    return answerWith(bytes);
  });
  s3Mock
    .on(PutObjectCommand)
    .callsFake((input: { Bucket?: string; Key?: string; Body?: unknown }) => {
      if (input.Bucket !== SETTINGS.IMPORT_BUCKET || input.Key !== BASELINE_KEY) {
        world.unexpected.push(`a write to ${String(input.Bucket)}/${String(input.Key)}`);
        return {};
      }
      const { Body } = input;
      world.storedFile = Body instanceof Uint8Array ? new TextDecoder().decode(Body) : String(Body);
      world.puts.push({ at: Date.now() });
      world.order.push('file');
      return {};
    });
}

// ---- the cities (and the geocoder): `fetch`

export function serve(prefix: string, reply: Reply): void {
  world.routes = world.routes.filter((route) => route.prefix !== prefix);
  world.routes.push({ prefix, reply });
}

export const json = (body: unknown, status = STATUS_OK): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export const requestsTo = (prefix: string): RequestRecord[] =>
  world.requests.filter((request) => request.url.startsWith(prefix));

function makeFetch(): typeof fetch {
  return vi.fn<typeof fetch>(async (input, init) => {
    const href = new URL(input instanceof Request ? input.url : String(input)).href;
    world.requests.push({
      url: href,
      at: Date.now(),
      remaining: world.remaining(),
      headers: new Headers(init?.headers),
      signal: init?.signal,
    });
    const route = world.routes.find(({ prefix }) => href.startsWith(prefix));
    if (route === undefined) {
      world.unexpected.push(`a request to ${href}`);
      throw new TypeError('fetch failed');
    }
    return route.reply(new URL(href), init);
  });
}

// ---- setting up and tearing down, once per test file

export function installWorld(): void {
  beforeEach(() => {
    Object.assign(process.env, SETTINGS, { AWS_REGION: 'eu-north-1' });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(NOW);
    Object.assign(world, freshWorld());
    fakeS3();
    fakeDynamo();
    vi.stubGlobal('fetch', makeFetch());
    // AbortSignal.timeout runs on a timer the fake clock does not own: give it one it does
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) => {
      const timer = new AbortController();
      setTimeout(() => {
        timer.abort(new DOMException('The operation timed out.', 'TimeoutError'));
      }, milliseconds);
      return timer.signal;
    });
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation(() => undefined);
    }
  });

  afterEach(() => {
    const unexpected = world.unexpected;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    expect(unexpected, 'calls no scenario expects').toEqual([]);
  });
}

// ---- running the handler

const resultSchema = z.object({
  sources: z.array(
    z.object({
      id: z.string(),
      outcome: z.enum(['loaded', 'refused', 'failed', 'unfinished']),
      stations: z.number(),
      reason: z.string().optional(),
      bad_rows: z.array(z.object({ row: z.number(), reason: z.string() })),
    })
  ),
  written: z.number(),
  unwritten: z.number(),
});
export type RunResult = z.infer<typeof resultSchema>;

export const outcomeOf = (result: RunResult, id: string): RunResult['sources'][number] => {
  const entry = result.sources.find((source) => source.id === id);
  if (entry === undefined) throw new Error(`the run names no source ${id}`);
  return entry;
};

/** Moves the fake clock until the promise settles: the import waits between writes and lookups. */
async function settle<T>(run: Promise<T>): Promise<T> {
  // an object, so the checker does not take a flag that only a callback sets for a constant
  const state = { settled: false };
  const markSettled = () => {
    state.settled = true;
  };
  void run.then(markSettled, markSettled);
  let waited = 0;
  while (!state.settled) {
    // No timer waits: the run is busy with real work (unzipping a spreadsheet), which takes a
    // slower machine more turns. The clock must not move meanwhile, or the run is out of time.
    if (vi.getTimerCount() === 0) {
      await new Promise((resolve) => setImmediate(resolve));
      continue;
    }
    if (waited > MAX_FAKE_RUN_MS) throw new Error('the run did not finish');
    await vi.advanceTimersByTimeAsync(MUNICIPAL_WRITE_INTERVAL_MS);
    waited += MUNICIPAL_WRITE_INTERVAL_MS;
  }
  return run;
}

export interface RunOptions {
  event?: { accept_drop?: string };
  /** What `getRemainingTimeInMillis()` says when the run starts; it falls with the fake clock. */
  timeLeftMs?: number;
}

/** One run of the handler, with the list of sources and the clock as given; rejects when the handler does. */
export async function runImport(sources: unknown[], options: RunOptions = {}): Promise<RunResult> {
  // the mock's module is made once and keeps this one array, so the list is swapped inside it
  listHolder.list.splice(0, listHolder.list.length, ...sources);
  vi.resetModules();
  const { handler } = await import('../handler');
  const deadline = Date.now() + (options.timeLeftMs ?? DEFAULT_TIME_LEFT_MS);
  world.remaining = () => deadline - Date.now();
  const event = (options.event ?? {}) as unknown;
  const context = { getRemainingTimeInMillis: world.remaining } as unknown as Parameters<
    typeof handlerOfModule
  >[1];
  return resultSchema.parse(await settle(Promise.resolve(handler(event, context))));
}

// ---- the stored file, as a member of the run would read it

const storedFileSchema = z.object({
  features: z.array(
    z.object({
      id: z.string().optional(),
      geometry: z.object({ coordinates: z.tuple([z.number(), z.number()]) }),
      properties: z.record(z.string(), z.unknown()).default({}),
    })
  ),
  sources: z.record(
    z.string(),
    z.object({ url: z.string(), permission: z.string(), fetched_at: z.string().nullable() })
  ),
});
const storedPropertiesSchema = z.object({
  id: z.string(),
  name: z.string(),
  address: z.string(),
  source: z.string(),
  precision: z.string(),
  status: z.string(),
});
export interface Stored extends z.infer<typeof storedPropertiesSchema> {
  lat: number;
  lng: number;
}

function readStoredFile() {
  if (world.storedFile === undefined) throw new Error('no file was written');
  return storedFileSchema.parse(JSON.parse(world.storedFile) as unknown);
}

/** Every feature of the stored file (the removed ones too), sorted by id. */
export function stored(): Stored[] {
  return readStoredFile()
    .features.map((feature) => {
      const [lng, lat] = feature.geometry.coordinates;
      return { ...storedPropertiesSchema.parse({ ...feature, ...feature.properties }), lat, lng };
    })
    .toSorted((a, b) => a.id.localeCompare(b.id));
}
export const storedOf = (source: string): Stored[] =>
  stored().filter((station) => station.source === source);
export const storedSources = () => readStoredFile().sources;

/** When a source was fetched, as the file says it (UTC); fails when it says nothing or not a time. */
export function fetchedAt(id: string): number {
  const at = storedSources()[id]?.fetched_at;
  if (typeof at !== 'string' || !at.endsWith('Z'))
    throw new Error(`${id} has no UTC fetched_at: ${String(at)}`);
  const time = Date.parse(at);
  if (Number.isNaN(time)) throw new Error(`${id} has a fetched_at that is no time: ${at}`);
  return time;
}

export function storedBy(address: string): Stored {
  const found = stored().find((station) => station.address === address);
  if (found === undefined) throw new Error(`no station at ${address} in the file`);
  return found;
}

export const updatesOf = (id: string): UpdateRecord[] =>
  world.updates.filter((update) => update.id === id);
export const valueOf = (update: UpdateRecord, attribute: string): unknown =>
  update.set[attribute]?.value;

// ---- sources: the rows of `sources.json` (docs/SOURCES.md, "Source kinds")

const base = (id: string, kind: string, permission = 'granted') => ({
  id,
  municipality: { he: `עיריית ${id}`, en: `City of ${id}` },
  kind,
  permission,
  last_checked: '2026-11-19',
});
export const urlOf = (id: string) => `https://data.${id}.example/cats.geojson`;
export const layerOf = (id: string) =>
  `https://gis.${id}.example/arcgis/rest/services/Cats/MapServer/0`;

export type Extra = Record<string, unknown>;
export const geojsonSource = (id: string, extra: Extra = {}) => ({
  ...base(id, 'geojson'),
  url: urlOf(id),
  fields: { name: 'name', address: 'address' },
  ...extra,
});
export const arcgisSource = (id: string, extra: Extra = {}) => ({
  ...base(id, 'arcgis'),
  url: layerOf(id),
  fields: { name: 'name', address: 'address' },
  ...extra,
});
export const csvSource = (id: string, file: string, extra: Extra = {}) => ({
  ...base(id, 'csv'),
  file,
  fields: { name: 'שם', address: 'כתובת', x: 'x', y: 'y' },
  coordinates: 'wgs84',
  precision: 'source_point',
  ...extra,
});
export const addressListSource = (
  id: string,
  file: string,
  bounds: { south: number; west: number; north: number; east: number },
  extra: Extra = {}
) => ({
  ...base(id, 'address_list'),
  file,
  fields: { address: 'כתובת' },
  bounds,
  ...extra,
});
export const noneSource = (id: string) => base(id, 'none', 'unknown');

// ---- stations: what a source says, and the answers of the map servers

export interface StationSpec {
  name?: string;
  address: string;
  lat: number;
  lng: number;
  oid?: number;
}
export const METRES_PER_DEGREE = (Math.PI * EARTH_RADIUS_M) / MAX_LONGITUDE;

const ORIGIN = { lat: 31, lng: 34.5 };
/** Stations in rows of this many, each this far from the next: far from the match distance, so none is taken for another. */
const GRID_COLUMNS = MUNICIPAL_MATCH_DISTANCE_M;
const GRID_SPACING_M = MUNICIPAL_MATCH_DISTANCE_M * MUNICIPAL_MATCH_DISTANCE_M;
const spacingInDegrees = GRID_SPACING_M / METRES_PER_DEGREE;
/** Station `index` of a grid inside Israel; every index is its own point, and its own name and address. */
export const spec = (index: number, override: Partial<StationSpec> = {}): StationSpec => ({
  name: `עמדה ${String(index)}`,
  address: `רחוב ${String(index)}`,
  lat: ORIGIN.lat + Math.floor(index / GRID_COLUMNS) * spacingInDegrees,
  lng: ORIGIN.lng + (index % GRID_COLUMNS) * spacingInDegrees,
  ...override,
});
export const specs = (count: number, from = 0): StationSpec[] =>
  Array.from({ length: count }, (_, at) => spec(from + at));
/** The station, that many metres to the north. */
export const northOf = (station: StationSpec, metres: number): StationSpec => ({
  ...station,
  lat: station.lat + metres / METRES_PER_DEGREE,
});

export const featureOf = (station: StationSpec) => ({
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [station.lng, station.lat] },
  properties: {
    ...(station.oid === undefined ? {} : { oid: station.oid }),
    ...(station.name === undefined ? {} : { name: station.name }),
    address: station.address,
  },
});
export const featureCollection = (
  stations: StationSpec[],
  extra: Record<string, unknown> = {}
) => ({
  type: 'FeatureCollection',
  features: stations.map(featureOf),
  ...extra,
});

/** The source `id` (a geojson one) answers with these stations, from now on. */
export function serveStations(id: string, stations: StationSpec[]): void {
  serve(urlOf(id), () => json(featureCollection(stations)));
}

// ---- files the owner drops in the bucket

export const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

export function toCsv(rows: string[][], delimiter = ','): string {
  const cell = (value: string): string =>
    /["\n\r]/.test(value) || value.includes(delimiter) ? `"${value.replaceAll('"', '""')}"` : value;
  return `${rows.map((row) => row.map(cell).join(delimiter)).join('\n')}\n`;
}

export function dropFile(name: string, content: string | Uint8Array): void {
  world.files.set(name, typeof content === 'string' ? utf8(content) : content);
}
