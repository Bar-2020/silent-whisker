import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { GetObjectCommandOutput } from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  CITY_FILES_FOLDER,
  CITY_LIST_MIN_PLACES,
  CITY_SOURCE_TIMEOUT_MS,
  CITY_SOURCE_URL,
  CITY_SOURCE_USER_AGENT,
} from '../../shared/constants/cities';
import { LANGUAGES } from '../../shared/constants/languages';
import { greatCircleDistanceMeters } from '../../shared/geo/great-circle-distance';
import { cityNamesSchema } from '../../shared/schemas/city-names.schema';
import type { handler as handlerOfModule } from './handler';

// INFRA-11, D-117: the monthly job that refreshes the city list, with a faked government source and a faked S3

const s3Mock = mockClient(S3Client);
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

const SITE_BUCKET = 'site-bucket';
const CODES = LANGUAGES.map(({ code }) => code);
const FILE_KEYS = CODES.map((code) => `${CITY_FILES_FOLDER}/${code}.json`).toSorted();
const LIST_KEY = `${CITY_FILES_FOLDER}/en.json`;

let handler: typeof handlerOfModule;

// ---- made-up government records and what the files must hold for them

const hasArabic = (code: number): boolean => code % 2 === 0;
const hasRussian = (code: number): boolean => code % 3 === 0;
const englishName = (code: number): string => `Place ${String(code)}`;

/** The Israeli grid numbers and the point of a Tel Aviv station on the city's own server (IMP-09, PROF-39). */
const GRID = { x: 178674.5, y: 666655.6 };
const GRID_POINT = { lat: 32.092482, lng: 34.772426 };
/** A position is good to this many metres (PROF-39). */
const POSITION_TOLERANCE_M = 15;

/** A place has grid numbers when its code is a multiple of 5, text instead of numbers at a multiple of 7, and none otherwise. */
const hasGrid = (code: number): boolean => code % 5 === 0;
const hasTextGrid = (code: number): boolean => !hasGrid(code) && code % 7 === 0;

function gridOf(code: number): { X: unknown; Y: unknown } {
  if (hasGrid(code)) return { X: GRID.x, Y: GRID.y };
  if (hasTextGrid(code)) return { X: 'not a number', Y: 'not a number' };
  return { X: null, Y: null };
}

/** `count` records with codes 1 to `count`, newest first (the source does not send them in order): English in capitals. */
function recordsOf(count: number) {
  return Array.from({ length: count }, (_, at) => count - at).map((code) => ({
    symbol_number: code,
    name_in_hebrew: `מקום ${String(code)}`,
    name_in_english: englishName(code).toUpperCase(),
    name_in_arabic: hasArabic(code) ? `مكان ${String(code)}` : null,
    name_in_russian: hasRussian(code) ? `Место ${String(code)}` : null,
    ...gridOf(code),
  }));
}

/** PROF-39: a place with good grid numbers has the point of those numbers, every other place has null. */
function expectPosition(code: number, position: readonly [number, number] | null): void {
  if (!hasGrid(code)) {
    expect(position, `place ${String(code)}`).toBeNull();
    return;
  }
  if (position === null) throw new Error(`place ${String(code)} has no position`);
  expect(
    greatCircleDistanceMeters({ lat: position[0], lng: position[1] }, GRID_POINT),
    `place ${String(code)}`
  ).toBeLessThanOrEqual(POSITION_TOLERANCE_M);
}

/**
 * The rows of one file for the codes 1 to `count`: [code, name in that language, English name], the places with a
 * Russian name first, then the others, each group in order of code, the same order in every file (PROF-33, D-117).
 * The position, the fourth item, is checked by `expectPosition`.
 */
function rowsOf(language: string, count: number): [number, string, string][] {
  const codes = Array.from({ length: count }, (_, at) => at + 1);
  const inOrder = [...codes.filter(hasRussian), ...codes.filter((code) => !hasRussian(code))];
  return inOrder.map((code) => {
    const english = englishName(code);
    const names: Record<string, string> = {
      he: `מקום ${String(code)}`,
      en: english,
      ar: hasArabic(code) ? `مكان ${String(code)}` : english,
      ru: hasRussian(code) ? `Место ${String(code)}` : english,
    };
    return [code, names[language], english];
  });
}

const sourceAnswers = (count: number, status = 200): void => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify({ result: { records: recordsOf(count) } }), { status })
  );
};

// ---- the site's bucket

const bodyOfFile = (text: string): GetObjectCommandOutput['Body'] =>
  ({ transformToString: () => Promise.resolve(text) }) as unknown as GetObjectCommandOutput['Body'];

/**
 * The list on the site: a file `cities/en.json` of the codes 1 to `count`, or none yet. Its rows are the old ones, of
 * three items, unless `withPositions` (PROF-40: the first run after Phase 3 reads the old file).
 */
function siteHolds(count: number | undefined, withPositions = false): void {
  s3Mock.reset();
  s3Mock.on(PutObjectCommand).resolves({});
  if (count === undefined) {
    s3Mock.on(GetObjectCommand).rejects(new NoSuchKey({ message: 'no key', $metadata: {} }));
    return;
  }
  const rows = rowsOf('en', count).map((row) => (withPositions ? [...row, null] : row));
  s3Mock.on(GetObjectCommand).resolves({ Body: bodyOfFile(JSON.stringify(rows)) });
}

const writes = () => s3Mock.commandCalls(PutObjectCommand);
const reads = () => s3Mock.commandCalls(GetObjectCommand);

/** What one file was written with: its key, content type, cache control and rows. */
function writtenFiles(): Record<
  string,
  { type: string | undefined; cache: string | undefined; rows: unknown }
> {
  const files: Record<
    string,
    { type: string | undefined; cache: string | undefined; rows: unknown }
  > = {};
  for (const call of writes()) {
    const { Key, Body, ContentType, CacheControl, Bucket } = call.args[0].input;
    expect(Bucket).toBe(SITE_BUCKET);
    if (typeof Body !== 'string' || Key === undefined) throw new Error('a file has no text or key');
    files[Key] = { type: ContentType, cache: CacheControl, rows: JSON.parse(Body) as unknown };
  }
  return files;
}

/** The keys of the writes, in the order they were made. */
const writtenKeys = (): (string | undefined)[] => writes().map((call) => call.args[0].input.Key);

function expectGoodRun(places: number): void {
  const files = writtenFiles();
  expect(Object.keys(files).toSorted()).toEqual(FILE_KEYS);
  const positionsOfEnglish = cityNamesSchema
    .parse(files[LIST_KEY].rows)
    .map(([, , , position]) => position);
  for (const code of CODES) {
    const file = files[`${CITY_FILES_FOLDER}/${code}.json`];
    expect({ type: file.type, cache: file.cache }).toEqual({
      type: 'application/json',
      // the browser rechecks a city file each visit (D-113, D-117)
      cache: 'no-cache',
    });
    const rows = cityNamesSchema.parse(file.rows);
    expect(rows.map(([place, name, english]) => [place, name, english])).toEqual(
      rowsOf(code, places)
    );
    for (const [place, , , position] of rows) expectPosition(place, position);
    // PROF-39: a place has the same position in all four files
    expect(rows.map(([, , , position]) => position)).toEqual(positionsOfEnglish);
  }
}

beforeEach(async () => {
  vi.resetModules();
  process.env.SITE_BUCKET = SITE_BUCKET;
  ({ handler } = await import('./handler'));
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  sourceAnswers(CITY_LIST_MIN_PLACES);
  siteHolds(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** After a failure the next run, with everything right again, works and writes the four files (INFRA-11). */
async function expectNextRunWorks(): Promise<void> {
  fetchMock.mockReset();
  sourceAnswers(CITY_LIST_MIN_PLACES);
  siteHolds(undefined);
  vi.stubGlobal('fetch', fetchMock);

  await expect(handler()).resolves.toEqual({ places: CITY_LIST_MIN_PLACES });
  expect(writes()).toHaveLength(CODES.length);
}

describe('a good run (INFRA-11, D-117)', () => {
  // INFRA-11, D-117
  it('writes the four city files of the site bucket and answers the number of places, with no list on the site yet', async () => {
    const result = await handler();

    expect(result).toEqual({ places: CITY_LIST_MIN_PLACES });
    expectGoodRun(CITY_LIST_MIN_PLACES);
  });

  // INFRA-11, D-117
  it('works over a list that holds only some of the places, and over one with every code and more', async () => {
    siteHolds(CITY_LIST_MIN_PLACES - 1);
    const more = CITY_LIST_MIN_PLACES + 1;
    sourceAnswers(more);

    await expect(handler()).resolves.toEqual({ places: more });
    expectGoodRun(more);
  });

  // INFRA-11, D-117
  it('works over the same list, again', async () => {
    siteHolds(CITY_LIST_MIN_PLACES);

    await expect(handler()).resolves.toEqual({ places: CITY_LIST_MIN_PLACES });
    expectGoodRun(CITY_LIST_MIN_PLACES);
  });

  // INFRA-11, PROF-40, D-117: the list on the site holds the new rows, of four items, once a run has written them
  it('works over a list on the site of the new rows, with a position or null', async () => {
    siteHolds(CITY_LIST_MIN_PLACES, true);

    await expect(handler()).resolves.toEqual({ places: CITY_LIST_MIN_PLACES });
    expectGoodRun(CITY_LIST_MIN_PLACES);
  });

  // INFRA-11, D-117
  it('writes cities/en.json last: the server reads that file, so it never gets a code the other files lack', async () => {
    await handler();

    expect(writtenKeys()).toHaveLength(CODES.length);
    expect(writtenKeys().at(-1)).toBe(LIST_KEY);
  });

  // INFRA-11, D-117
  it('reads the source at its address with the job User-Agent and a way to give up', async () => {
    await handler();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(CITY_SOURCE_URL);
    // the job says what it is: not the name of a browser
    expect(new Headers(init?.headers).get('user-agent')).toBe(CITY_SOURCE_USER_AGENT);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  // INFRA-11, D-117
  it('reads the list now on the site from cities/en.json of the site bucket', async () => {
    await handler();

    expect(reads()).toHaveLength(1);
    expect(reads()[0].args[0].input).toEqual({ Bucket: SITE_BUCKET, Key: LIST_KEY });
  });

  // INFRA-11, PROF-33, PROF-39, D-117
  it('writes the places with a Russian name first, then the others, each in order of code, four items a row', async () => {
    sourceAnswers(CITY_LIST_MIN_PLACES);

    await handler();

    const files = writtenFiles();
    const rowsInFile = (code: string) =>
      cityNamesSchema.parse(files[`${CITY_FILES_FOLDER}/${code}.json`].rows);
    const codesOf = (code: string): number[] => rowsInFile(code).map(([place]) => place);
    const en = rowsInFile('en');
    // codes 3, 6, 9 ... have a Russian name in this source; none of these has grid numbers
    expect(en.slice(0, 3)).toEqual([
      [3, 'Place 3', 'Place 3', null],
      [6, 'Place 6', 'Place 6', null],
      [9, 'Place 9', 'Place 9', null],
    ]);
    const betterKnown = Array.from({ length: CITY_LIST_MIN_PLACES }, (_, at) => at + 1).filter(
      hasRussian
    ).length;
    expect(en.slice(betterKnown, betterKnown + 3)).toEqual([
      [1, 'Place 1', 'Place 1', null],
      [2, 'Place 2', 'Place 2', null],
      [4, 'Place 4', 'Place 4', null],
    ]);
    expect(rowsInFile('ru')[0]).toEqual([3, 'Место 3', 'Place 3', null]);
    expect(rowsInFile('he')[0]).toEqual([3, 'מקום 3', 'Place 3', null]);
    // all four files have the same order
    for (const code of CODES) expect(codesOf(code)).toEqual(codesOf('en'));
  });

  // INFRA-11, PROF-39, D-117: a place with good grid numbers has its point, one with text or none has null and stays
  it('writes a position for a place with grid numbers and null for one with text or no numbers, the place kept', async () => {
    await handler();

    const rows = cityNamesSchema.parse(writtenFiles()[LIST_KEY].rows);
    expect(rows).toHaveLength(CITY_LIST_MIN_PLACES);
    const place = (code: number) => rows.find(([row]) => row === code);
    expect(place(5)?.[3]).not.toBeNull();
    expect(place(7)).toBeDefined();
    expect(place(7)?.[3]).toBeNull();
    expect(place(35)?.[3]).not.toBeNull();
    expect(place(1)?.[3]).toBeNull();
  });
});

describe('the government source fails (INFRA-11, D-117)', () => {
  // INFRA-11, D-117
  it('throws for an answer of 500, naming the status, and writes nothing', async () => {
    sourceAnswers(CITY_LIST_MIN_PLACES, 500);

    await expect(handler()).rejects.toThrow('The city list source answered 500');

    expect(writes()).toHaveLength(0);
    await expectNextRunWorks();
  });

  // INFRA-11, D-117
  it.each([
    ['an answer that is not JSON', () => new Response('<html>blocked</html>', { status: 200 })],
    ['JSON of another shape', () => new Response(JSON.stringify({ result: { records: 'x' } }))],
    ['JSON with no result', () => new Response(JSON.stringify({ records: [] }))],
    ['a record with no code', () => new Response(JSON.stringify({ result: { records: [{}] } }))],
  ])('throws for %s and writes nothing', async (_name, answer) => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(answer());

    await expect(handler()).rejects.toThrow();

    expect(writes()).toHaveLength(0);
    await expectNextRunWorks();
  });

  // INFRA-11, D-117
  it('throws when the source cannot be reached, and writes nothing', async () => {
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    await expect(handler()).rejects.toThrow();

    expect(writes()).toHaveLength(0);
    await expectNextRunWorks();
  });

  // INFRA-11, D-117
  it('throws when the source takes longer than the timeout, and writes nothing', async () => {
    // Either a timeout signal (AbortSignal.timeout) or a timer ends the wait: both are driven here.
    const timeout = new AbortController();
    const timeoutSignal = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    vi.useFakeTimers();
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('the request was aborted', { cause: init.signal?.reason }));
          });
        })
    );

    const run = expect(handler()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(CITY_SOURCE_TIMEOUT_MS);
    timeout.abort(new DOMException('timed out', 'TimeoutError'));
    await run;

    if (timeoutSignal.mock.calls.length > 0) {
      expect(timeoutSignal).toHaveBeenCalledWith(CITY_SOURCE_TIMEOUT_MS);
    }
    expect(writes()).toHaveLength(0);
    vi.useRealTimers();
    await expectNextRunWorks();
  });
});

describe('the new list or the list on the site is not good (INFRA-11, D-117)', () => {
  // INFRA-11, D-117
  it('throws for fewer places than the minimum, naming the count, and writes nothing', async () => {
    const few = CITY_LIST_MIN_PLACES - 1;
    sourceAnswers(few);

    await expect(handler()).rejects.toThrow(
      `The new list has ${String(few)} places, fewer than ${String(CITY_LIST_MIN_PLACES)}`
    );

    expect(writes()).toHaveLength(0);
    await expectNextRunWorks();
  });

  // INFRA-11, D-117
  it('throws for an empty list, and writes nothing', async () => {
    sourceAnswers(0);

    await expect(handler()).rejects.toThrow();

    expect(writes()).toHaveLength(0);
  });

  // INFRA-11, D-117
  it('throws for a list that lacks a code of the one on the site, naming how many, and writes nothing', async () => {
    // the site holds one place more than the source now sends
    siteHolds(CITY_LIST_MIN_PLACES + 1);

    await expect(handler()).rejects.toThrow(/lacks 1 codes? of the list on the site/);

    expect(writes()).toHaveLength(0);
    await expectNextRunWorks();
  });

  // INFRA-11, D-117
  it('throws for an S3 error other than NoSuchKey when reading the list on the site, and writes nothing', async () => {
    s3Mock.reset();
    s3Mock.on(PutObjectCommand).resolves({});
    s3Mock.on(GetObjectCommand).rejects(new Error('S3 is down'));

    await expect(handler()).rejects.toThrow('S3 is down');

    expect(writes()).toHaveLength(0);
    await expectNextRunWorks();
  });

  // INFRA-11, D-117
  it('throws when the list on the site is not valid rows, and writes nothing', async () => {
    s3Mock.reset();
    s3Mock.on(PutObjectCommand).resolves({});
    s3Mock.on(GetObjectCommand).resolves({ Body: bodyOfFile('not json') });

    await expect(handler()).rejects.toThrow();

    expect(writes()).toHaveLength(0);
    await expectNextRunWorks();
  });
});

describe('a write fails (INFRA-11, D-117)', () => {
  // INFRA-11, D-117
  it.each(CODES)(
    'throws when the write of the %s file fails, and the next run works',
    async (code) => {
      s3Mock.reset();
      s3Mock.on(GetObjectCommand).rejects(new NoSuchKey({ message: 'no key', $metadata: {} }));
      s3Mock.on(PutObjectCommand).resolves({});
      s3Mock
        .on(PutObjectCommand, { Key: `${CITY_FILES_FOLDER}/${code}.json` })
        .rejects(new Error('write refused'));

      await expect(handler()).rejects.toThrow('write refused');

      // the file the server reads is written last: when another one fails it was not written
      if (code !== 'en') expect(writtenKeys()).not.toContain(LIST_KEY);
      await expectNextRunWorks();
    }
  );

  // INFRA-11, D-117
  it.each(['he', 'ar', 'ru'])(
    'does not write cities/en.json when the write of %s fails, so the server list never runs ahead of the files',
    async (code) => {
      s3Mock.reset();
      s3Mock.on(GetObjectCommand).rejects(new NoSuchKey({ message: 'no key', $metadata: {} }));
      s3Mock.on(PutObjectCommand).resolves({});
      s3Mock
        .on(PutObjectCommand, { Key: `${CITY_FILES_FOLDER}/${code}.json` })
        .rejects(new Error('write refused'));

      await expect(handler()).rejects.toThrow('write refused');

      expect(writtenKeys()).not.toContain(LIST_KEY);
    }
  );
});
