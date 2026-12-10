import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it, vi } from 'vite-plus/test';
import { greatCircleDistanceMeters } from '../../../shared/geo/great-circle-distance';
import {
  MUNICIPAL_FETCH_TIMEOUT_MS,
  MUNICIPAL_ID_HASH_LENGTH,
  MUNICIPAL_MATCH_DISTANCE_M,
  MUNICIPAL_MAX_DROP_SHARE,
} from '../../../shared/constants/municipal';
import { CUSTOM_SPOT_DATA_SOURCE, MS_PER_HOUR } from '../../../shared/constants/spot';
import {
  FILES_PREFIX,
  NOW,
  SETTINGS,
  addressListSource,
  arcgisSource,
  clearLogs,
  csvSource,
  dbMock,
  dropFile,
  featureCollection,
  fetchedAt,
  geojsonSource,
  installWorld,
  json,
  layerOf,
  noneSource,
  northOf,
  outcomeOf,
  requestsTo,
  runImport,
  serve,
  serveStations,
  spec,
  specs,
  stored,
  storedBy,
  storedOf,
  storedSources,
  updatesOf,
  urlOf,
  valueOf,
  world,
} from './harness';
import type { StationSpec } from './harness';

installWorld();

const A = 'city-a';
const B = 'city-b';

/** The stations of a run that are in the file with this status. */
const withStatus = (source: string, status: string) =>
  storedOf(source).filter((station) => station.status === status);

describe('running the import twice on the same data', () => {
  // IMP-01, D-34
  it('keeps the same rows, writes nothing to the table, and writes the file again with a new fetched_at', async () => {
    serveStations(A, specs(4));
    const sources = [geojsonSource(A)];
    const first = await runImport(sources);
    expect(first.written).toBe(4);
    const rowsBefore = stored();
    const tableBefore = structuredClone([...world.table]);
    const fetchedBefore = fetchedAt(A);
    clearLogs();
    vi.setSystemTime(new Date(NOW.getTime() + MS_PER_HOUR));

    const second = await runImport(sources);

    expect(second.written).toBe(0);
    expect(world.updates).toEqual([]);
    expect([...world.table]).toEqual(tableBefore);
    expect(world.puts).toHaveLength(1);
    expect(stored()).toEqual(rowsBefore);
    expect(new Set(stored().map((station) => station.id)).size).toBe(rowsBefore.length);
    expect(fetchedAt(A)).toBeGreaterThan(fetchedBefore);
  });

  // IMP-01, D-34
  it('writes the file last, after every row of the table, so the baseline never gets ahead of the table', async () => {
    serveStations(A, specs(3));

    await runImport([geojsonSource(A)]);

    expect(world.order).toEqual(['update', 'update', 'update', 'file']);
  });
});

describe('a station that vanishes from its source and comes back', () => {
  // IMP-02, R-07, D-34
  it('becomes removed without being deleted, then approved again with the same id', async () => {
    const all = specs(4);
    const sources = [geojsonSource(A)];
    serveStations(A, all);
    await runImport(sources);
    const id = storedBy(all[3].address).id;

    clearLogs();
    serveStations(A, all.slice(0, 3));
    const second = await runImport(sources);

    expect(outcomeOf(second, A).outcome).toBe('loaded');
    expect(world.updates.map((update) => update.id)).toEqual([id]);
    expect(valueOf(world.updates[0], 'spot_status')).toBe('removed');
    expect(world.table.get(id)?.spot_status).toBe('removed');
    // R-07: no delete, no put: every command to the spots table is an update
    const toSpots = dbMock
      .calls()
      .map((call) => call.args[0])
      .filter((command) => JSON.stringify(command.input).includes(SETTINGS.SPOTS_TABLE));
    expect(toSpots.length).toBeGreaterThan(0);
    expect(toSpots.every((command) => command instanceof UpdateCommand)).toBe(true);
    // the file keeps it, marked
    expect(stored()).toHaveLength(4);
    expect(storedBy(all[3].address).status).toBe('removed');

    clearLogs();
    serveStations(A, all);
    await runImport(sources);

    expect(world.updates.map((update) => update.id)).toEqual([id]);
    expect(valueOf(world.updates[0], 'spot_status')).toBe('approved');
    expect(world.table.get(id)?.spot_status).toBe('approved');
    expect(stored()).toHaveLength(4);
    expect(storedBy(all[3].address)).toMatchObject({ id, status: 'active' });
  });
});

describe('a source that answers wrongly', () => {
  const loadedBefore = async (sources: unknown[]) => {
    serveStations(A, specs(4));
    serveStations(B, specs(2, 100));
    await runImport(sources);
    clearLogs();
    return { before: storedOf(A), fetchedBefore: storedSources()[A] };
  };

  /** Run 2: A answers as `reply` says and B has one more station; A's stations must not change. */
  async function expectFailsAlone(sources: unknown[], reply: () => Response | Promise<Response>) {
    const { before, fetchedBefore } = await loadedBefore(sources);
    serve(urlOf(A), reply);
    serveStations(B, specs(3, 100));

    const result = await runImport(sources);

    expect(outcomeOf(result, A)).toMatchObject({ outcome: 'failed', bad_rows: [] });
    expect(outcomeOf(result, A).reason ?? '').not.toBe('');
    expect(outcomeOf(result, B)).toMatchObject({ outcome: 'loaded', stations: 3 });
    // nothing of A changed: no write for its rows, its stations and its entry carried into the new file
    expect(world.updates.filter((update) => update.id.startsWith(`${A}-`))).toEqual([]);
    expect(storedOf(A)).toEqual(before);
    expect(storedSources()[A]).toEqual(fetchedBefore);
    expect(storedOf(B)).toHaveLength(3);
  }

  // IMP-04, D-34
  it.each([
    ['an HTTP 500', () => new Response('boom', { status: 500 })],
    ['an empty answer', () => json(featureCollection([]))],
    ['text that is not JSON', () => new Response('<html>blocked</html>', { status: 200 })],
    ['JSON of another shape', () => json({ hello: 'world' })],
    ['features that are not a list', () => json({ type: 'FeatureCollection', features: 'x' })],
    [
      'a connection that fails',
      () => {
        throw new TypeError('fetch failed');
      },
    ],
  ])('fails a geojson source that gives %s, and changes nothing of it', async (_name, reply) => {
    await expectFailsAlone([geojsonSource(A), geojsonSource(B)], reply);
  });

  // IMP-04, D-34
  it.each([
    [
      'HTTP 200 with an error body',
      () =>
        json({
          error: { code: 400, message: 'Invalid or missing input parameters.', details: [] },
        }),
    ],
    ['an HTTP 500', () => new Response('boom', { status: 500 })],
    ['an empty answer', () => json(featureCollection([]))],
  ])('fails a map server source that gives %s, and changes nothing of it', async (_name, reply) => {
    // the first run of a map server source is served by its pages, so give it one page with all four
    const sources = [arcgisSource(A), geojsonSource(B)];
    serve(layerOf(A), () => json(featureCollection(specs(4))));
    serveStations(B, specs(2, 100));
    await runImport(sources);
    clearLogs();
    const before = storedOf(A);
    serve(layerOf(A), reply);
    serveStations(B, specs(3, 100));

    const result = await runImport(sources);

    expect(outcomeOf(result, A)).toMatchObject({ outcome: 'failed' });
    expect(outcomeOf(result, B).outcome).toBe('loaded');
    expect(world.updates.filter((update) => update.id.startsWith(`${A}-`))).toEqual([]);
    expect(storedOf(A)).toEqual(before);
  });

  // IMP-04, D-34
  it('fails a source that takes longer than the timeout, and loads the others', async () => {
    const sources = [geojsonSource(A), geojsonSource(B)];
    const { before } = await loadedBefore(sources);
    serve(urlOf(A), (_url, init) => {
      const signal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new Error('the request was aborted', { cause: signal.reason }));
        });
      });
    });
    serveStations(B, specs(3, 100));

    const result = await runImport(sources);

    expect(outcomeOf(result, A).outcome).toBe('failed');
    expect(outcomeOf(result, B).outcome).toBe('loaded');
    expect(world.updates.filter((update) => update.id.startsWith(`${A}-`))).toEqual([]);
    expect(storedOf(A)).toEqual(before);
    // a way to give up is passed, and it was not used before the timeout
    expect(requestsTo(urlOf(A))[0].signal).toBeInstanceOf(AbortSignal);
    expect(requestsTo(urlOf(A))[0].at).toBeLessThanOrEqual(
      NOW.getTime() + MUNICIPAL_FETCH_TIMEOUT_MS
    );
  });

  // IMP-04, D-34, D-101
  it.each([
    ['text that is not JSON', 'not json'],
    ['JSON of another shape', JSON.stringify({ hello: 'world' })],
    ['an empty file', ''],
  ])('fails the whole run, writing nothing, when the stored file is %s', async (_name, text) => {
    serveStations(A, specs(3));
    world.storedFile = text;

    await expect(runImport([geojsonSource(A)])).rejects.toThrow();

    expect(world.updates).toEqual([]);
    expect(world.puts).toEqual([]);
  });

  // IMP-04, D-34, D-101
  it('fails the whole run, writing nothing, when the stored file cannot be read for a reason other than being missing', async () => {
    serveStations(A, specs(3));
    world.storedFileError = new Error('Access Denied');

    await expect(runImport([geojsonSource(A)])).rejects.toThrow('Access Denied');

    expect(world.updates).toEqual([]);
    expect(world.puts).toEqual([]);
  });
});

describe('custom spots while the import runs', () => {
  // IMP-05, R-20
  it('writes only rows whose id starts with their source id and a hyphen, and only by update', async () => {
    const custom = {
      '01JGX3K9Q0Z5T4V8N2M6B7C1D3': {
        spot_id: '01JGX3K9Q0Z5T4V8N2M6B7C1D3',
        data_source: CUSTOM_SPOT_DATA_SOURCE,
      },
      '01JGX3K9Q0Z5T4V8N2M6B7C1D4': {
        spot_id: '01JGX3K9Q0Z5T4V8N2M6B7C1D4',
        data_source: CUSTOM_SPOT_DATA_SOURCE,
      },
    };
    for (const [id, row] of Object.entries(custom)) world.table.set(id, structuredClone(row));
    serveStations(A, specs(3));
    serve(layerOf(B), () => json(featureCollection(specs(2, 100))));
    dropFile('c.csv', 'שם,כתובת,x,y\nעמדה,רחוב,34.78,32.09\n');

    const result = await runImport([
      geojsonSource(A),
      arcgisSource(B),
      csvSource('city-c', 'c.csv'),
    ]);

    expect(result.written).toBe(6);
    expect(world.updates).toHaveLength(6);
    for (const update of world.updates) {
      expect(update.id).toMatch(/^(city-a|city-b|city-c)-/);
      expect(update.id).not.toContain('.');
    }
    for (const [id, row] of Object.entries(custom)) expect(world.table.get(id)).toEqual(row);
    const everyCommand = dbMock.calls().map((call) => call.args[0]);
    const toSpots = everyCommand.filter((command) =>
      JSON.stringify(command.input).includes(SETTINGS.SPOTS_TABLE)
    );
    expect(toSpots).toHaveLength(6);
    expect(toSpots.every((command) => command instanceof UpdateCommand)).toBe(true);
  });
});

describe('the list of sources and the ids of stations', () => {
  // IMP-07, D-63
  it('gives every station an id that starts with its source id and a hyphen, with no dot', async () => {
    const ids = ['tel-aviv', 'ramat-gan-2', 'a', 'x1'];
    for (const id of ids) serveStations(id, specs(2));

    await runImport(ids.map((id) => geojsonSource(id)));

    for (const id of ids) {
      const mine = storedOf(id);
      expect(mine).toHaveLength(2);
      for (const station of mine) {
        expect(station.id.startsWith(`${id}-`)).toBe(true);
        expect(station.id).not.toContain('.');
        expect(station.id.slice(id.length + 1)).toHaveLength(MUNICIPAL_ID_HASH_LENGTH);
      }
    }
    for (const id of world.updates.map((update) => update.id)) expect(id).not.toContain('.');
  });

  // IMP-07, D-63
  it.each([
    ['the id user', CUSTOM_SPOT_DATA_SOURCE],
    ['an id with a dot', 'tel.aviv'],
    ['an id with a capital', 'Tel-Aviv'],
    ['an id with an underscore', 'tel_aviv'],
    ['an id with a space', 'tel aviv'],
    ['an empty id', ''],
  ])('refuses a list with %s, fetching and writing nothing', async (_name, id) => {
    serveStations('other', specs(2));

    await expect(runImport([geojsonSource('other'), geojsonSource(id)])).rejects.toThrow();

    expect(world.requests).toEqual([]);
    expect(world.updates).toEqual([]);
    expect(world.puts).toEqual([]);
  });

  // IMP-07, D-63
  it('refuses a list that uses an id twice, fetching and writing nothing', async () => {
    serveStations(A, specs(2));

    await expect(runImport([geojsonSource(A), geojsonSource(A)])).rejects.toThrow();

    expect(world.requests).toEqual([]);
    expect(world.updates).toEqual([]);
    expect(world.puts).toEqual([]);
  });
});

describe('permission', () => {
  // IMP-10, D-132, R-07
  it('loads unknown, requested and granted, never fetches a refused one and does not read none', async () => {
    const permissions = ['unknown', 'requested', 'granted'];
    const ids = permissions.map((permission) => `city-${permission}`);
    for (const id of ids) serveStations(id, specs(2));
    const sources = [
      ...permissions.map((permission, at) => geojsonSource(ids[at], { permission })),
      geojsonSource('city-refused', { permission: 'refused' }),
      csvSource('city-refused-file', 'refused.csv', { permission: 'refused' }),
      noneSource('city-none'),
    ];
    dropFile('refused.csv', 'שם,כתובת,x,y\nעמדה,רחוב,34.78,32.09\n');

    const result = await runImport(sources);

    expect(result.sources.map((source) => source.id).toSorted()).toEqual(
      [...ids, 'city-refused', 'city-refused-file'].toSorted()
    );
    for (const id of ids)
      expect(outcomeOf(result, id)).toMatchObject({ outcome: 'loaded', stations: 2 });
    expect(outcomeOf(result, 'city-refused').outcome).toBe('refused');
    expect(outcomeOf(result, 'city-refused-file').outcome).toBe('refused');
    // no request is made for it, and its file is not read
    expect(requestsTo(urlOf('city-refused'))).toEqual([]);
    expect(world.gets.map((get) => get.Key)).not.toContain(`${FILES_PREFIX}refused.csv`);
    expect(storedOf('city-refused')).toEqual([]);
    expect(storedOf('city-refused-file')).toEqual([]);
    expect(storedOf('city-none')).toEqual([]);
    // attribution is one lookup: url, permission and fetched_at of each source that was read
    const entries = storedSources();
    permissions.forEach((permission, at) => {
      expect(entries[ids[at]]).toMatchObject({ url: urlOf(ids[at]), permission });
      expect(fetchedAt(ids[at])).toBeGreaterThanOrEqual(NOW.getTime());
    });
    expect(entries['city-none']).toBeUndefined();
  });

  // IMP-10, D-132
  it('gives a source that was read from a file the file key in the bucket as its url', async () => {
    dropFile('granted.csv', 'שם,כתובת,x,y\nעמדה,רחוב,34.78,32.09\n');

    await runImport([csvSource('city-file', 'granted.csv')]);

    expect(storedSources()['city-file']).toMatchObject({
      url: `${FILES_PREFIX}granted.csv`,
      permission: 'granted',
    });
  });

  // IMP-10, D-132, R-07
  it('removes the stations of an earlier load when the source turns refused, and no longer fetches it', async () => {
    serveStations(A, specs(4));
    serveStations(B, specs(2, 100));
    await runImport([geojsonSource(A), geojsonSource(B)]);
    const ids = storedOf(A).map((station) => station.id);
    clearLogs();

    const result = await runImport([geojsonSource(A, { permission: 'refused' }), geojsonSource(B)]);

    expect(outcomeOf(result, A).outcome).toBe('refused');
    expect(outcomeOf(result, B).outcome).toBe('loaded');
    expect(requestsTo(urlOf(A))).toEqual([]);
    expect(world.updates.map((update) => update.id).toSorted()).toEqual(ids.toSorted());
    for (const update of world.updates) expect(valueOf(update, 'spot_status')).toBe('removed');
    for (const id of ids) expect(world.table.get(id)?.spot_status).toBe('removed');
    expect(storedOf(A).map((station) => station.status)).toEqual(ids.map(() => 'removed'));
    expect(withStatus(B, 'active')).toHaveLength(2);
  });

  // IMP-10, D-132, R-07
  it('removes only the stations of the refused source, even when another source id starts the same way', async () => {
    serveStations('tel', specs(3));
    serveStations('tel-aviv', specs(3, 100));
    await runImport([geojsonSource('tel'), geojsonSource('tel-aviv')]);
    const telIds = storedOf('tel').map((station) => station.id);
    clearLogs();

    await runImport([geojsonSource('tel', { permission: 'refused' }), geojsonSource('tel-aviv')]);

    expect(world.updates.map((update) => update.id).toSorted()).toEqual(telIds.toSorted());
    expect(withStatus('tel-aviv', 'active')).toHaveLength(3);
    expect(withStatus('tel', 'removed')).toHaveLength(3);
  });

  // IMP-10, D-132
  it('does not touch the table for a refused source that was never loaded', async () => {
    serveStations(B, specs(2));

    const result = await runImport([
      addressListSource(
        A,
        'x.csv',
        { south: 32, west: 34, north: 33, east: 35 },
        { permission: 'refused' }
      ),
      geojsonSource(B),
    ]);

    expect(outcomeOf(result, A).outcome).toBe('refused');
    expect(world.updates.every((update) => update.id.startsWith(`${B}-`))).toBe(true);
  });
});

describe('a source that loses stations between two runs', () => {
  const allowed = (total: number) => Math.floor(total * MUNICIPAL_MAX_DROP_SHARE);

  async function loadThenAnswer(
    total: number,
    answer: StationSpec[],
    options: { event?: { accept_drop?: string } } = {}
  ) {
    const sources = [geojsonSource(A)];
    serveStations(A, specs(total));
    await runImport(sources);
    const before = {
      rows: stored(),
      sources: structuredClone(storedSources()),
      table: structuredClone([...world.table]),
    };
    clearLogs();
    serveStations(A, answer);
    const result = await runImport(sources, { event: options.event });
    return { result, before };
  }

  // IMP-12, D-34, D-144
  it.each([8, 10])(
    'lets a source that had %i stations lose exactly the allowed share, and removes the missing',
    async (total) => {
      const lose = allowed(total);
      expect(lose).toBeGreaterThan(0);
      expect(lose / total).toBeLessThanOrEqual(MUNICIPAL_MAX_DROP_SHARE);

      const { result } = await loadThenAnswer(total, specs(total).slice(0, total - lose));

      expect(outcomeOf(result, A).outcome).toBe('loaded');
      expect(withStatus(A, 'active')).toHaveLength(total - lose);
      expect(withStatus(A, 'removed')).toHaveLength(lose);
      expect(world.updates).toHaveLength(lose);
      for (const update of world.updates) expect(valueOf(update, 'spot_status')).toBe('removed');
    }
  );

  // IMP-12, D-34, D-144
  it.each([8, 10])(
    'fails a source that had %i stations when one more is missing, and changes nothing of it',
    async (total) => {
      const lose = allowed(total) + 1;
      expect(lose / total).toBeGreaterThan(MUNICIPAL_MAX_DROP_SHARE);

      const { result, before } = await loadThenAnswer(total, specs(total).slice(0, total - lose));

      expect(outcomeOf(result, A).outcome).toBe('failed');
      expect(result.written).toBe(0);
      expect(world.updates).toEqual([]);
      expect([...world.table]).toEqual(before.table);
      expect(stored()).toEqual(before.rows);
      expect(storedSources()[A]).toEqual(before.sources[A]);
    }
  );

  // IMP-12, D-34, D-144
  it('fails a source that answers with none of its 8 stations, and changes nothing of it', async () => {
    const { result, before } = await loadThenAnswer(8, []);

    expect(outcomeOf(result, A).outcome).toBe('failed');
    expect(world.updates).toEqual([]);
    expect(stored()).toEqual(before.rows);
    expect(storedSources()[A]).toEqual(before.sources[A]);
  });

  // IMP-12, D-34, D-144
  it('never calls a first run a drop, however many stations it holds', async () => {
    serveStations(A, specs(3));
    serveStations(B, specs(12, 100));

    const first = await runImport([geojsonSource(A)]);
    expect(outcomeOf(first, A)).toMatchObject({ outcome: 'loaded', stations: 3 });

    // B is new in the file that already holds A: nothing before for B
    clearLogs();
    const second = await runImport([geojsonSource(A), geojsonSource(B)]);
    expect(outcomeOf(second, B)).toMatchObject({ outcome: 'loaded', stations: 12 });
    expect(withStatus(B, 'active')).toHaveLength(12);
  });

  // IMP-12, D-34, D-144
  it('lets a hand run accept the drop of the source it names, and only that one', async () => {
    const total = 8;
    const lose = allowed(total) + 1;
    serveStations(A, specs(total));
    serveStations(B, specs(total, 100));
    const sources = [geojsonSource(A), geojsonSource(B)];
    await runImport(sources);
    const beforeB = storedOf(B);
    clearLogs();
    serveStations(A, specs(total).slice(0, total - lose));
    serveStations(B, specs(total, 100).slice(0, total - lose));

    const result = await runImport(sources, { event: { accept_drop: A } });

    expect(outcomeOf(result, A).outcome).toBe('loaded');
    expect(withStatus(A, 'removed')).toHaveLength(lose);
    expect(withStatus(A, 'active')).toHaveLength(total - lose);
    expect(outcomeOf(result, B).outcome).toBe('failed');
    expect(storedOf(B)).toEqual(beforeB);
    expect(world.updates.every((update) => update.id.startsWith(`${A}-`))).toBe(true);
  });

  // IMP-12, D-34, D-144
  it('does not let a hand run that names another source accept this source`s drop', async () => {
    const total = 8;
    const lose = allowed(total) + 1;

    const { result, before } = await loadThenAnswer(total, specs(total).slice(0, total - lose), {
      event: { accept_drop: B },
    });

    expect(outcomeOf(result, A).outcome).toBe('failed');
    expect(world.updates).toEqual([]);
    expect(stored()).toEqual(before.rows);
  });
});

describe('the id of a station between runs', () => {
  const total = 8;
  const sources = [geojsonSource(A)];

  async function loaded(): Promise<StationSpec[]> {
    const all = specs(total);
    serveStations(A, all);
    await runImport(sources);
    clearLogs();
    return all;
  }

  // IMP-13, D-34, D-144
  it('keeps the id and updates the row when a station moves less than the match distance', async () => {
    const all = await loaded();
    const before = storedBy(all[0].address);
    const moved = northOf(all[0], MUNICIPAL_MATCH_DISTANCE_M - 1);
    expect(greatCircleDistanceMeters(all[0], moved)).toBeLessThan(MUNICIPAL_MATCH_DISTANCE_M);
    serveStations(A, [moved, ...all.slice(1)]);

    const result = await runImport(sources);

    expect(outcomeOf(result, A).outcome).toBe('loaded');
    expect(stored()).toHaveLength(total);
    const after = storedBy(all[0].address);
    expect(after.id).toBe(before.id);
    expect(after.lat).toBeCloseTo(moved.lat, 6);
    expect(after.status).toBe('active');
    expect(world.updates.map((update) => update.id)).toEqual([before.id]);
    expect(valueOf(world.updates[0], 'lat')).toBeCloseTo(moved.lat, 6);
    expect(world.table.get(before.id)?.lat).toBeCloseTo(moved.lat, 6);
  });

  // IMP-13, D-34, D-144
  it('gives a new id and removes the old row when a station moves farther than the match distance', async () => {
    const all = await loaded();
    const before = storedBy(all[0].address);
    const moved = northOf(all[0], MUNICIPAL_MATCH_DISTANCE_M + 1);
    expect(greatCircleDistanceMeters(all[0], moved)).toBeGreaterThan(MUNICIPAL_MATCH_DISTANCE_M);
    serveStations(A, [moved, ...all.slice(1)]);

    await runImport(sources);

    const atAddress = stored().filter((station) => station.address === all[0].address);
    expect(atAddress).toHaveLength(2);
    const old = atAddress.find((station) => station.id === before.id);
    const fresh = atAddress.find((station) => station.id !== before.id);
    expect(old?.status).toBe('removed');
    expect(fresh?.status).toBe('active');
    expect(fresh?.id.startsWith(`${A}-`)).toBe(true);
    expect(world.table.get(before.id)?.spot_status).toBe('removed');
    expect(world.updates.map((update) => update.id).toSorted()).toEqual(
      [before.id, fresh?.id].toSorted()
    );
  });

  // IMP-13, D-34
  it('keeps every id and writes nothing when the city renumbers and reorders its rows', async () => {
    const all = specs(total).map((station, at) => ({ ...station, oid: at + 1 }));
    serve(urlOf(A), () => json(featureCollection(all)));
    await runImport(sources);
    const before = stored();
    clearLogs();
    serve(urlOf(A), () =>
      json(
        featureCollection(
          all
            .toReversed()
            .map((station) => ({ ...station, oid: station.oid ? station.oid + 100 : 0 }))
        )
      )
    );

    const result = await runImport(sources);

    expect(result.written).toBe(0);
    expect(world.updates).toEqual([]);
    expect(stored()).toEqual(before);
  });

  // IMP-13, D-34
  it('lets each of two stations closer than the match distance keep its own id, nearest first, and merges none', async () => {
    const first = spec(0);
    const second = { ...northOf(first, 10), name: 'עמדה סמוכה', address: 'רחוב סמוך' };
    expect(greatCircleDistanceMeters(first, second)).toBeLessThan(MUNICIPAL_MATCH_DISTANCE_M);
    const rest = specs(total - 2, 100);
    serveStations(A, [first, second, ...rest]);
    await runImport(sources);
    const firstId = storedBy(first.address).id;
    const secondId = storedBy(second.address).id;
    expect(secondId).not.toBe(firstId);
    clearLogs();
    // both move 3 m south and the city lists them in the other order: the second's new point is 3 m from
    // its own old one and 7 m from the first's old one, so only "nearest first" keeps them apart
    const firstNow = northOf(first, -3);
    const secondNow = northOf(second, -3);
    serveStations(A, [secondNow, firstNow, ...rest]);

    const result = await runImport(sources);

    expect(outcomeOf(result, A).outcome).toBe('loaded');
    expect(stored()).toHaveLength(total);
    expect(withStatus(A, 'active')).toHaveLength(total);
    expect(storedBy(first.address)).toMatchObject({ id: firstId });
    expect(storedBy(second.address)).toMatchObject({ id: secondId });
    expect(storedBy(first.address).lat).toBeCloseTo(firstNow.lat, 6);
    expect(storedBy(second.address).lat).toBeCloseTo(secondNow.lat, 6);
    expect(world.updates.map((update) => update.id).toSorted()).toEqual(
      [firstId, secondId].toSorted()
    );
    expect(updatesOf(firstId)).toHaveLength(1);
  });
});
