import type { GeoPoint } from '../../shared/geo/great-circle-distance';
import type { GeocodeDeps } from '../shared/geocode.types';
import type { MunicipalSource } from '../shared/schemas/municipal-source.schema';
import type { StationFeature } from '../shared/schemas/municipal-spots.schema';
import type { MunicipalImportSettings } from '../shared/schemas/settings.schema';

/** A source that is read: every kind but `none`. */
export type ReadableSource = Exclude<MunicipalSource, { kind: 'none' }>;

/** One row of a source as it came, before it is checked. */
export interface SourceRow {
  readonly name: unknown;
  readonly address: unknown;
  /** Longitude or easting. */
  readonly x: unknown;
  /** Latitude or northing. */
  readonly y: unknown;
}

/** A good row. */
export interface Station extends GeoPoint {
  readonly name: string;
  readonly address: string;
  readonly precision: StationFeature['properties']['precision'];
}

export interface BadRow {
  readonly row: number;
  readonly reason: string;
}

/** Where a row is, or why it cannot be placed. */
export type Locate = (row: SourceRow, address: string) => GeoPoint | string | Promise<GeoPoint | string>;

export interface SourceResult {
  readonly id: string;
  readonly outcome: 'loaded' | 'refused' | 'failed' | 'unfinished';
  readonly stations: number;
  readonly reason?: string;
  readonly bad_rows: readonly BadRow[];
}

export interface SourceRefresh {
  /** Every station of the source after this run, the removed ones included. */
  readonly features: readonly StationFeature[];
  readonly result: SourceResult;
}

export interface RunResult {
  readonly sources: readonly SourceResult[];
  readonly written: number;
  readonly unwritten: number;
}

/** What the Lambda runtime tells a run. */
export interface RunContext {
  readonly getRemainingTimeInMillis: () => number;
}

export interface Run {
  readonly settings: MunicipalImportSettings;
  readonly acceptDrop: string | undefined;
  /** When this run started, UTC. */
  readonly now: string;
  readonly timeLeft: () => number;
  readonly geocode: GeocodeDeps;
}
