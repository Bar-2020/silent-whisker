import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vite-plus/test';
import { greatCircleDistanceMeters } from '../../../shared/geo/great-circle-distance';
import {
  BASELINE_KEY,
  FILES_PREFIX,
  SETTINGS,
  csvSource,
  dropFile,
  geojsonSource,
  installWorld,
  outcomeOf,
  runImport,
  serveStations,
  specs,
  stored,
  storedOf,
  toCsv,
  utf8,
  valueOf,
  world,
} from './harness';

installWorld();

/** The text as bytes, behind a byte order mark. */
const withBom = (text: string): Uint8Array => utf8(`﻿${text}`);

/** Windows-1255 has no encoder in Node, so each character gets its byte from the decoder's own table. */
const BYTE_VALUES = 256;
const windows1255Decoder = new TextDecoder('windows-1255');
const BYTE_OF = new Map(
  Array.from(
    { length: BYTE_VALUES },
    (_, byte) => [windows1255Decoder.decode(Uint8Array.of(byte)), byte] as const
  )
);
function windows1255(text: string): Uint8Array {
  return Uint8Array.from(
    Array.from(text, (char) => {
      const byte = BYTE_OF.get(char);
      if (byte === undefined) throw new Error(`${char} is not in Windows-1255`);
      return byte;
    })
  );
}

const A = 'city-a';
const FILE = 'stations.csv';
const HEADER = ['שם', 'כתובת', 'x', 'y'];

// The rows of the Excel fixture, and the good rows of every other format
const GARDEN = { name: 'עמדת הגן', address: 'גן העצמאות', lng: 34.7724, lat: 32.0925 };
const SIVAN = { address: 'סיוון 8', lng: 34.7904, lat: 32.0453 };
const GOOD_ROWS = [
  [GARDEN.name, GARDEN.address, String(GARDEN.lng), String(GARDEN.lat)],
  ['', SIVAN.address, String(SIVAN.lng), String(SIVAN.lat)],
];

/** What a run of one csv source left in the file: its stations, by address. */
async function loadCsv(
  bytes: Uint8Array | string,
  extra: Record<string, unknown> = {},
  file = FILE
) {
  dropFile(file, bytes);
  const result = await runImport([csvSource(A, file, extra)]);
  return { result, mine: outcomeOf(result, A), stations: storedOf(A) };
}

function expectGoodRows(stations: ReturnType<typeof storedOf>) {
  expect(stations).toHaveLength(2);
  const garden = stations.find((station) => station.address === GARDEN.address);
  const sivan = stations.find((station) => station.address === SIVAN.address);
  expect(garden).toMatchObject({ name: GARDEN.name, status: 'active' });
  expect(garden?.lat).toBeCloseTo(GARDEN.lat, 5);
  expect(garden?.lng).toBeCloseTo(GARDEN.lng, 5);
  // no name: the address is the name
  expect(sivan).toMatchObject({ name: SIVAN.address, status: 'active' });
  expect(sivan?.lat).toBeCloseTo(SIVAN.lat, 5);
  expect(sivan?.lng).toBeCloseTo(SIVAN.lng, 5);
}

describe('a csv file in the private bucket', () => {
  // IMP-08, D-34, D-141
  it.each([
    ['commas', () => utf8(toCsv([HEADER, ...GOOD_ROWS]))],
    ['semicolons', () => utf8(toCsv([HEADER, ...GOOD_ROWS], ';'))],
    ['tabs', () => utf8(toCsv([HEADER, ...GOOD_ROWS], '\t'))],
    ['a byte order mark', () => withBom(toCsv([HEADER, ...GOOD_ROWS]))],
    ['Windows-1255', () => windows1255(toCsv([HEADER, ...GOOD_ROWS]))],
    ['Windows-1255 and semicolons', () => windows1255(toCsv([HEADER, ...GOOD_ROWS], ';'))],
    ['Windows line endings', () => utf8(toCsv([HEADER, ...GOOD_ROWS]).replaceAll('\n', '\r\n'))],
  ])('loads the good rows of a file with %s', async (_name, bytes) => {
    const { mine, stations } = await loadCsv(bytes());

    expect(mine).toMatchObject({ outcome: 'loaded', stations: 2, bad_rows: [] });
    expectGoodRows(stations);
  });

  // IMP-08, IMP-11, D-34, D-35
  it('loads an Excel file, its first sheet, with a row that has no coordinates as a bad row', async () => {
    const workbook = readFileSync(join(__dirname, 'stations.xlsx'));

    const { mine, stations } = await loadCsv(workbook, {}, 'stations.xlsx');

    expect(mine).toMatchObject({ outcome: 'loaded', stations: 2 });
    expect(mine.bad_rows.map((bad) => bad.row)).toEqual([3]);
    expect(mine.bad_rows[0].reason).not.toBe('');
    expectGoodRows(stations);
    expect(storedOf(A).map((station) => station.address)).not.toContain('הרצל 1');
  });

  // IMP-08, D-34, D-141
  it.each([
    ['a quote mark escaped in a quoted cell', '"מח""ל 58"', 'מח"ל 58'],
    ['a bare quote mark in an unquoted cell', 'מח"ל 58', 'מח"ל 58'],
    ['a comma in a quoted address', '"הרצל 1, תל אביב"', 'הרצל 1, תל אביב'],
  ])('keeps an address with %s whole', async (_name, cell, address) => {
    const { mine, stations } = await loadCsv(`שם,כתובת,x,y\nעמדה,${cell},34.78,32.09\n`);

    expect(mine).toMatchObject({ outcome: 'loaded', stations: 1, bad_rows: [] });
    expect(stations[0]).toMatchObject({ name: 'עמדה', address });
  });

  // IMP-08, IMP-16, D-34
  it('cleans direction marks out of the cells', async () => {
    const { stations } = await loadCsv(
      toCsv([HEADER, ['‏עמדת‎ הגן‬', 'גן‏ העצמאות', '34.7724', '32.0925']])
    );

    expect(stations).toHaveLength(1);
    expect(stations[0].name).toBe('עמדת הגן');
    expect(stations[0].address).toBe('גן העצמאות');
  });

  // IMP-08, D-34, D-141
  it('reports a row with no coordinates, and a row with text for a coordinate, and loads the rest', async () => {
    const { mine, stations } = await loadCsv(
      toCsv([
        HEADER,
        GOOD_ROWS[0],
        ['בלי', 'רחוב 1', '', ''],
        ['טקסט', 'רחוב 2', 'x', 'y'],
        GOOD_ROWS[1],
      ])
    );

    expect(mine).toMatchObject({ outcome: 'loaded', stations: 2 });
    expect(mine.bad_rows.map((bad) => bad.row)).toEqual([2, 3]);
    expectGoodRows(stations);
  });

  // IMP-03, IMP-08, D-34: "the header and empty lines not counted"; the first data row is row 1
  const HEADER_LINE = HEADER.join(',');
  const FIRST = GOOD_ROWS[0].join(',');
  const LAST = GOOD_ROWS[1].join(',');
  const BAD = 'בלי,רחוב 1,,';
  type EmptyLineCase = [name: string, lines: string[], badRows: number[], eol: string];
  it.each(
    ['\n', '\r\n'].flatMap((eol): EmptyLineCase[] => [
      ['an empty line after the header', [HEADER_LINE, '', FIRST, BAD, LAST], [2], eol],
      [
        'an empty line after the header, a bad row first',
        [HEADER_LINE, '', BAD, FIRST, LAST],
        [1],
        eol,
      ],
      [
        'empty lines between the rows and at the end',
        [HEADER_LINE, FIRST, '', '', BAD, '', LAST, '', ''],
        [2],
        eol,
      ],
    ])
  )(
    'numbers a bad row from 1 without counting the empty lines: %s (%j line ends)',
    async (_name, lines, badRows, eol) => {
      const { mine, stations } = await loadCsv(lines.join(eol));

      expect(mine).toMatchObject({ outcome: 'loaded', stations: 2 });
      expect(mine.bad_rows.map((bad) => bad.row)).toEqual(badRows);
      expectGoodRows(stations);
    }
  );

  // IMP-08, D-34
  it('fails only that source when a mapped column is not in the file', async () => {
    serveStations('city-b', specs(2));
    dropFile(FILE, toCsv([HEADER, ...GOOD_ROWS]));

    const result = await runImport([
      csvSource(A, FILE, { fields: { name: 'שם', address: 'מען', x: 'x', y: 'y' } }),
      geojsonSource('city-b'),
    ]);

    expect(outcomeOf(result, A).outcome).toBe('failed');
    expect(outcomeOf(result, A).reason ?? '').not.toBe('');
    expect(storedOf(A)).toEqual([]);
    expect(world.updates.every((update) => update.id.startsWith('city-b-'))).toBe(true);
    expect(outcomeOf(result, 'city-b')).toMatchObject({ outcome: 'loaded', stations: 2 });
  });

  // IMP-08, D-34
  it.each([
    ['x', { fields: { name: 'שם', address: 'כתובת', x: 'lng', y: 'y' } }],
    ['y', { fields: { name: 'שם', address: 'כתובת', x: 'x', y: 'lat' } }],
  ])('fails only that source when the %s column is not in the file', async (_column, extra) => {
    serveStations('city-b', specs(2));
    dropFile(FILE, toCsv([HEADER, ...GOOD_ROWS]));

    const result = await runImport([csvSource(A, FILE, extra), geojsonSource('city-b')]);

    expect(outcomeOf(result, A).outcome).toBe('failed');
    expect(outcomeOf(result, 'city-b').outcome).toBe('loaded');
  });

  // IMP-08, D-34
  it('fails only that source when the file is not dropped yet, and changes nothing of it', async () => {
    serveStations('city-b', specs(2));
    dropFile(FILE, toCsv([HEADER, ...GOOD_ROWS]));
    const sources = [csvSource(A, FILE), geojsonSource('city-b')];
    await runImport(sources);
    const before = storedOf(A);
    world.files.delete(FILE);

    const result = await runImport(sources);

    expect(outcomeOf(result, A).outcome).toBe('failed');
    expect(outcomeOf(result, 'city-b').outcome).toBe('loaded');
    expect(storedOf(A)).toEqual(before);
  });

  // IMP-08, D-34
  it('fails only that source when the file is not a csv or Excel file at all', async () => {
    serveStations('city-b', specs(2));
    dropFile(FILE, new Uint8Array([0, 1, 2, 3, 255, 254, 253]));

    const result = await runImport([csvSource(A, FILE), geojsonSource('city-b')]);

    expect(outcomeOf(result, A).outcome).toBe('failed');
    expect(outcomeOf(result, 'city-b').outcome).toBe('loaded');
  });

  // IMP-08, D-132, D-144
  it('reads the file only from files/ of the import bucket', async () => {
    dropFile(FILE, toCsv([HEADER, ...GOOD_ROWS]));

    await runImport([csvSource(A, FILE)]);

    const reads = world.gets.filter((get) => get.Key !== BASELINE_KEY);
    expect(reads).toEqual([{ Bucket: SETTINGS.IMPORT_BUCKET, Key: `${FILES_PREFIX}${FILE}` }]);
  });

  // IMP-08, D-132, D-144
  it.each([
    ['a folder', 'other/stations.csv'],
    ['a way up', '../stations.csv'],
    ['the stored file', '../municipal-spots.geojson'],
    ['the prefix itself', `${FILES_PREFIX}stations.csv`],
  ])(
    'refuses a file name that is %s: nothing is read from the bucket for it',
    async (_name, file) => {
      serveStations('city-b', specs(2));
      // the file would be there if the name were taken
      dropFile(file, toCsv([HEADER, ...GOOD_ROWS]));

      const outcome = await runImport([csvSource(A, file), geojsonSource('city-b')]).then(
        (result) => result,
        () => 'refused list' as const
      );

      // either the list is refused as a whole or the source fails: never a read outside files/
      if (outcome !== 'refused list') expect(outcomeOf(outcome, A).outcome).toBe('failed');
      const reads = world.gets.filter((get) => get.Key !== BASELINE_KEY);
      for (const read of reads) {
        expect(read.Bucket).toBe(SETTINGS.IMPORT_BUCKET);
        expect(read.Key?.startsWith(FILES_PREFIX)).toBe(true);
        expect(read.Key?.slice(FILES_PREFIX.length)).not.toMatch(/[/\\]/);
      }
      // a refused list writes no file at all
      if (world.storedFile !== undefined) expect(storedOf(A)).toEqual([]);
      expect(world.updates.filter((update) => update.id.startsWith(`${A}-`))).toEqual([]);
    }
  );
});

describe('Israeli grid (ITM) coordinates in a csv file', () => {
  const TOLERANCE_M = 5;

  // IMP-09, IMP-08, D-34, D-141
  it('converts easting and northing to GPS, and reports a row with x and y swapped or outside Israel', async () => {
    const { mine, stations } = await loadCsv(
      toCsv([
        HEADER,
        ['תחנה', 'תל אביב', '178674.5', '666655.6'],
        ['הפוכה', 'רחוב 2', '666655.6', '178674.5'],
        ['בחוץ', 'רחוב 3', '0', '0'],
        ['העירייה', 'ירושלים', '221271', '631702'],
      ]),
      { coordinates: 'itm' }
    );

    expect(mine).toMatchObject({ outcome: 'loaded', stations: 2 });
    expect(mine.bad_rows.map((bad) => bad.row)).toEqual([2, 3]);
    const metresFrom = (address: string, lat: number, lng: number) => {
      const station = stations.find((each) => each.address === address);
      return station === undefined
        ? Number.POSITIVE_INFINITY
        : greatCircleDistanceMeters(station, { lat, lng });
    };
    expect(metresFrom('תל אביב', 32.092482, 34.772426)).toBeLessThanOrEqual(TOLERANCE_M);
    expect(metresFrom('ירושלים', 31.778, 35.2236)).toBeLessThanOrEqual(TOLERANCE_M);
  });

  // IMP-09, D-34
  it('reads GPS coordinates swapped as a bad row', async () => {
    const { mine, stations } = await loadCsv(
      toCsv([HEADER, GOOD_ROWS[0], ['הפוכה', 'רחוב 2', String(SIVAN.lat), String(SIVAN.lng)]])
    );

    expect(mine.bad_rows.map((bad) => bad.row)).toEqual([2]);
    expect(stations).toHaveLength(1);
  });
});

describe('how a station`s point was found', () => {
  // IMP-11, D-34, D-35
  it.each([
    ['manual', 'manual'],
    ['source_point', 'source_point'],
  ])('marks a csv source with precision %s as %s', async (precision, expected) => {
    dropFile(FILE, toCsv([HEADER, ...GOOD_ROWS]));

    await runImport([csvSource(A, FILE, { precision })]);

    for (const station of storedOf(A)) expect(station.precision).toBe(expected);
    expect(world.updates).toHaveLength(2);
    for (const update of world.updates) expect(valueOf(update, 'point_precision')).toBe(expected);
  });

  // IMP-11, D-34, D-35
  it('marks the stations of a geojson source as source_point', async () => {
    serveStations('city-b', specs(2));

    await runImport([geojsonSource('city-b')]);

    for (const station of stored()) expect(station.precision).toBe('source_point');
    for (const update of world.updates)
      expect(valueOf(update, 'point_precision')).toBe('source_point');
  });
});
