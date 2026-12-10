import { describe, expect, it } from 'vite-plus/test';
import {
  arcgisSource,
  featureCollection,
  geojsonSource,
  installWorld,
  json,
  layerOf,
  outcomeOf,
  requestsTo,
  runImport,
  serve,
  serveStations,
  specs,
  storedOf,
  valueOf,
  world,
} from './harness';
import type { StationSpec } from './harness';

installWorld();

const A = 'city-a';
const PAGE_SIZE = 2;

/** The layer answers `PAGE_SIZE` stations at a time, by `resultOffset`, saying so as the server does. */
function serveInPages(
  stations: StationSpec[],
  flag: (more: boolean) => Record<string, unknown>
): void {
  serve(layerOf(A), (url) => {
    const offset = Number(url.searchParams.get('resultOffset') ?? 0);
    const page = stations.slice(offset, offset + PAGE_SIZE);
    return json(featureCollection(page, flag(offset + PAGE_SIZE < stations.length)));
  });
}

const offsetsAsked = () =>
  requestsTo(layerOf(A)).map((request) =>
    Number(new URL(request.url).searchParams.get('resultOffset') ?? 0)
  );

describe('a map server layer that answers in pages', () => {
  // IMP-14, D-34
  it.each([
    ['at the top', (more: boolean) => (more ? { exceededTransferLimit: true } : {})],
    ['at the top, false on the last page', (more: boolean) => ({ exceededTransferLimit: more })],
    [
      'under properties',
      (more: boolean) => (more ? { properties: { exceededTransferLimit: true } } : {}),
    ],
    [
      'under properties, false on the last page',
      (more: boolean) => ({ properties: { exceededTransferLimit: more } }),
    ],
  ])(
    'asks for the next page while the flag is %s, and loads every station once',
    async (_name, flag) => {
      const all = specs(5);
      serveInPages(all, flag);

      const result = await runImport([arcgisSource(A)]);

      expect(outcomeOf(result, A)).toMatchObject({ outcome: 'loaded', stations: 5, bad_rows: [] });
      expect(
        storedOf(A)
          .map((station) => station.address)
          .toSorted()
      ).toEqual(all.map((station) => station.address).toSorted());
      expect(new Set(storedOf(A).map((station) => station.id)).size).toBe(5);
      expect(world.updates).toHaveLength(5);
      // every request asks the same way, with a growing offset, and none after the flag is gone
      const asked = requestsTo(layerOf(A));
      expect(asked).toHaveLength(Math.ceil(all.length / PAGE_SIZE));
      for (const request of asked) {
        const query = new URL(request.url).searchParams;
        expect(query.get('where')).toBe('1=1');
        expect(query.get('outFields')).toBe('*');
        expect(query.get('outSR')).toBe('4326');
        expect(query.get('f')).toBe('geojson');
      }
      const offsets = offsetsAsked();
      expect(offsets[0]).toBe(0);
      offsets.forEach((offset, at) => {
        if (at > 0) expect(offset).toBeGreaterThan(offsets[at - 1]);
      });
    }
  );

  // IMP-14, D-34
  it('asks once when the layer answers everything in one page', async () => {
    serve(layerOf(A), () => json(featureCollection(specs(3))));

    const result = await runImport([arcgisSource(A)]);

    expect(outcomeOf(result, A)).toMatchObject({ outcome: 'loaded', stations: 3 });
    expect(requestsTo(layerOf(A))).toHaveLength(1);
  });

  // IMP-14, IMP-11, D-34, D-35
  it('marks the stations of a map server as source_point', async () => {
    serve(layerOf(A), () => json(featureCollection(specs(2))));

    await runImport([arcgisSource(A)]);

    for (const station of storedOf(A)) expect(station.precision).toBe('source_point');
    for (const update of world.updates)
      expect(valueOf(update, 'point_precision')).toBe('source_point');
  });

  // IMP-04, IMP-14, D-34
  it('fails the whole source, loading none of its first page, when a later page is an error with status 200', async () => {
    serveStations('city-b', specs(2, 100));
    serve(layerOf(A), (url) => {
      const offset = Number(url.searchParams.get('resultOffset') ?? 0);
      if (offset > 0) return json({ error: { code: 500, message: 'Service error', details: [] } });
      return json(featureCollection(specs(PAGE_SIZE), { exceededTransferLimit: true }));
    });

    const result = await runImport([arcgisSource(A), geojsonSource('city-b')]);

    expect(outcomeOf(result, A).outcome).toBe('failed');
    expect(storedOf(A)).toEqual([]);
    expect(world.updates.every((update) => update.id.startsWith('city-b-'))).toBe(true);
    expect(outcomeOf(result, 'city-b').outcome).toBe('loaded');
  });
});
