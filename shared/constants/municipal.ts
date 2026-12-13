import { CONTACT_EMAIL } from './contact.ts';

// The import of the cities' feeding stations (docs/SOURCES.md). The bucket's keys are in
// municipal.json, which Terraform reads too.

/** A source's permission state; only `refused` stops a load (D-132). */
export const MUNICIPAL_PERMISSIONS = ['unknown', 'requested', 'granted', 'refused'] as const;

/** A rectangle around Israel: a point outside it is a bad row (D-144). */
export const ISRAEL_BOUNDS = { south: 29.4, west: 34.2, north: 33.4, east: 35.95 } as const;

/** A station's id is its source's id and this much of a hash of its point, rounded to these decimals. */
export const MUNICIPAL_ID_HASH_LENGTH = 16;
export const MUNICIPAL_ID_DECIMALS = 5;

/** A point closer than this to a stored one of the same source is that station, moved (D-144). */
export const MUNICIPAL_MATCH_DISTANCE_M = 20;

/** The share of a source's stations that may vanish between two runs; more is an outage (D-144). */
export const MUNICIPAL_MAX_DROP_SHARE = 0.25;

/** More than these from one source is a wrong address or a broken file: the source fails. */
export const MUNICIPAL_MAX_BYTES = 5_000_000;
export const MUNICIPAL_MAX_STATIONS = 2000;

export const MUNICIPAL_ADDRESS_MAX_LENGTH = 200;

export const MUNICIPAL_FETCH_TIMEOUT_MS = 20_000;

/** One station a second: the table and each of its indexes have 1 write unit (D-26). */
export const MUNICIPAL_WRITE_INTERVAL_MS = 1000;

/** At most 4 address lookups a minute from a recurring script (Nominatim's policy, D-34). */
export const MUNICIPAL_GEOCODE_INTERVAL_MS = 15_000;

/** No new lookup with less of the run's time left than this, so there is time to write. */
export const MUNICIPAL_WRITE_RESERVE_MS = 300_000;

/** No new write with less left than this, so the stored file is still saved. */
export const MUNICIPAL_SAVE_RESERVE_MS = 30_000;

export const MUNICIPAL_USER_AGENT = `SilentWhisker/1.0 (${CONTACT_EMAIL})`;
