// The rules of the import that need no AWS: which rows are good, which stored station each one is,
// and when a source is not to be believed (docs/SOURCES.md).
import { createHash } from 'node:crypto';
import {
  ISRAEL_BOUNDS,
  MUNICIPAL_ADDRESS_MAX_LENGTH,
  MUNICIPAL_ID_DECIMALS,
  MUNICIPAL_ID_HASH_LENGTH,
  MUNICIPAL_MATCH_DISTANCE_M,
  MUNICIPAL_MAX_DROP_SHARE,
} from '../../shared/constants/municipal';
import { SPOT_NAME_MAX_LENGTH } from '../../shared/constants/spot';
import { greatCircleDistanceMeters } from '../../shared/geo/great-circle-distance';
import type { GeoPoint } from '../../shared/geo/great-circle-distance';
import { itmToPoint } from '../../shared/geo/itm';
import type { MapBox } from '../../shared/schemas/spot.schema';
import { cellTextSchema, coordinateSchema } from '../shared/schemas/municipal-spots.schema';
import type { StationFeature } from '../shared/schemas/municipal-spots.schema';
import type { BadRow, Locate, ReadableSource, SourceRow, Station } from './municipal-import.types';

/** False for a point that is not a number too. */
export const inBox = ({ lat, lng }: GeoPoint, { south, west, north, east }: MapBox): boolean =>
  lat >= south && lat <= north && lng >= west && lng <= east;

/** The row's own point in GPS, or undefined when it has none or it is not in Israel. */
export function pointOfRow(row: SourceRow, coordinates: 'wgs84' | 'itm'): GeoPoint | undefined {
  const x = coordinateSchema.safeParse(row.x);
  const y = coordinateSchema.safeParse(row.y);
  if (!x.success || !y.success) return undefined;
  const point = coordinates === 'itm' ? itmToPoint(x.data, y.data) : { lat: y.data, lng: x.data };
  return inBox(point, ISRAEL_BOUNDS) ? point : undefined;
}

/** A station takes the name its source gives, else its address (R-41, D-142). */
function labelOfRow(row: SourceRow): Pick<Station, 'name' | 'address'> | undefined {
  const address = cellTextSchema.parse(row.address).slice(0, MUNICIPAL_ADDRESS_MAX_LENGTH).trim();
  const name = (cellTextSchema.parse(row.name) || address).slice(0, SPOT_NAME_MAX_LENGTH).trim();
  return name ? { name, address } : undefined;
}

const pointKey = ({ lat, lng }: GeoPoint): string =>
  `${lat.toFixed(MUNICIPAL_ID_DECIMALS)},${lng.toFixed(MUNICIPAL_ID_DECIMALS)}`;

/** The good rows as stations, and the others with their number and why. */
export async function stationsFromRows(
  rows: readonly SourceRow[],
  precision: Station['precision'],
  locate: Locate
): Promise<{ stations: Station[]; badRows: BadRow[] }> {
  const stations: Station[] = [];
  const badRows: BadRow[] = [];
  const taken = new Set<string>();
  for (const [index, row] of rows.entries()) {
    const label = labelOfRow(row);
    const found = label ? await locate(row, label.address) : 'no name and no address';
    const reason = typeof found === 'string' ? found : undefined;
    if (!label || typeof found === 'string' || taken.has(pointKey(found))) {
      badRows.push({ row: index + 1, reason: reason ?? 'a second station at the same point' });
    } else {
      taken.add(pointKey(found));
      stations.push({ ...label, lat: found.lat, lng: found.lng, precision });
    }
  }
  return { stations, badRows };
}

/** Starts with the source's id and has no dot (D-63). */
function newId(sourceId: string, point: GeoPoint, taken: ReadonlySet<string>): string {
  let seed = pointKey(point);
  for (;;) {
    const hash = createHash('sha256').update(seed).digest('hex');
    const id = `${sourceId}-${hash.slice(0, MUNICIPAL_ID_HASH_LENGTH)}`;
    // Taken when a station that moved away from this point still holds its id.
    if (!taken.has(id)) return id;
    seed += '#';
  }
}

/** Each station's stored one, if it moved less than the match distance, the nearest pairs first. */
function matchStored(
  stations: readonly Station[],
  stored: readonly StationFeature[]
): Map<Station, string> {
  const pairs = stations.flatMap((station) =>
    stored.flatMap(({ geometry: { coordinates }, properties: { id } }) => {
      const [lng, lat] = coordinates;
      const meters = greatCircleDistanceMeters(station, { lat, lng });
      return meters < MUNICIPAL_MATCH_DISTANCE_M ? [{ station, id, meters }] : [];
    })
  );
  const matches = new Map<Station, string>();
  const used = new Set<string>();
  for (const { station, id } of pairs.toSorted((a, b) => a.meters - b.meters)) {
    if (matches.has(station) || used.has(id)) continue;
    matches.set(station, id);
    used.add(id);
  }
  return matches;
}

export const asRemoved = (feature: StationFeature): StationFeature => ({
  ...feature,
  properties: { ...feature.properties, status: 'removed' },
});

/**
 * The source's stations after this run: each one read, under its stored id or a new one, and the
 * stored ones not seen, `removed` unless the run could not finish reading the source.
 */
export function nextFeatures(
  source: ReadableSource,
  stations: readonly Station[],
  stored: readonly StationFeature[],
  complete: boolean
): StationFeature[] {
  const matches = matchStored(stations, stored);
  const taken = new Set(stored.map(({ properties }) => properties.id));
  const seen = stations.map((station): StationFeature => {
    const id = matches.get(station) ?? newId(source.id, station, taken);
    taken.add(id);
    return {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [station.lng, station.lat] },
      properties: {
        id,
        name: station.name,
        address: station.address,
        city: source.municipality.he,
        source: source.id,
        precision: station.precision,
        status: 'active',
      },
    };
  });
  const kept = new Set(seen.map(({ properties }) => properties.id));
  const gone = stored.filter(({ properties }) => !kept.has(properties.id));
  return [...seen, ...(complete ? gone.map(asRemoved) : gone)];
}

/**
 * Whether a source lost too many stations since the last run to be believed: an outage or a broken
 * file must not empty the map. `previousActive` is how many of its stations are on the map now,
 * `fetched` how many good ones this run read.
 */
export function isDropTooBig(previousActive: number, fetched: number): boolean {
  // Losing every station is always too big, a first run (nothing before) never is, and a small city
  // that loses one station needs `accept_drop`.
  return previousActive - fetched > previousActive * MUNICIPAL_MAX_DROP_SHARE;
}
