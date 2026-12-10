import { describe, expect, it } from 'vite-plus/test';
import { GEOCODER_URL } from '../../../shared/constants/geocode';
import {
  MUNICIPAL_GEOCODE_INTERVAL_MS,
  MUNICIPAL_USER_AGENT,
  MUNICIPAL_WRITE_INTERVAL_MS,
  MUNICIPAL_WRITE_RESERVE_MS,
} from '../../../shared/constants/municipal';
import {
  NOW,
  addressListSource,
  clearLogs,
  dropFile,
  installWorld,
  json,
  outcomeOf,
  requestsTo,
  runImport,
  serve,
  stored,
  storedOf,
  toCsv,
  valueOf,
  world,
} from './harness';

installWorld();

const G = 'city-g';
const FILE = 'addresses.csv';
/** Haifa, as a city's box (SOURCES.md: "Reject a result that falls outside its city"). */
const HAIFA = { south: 32.7, west: 34.9, north: 32.9, east: 35.1 };
/** Nominatim's policy for a recurring script (D-34): four requests in a minute. */
const REQUESTS_PER_MINUTE = 4;
const MINUTE_MS = 60_000;
/** More uncached addresses than a run with its time nearly up can ever look up (all inside the box). */
const MANY_ADDRESSES = 40;

type Answer = { lat: number; lng: number } | 'none' | 'down';
const ADDRESSES = ['הנמל 1', 'הרצל 2', 'הנביאים 3', 'העצמאות 4', 'ירושלים 5', 'בן גוריון 6'];
const pointOf = (index: number) => ({ lat: 32.79 + index * 0.002, lng: 34.99 + index * 0.002 });
const allKnown = (): Record<string, Answer> =>
  Object.fromEntries(ADDRESSES.map((address, at) => [address, pointOf(at)]));

/** Nominatim answers per address (found in the question): a point, nothing, or an error. */
function serveGeocoder(answers: Record<string, Answer>): void {
  serve(GEOCODER_URL, (url) => {
    const question = url.searchParams.get('q') ?? '';
    const address = Object.keys(answers).find((known) => question.includes(known));
    const answer = address === undefined ? 'none' : answers[address];
    if (answer === 'down') return new Response('busy', { status: 503 });
    if (answer === 'none') return json([]);
    return json([
      { lat: String(answer.lat), lon: String(answer.lng), display_name: `${question}, חיפה` },
    ]);
  });
}

const dropAddresses = (addresses: string[]) => {
  dropFile(FILE, toCsv([['כתובת'], ...addresses.map((address) => [address])]));
};
const source = (extra: Record<string, unknown> = {}) => addressListSource(G, FILE, HAIFA, extra);
const lookups = () => requestsTo(GEOCODER_URL);

describe('an address-only list through the geocoder', () => {
  // IMP-06, IMP-11, D-34, D-35
  it('looks each new address up, at most 4 a minute, caches every result, and marks the stations geocoded', async () => {
    const five = ADDRESSES.slice(0, 5);
    serveGeocoder(allKnown());
    dropAddresses(five);

    const result = await runImport([source()]);

    expect(outcomeOf(result, G)).toMatchObject({ outcome: 'loaded', stations: 5, bad_rows: [] });
    expect(lookups()).toHaveLength(5);
    const times = lookups().map((request) => request.at);
    times.forEach((time, at) => {
      if (at > 0)
        expect(time - times[at - 1]).toBeGreaterThanOrEqual(MUNICIPAL_GEOCODE_INTERVAL_MS);
      if (at >= REQUESTS_PER_MINUTE)
        expect(time - times[at - REQUESTS_PER_MINUTE]).toBeGreaterThanOrEqual(MINUTE_MS);
    });
    for (const request of lookups()) {
      expect(request.headers.get('user-agent')).toBe(MUNICIPAL_USER_AGENT);
    }
    // cached once each
    expect(world.cachePuts).toHaveLength(5);
    // the station is at the point the geocoder gave, with the source's address, marked approximate
    const stations = storedOf(G);
    expect(stations).toHaveLength(5);
    five.forEach((address, at) => {
      const station = stations.find((each) => each.address === address);
      expect(station?.precision).toBe('geocoded');
      expect(station?.lat).toBeCloseTo(pointOf(at).lat, 5);
      expect(station?.lng).toBeCloseTo(pointOf(at).lng, 5);
      expect(station?.name).toBe(address);
    });
    expect(world.updates).toHaveLength(5);
    for (const update of world.updates) expect(valueOf(update, 'point_precision')).toBe('geocoded');
  });

  // IMP-06, D-34
  it('asks nothing for an address that is already in the cache', async () => {
    const three = ADDRESSES.slice(0, 3);
    serveGeocoder(allKnown());
    dropAddresses(three);
    await runImport([source()]);
    const before = storedOf(G);
    // the file and the table are lost; only the cache is left
    world.storedFile = undefined;
    world.table.clear();
    clearLogs();

    const result = await runImport([source()]);

    expect(lookups()).toEqual([]);
    expect(outcomeOf(result, G)).toMatchObject({ outcome: 'loaded', stations: 3 });
    expect(storedOf(G)).toEqual(before);
  });

  // IMP-06, D-34
  it('leaves out an unknown address and one found outside the city, and reports each by its row', async () => {
    const answers = allKnown();
    answers[ADDRESSES[1]] = 'none';
    answers[ADDRESSES[2]] = { lat: 32.08, lng: 34.78 };
    serveGeocoder(answers);
    dropAddresses(ADDRESSES.slice(0, 4));

    const result = await runImport([source()]);

    expect(outcomeOf(result, G)).toMatchObject({ outcome: 'loaded', stations: 2 });
    expect(outcomeOf(result, G).bad_rows.map((bad) => bad.row)).toEqual([2, 3]);
    for (const bad of outcomeOf(result, G).bad_rows) expect(bad.reason).not.toBe('');
    expect(
      storedOf(G)
        .map((station) => station.address)
        .toSorted()
    ).toEqual([ADDRESSES[0], ADDRESSES[3]].toSorted());
    // a question the geocoder cannot answer is not cached
    expect(
      world.cachePuts.map((row) => String(row.query)).some((query) => query.includes(ADDRESSES[1]))
    ).toBe(false);
  });

  // IMP-06, D-34
  it('is unfinished when a lookup fails: what resolved loads, the failed address is reported, nothing is removed', async () => {
    const four = ADDRESSES.slice(0, 4);
    serveGeocoder(allKnown());
    dropAddresses(four);
    await runImport([source()]);
    const before = storedOf(G);
    const gone = before.find((station) => station.address === ADDRESSES[3]);
    clearLogs();
    // the next run: the first three again, the fourth gone from the list, one new address the geocoder cannot reach
    const answers = allKnown();
    answers[ADDRESSES[4]] = 'down';
    serveGeocoder(answers);
    dropAddresses([...four.slice(0, 3), ADDRESSES[4]]);

    const result = await runImport([source()]);

    expect(outcomeOf(result, G).outcome).toBe('unfinished');
    expect(outcomeOf(result, G).bad_rows.map((bad) => bad.row)).toContain(4);
    // the three that resolved are there, the failed one is not, the one that left the list is not removed
    const after = storedOf(G);
    expect(
      after
        .filter((station) => station.status === 'active')
        .map((station) => station.address)
        .toSorted()
    ).toEqual(four.toSorted());
    expect(after.some((station) => station.address === ADDRESSES[4])).toBe(false);
    expect(gone?.status).toBe('active');
    expect(world.updates.filter((update) => update.id === gone?.id)).toEqual([]);
    expect(world.updates).toEqual([]);
    expect(after).toEqual(before);
  });

  // IMP-06, D-34
  it('is unfinished, and changes nothing, when the geocoder is down for every address', async () => {
    const four = ADDRESSES.slice(0, 4);
    serveGeocoder(allKnown());
    dropAddresses(four);
    await runImport([source()]);
    const before = stored();
    // the cache is lost, so every address needs the geocoder, which is down
    world.cache.clear();
    clearLogs();
    serveGeocoder(Object.fromEntries(four.map((address) => [address, 'down' as const])));

    const result = await runImport([source()]);

    expect(outcomeOf(result, G).outcome).toBe('unfinished');
    expect(world.updates).toEqual([]);
    expect(stored()).toEqual(before);
    expect(storedOf(G).every((station) => station.status === 'active')).toBe(true);
  });

  // IMP-06, D-34
  it('is unfinished, and loads nothing, when the geocoder is down on a first run', async () => {
    serveGeocoder(Object.fromEntries(ADDRESSES.map((address) => [address, 'down' as const])));
    dropAddresses(ADDRESSES.slice(0, 3));

    const result = await runImport([source()]);

    expect(outcomeOf(result, G)).toMatchObject({ outcome: 'unfinished', stations: 0 });
    expect(world.updates).toEqual([]);
    expect(world.cachePuts).toEqual([]);
  });

  // IMP-06, D-34
  it('stops asking when the run is nearly out of time, is unfinished, and the next run continues', async () => {
    serveGeocoder(allKnown());
    dropAddresses(ADDRESSES);

    const first = await runImport([source()], {
      timeLeftMs: MUNICIPAL_WRITE_RESERVE_MS + 2.5 * MUNICIPAL_GEOCODE_INTERVAL_MS,
    });

    expect(outcomeOf(first, G).outcome).toBe('unfinished');
    const asked = lookups().length;
    expect(asked).toBeGreaterThan(0);
    expect(asked).toBeLessThan(ADDRESSES.length);
    // what resolved is loaded, and the file is still saved
    expect(storedOf(G)).toHaveLength(asked);
    expect(world.puts).toHaveLength(1);
    clearLogs();

    const second = await runImport([source()]);

    expect(outcomeOf(second, G)).toMatchObject({ outcome: 'loaded', stations: ADDRESSES.length });
    // the addresses already looked up come from the cache
    expect(lookups()).toHaveLength(ADDRESSES.length - asked);
    expect(storedOf(G)).toHaveLength(ADDRESSES.length);
    expect(storedOf(G).every((station) => station.status === 'active')).toBe(true);
  });

  // IMP-06, D-34: "No new lookup with less of the run's time left than this" (MUNICIPAL_WRITE_RESERVE_MS), at the moment of the request
  it('starts no lookup with less than the write reserve of the run left', async () => {
    serveGeocoder(allKnown());
    dropAddresses(ADDRESSES);

    await runImport([source()], {
      timeLeftMs: MUNICIPAL_WRITE_RESERVE_MS + 2.5 * MUNICIPAL_GEOCODE_INTERVAL_MS,
    });

    expect(lookups().length).toBeGreaterThan(0);
    for (const request of lookups()) {
      expect(request.remaining).toBeGreaterThanOrEqual(MUNICIPAL_WRITE_RESERVE_MS);
    }
  });

  // IMP-06, D-34: once the time is nearly up the addresses left are refused at once, not each after the pacing wait.
  // The fake clock jumps over every wait, so the outcome alone proves nothing: measure the fake time that passed.
  it('refuses the addresses left at once when the time is nearly up, not each after the pacing wait', async () => {
    const many = Array.from(
      { length: MANY_ADDRESSES },
      (_, at) => `כתובת ${String(at).padStart(3, '0')}`
    );
    serveGeocoder(Object.fromEntries(many.map((address, at) => [address, pointOf(at)])));
    dropAddresses(many);

    const result = await runImport([source()], {
      timeLeftMs: MUNICIPAL_WRITE_RESERVE_MS + 2.5 * MUNICIPAL_GEOCODE_INTERVAL_MS,
    });
    const finishedAt = Date.now();

    expect(outcomeOf(result, G).outcome).toBe('unfinished');
    const asked = lookups().length;
    expect(asked).toBeGreaterThan(0);
    expect(asked).toBeLessThan(many.length);
    // what resolved loads, the file is saved
    expect(storedOf(G)).toHaveLength(asked);
    expect(world.puts).toHaveLength(1);
    // from the last lookup to the first write the lookups ended: at most the one pacing wait before the check
    const lastLookupAt = Math.max(...lookups().map((request) => request.at));
    const firstWriteAt = Math.min(...world.updates.map((update) => update.at));
    expect(firstWriteAt - lastLookupAt).toBeLessThanOrEqual(
      MUNICIPAL_GEOCODE_INTERVAL_MS + MUNICIPAL_WRITE_INTERVAL_MS
    );
    // the whole run took less than the refused rows would have taken by themselves, one wait each
    const refused = many.length - asked;
    const elapsed = finishedAt - NOW.getTime();
    expect(elapsed).toBeLessThan(refused * MUNICIPAL_GEOCODE_INTERVAL_MS);
    expect(elapsed).toBeLessThanOrEqual(
      (asked + 1) * (MUNICIPAL_GEOCODE_INTERVAL_MS + MUNICIPAL_WRITE_INTERVAL_MS) +
        MUNICIPAL_WRITE_INTERVAL_MS
    );
  });
});
