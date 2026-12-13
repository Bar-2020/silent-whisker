import { describe, expect, it } from 'vite-plus/test';
import { MAX_LATITUDE, MAX_LONGITUDE } from '../shared/constants/geo';
import { cityNamesSchema, parseCityCodes } from '../shared/schemas/city-names.schema';

/** PROF-40 and PROF-41, D-117: what the server reads of a city file (the codes) and what the app reads (the rows). */

const OLD_ROWS = [
  [201, 'חיפה', 'Haifa'],
  [202, 'ירושלים', 'Jerusalem'],
];
const NEW_ROWS = [
  [201, 'חיפה', 'Haifa', [32.794, 34.9896]],
  [202, 'ירושלים', 'Jerusalem', null],
  [203, 'באר שבע', "Be'er Sheva", [31.253, 34.7915]],
];

describe('parseCityCodes (PROF-40, D-117)', () => {
  // PROF-40, D-117
  it('reads the codes of a file of the old rows, so the first run of the monthly job after Phase 3 still works', () => {
    expect(parseCityCodes(JSON.stringify(OLD_ROWS))).toEqual(new Set([201, 202]));
  });

  // PROF-40, D-117
  it('reads the codes of a file of the new rows, with a position and with null', () => {
    expect(parseCityCodes(JSON.stringify(NEW_ROWS))).toEqual(new Set([201, 202, 203]));
  });

  // PROF-40, D-117
  it('reads a file that mixes old and new rows', () => {
    expect(parseCityCodes(JSON.stringify([...OLD_ROWS, ...NEW_ROWS.slice(2)]))).toEqual(
      new Set([201, 202, 203])
    );
  });

  // PROF-40, D-117: the docs list an empty list among the inputs and say only that "the others throw"; an empty list is a
  // valid file of no rows, so it gives no codes
  it('gives no codes for an empty list', () => {
    expect(parseCityCodes('[]')).toEqual(new Set());
  });

  // PROF-40, D-117
  it.each([
    ['text that is not JSON', 'not json'],
    ['an empty text', ''],
    ['JSON that is not a list', '{"a":1}'],
    ['a row with no items', '[[]]'],
    ['a row with no code', JSON.stringify([[null, 'חיפה', 'Haifa']])],
    ['a row whose first item is a name', JSON.stringify([['חיפה', 'Haifa']])],
    ['a code that is 0', JSON.stringify([[0, 'חיפה', 'Haifa', null]])],
    ['a negative code', JSON.stringify([[-5, 'חיפה', 'Haifa', null]])],
    ['a code that is not whole', JSON.stringify([[1.5, 'חיפה', 'Haifa', null]])],
    ['a code that is text', JSON.stringify([['201', 'חיפה', 'Haifa', null]])],
    ['a row that is an object', JSON.stringify([{ code: 201 }])],
    ['a row that is text', JSON.stringify(['201'])],
    ['a row that is null', JSON.stringify([null])],
    ['one bad row among good ones', JSON.stringify([...NEW_ROWS, [0, 'x', 'y', null]])],
  ])('throws for %s', (_name, text) => {
    expect(() => parseCityCodes(text)).toThrow();
  });
});

describe('cityNamesSchema (PROF-41, D-117)', () => {
  // PROF-41, D-117
  it('parses rows with a position and with null into [code, name, English name, position or null]', () => {
    expect(cityNamesSchema.parse(NEW_ROWS)).toEqual(NEW_ROWS);
  });

  // PROF-41, D-117
  it('takes a position at the edges of the world', () => {
    const edges = [
      [1, 'a', 'A', [MAX_LATITUDE, MAX_LONGITUDE]],
      [2, 'b', 'B', [-MAX_LATITUDE, -MAX_LONGITUDE]],
    ];

    expect(cityNamesSchema.parse(edges)).toEqual(edges);
  });

  // PROF-41, D-117
  it('takes an empty list', () => {
    expect(cityNamesSchema.parse([])).toEqual([]);
  });

  // PROF-41, D-117
  it.each([
    ['a latitude over 90', [MAX_LATITUDE + 1, 34.9]],
    ['a latitude under -90', [-MAX_LATITUDE - 1, 34.9]],
    ['a longitude over 180', [32.8, MAX_LONGITUDE + 1]],
    ['a longitude under -180', [32.8, -MAX_LONGITUDE - 1]],
    ['one number only', [32.8]],
    ['three numbers', [32.8, 34.9, 0]],
    ['an empty list', []],
    ['text instead of numbers', ['32.8', '34.9']],
    ['an object with lat and lng', { lat: 32.8, lng: 34.9 }],
    ['a number', 32.8],
    ['text', '32.8,34.9'],
    ['NaN as a latitude', [Number.NaN, 34.9]],
  ])('refuses a position that is %s', (_name, position) => {
    expect(cityNamesSchema.safeParse([[201, 'חיפה', 'Haifa', position]]).success).toBe(false);
  });

  // PROF-41, D-117
  it('refuses a list with one bad row among good ones', () => {
    const rows = [...NEW_ROWS, [204, 'נצרת', 'Nazareth', [91, 35.3]]];

    expect(cityNamesSchema.safeParse(rows).success).toBe(false);
  });
});
