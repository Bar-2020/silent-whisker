import { describe, expect, it, vi } from 'vite-plus/test';
import { geoCellOfPoint } from '../../../shared/geo/geo-cells';
import {
  MUNICIPAL_SAVE_RESERVE_MS,
  MUNICIPAL_WRITE_INTERVAL_MS,
} from '../../../shared/constants/municipal';
import { MS_PER_HOUR } from '../../../shared/constants/spot';
import { spotRowSchema } from '../../shared/schemas/spot-row.schema';
import {
  NOW,
  clearLogs,
  geojsonSource,
  installWorld,
  outcomeOf,
  runImport,
  serveStations,
  spec,
  specs,
  stored,
  storedBy,
  valueOf,
  world,
} from './harness';
import type { UpdateRecord } from './harness';

installWorld();

const A = 'city-a';
const sources = [geojsonSource(A)];

/** What the import owns of a row (IMP-15); `active` and `created_at` only as `if_not_exists`. */
const OWNED = [
  'spot_name',
  'address',
  'lat',
  'lng',
  'geo_cell',
  'point_precision',
  'data_source',
  'spot_status',
];
const FIRST_TIME_ONLY = ['active', 'created_at'];

function expectOnlyWhatTheImportOwns(update: UpdateRecord) {
  for (const [attribute, { onlyIfAbsent }] of Object.entries(update.set)) {
    if (FIRST_TIME_ONLY.includes(attribute)) {
      expect(onlyIfAbsent, `${attribute} of ${update.id} is set only the first time`).toBe(true);
    } else {
      expect(OWNED, `${attribute} of ${update.id}`).toContain(attribute);
      expect(onlyIfAbsent, `${attribute} of ${update.id} is always set`).toBe(false);
    }
  }
}

describe('the row of a new station', () => {
  // IMP-15, IMP-02, R-07, D-26
  it('is a spot row the schema reads, approved, active, from its source, with no creator', async () => {
    const [station] = [spec(0, { name: 'עמדת הגן', address: 'גן העצמאות' })];
    serveStations(A, [station]);

    await runImport(sources);

    const [id] = [...world.table.keys()];
    const row = world.table.get(id);
    expect(spotRowSchema.parse(row)).toMatchObject({
      spot_id: id,
      spot_name: 'עמדת הגן',
      address: 'גן העצמאות',
      active: true,
      data_source: A,
      spot_status: 'approved',
      point_precision: 'source_point',
      geo_cell: geoCellOfPoint(station),
      created_at: NOW.toISOString(),
    });
    expect(row?.lat).toBeCloseTo(station.lat, 6);
    expect(row?.lng).toBeCloseTo(station.lng, 6);
    expect(row).not.toHaveProperty('created_by');
    expectOnlyWhatTheImportOwns(world.updates[0]);
  });
});

describe('a station that is already stored', () => {
  // IMP-15, R-07, D-26
  it('keeps its log state, its inactive request and its creation time when the address changes, and changes only what the import owns', async () => {
    serveStations(A, [spec(0)]);
    await runImport(sources);
    const id = storedBy(spec(0).address).id;
    const row = world.table.get(id);
    const created_at = row?.created_at;
    const kept = {
      active: false,
      inactive_requested: true,
      chat_paused: true,
      last_fed_at: '2026-12-01T08:00:00.000Z',
      last_fed_amount: 'full',
      last_watered_at: '2026-12-01T09:00:00.000Z',
      food_empty_at: '2026-12-01T10:00:00.000Z',
      water_empty_at: '2026-12-01T11:00:00.000Z',
      kittens_seen_at: '2026-12-01T12:00:00.000Z',
      kittens_seen_by: '01JGX3K9Q0Z5T4V8N2M6B7C1D3',
      photo_key: 'photos/approved.jpg',
      removed_photo_keys: ['photos/old.jpg'],
    };
    Object.assign(row ?? {}, kept);
    clearLogs();
    vi.setSystemTime(new Date(NOW.getTime() + MS_PER_HOUR));
    serveStations(A, [spec(0, { address: 'רחוב חדש' })]);

    const result = await runImport(sources);

    expect(outcomeOf(result, A).outcome).toBe('loaded');
    expect(world.updates).toHaveLength(1);
    expect(world.updates[0].id).toBe(id);
    expectOnlyWhatTheImportOwns(world.updates[0]);
    expect(valueOf(world.updates[0], 'address')).toBe('רחוב חדש');
    const after = world.table.get(id);
    expect(after).toMatchObject({ ...kept, address: 'רחוב חדש', created_at });
    expect(spotRowSchema.parse(after)).toMatchObject({ active: false, inactive_requested: true });
  });

  // IMP-15, R-07
  it('keeps the log state of a station that vanishes and comes back, changing only its status', async () => {
    const all = specs(4);
    serveStations(A, all);
    await runImport(sources);
    const id = storedBy(all[3].address).id;
    const kept = {
      last_fed_at: '2026-12-01T08:00:00.000Z',
      active: false,
      inactive_requested: true,
    };
    Object.assign(world.table.get(id) ?? {}, kept);
    clearLogs();
    serveStations(A, all.slice(0, 3));
    await runImport(sources);
    expect(world.table.get(id)).toMatchObject({ ...kept, spot_status: 'removed' });
    for (const update of world.updates) expectOnlyWhatTheImportOwns(update);
    clearLogs();
    serveStations(A, all);

    await runImport(sources);

    expect(world.table.get(id)).toMatchObject({ ...kept, spot_status: 'approved' });
    for (const update of world.updates) expectOnlyWhatTheImportOwns(update);
  });

  // IMP-15, D-26
  it('leaves every row a spot row the schema reads, after several runs', async () => {
    serveStations(A, specs(6));
    await runImport(sources);
    serveStations(A, [...specs(5), spec(9, { name: 'חדשה' })]);
    await runImport(sources);

    expect(world.table.size).toBe(7);
    for (const row of world.table.values()) expect(() => spotRowSchema.parse(row)).not.toThrow();
  });
});

describe('writes to the table are paced and counted', () => {
  // IMP-15, D-26
  it('makes at most one write a second', async () => {
    serveStations(A, specs(5));

    const result = await runImport(sources);

    expect(result.written).toBe(5);
    expect(world.updates).toHaveLength(5);
    const times = world.updates.map((update) => update.at);
    times.forEach((time, at) => {
      if (at > 0) expect(time - times[at - 1]).toBeGreaterThanOrEqual(MUNICIPAL_WRITE_INTERVAL_MS);
    });
  });

  // IMP-15, D-26
  it('counts the stations it had no time to write, leaves them out of the file, and the next run writes them', async () => {
    const total = 10;
    serveStations(A, specs(total));

    const first = await runImport(sources, {
      timeLeftMs: MUNICIPAL_SAVE_RESERVE_MS + 3.5 * MUNICIPAL_WRITE_INTERVAL_MS,
    });

    expect(first.written).toBeGreaterThan(0);
    expect(first.unwritten).toBeGreaterThan(0);
    expect(first.written + first.unwritten).toBe(total);
    expect(world.updates).toHaveLength(first.written);
    // the stored file is still saved
    expect(world.puts).toHaveLength(1);
    expect(world.order.at(-1)).toBe('file');
    expect(
      stored()
        .map((station) => station.id)
        .toSorted()
    ).toEqual(world.updates.map((update) => update.id).toSorted());
    const writtenFirst = new Set(world.updates.map((update) => update.id));
    clearLogs();

    const second = await runImport(sources);

    expect(second.written).toBe(first.unwritten);
    expect(second.unwritten).toBe(0);
    for (const update of world.updates) expect(writtenFirst.has(update.id)).toBe(false);
    expect(stored()).toHaveLength(total);
    expect(world.table.size).toBe(total);
  });

  // IMP-15, D-26: "No new write with less left than this" (MUNICIPAL_SAVE_RESERVE_MS), at the moment of the write
  it('starts no write with less than the save reserve of the run left', async () => {
    serveStations(A, specs(10));

    await runImport(sources, {
      timeLeftMs: MUNICIPAL_SAVE_RESERVE_MS + 3.5 * MUNICIPAL_WRITE_INTERVAL_MS,
    });

    expect(world.updates.length).toBeGreaterThan(0);
    for (const update of world.updates) {
      expect(update.remaining).toBeGreaterThanOrEqual(MUNICIPAL_SAVE_RESERVE_MS);
    }
  });
});
