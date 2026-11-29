import { readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { describe, expect, it } from 'vite-plus/test';
import { spotRowSchema } from '../backend/shared/schemas/spot-row.schema';
import { GEO_CELL_LENGTH, GEOHASH_ALPHABET } from '../shared/constants/geo';
import { USER_DATA_SOURCE } from '../shared/constants/spot';
import spotIndex from '../shared/constants/spot-index.json';
import { spotSchema } from '../shared/schemas/spot.schema';

const TERRAFORM_DIR = resolve(__dirname, '../infra/app');

/** The attribute and key names of the `spots` table and its indexes, as Terraform writes them. */
function spotsTableNames(): string[] {
  const terraform = readdirSync(TERRAFORM_DIR)
    .filter((file) => file.endsWith('.tf'))
    .map((file) => readFileSync(join(TERRAFORM_DIR, file), 'utf8'))
    .join('\n');
  const body = /resource "aws_dynamodb_table" "spots" \{([\s\S]*?)\n\}/.exec(terraform)?.[1] ?? '';
  return [
    ...body.matchAll(/\b(?:hash_key|range_key|attribute_name)\s*=\s*"([^"]+)"/g),
    ...body.matchAll(/\battribute\s*\{[^}]*?\bname\s*=\s*"([^"]+)"/g),
  ].map((match) => match[1]);
}

// DATA-06, D-119
describe('no spot field is a DynamoDB reserved word', () => {
  const reserved = new Set(
    readFileSync(resolve(__dirname, 'dynamodb-reserved-words.txt'), 'utf8')
      .toUpperCase()
      .split(/\s+/)
      .filter(Boolean)
  );
  const isReserved = (name: string) => reserved.has(name.toUpperCase());

  it('checks against a list that holds the usual traps and not the chosen names', () => {
    expect(['name', 'status', 'source'].filter(isReserved)).toEqual(['name', 'status', 'source']);
    expect(
      ['spot_name', 'spot_status', 'data_source', 'report_status', 'point_precision'].filter(
        isReserved
      )
    ).toEqual([]);
  });

  it('finds the keys of the table and its indexes', () => {
    expect(spotsTableNames()).toEqual(
      expect.arrayContaining(['spot_id', 'geo_cell', 'spot_status', 'created_at'])
    );
  });

  it('holds for the schemas, the index fields and the table', () => {
    const names = [
      ...Object.keys(spotRowSchema.shape),
      ...Object.keys(spotSchema.shape),
      ...spotIndex.map_fields,
      ...spotsTableNames(),
    ];

    expect(names.filter(isReserved)).toEqual([]);
  });
});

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

  // `canSeeSpot` reads answer fields and "is the creator", so the answer covers it
  it('hold every stored field the map answer and canSeeSpot need', () => {
    const needed = Object.keys(spotSchema.shape)
      .filter((field) => !KEYS.has(field))
      .map((field) => STORED_AS[field] ?? field);

    expect(needed.filter((field) => !spotIndex.map_fields.includes(field))).toEqual([]);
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
    data_source: USER_DATA_SOURCE,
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
