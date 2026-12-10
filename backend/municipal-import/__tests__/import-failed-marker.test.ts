import { describe, expect, it, vi } from 'vite-plus/test';
import { z } from 'zod';
import { STATUS_UNAVAILABLE } from '../../../shared/constants/http';
import { GEOCODER_URL } from '../../../shared/constants/geocode';
import {
  MUNICIPAL_MAX_DROP_SHARE,
  MUNICIPAL_SAVE_RESERVE_MS,
  MUNICIPAL_WRITE_INTERVAL_MS,
} from '../../../shared/constants/municipal';
import municipal from '../../../shared/constants/municipal.json';
import {
  addressListSource,
  csvSource,
  dropFile,
  geojsonSource,
  installWorld,
  outcomeOf,
  runImport,
  serve,
  serveStations,
  specs,
  toCsv,
} from './harness';
import type { RunResult } from './harness';

installWorld();

// IMP-17, D-144: a failed source makes the run log the marker line as an error, once, with the result; the alarm on
// that line is INFRA-15. Only the marker line counts: the code logs each failing source's own error with other text.

const A = 'city-a';
const B = 'city-b';
const C = 'city-c';
const MARKER = municipal.failed_marker;

const errorCalls = (): unknown[][] =>
  vi.mocked(console.error).mock.calls.map((call): unknown[] => [...call]);
const markerLines = (): unknown[][] => errorCalls().filter(([first]) => first === MARKER);
const forgetLogs = () => {
  vi.mocked(console.error).mockClear();
};

const loggedSchema = z.object({
  sources: z.array(z.object({ id: z.string(), outcome: z.string() })),
  written: z.number(),
  unwritten: z.number(),
});

/** The result in the marker line: the later argument that is JSON with `sources`, `written` and `unwritten`. */
function resultLoggedWith(line: unknown[]): z.infer<typeof loggedSchema> {
  for (const argument of line.slice(1)) {
    if (typeof argument !== 'string') continue;
    try {
      const parsed = loggedSchema.safeParse(JSON.parse(argument));
      if (parsed.success) return parsed.data;
    } catch {
      // not JSON: look at the next argument
    }
  }
  throw new Error('no later argument of the marker line holds the result as JSON');
}

function expectNoMarkerLine() {
  expect(markerLines()).toEqual([]);
}

/** The marker line is there once, as an error and no other level, and carries what the run answered. */
function expectOneMarkerLine(result: RunResult) {
  const lines = markerLines();
  expect(lines).toHaveLength(1);
  for (const level of ['log', 'info', 'warn'] as const) {
    expect(vi.mocked(console[level]).mock.calls.some(([first]) => first === MARKER)).toBe(false);
  }
  const logged = resultLoggedWith(lines[0]);
  expect(logged.sources.map(({ id, outcome }) => [id, outcome]).toSorted()).toEqual(
    result.sources.map(({ id, outcome }) => [id, outcome]).toSorted()
  );
  expect(logged.written).toBe(result.written);
  expect(logged.unwritten).toBe(result.unwritten);
}

const lose = (total: number) => Math.floor(total * MUNICIPAL_MAX_DROP_SHARE) + 1;

describe('the line a failed source makes the run log', () => {
  // IMP-17, D-144
  it('logs the marker once, with the result, when a source loses more than the allowed share next to one that loads', async () => {
    const total = 8;
    serveStations(A, specs(total));
    serveStations(B, specs(2, 100));
    const sources = [geojsonSource(A), geojsonSource(B)];
    await runImport(sources);
    expectNoMarkerLine();
    forgetLogs();
    serveStations(A, specs(total).slice(0, total - lose(total)));
    serveStations(B, specs(3, 100));

    const result = await runImport(sources);

    expect(outcomeOf(result, A).outcome).toBe('failed');
    expect(outcomeOf(result, B).outcome).toBe('loaded');
    expectOneMarkerLine(result);
  });

  // IMP-17, D-144
  it('logs the marker once, with the result, when a file cannot be read next to a source that loads', async () => {
    serveStations(B, specs(2, 100));

    const result = await runImport([csvSource(C, 'not-dropped.csv'), geojsonSource(B)]);

    expect(outcomeOf(result, C).outcome).toBe('failed');
    expect(outcomeOf(result, B).outcome).toBe('loaded');
    expectOneMarkerLine(result);
  });

  // IMP-17, D-144
  it('logs the marker once, not once per source, when several sources fail', async () => {
    const total = 8;
    serveStations(A, specs(total));
    serveStations(B, specs(2, 100));
    const sources = [geojsonSource(A), geojsonSource(B), csvSource(C, 'not-dropped.csv')];
    await runImport([geojsonSource(A), geojsonSource(B)]);
    forgetLogs();
    serveStations(A, specs(total).slice(0, total - lose(total)));
    serveStations(B, specs(3, 100));

    const result = await runImport(sources);

    expect(outcomeOf(result, A).outcome).toBe('failed');
    expect(outcomeOf(result, C).outcome).toBe('failed');
    expect(outcomeOf(result, B).outcome).toBe('loaded');
    expectOneMarkerLine(result);
  });

  // IMP-17, D-144
  it('logs no marker when every source loads', async () => {
    serveStations(A, specs(3));
    serveStations(B, specs(2, 100));

    const result = await runImport([geojsonSource(A), geojsonSource(B)]);

    expect(result.sources.map((source) => source.outcome)).toEqual(['loaded', 'loaded']);
    expectNoMarkerLine();
  });

  // IMP-17, D-132, D-144
  it('logs no marker for a source that is refused: a refusal is not a failure', async () => {
    serveStations(A, specs(3));
    serveStations(B, specs(2, 100));
    await runImport([geojsonSource(A), geojsonSource(B)]);
    forgetLogs();

    const result = await runImport([geojsonSource(A, { permission: 'refused' }), geojsonSource(B)]);

    expect(outcomeOf(result, A).outcome).toBe('refused');
    expect(outcomeOf(result, B).outcome).toBe('loaded');
    expectNoMarkerLine();
  });

  // IMP-17, D-144: "a run that only could not write everything, `unwritten`, is not an alert" (SOURCES.md)
  it('logs no marker for a run that had no time to write every station', async () => {
    serveStations(A, specs(10));

    const result = await runImport([geojsonSource(A)], {
      timeLeftMs: MUNICIPAL_SAVE_RESERVE_MS + 3.5 * MUNICIPAL_WRITE_INTERVAL_MS,
    });

    expect(result.unwritten).toBeGreaterThan(0);
    expect(outcomeOf(result, A).outcome).toBe('loaded');
    expectNoMarkerLine();
  });

  // IMP-17, D-144: only a `failed` source is an alert; an address list not looked up to the end is `unfinished`
  it('logs no marker for an address list that is unfinished', async () => {
    serve(GEOCODER_URL, () => new Response('busy', { status: STATUS_UNAVAILABLE }));
    dropFile('addresses.csv', toCsv([['כתובת'], ['הנמל 1'], ['הרצל 2']]));
    serveStations(B, specs(2, 100));
    const haifa = { south: 32.7, west: 34.9, north: 32.9, east: 35.1 };

    const result = await runImport([
      addressListSource('city-g', 'addresses.csv', haifa),
      geojsonSource(B),
    ]);

    expect(outcomeOf(result, 'city-g').outcome).toBe('unfinished');
    expect(outcomeOf(result, B).outcome).toBe('loaded');
    expectNoMarkerLine();
  });
});
