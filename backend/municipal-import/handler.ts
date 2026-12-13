import { isDeepStrictEqual } from 'node:util';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import municipalNames from '../../shared/constants/municipal.json';
import {
  ISRAEL_BOUNDS,
  MUNICIPAL_GEOCODE_INTERVAL_MS,
  MUNICIPAL_SAVE_RESERVE_MS,
  MUNICIPAL_WRITE_INTERVAL_MS,
  MUNICIPAL_WRITE_RESERVE_MS,
} from '../../shared/constants/municipal';
import { checkIfInMapBox } from '../../shared/geo/in-box';
import { readSettings } from '../shared/env';
import { GeocoderUnavailable, lookupPlace } from '../shared/geocode';
import {
  municipalImportEventSchema,
  municipalSourcesSchema,
} from '../shared/schemas/municipal-source.schema';
import type { MunicipalSource } from '../shared/schemas/municipal-source.schema';
import type { MunicipalSpots, StationFeature } from '../shared/schemas/municipal-spots.schema';
import { municipalImportSettings } from '../shared/schemas/settings.schema';
import { sleep } from '../shared/sleep';
import type {
  Locate,
  ReadableSource,
  Run,
  RunContext,
  RunResult,
  SourceRefresh,
} from './municipal-import.types';
import { readRows } from './read-source';
import sourceList from './sources.json';
import { asRemoved, isDropTooBig, nextFeatures, pointOfRow, stationsFromRows } from './stations';
import { readStored, saveStored, writeSpot } from './store';

// The import of the cities' feeding stations (docs/SOURCES.md, D-34). Started by a monthly
// EventBridge rule, once by the deploy and by hand (infra/app/municipal-import.tf); no API route.
// A source that cannot be read keeps its stations; a crash raises the function's error alarm.

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});

/** No time is left for another address lookup in this run. */
class OutOfTimeError extends Error {}

function paced(intervalMs: number): () => Promise<void> {
  let next = 0;
  return async () => {
    await sleep(Math.max(0, next - Date.now()));
    next = Date.now() + intervalMs;
  };
}

/** An address list's rows: each address looked up in its city. `progress` records a lookup that did not happen. */
function addressLocator(
  source: Extract<ReadableSource, { kind: 'address_list' }>,
  run: Run,
  progress: { complete: boolean }
): Locate {
  return async (_row, address) => {
    // Without an address the lookup would answer the city's centre.
    if (!address) return 'no address';
    try {
      const place = await lookupPlace(run.geocode, `${address}, ${source.municipality.he}`);
      if (!place) return 'the address was not found';
      const inside = checkIfInMapBox(place, source.bounds) && checkIfInMapBox(place, ISRAEL_BOUNDS);
      return inside ? place : 'the address was found outside its city';
    } catch (error) {
      if (!(error instanceof GeocoderUnavailable || error instanceof OutOfTimeError)) throw error;
      progress.complete = false;
      return 'the address was not looked up';
    }
  };
}

function placement(source: ReadableSource, run: Run, progress: { complete: boolean }) {
  if (source.kind === 'address_list') {
    return { precision: 'geocoded' as const, locate: addressLocator(source, run, progress) };
  }
  const coordinates = source.kind === 'csv' ? source.coordinates : 'wgs84';
  const locate: Locate = (row) => pointOfRow(row, coordinates) ?? 'no point inside Israel';
  const precision = source.kind === 'csv' ? source.precision : ('source_point' as const);
  return { precision, locate };
}

async function loadSource(
  source: ReadableSource,
  stored: readonly StationFeature[],
  run: Run
): Promise<SourceRefresh> {
  const rows = await readRows(source, s3, run.settings.IMPORT_BUCKET);
  const progress = { complete: true };
  const { precision, locate } = placement(source, run, progress);
  const { stations, badRows } = await stationsFromRows(rows, precision, locate);
  const result = { id: source.id, stations: stations.length, bad_rows: badRows };
  const active = stored.filter(({ properties }) => properties.status === 'active').length;
  const accepted = !progress.complete || source.id === run.acceptDrop;
  if (!accepted && isDropTooBig(active, stations.length)) {
    const reason = `The count dropped from ${String(active)} to ${String(stations.length)}`;
    return { features: stored, result: { ...result, outcome: 'failed', reason } };
  }
  return {
    features: nextFeatures(source, stations, stored, progress.complete),
    result: { ...result, outcome: progress.complete ? 'loaded' : 'unfinished' },
  };
}

/** A `refused` source is not even asked (D-132); a failing one keeps what it had. */
async function refreshSource(
  source: ReadableSource,
  stored: readonly StationFeature[],
  run: Run
): Promise<SourceRefresh> {
  const nothing = { id: source.id, stations: 0, bad_rows: [] };
  if (source.permission === 'refused') {
    return { features: stored.map(asRemoved), result: { ...nothing, outcome: 'refused' } };
  }
  try {
    return await loadSource(source, stored, run);
  } catch (error) {
    console.error(`municipal import: ${source.id} failed`, error);
    return { features: stored, result: { ...nothing, outcome: 'failed', reason: String(error) } };
  }
}

function sourceEntry(
  source: ReadableSource,
  before: MunicipalSpots['sources'][string] | undefined,
  fetchedAt: string | undefined
): MunicipalSpots['sources'][string] {
  return {
    url: 'url' in source ? source.url : `${municipalNames.files_prefix}${source.file}`,
    permission: source.permission,
    fetched_at: fetchedAt ?? before?.fetched_at ?? null,
  };
}

/** Every source in turn, over what the last run stored. */
async function refreshAll(sources: readonly MunicipalSource[], previous: MunicipalSpots, run: Run) {
  const entries = { ...previous.sources };
  const features = new Map(previous.features.map((f) => [f.properties.id, f]));
  const results = [];
  for (const source of sources) {
    if (source.kind === 'none') continue;
    const stored = previous.features.filter(({ properties }) => properties.source === source.id);
    const refresh = await refreshSource(source, stored, run);
    const { outcome } = refresh.result;
    const fetched = outcome === 'loaded' || outcome === 'unfinished';
    entries[source.id] = sourceEntry(source, entries[source.id], fetched ? run.now : undefined);
    for (const feature of refresh.features) features.set(feature.properties.id, feature);
    results.push(refresh.result);
  }
  return { entries, features: [...features.values()], results };
}

/**
 * Writes the stations that differ from the stored ones, one a second. Returns what the table now
 * holds, so a station there was no time to write is written by the next run.
 */
async function writeChanged(
  previous: readonly StationFeature[],
  features: readonly StationFeature[],
  run: Run
) {
  const table = new Map(previous.map((f) => [f.properties.id, f]));
  const changed = features.filter((f) => !isDeepStrictEqual(f, table.get(f.properties.id)));
  const turn = paced(MUNICIPAL_WRITE_INTERVAL_MS);
  let written = 0;
  for (const feature of changed) {
    await turn();
    if (run.timeLeft() < MUNICIPAL_SAVE_RESERVE_MS) break;
    await writeSpot(db, run.settings.SPOTS_TABLE, feature, run.now);
    table.set(feature.properties.id, feature);
    written += 1;
  }
  return { stored: [...table.values()], written, unwritten: changed.length - written };
}

function startRun(event: unknown, context: RunContext): Run {
  const settings = readSettings(municipalImportSettings);
  const timeLeft = () => context.getRemainingTimeInMillis();
  const geocodeTurn = paced(MUNICIPAL_GEOCODE_INTERVAL_MS);
  const checkTime = () => {
    if (timeLeft() < MUNICIPAL_WRITE_RESERVE_MS) throw new OutOfTimeError();
  };
  return {
    settings,
    acceptDrop: municipalImportEventSchema.parse(event ?? {}).accept_drop,
    now: new Date().toISOString(),
    timeLeft,
    geocode: {
      db,
      cacheTable: settings.GEOCODE_CACHE_TABLE,
      counterTable: settings.COUNTERS_TABLE,
      // Checked before the wait too: once out of time, the rows left must be refused at once, not 15 s each.
      beforeAsking: async () => {
        checkTime();
        await geocodeTurn();
        checkTime();
      },
    },
  };
}

export async function handler(event: unknown, context: RunContext): Promise<RunResult> {
  const run = startRun(event, context);
  const sources = municipalSourcesSchema.parse(sourceList);
  const previous = await readStored(s3, run.settings.IMPORT_BUCKET);
  const { entries, features, results } = await refreshAll(sources, previous, run);
  const { stored, written, unwritten } = await writeChanged(previous.features, features, run);
  // Last, so the stored file never gets ahead of the table.
  await saveStored(s3, run.settings.IMPORT_BUCKET, {
    type: 'FeatureCollection',
    sources: entries,
    features: stored,
  });
  const result = { sources: results, written, unwritten };
  if (results.some(({ outcome }) => outcome === 'failed')) {
    console.error(municipalNames.failed_marker, JSON.stringify(result));
  }
  console.info(JSON.stringify(result));
  return result;
}
