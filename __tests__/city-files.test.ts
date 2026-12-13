import { describe, expect, it } from 'vite-plus/test';

import { CITY_POSITION_DECIMALS } from '../shared/constants/cities';
import { LANGUAGES } from '../shared/constants/languages';
import { ISRAEL_BOUNDS } from '../shared/constants/municipal';
import type { GovRecord } from '../shared/city-files';
import { buildCityFiles, checkCityFiles } from '../shared/city-files';
import { greatCircleDistanceMeters } from '../shared/geo/great-circle-distance';
import { titleCase, trimOrNull } from '../shared/text';
import { cityNamesSchema } from '../shared/schemas/city-names.schema';
import { FIXTURE_CITIES, fixtureRows } from '../shared/__tests__/city-fixture';

/**
 * PROF-33, PROF-35 and PROF-39, D-117: the city files built from the government's records, and the checks a new
 * list must pass.
 */

const CODES = LANGUAGES.map(({ code }) => code);

/** A made-up government record; a missing name or position is null. */
function record(
  symbol_number: number,
  name_in_hebrew: string | null,
  name_in_english: string | null,
  name_in_arabic: string | null = null,
  name_in_russian: string | null = null,
  X: number | null = null,
  Y: number | null = null
): GovRecord {
  return {
    symbol_number,
    name_in_hebrew,
    name_in_english,
    name_in_arabic,
    name_in_russian,
    X,
    Y,
  };
}

/** Israeli grid numbers and the point they are on the ground (the references of IMP-09). */
const TEL_AVIV = { x: 178674.5, y: 666655.6, lat: 32.092482, lng: 34.772426 };
const JERUSALEM = { x: 221271, y: 631702, lat: 31.778, lng: 35.2236 };
const EILAT = { x: 194982, y: 385575, lat: 29.5577, lng: 34.9519 };

/** PROF-39: a position is good to this many metres. */
const POSITION_TOLERANCE_M = 15;

const codesOf = (rows: readonly (readonly unknown[])[]): unknown[] => rows.map((row) => row[0]);

describe('the English name in words (PROF-33, D-117)', () => {
  // PROF-33, D-117
  it.each([
    ["BE'ER SHEVA", "Be'er Sheva"],
    ['TEL AVIV - YAFO', 'Tel Aviv - Yafo'],
    ["MA'ALOT-TARSHIHA", "Ma'alot-Tarshiha"],
    ['ABU GHOSH', 'Abu Ghosh'],
    ['HAIFA', 'Haifa'],
    ['SHEVET (TRIBE) OF DAN', 'Shevet (Tribe) Of Dan'],
  ])('turns %s into %s', (capitals, words) => {
    expect(titleCase(capitals)).toBe(words);
  });
});

describe('a name trimmed, or none (PROF-33, D-117)', () => {
  // PROF-33, D-117
  it.each([
    [' חיפה ', 'חיפה'],
    ['  HAIFA\t', 'HAIFA'],
    ['Tel  Aviv', 'Tel  Aviv'],
    ['x', 'x'],
  ])('trims %j to %j', (padded, trimmed) => {
    expect(trimOrNull(padded)).toBe(trimmed);
  });

  // PROF-33, D-117
  it.each([[null], [''], ['   '], ['\t\n ']])('gives null for %j', (nothing) => {
    expect(trimOrNull(nothing)).toBeNull();
  });
});

describe('the city files built from made-up records (PROF-33, D-117)', () => {
  const records = [
    record(30, 'ירושלים', 'JERUSALEM', 'أورشليم القدس', 'Иерусалим'),
    record(10, 'באר שבע', "BE'ER SHEVA", null, null),
    record(20, 'תל אביב - יפו', 'TEL AVIV - YAFO', 'تل أبيب – يافا', 'Тель-Авив Яффо'),
  ];

  // PROF-33, D-117
  it('makes one file of rows per language, he, en, ar and ru, all in the same order', () => {
    const files = buildCityFiles(records);

    expect(Object.keys(files).toSorted()).toEqual(['ar', 'en', 'he', 'ru']);
    // the places with a Russian name (20, 30) first, then the other (10)
    for (const code of CODES) expect(codesOf(files[code])).toEqual([20, 30, 10]);
  });

  // PROF-33, PROF-39, D-117: these records carry no grid numbers, so every position is null
  it('gives each row the code, the name in that language, the English name in words and the position, the better-known first', () => {
    const files = buildCityFiles(records);

    expect(files.he).toEqual([
      [20, 'תל אביב - יפו', 'Tel Aviv - Yafo', null],
      [30, 'ירושלים', 'Jerusalem', null],
      [10, 'באר שבע', "Be'er Sheva", null],
    ]);
    expect(files.ru).toEqual([
      [20, 'Тель-Авив Яффо', 'Tel Aviv - Yafo', null],
      [30, 'Иерусалим', 'Jerusalem', null],
      [10, "Be'er Sheva", "Be'er Sheva", null],
    ]);
  });

  // PROF-33, PROF-39, D-117
  it('gives a language that has no name for a place the English name', () => {
    const files = buildCityFiles(records);

    expect(files.ar).toEqual([
      [20, 'تل أبيب – يافا', 'Tel Aviv - Yafo', null],
      [30, 'أورشليم القدس', 'Jerusalem', null],
      [10, "Be'er Sheva", "Be'er Sheva", null],
    ]);
    expect(files.en.map((row) => row[1])).toEqual(['Tel Aviv - Yafo', 'Jerusalem', "Be'er Sheva"]);
  });

  // PROF-33, PROF-39, D-117
  it('has rows of four items that the city file schema accepts, in every file', () => {
    const files = buildCityFiles(records);

    for (const code of CODES) {
      expect(() => cityNamesSchema.parse(files[code])).not.toThrow();
      for (const row of files[code]) expect(row).toHaveLength(4);
    }
  });

  // PROF-33, D-117
  it('puts each group in order of code, whatever the order of the records', () => {
    const files = buildCityFiles([
      record(7, 'ז', 'SEVEN', null, 'Семь'),
      record(3, 'ג', 'THREE'),
      record(9, 'ט', 'NINE', null, 'Девять'),
      record(1, 'א', 'ONE'),
      record(5, 'ה', 'FIVE', 'خمسة', 'Пять'),
    ]);

    for (const code of CODES) expect(codesOf(files[code])).toEqual([5, 7, 9, 1, 3]);
  });

  // PROF-33, D-117
  it('counts a place as better known only for a Russian name that is there', () => {
    const files = buildCityFiles([
      record(1, 'א', 'ONE', 'واحد', ''),
      record(2, 'ב', 'TWO', null, '   '),
      record(3, 'ג', 'THREE', null, 'Три'),
    ]);

    for (const code of CODES) expect(codesOf(files[code])).toEqual([3, 1, 2]);
    // a Russian name of spaces is no name: the English one shows
    expect(files.ru).toEqual([
      [3, 'Три', 'Three', null],
      [1, 'One', 'One', null],
      [2, 'Two', 'Two', null],
    ]);
  });

  // PROF-33, D-117
  it('trims padded names', () => {
    const files = buildCityFiles([record(1, '  חיפה ', '  HAIFA\t', ' حيفا ', ' Хайфа  ')]);

    expect(files.he).toEqual([[1, 'חיפה', 'Haifa', null]]);
    expect(files.ar).toEqual([[1, 'حيفا', 'Haifa', null]]);
    expect(files.ru).toEqual([[1, 'Хайфа', 'Haifa', null]]);
    expect(files.en).toEqual([[1, 'Haifa', 'Haifa', null]]);
  });

  // PROF-33, D-117
  it.each([
    ['no Hebrew name', record(5, null, 'NOWHERE')],
    ['no English name', record(5, 'ללא', null)],
    ['a code of 0', record(0, 'ללא', 'NOWHERE')],
    ['a negative code', record(-5, 'ללא', 'NOWHERE')],
    ['a code that is not whole', record(5.5, 'ללא', 'NOWHERE')],
    ['a bad code, though it has a Russian name', record(-1, 'ללא', 'NOWHERE', null, 'Нигде')],
  ])('leaves out a record with %s and keeps the others', (_name, bad) => {
    const files = buildCityFiles([record(1, 'חיפה', 'HAIFA'), bad, record(2, 'עכו', 'AKKO')]);

    for (const code of CODES) expect(codesOf(files[code])).toEqual([1, 2]);
  });

  // PROF-33, D-117
  it('makes empty files from no records', () => {
    const files = buildCityFiles([]);

    for (const code of CODES) expect(files[code]).toEqual([]);
  });
});

describe('the made-up city list of the tests follows the same rows (PROF-33, PROF-39, D-117)', () => {
  // PROF-33, PROF-39, D-117: the fixture the app and the handlers are tested with has the shape and the order of a real file
  it.each(CODES)('has rows the city file schema accepts, of four items, in %s', (code) => {
    const rows = fixtureRows(code);

    expect(() => cityNamesSchema.parse(rows)).not.toThrow();
    expect(rows).toHaveLength(FIXTURE_CITIES.length);
    for (const row of rows) expect(row).toHaveLength(4);
  });

  // PROF-39, D-117: most places have a position and a few have none, the same in every language
  it('holds a position for most places and null for a few, the same in all four languages', () => {
    const positions = (code: string) => fixtureRows(code).map(([, , , position]) => position);

    const he = positions('he');
    expect(he.filter((position) => position === null).length).toBeGreaterThan(0);
    expect(he.filter((position) => position !== null).length).toBeGreaterThan(he.length / 2);
    for (const code of CODES) expect(positions(code)).toEqual(he);
  });

  // PROF-33, D-117
  it('lists the places with a Russian name first and the others after, each in order of code, in every language', () => {
    // 109 Tel Ashqelon, 110 Tel Hai, 111 Tel Aviv - Yafo, 114 Shaar Tel, then 201 Haifa ...
    const firstCodes = [109, 110, 111, 114, 201, 202, 203];
    // the others, from 101 Tel Mond on, come after the last place with a Russian name (224 Hod HaSharon)
    const lastBetterKnown = 224;
    for (const code of CODES) {
      const codes = fixtureRows(code).map(([place]) => place);
      expect(codes.slice(0, firstCodes.length)).toEqual(firstCodes);
      expect(codes.at(codes.indexOf(lastBetterKnown) + 1)).toBe(101);
      expect(codes).toEqual(fixtureRows('en').map(([place]) => place));
    }
  });
});

describe('the position of a place in a city file (PROF-39, D-117, D-144)', () => {
  const place = (grid: { x: number | null; y: number | null }) =>
    record(5, 'מקום', 'PLACE', 'مكان', 'Место', grid.x, grid.y);

  const positionOf = (files: ReturnType<typeof buildCityFiles>, code: string) => files[code][0][3];

  // PROF-39, D-117, D-144
  it.each([
    ['a Tel Aviv-like pair', TEL_AVIV],
    ['a Jerusalem-like pair', JERUSALEM],
    ['an Eilat-like pair', EILAT],
  ])(
    'gives %s as [lat, lng] in degrees, within 15 m of the real point, in every language',
    (_name, point) => {
      const files = buildCityFiles([place(point)]);

      for (const code of CODES) {
        const position = positionOf(files, code);
        if (position === null) throw new Error(`no position in the ${code} file`);
        expect(
          greatCircleDistanceMeters({ lat: position[0], lng: position[1] }, point)
        ).toBeLessThanOrEqual(POSITION_TOLERANCE_M);
        // rounded to the decimals of the constant: no more of them than that
        for (const degrees of position) {
          expect(String(degrees).split('.')[1]?.length ?? 0).toBeLessThanOrEqual(
            CITY_POSITION_DECIMALS
          );
        }
      }
      expect(positionOf(files, 'he')).toEqual(positionOf(files, 'ru'));
      expect(positionOf(files, 'ar')).toEqual(positionOf(files, 'en'));
    }
  );

  // PROF-39, D-117
  it('gives about 32.0925, 34.7724 for the Tel Aviv grid numbers', () => {
    const position = positionOf(buildCityFiles([place(TEL_AVIV)]), 'en');

    expect(position?.[0]).toBeCloseTo(32.0925, 3);
    expect(position?.[1]).toBeCloseTo(34.7724, 3);
  });

  // PROF-39, D-117, D-144
  it.each([
    ['no grid numbers', { x: null, y: null }],
    ['zero and zero', { x: 0, y: 0 }],
    ['an easting of 0', { x: 0, y: TEL_AVIV.y }],
    ['a northing of 0', { x: TEL_AVIV.x, y: 0 }],
    ['a negative easting', { x: -TEL_AVIV.x, y: TEL_AVIV.y }],
    ['a negative northing', { x: TEL_AVIV.x, y: -TEL_AVIV.y }],
    ['an easting that is text', { x: 'abc' as unknown as number, y: TEL_AVIV.y }],
    ['a northing that is text', { x: TEL_AVIV.x, y: '666655.6' as unknown as number }],
    ['an easting of NaN', { x: Number.NaN, y: TEL_AVIV.y }],
    ['a northing of NaN', { x: TEL_AVIV.x, y: Number.NaN }],
    ['an easting without a northing', { x: TEL_AVIV.x, y: null }],
    ['a northing without an easting', { x: null, y: TEL_AVIV.y }],
    ['the numbers swapped', { x: TEL_AVIV.y, y: TEL_AVIV.x }],
    ['a pair far east of Israel', { x: 900000, y: 700000 }],
    ['a pair far south of Israel', { x: 200000, y: 10000 }],
  ])('gives null for %s, and the place stays in the list', (_name, grid) => {
    const files = buildCityFiles([place(grid)]);

    for (const code of CODES) {
      expect(files[code]).toHaveLength(1);
      expect(files[code][0][0]).toBe(5);
      expect(positionOf(files, code)).toBeNull();
    }
  });

  // PROF-39, D-117
  it('never gives a position outside the rectangle of Israel', () => {
    const files = buildCityFiles([
      place(TEL_AVIV),
      place({ x: 900000, y: 700000 }),
      place({ x: TEL_AVIV.y, y: TEL_AVIV.x }),
    ]);

    for (const row of files.en) {
      const position = row[3];
      if (position === null) continue;
      expect(position[0]).toBeGreaterThanOrEqual(ISRAEL_BOUNDS.south);
      expect(position[0]).toBeLessThanOrEqual(ISRAEL_BOUNDS.north);
      expect(position[1]).toBeGreaterThanOrEqual(ISRAEL_BOUNDS.west);
      expect(position[1]).toBeLessThanOrEqual(ISRAEL_BOUNDS.east);
    }
  });

  // PROF-39, D-117
  it('keeps each position with its own place, whatever the order of the records', () => {
    const files = buildCityFiles([
      record(30, 'ירושלים', 'JERUSALEM', null, 'Иерусалим', JERUSALEM.x, JERUSALEM.y),
      record(10, 'באר שבע', "BE'ER SHEVA", null, null, 0, 0),
      record(20, 'תל אביב - יפו', 'TEL AVIV - YAFO', null, 'Тель-Авив', TEL_AVIV.x, TEL_AVIV.y),
      record(15, 'אילת', 'EILAT', null, null, EILAT.x, EILAT.y),
    ]);

    for (const code of CODES) {
      expect(codesOf(files[code])).toEqual([20, 30, 10, 15]);
      const [telAviv, jerusalem, beerSheva, eilat] = files[code].map((row) => row[3]);
      expect(telAviv?.[0]).toBeCloseTo(TEL_AVIV.lat, 3);
      expect(jerusalem?.[0]).toBeCloseTo(JERUSALEM.lat, 3);
      expect(beerSheva).toBeNull();
      expect(eilat?.[0]).toBeCloseTo(EILAT.lat, 3);
    }
  });

  // PROF-39, D-117
  it('has a position the city file schema accepts in every file', () => {
    const files = buildCityFiles([place(TEL_AVIV), place({ x: null, y: null })]);

    for (const code of CODES) expect(() => cityNamesSchema.parse(files[code])).not.toThrow();
  });
});

describe('the checks a new city list must pass (PROF-35, D-117)', () => {
  const place = (code: number) => record(code, `מקום ${String(code)}`, `PLACE ${String(code)}`);
  const filesOf = (codes: number[]) => buildCityFiles(codes.map(place));

  // PROF-35, D-117
  it('throws for fewer places than the minimum, naming the count and the minimum', () => {
    const minimum = 1000;

    expect(() => {
      checkCityFiles(filesOf([1, 2, 3, 4, 5]), new Set<number>(), minimum);
    }).toThrow(new Error('The new list has 5 places, fewer than 1000'));
  });

  // PROF-35, D-117
  it('passes a list of exactly the minimum, and throws for one place fewer', () => {
    expect(() => {
      checkCityFiles(filesOf([1, 2, 3]), new Set<number>(), 3);
    }).not.toThrow();
    expect(() => {
      checkCityFiles(filesOf([1, 2]), new Set<number>(), 3);
    }).toThrow('The new list has 2 places, fewer than 3');
  });

  // PROF-35, D-117
  it('throws when a code of the list on the site is missing from the new one, naming them', () => {
    expect(() => {
      checkCityFiles(filesOf([1, 2, 3]), new Set([1, 7, 9]), 1);
    }).toThrow(new Error('The new list lacks 2 codes of the list on the site: 7, 9'));
  });

  // PROF-35, D-117
  it('names a single missing code too', () => {
    expect(() => {
      checkCityFiles(filesOf([1, 2, 3]), new Set([1, 7]), 1);
    }).toThrow(/lacks 1 codes? of the list on the site: 7$/);
  });

  // PROF-35, D-117
  it('passes a list with every old code and more', () => {
    expect(() => {
      checkCityFiles(filesOf([1, 2, 3, 4, 5]), new Set([1, 2, 3]), 3);
    }).not.toThrow();
  });

  // PROF-35, D-117
  it('passes a list that is the same as the one on the site, and a first list with no old codes', () => {
    expect(() => {
      checkCityFiles(filesOf([1, 2, 3]), new Set([1, 2, 3]), 3);
    }).not.toThrow();
    expect(() => {
      checkCityFiles(filesOf([1, 2, 3]), new Set<number>(), 3);
    }).not.toThrow();
  });
});
