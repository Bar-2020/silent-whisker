import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  GEOCODER_LANGUAGES,
  GEOCODER_POINT_DECIMALS,
  GEOCODER_QUERY_MAX_LENGTH,
  GEOCODER_REVERSE_URL,
  GEOCODER_SLOT_TRIES,
  GEOCODER_USER_AGENT,
} from '../../shared/constants/geocode';
import { GeocoderUnavailable, lookupAddress, lookupPlace } from './geocode';
import type { GeocodeDeps } from './geocode.types';
import type { Place } from './schemas/geocode.schema';
import { FAILURES, hitOf, NO_ADDRESS_ANSWER } from './test-support/fake-nominatim';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'eu-north-1' }));
const dbMock = mockClient(db);

const CACHE = 'geocode_cache';
const COUNTERS = 'daily_usage_counters';
const NOW = new Date('2026-10-29T12:00:00.250Z');
const SECOND = Math.floor(NOW.getTime() / 1000);

const HAIFA: Place = { lat: 32.79, lng: 34.99, place: 'חיפה, ישראל' };
const hits = [{ lat: '32.79', lon: '34.99', display_name: HAIFA.place }];

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const conditionFailed = () =>
  new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} });

const fetchMock = vi.fn<typeof fetch>();
const deps: GeocodeDeps = { db, cacheTable: CACHE, counterTable: COUNTERS };

const putsTo = (table: string) =>
  dbMock.commandCalls(PutCommand).filter((call) => call.args[0].input.TableName === table);

beforeEach(() => {
  dbMock.reset();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
  vi.setSystemTime(NOW);
  dbMock.on(GetCommand).resolves({});
  dbMock.on(PutCommand).resolves({});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('lookupPlace asks the cache first (D-29: no question is sent twice)', () => {
  it('answers from the cache with no request and no slot', async () => {
    dbMock.on(GetCommand).resolves({ Item: { query: 'haifa', ...HAIFA } });

    const found = await lookupPlace(deps, 'Haifa');

    expect(found).toEqual(HAIFA);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(dbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  it.each([
    ['  HAIFA ', 'haifa'],
    ['Tel   Aviv', 'tel aviv'],
    ['תל   אביב ', 'תל אביב'],
  ])('looks %j up as %j, so the same city is one cache row', async (typed, key) => {
    await lookupPlace(deps, typed).catch(() => undefined);

    const [read] = dbMock.commandCalls(GetCommand);
    expect(read.args[0].input).toMatchObject({ TableName: CACHE, Key: { query: key } });
  });

  it('treats a damaged cache row as a miss and asks again', async () => {
    dbMock.on(GetCommand).resolves({ Item: { query: 'haifa', lat: 'north', lng: 34.99 } });
    fetchMock.mockResolvedValue(answer(hits));

    const found = await lookupPlace(deps, 'Haifa');

    expect(found).toEqual(HAIFA);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('makes no second request for a city it has already found', async () => {
    const saved = new Map<string, Record<string, unknown>>();
    dbMock.on(GetCommand).callsFake((input: { Key: { query: string } }) => ({
      Item: saved.get(input.Key.query),
    }));
    dbMock.on(PutCommand, { TableName: CACHE }).callsFake((input: { Item: { query: string } }) => {
      saved.set(input.Item.query, input.Item);
      return {};
    });
    fetchMock.mockResolvedValue(answer(hits));

    const first = await lookupPlace(deps, 'Haifa');
    const second = await lookupPlace(deps, ' haifa');

    expect(first).toEqual(HAIFA);
    expect(second).toEqual(HAIFA);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['empty text', '   '],
    ['text too long to be an address', 'a'.repeat(GEOCODER_QUERY_MAX_LENGTH + 1)],
  ])('returns nothing for %s, without a single call', async (_name, text) => {
    expect(await lookupPlace(deps, text)).toBeUndefined();

    expect(dbMock.calls()).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('lookupPlace asks Nominatim on a miss (D-29)', () => {
  it('names the app, asks for Hebrew first, and saves the answer', async () => {
    fetchMock.mockResolvedValue(answer(hits));

    const found = await lookupPlace(deps, 'Haifa');

    expect(found).toEqual(HAIFA);
    const [[url, init]] = fetchMock.mock.calls;
    const asked = (url as URL).searchParams;
    expect(asked.get('q')).toBe('haifa');
    expect(asked.get('accept-language')).toBe(GEOCODER_LANGUAGES);
    expect(asked.get('limit')).toBe('1');
    expect(init?.headers).toEqual({ 'user-agent': GEOCODER_USER_AGENT });
    expect(putsTo(CACHE)[0].args[0].input.Item).toEqual({ query: 'haifa', ...HAIFA });
  });

  it('says no such place when Nominatim finds none, and saves nothing', async () => {
    fetchMock.mockResolvedValue(answer([]));

    expect(await lookupPlace(deps, 'Atlantis')).toBeUndefined();

    expect(putsTo(CACHE)).toHaveLength(0);
  });
});

describe('one request a second for the whole app (D-87)', () => {
  it('takes the slot of the current second before it asks', async () => {
    fetchMock.mockResolvedValue(answer(hits));

    await lookupPlace(deps, 'Haifa');

    const [slot] = putsTo(COUNTERS);
    expect(slot.args[0].input).toMatchObject({
      Item: { key: `geocoder#${String(SECOND)}` },
      ConditionExpression: 'attribute_not_exists(#key)',
    });
  });

  it('waits for the next second when another instance holds this one', async () => {
    dbMock.on(PutCommand, { TableName: COUNTERS }).rejectsOnce(conditionFailed()).resolves({});
    fetchMock.mockResolvedValue(answer(hits));

    const pending = lookupPlace(deps, 'Haifa');
    await vi.advanceTimersByTimeAsync(749);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(await pending).toEqual(HAIFA);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives up without asking when no slot comes free', async () => {
    dbMock.on(PutCommand, { TableName: COUNTERS }).rejects(conditionFailed());

    const outcome = expect(lookupPlace(deps, 'Haifa')).rejects.toBeInstanceOf(GeocoderUnavailable);
    await vi.runAllTimersAsync();
    await outcome;

    expect(putsTo(COUNTERS)).toHaveLength(GEOCODER_SLOT_TRIES);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not hide a database failure as a taken slot', async () => {
    dbMock.on(PutCommand, { TableName: COUNTERS }).rejects(new Error('table gone'));

    await expect(lookupPlace(deps, 'Haifa')).rejects.toThrow('table gone');

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('lookupPlace when the geocoder fails (D-87)', () => {
  it.each([
    ['answers with an error status', () => answer({}, 500)],
    ['refuses with 429', () => answer({}, 429)],
    ['answers with something that is not a list', () => answer({ error: 'x' })],
    ['answers with a hit that has no point', () => answer([{ display_name: 'Haifa' }])],
    ['answers with a hit that is not an object', () => answer([null])],
    ['answers with a point that is not text', () => answer([{ ...hits[0], lat: null }])],
    ['answers with an empty point', () => answer([{ ...hits[0], lon: '' }])],
    ['answers with text that is not JSON', () => new Response('<html>', { status: 200 })],
  ])('is unavailable when it %s, and saves nothing', async (_name, reply) => {
    fetchMock.mockResolvedValue(reply());

    await expect(lookupPlace(deps, 'Haifa')).rejects.toBeInstanceOf(GeocoderUnavailable);

    expect(putsTo(CACHE)).toHaveLength(0);
  });

  it('is unavailable when it cannot be reached', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    await expect(lookupPlace(deps, 'Haifa')).rejects.toBeInstanceOf(GeocoderUnavailable);
  });
});

// SPOT-13, SPOT-24, SPOT-42, D-29, D-87, D-123: the lookup back from a point ("my location")
describe('lookupAddress asks the cache first, under point: and the rounded point (D-29, D-123)', () => {
  const POINT = { lat: 32.08534, lng: 34.78176 };
  /** The point as the key writes it: `GEOCODER_POINT_DECIMALS` decimals (docs/DATA.md). */
  const ROUNDED = {
    lat: POINT.lat.toFixed(GEOCODER_POINT_DECIMALS),
    lng: POINT.lng.toFixed(GEOCODER_POINT_DECIMALS),
  };
  const FOUND: Place = { lat: 32.0854, lng: 34.7819, place: 'הרצל 1, תל אביב-יפו' };

  const keyOfRead = (index = 0): string => {
    const reads = dbMock.commandCalls(GetCommand);
    const query: unknown = reads[index].args[0].input.Key?.query;
    if (typeof query !== 'string') throw new Error('the cache was read with no text key');
    return query;
  };

  it('answers from the cache with no request and no slot', async () => {
    dbMock.on(GetCommand).resolves({ Item: { query: 'point:cached', ...FOUND } });

    const found = await lookupAddress(deps, POINT);

    expect(found).toEqual(FOUND);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(dbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  it('reads the cache row of the point, rounded', async () => {
    await lookupAddress(deps, POINT).catch(() => undefined);

    const [read] = dbMock.commandCalls(GetCommand);
    expect(read.args[0].input.TableName).toBe(CACHE);
    const key = keyOfRead();
    expect(key.startsWith('point:')).toBe(true);
    expect(key).toContain(ROUNDED.lat);
    expect(key).toContain(ROUNDED.lng);
  });

  it('gives points a metre apart one cache row, and a point 20 m away another', async () => {
    const metreAway = { lat: POINT.lat - 0.00004, lng: POINT.lng + 0.00004 };
    const twentyMetresAway = { lat: POINT.lat + 0.0002, lng: POINT.lng };

    await lookupAddress(deps, POINT).catch(() => undefined);
    await lookupAddress(deps, metreAway).catch(() => undefined);
    await lookupAddress(deps, twentyMetresAway).catch(() => undefined);

    expect(keyOfRead(1)).toBe(keyOfRead(0));
    expect(keyOfRead(2)).not.toBe(keyOfRead(0));
  });

  it('treats a damaged cache row as a miss and asks again', async () => {
    dbMock.on(GetCommand).resolves({ Item: { query: 'point:x', lat: 'north', place: 7 } });
    fetchMock.mockResolvedValue(answer(hitOf(FOUND)));

    const found = await lookupAddress(deps, POINT);

    expect(found).toEqual(FOUND);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('makes no second request for a point it has already found, nor for one a metre away', async () => {
    const saved = new Map<string, Record<string, unknown>>();
    dbMock.on(GetCommand).callsFake((input: { Key: { query: string } }) => ({
      Item: saved.get(input.Key.query),
    }));
    dbMock.on(PutCommand, { TableName: CACHE }).callsFake((input: { Item: { query: string } }) => {
      saved.set(input.Item.query, input.Item);
      return {};
    });
    fetchMock.mockResolvedValue(answer(hitOf(FOUND)));

    const first = await lookupAddress(deps, POINT);
    const second = await lookupAddress(deps, {
      lat: POINT.lat - 0.00004,
      lng: POINT.lng + 0.00004,
    });

    expect(first).toEqual(FOUND);
    expect(second).toEqual(FOUND);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('lookupAddress asks Nominatim on a miss (D-29, D-123)', () => {
  const POINT = { lat: 32.08534, lng: 34.78176 };
  const FOUND: Place = { lat: 32.0854, lng: 34.7819, place: 'הרצל 1, תל אביב-יפו' };

  it('names the app, asks for Hebrew first, asks about the point, and saves the answer under the point', async () => {
    fetchMock.mockResolvedValue(answer(hitOf(FOUND)));

    const found = await lookupAddress(deps, POINT);

    expect(found).toEqual(FOUND);
    const [[url, init]] = fetchMock.mock.calls;
    const asked = (url as URL).searchParams;
    expect((url as URL).href.startsWith(GEOCODER_REVERSE_URL)).toBe(true);
    expect(asked.get('accept-language')).toBe(GEOCODER_LANGUAGES);
    expect(Number(asked.get('lat'))).toBeCloseTo(POINT.lat, 3);
    expect(Number(asked.get('lon'))).toBeCloseTo(POINT.lng, 3);
    expect(init?.headers).toEqual({ 'user-agent': GEOCODER_USER_AGENT });
    const [saved] = putsTo(CACHE);
    expect(String(saved.args[0].input.Item?.query).startsWith('point:')).toBe(true);
    expect(saved.args[0].input.Item).toMatchObject({ place: FOUND.place });
  });

  it('answers the same shape as lookupPlace: a point and the place text', async () => {
    fetchMock.mockResolvedValue(answer(hitOf(FOUND)));

    expect(await lookupAddress(deps, POINT)).toEqual({
      lat: FOUND.lat,
      lng: FOUND.lng,
      place: FOUND.place,
    });
  });

  it('says there is no address, and caches nothing, for the answer of a point it knows nothing of', async () => {
    fetchMock.mockResolvedValue(answer(NO_ADDRESS_ANSWER));

    expect(await lookupAddress(deps, POINT)).toBeUndefined();

    expect(putsTo(CACHE)).toHaveLength(0);
  });

  it('asks again for a point it found no address of: the not-found is not remembered', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(answer(NO_ADDRESS_ANSWER)));

    await lookupAddress(deps, POINT);
    await lookupAddress(deps, POINT);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('lookupAddress keeps the one request a second of the whole app (D-87)', () => {
  const POINT = { lat: 32.08534, lng: 34.78176 };
  const FOUND: Place = { lat: 32.0854, lng: 34.7819, place: 'הרצל 1, תל אביב-יפו' };

  it('takes the slot of the current second before it asks', async () => {
    fetchMock.mockResolvedValue(answer(hitOf(FOUND)));

    await lookupAddress(deps, POINT);

    const [slot] = putsTo(COUNTERS);
    expect(slot.args[0].input).toMatchObject({
      Item: { key: `geocoder#${String(SECOND)}` },
      ConditionExpression: 'attribute_not_exists(#key)',
    });
  });

  it('waits for the next second when another instance holds this one', async () => {
    dbMock.on(PutCommand, { TableName: COUNTERS }).rejectsOnce(conditionFailed()).resolves({});
    fetchMock.mockResolvedValue(answer(hitOf(FOUND)));

    const pending = lookupAddress(deps, POINT);
    await vi.advanceTimersByTimeAsync(749);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(await pending).toEqual(FOUND);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives up without asking when no slot comes free', async () => {
    dbMock.on(PutCommand, { TableName: COUNTERS }).rejects(conditionFailed());

    const outcome = expect(lookupAddress(deps, POINT)).rejects.toBeInstanceOf(GeocoderUnavailable);
    await vi.runAllTimersAsync();
    await outcome;

    expect(putsTo(COUNTERS)).toHaveLength(GEOCODER_SLOT_TRIES);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('lookupAddress when the geocoder fails (D-123, D-87)', () => {
  const POINT = { lat: 32.08534, lng: 34.78176 };

  // SPOT-24: every answer that is neither an address nor "no address here" is a lookup that is down
  it.each(FAILURES)('is unavailable after $name, and saves nothing', async ({ reverse }) => {
    fetchMock.mockImplementation(() => Promise.resolve(reverse()));

    await expect(lookupAddress(deps, POINT)).rejects.toBeInstanceOf(GeocoderUnavailable);

    expect(putsTo(CACHE)).toHaveLength(0);
  });

  it('is unavailable, not "no address", when the error text is another than "Unable to geocode"', async () => {
    fetchMock.mockResolvedValue(answer({ error: 'Unable to geocode.' }));

    await expect(lookupAddress(deps, POINT)).rejects.toBeInstanceOf(GeocoderUnavailable);
  });

  it('is unavailable when "Unable to geocode" comes with an error status', async () => {
    fetchMock.mockResolvedValue(answer(NO_ADDRESS_ANSWER, 500));

    await expect(lookupAddress(deps, POINT)).rejects.toBeInstanceOf(GeocoderUnavailable);

    expect(putsTo(CACHE)).toHaveLength(0);
  });

  it('does not hide a database failure as a taken slot', async () => {
    dbMock.on(PutCommand, { TableName: COUNTERS }).rejects(new Error('table gone'));

    await expect(lookupAddress(deps, POINT)).rejects.toThrow('table gone');

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
