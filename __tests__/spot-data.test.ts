import { describe, expect, it } from 'vite-plus/test';
import { spotRowSchema } from '../backend/shared/schemas/spot-row.schema';
import { GEO_CELL_LENGTH, GEOHASH_ALPHABET } from '../shared/constants/geo';
import { CUSTOM_SPOT_DATA_SOURCE } from '../shared/constants/spot';
import spotIndex from '../shared/constants/spot-index.json';
import { spotSchema } from '../shared/schemas/spot.schema';
import { spotSearchResultSchema } from '../shared/schemas/spot-search.schema';
import { CAN_SEE_SPOT_CASES } from '../shared/__tests__/can-see-spot-table';

// SPOT-36, D-121, R-03: a map read never has to read the table
describe('the fields of the map index', () => {
  /** Answer fields that come from a stored field of another name (DATA.md). */
  const STORED_AS: Record<string, string> = {
    is_creator: 'created_by',
    photo_waiting_for_admin: 'photo_awaiting_admin',
    photo_url: 'photo_key',
    kittens_seen: 'kittens_seen_at',
  };
  /** The table key and the index key come with every index row. */
  const KEYS = new Set(['spot_id', 'geo_cell']);

  it('are all fields of the stored row', () => {
    expect(spotIndex.map_fields.filter((field) => !(field in spotRowSchema.shape))).toEqual([]);
  });

  // `canMemberSeeSpot` reads answer fields and "is the creator", so the answer covers it
  it('hold every stored field the map answer and canMemberSeeSpot need', () => {
    const needed = Object.keys(spotSchema.shape)
      .filter((field) => !KEYS.has(field))
      .map((field) => STORED_AS[field] ?? field);

    expect(needed.filter((field) => !spotIndex.map_fields.includes(field))).toEqual([]);
  });
});

// SPOT-36, D-121, D-127, D-143, R-03: search reads the list from the spot_status index and never the table
describe('the fields of the search list', () => {
  /** The keys the spot_status index has itself. */
  const INDEX_KEYS = new Set(['spot_id', 'spot_status', 'created_at']);
  /** Result fields that come from a stored field of another name. */
  const STORED_AS: Record<string, string> = { kittens_seen: 'kittens_seen_at' };

  const needed = [
    // canMemberSeeSpot and the colours it works out
    ...Object.keys(CAN_SEE_SPOT_CASES[0].spot),
    // "is the creator" for canMemberSeeSpot
    'created_by',
    // the result and its order: kittens first, then the name
    ...Object.keys(spotSearchResultSchema.shape).map((field) => STORED_AS[field] ?? field),
  ].filter((field) => !INDEX_KEYS.has(field));

  it('hold every field canMemberSeeSpot, the result and its order need, except the keys of the index', () => {
    expect(needed.filter((field) => !spotIndex.search_fields.includes(field))).toEqual([]);
    expect(needed).toContain('kittens_seen_at');
    expect(needed).toContain('created_by');
    expect(needed).toContain('spot_name');
  });

  it('are all fields of the stored row', () => {
    expect(spotIndex.search_fields.filter((field) => !(field in spotRowSchema.shape))).toEqual([]);
  });

  it('are all map fields too, so the index holds them', () => {
    expect(
      spotIndex.search_fields.filter((field) => !spotIndex.map_fields.includes(field))
    ).toEqual([]);
  });

  it('do not list a field twice', () => {
    expect(new Set(spotIndex.search_fields).size).toBe(spotIndex.search_fields.length);
    expect(new Set(spotIndex.map_fields).size).toBe(spotIndex.map_fields.length);
  });
});

// R-41, D-142: every spot has a name
describe('a spot without a name', () => {
  const base = {
    spot_id: '01JDSPOT000000000000000000',
    spot_name: 'רחוב הרצל',
    address: 'הרצל 1, תל אביב-יפו',
    lat: 32.0853,
    lng: 34.7818,
    active: true,
    data_source: CUSTOM_SPOT_DATA_SOURCE,
    spot_status: 'approved',
  };
  const row = {
    ...base,
    geo_cell: GEOHASH_ALPHABET.slice(0, GEO_CELL_LENGTH),
    created_at: '2026-11-29T00:00:00.000Z',
  };
  const answer = {
    ...base,
    is_creator: false,
    point_precision: null,
    reviewed_at: null,
    inactive_requested: false,
    photo_waiting_for_admin: false,
    photo_url: null,
    kittens_seen: false,
    last_fed_at: null,
    last_fed_amount: null,
    last_watered_at: null,
    food_empty_at: null,
    water_empty_at: null,
  };

  it('is accepted with a name, as a row and as an answer', () => {
    expect(spotRowSchema.safeParse(row).success).toBe(true);
    expect(spotSchema.safeParse(answer).success).toBe(true);
  });

  it.each(['', '   '])('refuses the name "%s" in a row and in an answer', (spot_name) => {
    expect(spotRowSchema.safeParse({ ...row, spot_name }).success).toBe(false);
    expect(spotSchema.safeParse({ ...answer, spot_name }).success).toBe(false);
  });
});
