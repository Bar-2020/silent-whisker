import { describe, expect, it } from 'vite-plus/test';
import {
  ISRAEL_BOUNDS,
  MUNICIPAL_ADDRESS_MAX_LENGTH,
  MUNICIPAL_MAX_BYTES,
  MUNICIPAL_MAX_STATIONS,
  MUNICIPAL_WRITE_INTERVAL_MS,
} from '../../../shared/constants/municipal';
import { SPOT_NAME_MAX_LENGTH } from '../../../shared/constants/spot';
import {
  FILES_PREFIX,
  arcgisSource,
  csvSource,
  dropFile,
  featureCollection,
  featureOf,
  geojsonSource,
  installWorld,
  json,
  layerOf,
  outcomeOf,
  runImport,
  serve,
  serveStations,
  spec,
  specs,
  stored,
  storedOf,
  toCsv,
  urlOf,
  utf8,
  valueOf,
  world,
} from './harness';
import type { StationSpec } from './harness';

installWorld();

const A = 'city-a';
const B = 'city-b';
const HEADER = ['שם', 'כתובת', 'x', 'y'];
const MIDDLE = { lat: 31.5, lng: 35 };

/** One csv row: name, address, x (longitude) and y (latitude). */
const row = (name: string, address: string, x: string | number, y: string | number) => [
  name,
  address,
  String(x),
  String(y),
];

describe('bad rows in a csv file', () => {
  // IMP-03, D-34, D-144
  it('skips each bad row, reports it by its number, and loads the rest', async () => {
    const edge = 0.01;
    const rows = [
      /* 1 */ row('טובה', 'רחוב 1', MIDDLE.lng, MIDDLE.lat),
      /* 2 */ row('בלי מיקום', 'רחוב 2', '', ''),
      /* 3 */ row('טקסט', 'רחוב 3', 'abc', MIDDLE.lat),
      /* 4 */ row('אפס', 'רחוב 4', 0, 0),
      /* 5 */ row('בים', 'רחוב 5', 30, 32.5),
      /* 6 */ row('קהיר', 'רחוב 6', 31.2357, 30.0444),
      /* 7 */ row('ביירות', 'רחוב 7', 35.5018, 33.8938),
      /* 8 */ row('דרום', 'רחוב 8', MIDDLE.lng, ISRAEL_BOUNDS.south - edge),
      /* 9 */ row('מערב', 'רחוב 9', ISRAEL_BOUNDS.west - edge, MIDDLE.lat),
      /* 10 */ row('צפון', 'רחוב 10', MIDDLE.lng, ISRAEL_BOUNDS.north + edge),
      /* 11 */ row('מזרח', 'רחוב 11', ISRAEL_BOUNDS.east + edge, MIDDLE.lat),
      /* 12 */ row('כפולה', 'רחוב 12', MIDDLE.lng, MIDDLE.lat),
      /* 13 */ row('', '', 34.9, 31.6),
      /* 14 */ row('ליד הדרום', 'רחוב 14', MIDDLE.lng, ISRAEL_BOUNDS.south + edge),
      /* 15 */ row('ליד הצפון', 'רחוב 15', MIDDLE.lng, ISRAEL_BOUNDS.north - edge),
      /* 16 */ row('ליד המערב', 'רחוב 16', ISRAEL_BOUNDS.west + edge, MIDDLE.lat),
      /* 17 */ row('ליד המזרח', 'רחוב 17', ISRAEL_BOUNDS.east - edge, MIDDLE.lat),
      /* 18 */ row('הפוכה', 'רחוב 18', MIDDLE.lat, MIDDLE.lng),
    ];
    dropFile('rows.csv', toCsv([HEADER, ...rows]));
    serveStations(B, specs(2));

    const result = await runImport([csvSource(A, 'rows.csv'), geojsonSource(B)]);

    const mine = outcomeOf(result, A);
    expect(mine.outcome).toBe('loaded');
    expect(mine.bad_rows.map((bad) => bad.row)).toEqual([
      2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 18,
    ]);
    for (const bad of mine.bad_rows) expect(bad.reason).not.toBe('');
    expect(mine.stations).toBe(5);
    expect(
      storedOf(A)
        .map((station) => station.address)
        .toSorted()
    ).toEqual(['רחוב 1', 'רחוב 14', 'רחוב 15', 'רחוב 16', 'רחוב 17'].toSorted());
    // the two rows at one point are one station, the first
    expect(storedOf(A).filter((station) => station.name === 'טובה')).toHaveLength(1);
    expect(storedOf(A).filter((station) => station.name === 'כפולה')).toHaveLength(0);
    // the rest of the run is not hurt
    expect(outcomeOf(result, B)).toMatchObject({ outcome: 'loaded', stations: 2 });
  });
});

describe('bad rows in a geojson answer', () => {
  // IMP-03, D-34
  it('skips a feature with no point, one outside Israel and one with no name and no address', async () => {
    const good = (index: number) => spec(index);
    const body = {
      type: 'FeatureCollection',
      features: [
        featureOf(good(0)),
        { type: 'Feature', geometry: null, properties: { name: 'בלי נקודה', address: 'רחוב א' } },
        featureOf({ address: 'רחוב ב', name: 'בים', lat: 32.5, lng: 30 }),
        { type: 'Feature', geometry: { type: 'Point', coordinates: [34.8, 31.9] }, properties: {} },
        featureOf(good(1)),
      ],
    };
    serve(urlOf(A), () => json(body));

    const result = await runImport([geojsonSource(A)]);

    expect(outcomeOf(result, A)).toMatchObject({ outcome: 'loaded', stations: 2 });
    expect(outcomeOf(result, A).bad_rows.map((bad) => bad.row)).toEqual([2, 3, 4]);
    expect(storedOf(A)).toHaveLength(2);
  });
});

describe('the size limits', () => {
  /** A geojson answer of exactly this many bytes: valid JSON followed by spaces. */
  function geojsonOfSize(bytes: number, stations: StationSpec[]): string {
    const body = JSON.stringify(featureCollection(stations));
    return body + ' '.repeat(bytes - utf8(body).length);
  }

  // IMP-03, D-34, D-144
  it.each([
    ['a geojson answer', 'the limit', 0, 'loaded'],
    ['a geojson answer', 'one byte over the limit', 1, 'failed'],
    ['a geojson answer', 'a kilobyte over the limit', 1024, 'failed'],
    ['a geojson answer', 'a megabyte over the limit', 1_000_000, 'failed'],
    ['a geojson answer', 'twice the limit', MUNICIPAL_MAX_BYTES, 'failed'],
    ['a map server answer', 'the limit', 0, 'loaded'],
    ['a map server answer', 'one byte over the limit', 1, 'failed'],
  ])('takes %s of %s as it should', async (kind, _name, over, outcome) => {
    const text = geojsonOfSize(MUNICIPAL_MAX_BYTES + over, specs(3));
    expect(utf8(text)).toHaveLength(MUNICIPAL_MAX_BYTES + over);
    const answer = () =>
      new Response(text, { headers: { 'content-length': String(utf8(text).length) } });
    serve(kind === 'a geojson answer' ? urlOf(A) : layerOf(A), answer);
    serveStations(B, specs(2, 100));
    const source = kind === 'a geojson answer' ? geojsonSource(A) : arcgisSource(A);

    const result = await runImport([source, geojsonSource(B)]);

    expect(outcomeOf(result, A).outcome).toBe(outcome);
    expect(storedOf(A)).toHaveLength(outcome === 'loaded' ? 3 : 0);
    // the other source loads either way
    expect(outcomeOf(result, B)).toMatchObject({ outcome: 'loaded', stations: 2 });
  });

  /** A csv file of exactly this many bytes: two stations, the second with an address padded in ASCII. */
  function csvOfSize(bytes: number): Uint8Array {
    const rows = (padding: number) =>
      toCsv([HEADER, row('א', 'רחוב 1', 34.8, 31.6), row('ב', 'a'.repeat(padding), 34.9, 31.7)]);
    const padding = bytes - utf8(rows(0)).length;
    return utf8(rows(padding));
  }

  // IMP-03, D-34, D-144
  it.each([
    ['the limit', 0, 'loaded'],
    ['one byte over the limit', 1, 'failed'],
  ])('takes a csv file of %s as it should', async (_name, over, outcome) => {
    const file = csvOfSize(MUNICIPAL_MAX_BYTES + over);
    expect(file).toHaveLength(MUNICIPAL_MAX_BYTES + over);
    dropFile('big.csv', file);
    serveStations(B, specs(2, 100));

    const result = await runImport([csvSource(A, 'big.csv'), geojsonSource(B)]);

    expect(outcomeOf(result, A).outcome).toBe(outcome);
    expect(storedOf(A)).toHaveLength(outcome === 'loaded' ? 2 : 0);
    expect(outcomeOf(result, B).outcome).toBe('loaded');
  });

  // IMP-03, D-34, D-144: the bytes read count too, when S3's answer has no ContentLength
  it.each([
    ['the limit', 0, 'loaded'],
    ['one byte over the limit', 1, 'failed'],
    ['a kilobyte over the limit', 1024, 'failed'],
  ])(
    'takes a csv file of %s as it should when S3 gives no ContentLength',
    async (_name, over, outcome) => {
      world.leaveOutContentLength = true;
      dropFile('big.csv', csvOfSize(MUNICIPAL_MAX_BYTES + over));
      serveStations(B, specs(2, 100));

      const result = await runImport([csvSource(A, 'big.csv'), geojsonSource(B)]);

      expect(world.gets.map((get) => get.Key)).toContain(`${FILES_PREFIX}big.csv`);
      expect(outcomeOf(result, A).outcome).toBe(outcome);
      expect(storedOf(A)).toHaveLength(outcome === 'loaded' ? 2 : 0);
      if (outcome === 'failed') {
        // nothing of it is written
        expect(world.updates.filter((update) => update.id.startsWith(`${A}-`))).toEqual([]);
      }
      // the other source loads either way
      expect(outcomeOf(result, B)).toMatchObject({ outcome: 'loaded', stations: 2 });
    }
  );

  // IMP-03, D-34, D-144
  it('fails a source with more stations than the limit as a whole, and loads the others', async () => {
    serveStations(A, specs(MUNICIPAL_MAX_STATIONS + 1));
    serveStations(B, specs(2, 3000));

    const result = await runImport([geojsonSource(A), geojsonSource(B)]);

    expect(outcomeOf(result, A).outcome).toBe('failed');
    expect(storedOf(A)).toEqual([]);
    expect(world.updates.every((update) => update.id.startsWith(`${B}-`))).toBe(true);
    expect(outcomeOf(result, B)).toMatchObject({ outcome: 'loaded', stations: 2 });
  });

  // IMP-03, D-34, D-144
  it('loads a source with exactly as many stations as the limit', async () => {
    serveStations(A, specs(MUNICIPAL_MAX_STATIONS));
    // one write a second, so the run needs the time of all of them
    const timeLeftMs = (MUNICIPAL_MAX_STATIONS + 2) * MUNICIPAL_WRITE_INTERVAL_MS * 2;

    const result = await runImport([geojsonSource(A)], { timeLeftMs });

    expect(outcomeOf(result, A)).toMatchObject({
      outcome: 'loaded',
      stations: MUNICIPAL_MAX_STATIONS,
    });
    expect(result.written).toBe(MUNICIPAL_MAX_STATIONS);
    expect(storedOf(A)).toHaveLength(MUNICIPAL_MAX_STATIONS);
  }, 120_000);
});

describe('the name and the address of a station', () => {
  const MARKS = '‎‏‪‫‬‭‮⁦⁧⁨⁩؜';
  const INVISIBLE_OR_LINE_BREAK = /[\n\r‎‏‪-‮⁦-⁩؜]/;

  /** One station through the whole import: what the file holds and what was written to the table. */
  async function through(station: Partial<StationSpec>) {
    serveStations(A, [spec(0, { name: undefined, ...station })]);
    await runImport([geojsonSource(A)]);
    const [inFile] = stored();
    const [update] = world.updates;
    return {
      file: inFile,
      name: valueOf(update, 'spot_name'),
      address: valueOf(update, 'address'),
    };
  }

  // IMP-16, D-142, R-41
  it('takes the name the source gives', async () => {
    const { file, name, address } = await through({ name: 'עמדת הגן', address: 'גן העצמאות' });

    expect(file).toMatchObject({ name: 'עמדת הגן', address: 'גן העצמאות' });
    expect(name).toBe('עמדת הגן');
    expect(address).toBe('גן העצמאות');
  });

  // IMP-16, D-142, R-41
  it.each([
    ['a blank name', '   '],
    ['an empty name', ''],
    ['a name of only direction marks and a line break', `${MARKS}\n `],
    ['no name at all', undefined],
  ])('takes the address for %s', async (_name, given) => {
    const { file, name } = await through({ name: given, address: 'סיוון 8' });

    expect(file.name).toBe('סיוון 8');
    expect(name).toBe('סיוון 8');
  });

  // IMP-16, D-142, R-41
  it.each([
    ['one under the limit', SPOT_NAME_MAX_LENGTH - 1],
    ['the limit', SPOT_NAME_MAX_LENGTH],
    ['one over the limit', SPOT_NAME_MAX_LENGTH + 1],
    ['far over the limit', SPOT_NAME_MAX_LENGTH * 5],
  ])('cuts a name to the limit: %s', async (_case, length) => {
    const given = 'ש'.repeat(length);

    const { file, name } = await through({ name: given });

    const expected = given.slice(0, SPOT_NAME_MAX_LENGTH);
    expect(file.name).toBe(expected);
    expect(name).toBe(expected);
  });

  // IMP-16, D-142, R-41
  it.each([
    ['one under the limit', MUNICIPAL_ADDRESS_MAX_LENGTH - 1],
    ['the limit', MUNICIPAL_ADDRESS_MAX_LENGTH],
    ['one over the limit', MUNICIPAL_ADDRESS_MAX_LENGTH + 1],
    ['far over the limit', MUNICIPAL_ADDRESS_MAX_LENGTH * 5],
  ])('cuts an address to the limit: %s', async (_case, length) => {
    const given = 'ר'.repeat(length);

    const { file, address } = await through({ name: 'עמדה', address: given });

    const expected = given.slice(0, MUNICIPAL_ADDRESS_MAX_LENGTH);
    expect(file.address).toBe(expected);
    expect(address).toBe(expected);
  });

  // IMP-16, D-142, R-41
  it('cuts the address to the name limit when the address becomes the name, and keeps the address longer', async () => {
    const given = 'ר'.repeat(MUNICIPAL_ADDRESS_MAX_LENGTH - 50);

    const { file, name, address } = await through({ name: ' ', address: given });

    expect(file.name).toBe(given.slice(0, SPOT_NAME_MAX_LENGTH));
    expect(name).toBe(given.slice(0, SPOT_NAME_MAX_LENGTH));
    expect(address).toBe(given);
    expect(file.address).toBe(given);
  });

  // IMP-16, D-142, R-41
  it('cleans newlines and invisible direction marks out of the name and the address', async () => {
    const { file, name, address } = await through({
      name: `${MARKS[0]}עמדת\n${MARKS[1]}הגן\r\n${MARKS.slice(2)}`,
      address: `גן${MARKS}\nהעצמאות‏`,
    });

    for (const text of [file.name, file.address, String(name), String(address)]) {
      expect(text).not.toMatch(INVISIBLE_OR_LINE_BREAK);
    }
    // the words stay, in order
    expect(file.name.replaceAll(/\s/g, '')).toBe('עמדתהגן');
    expect(file.address.replaceAll(/\s/g, '')).toBe('גןהעצמאות');
    expect(name).toBe(file.name);
    expect(address).toBe(file.address);
  });

  // IMP-16, IMP-03, D-142
  it('never stores a blank name: a row with a blank name and a blank address is a bad row', async () => {
    dropFile(
      'blank.csv',
      toCsv([HEADER, row(' ', `${MARKS}\n`, MIDDLE.lng, MIDDLE.lat), row('', 'רחוב 2', 34.8, 31.6)])
    );

    const result = await runImport([csvSource(A, 'blank.csv')]);

    expect(outcomeOf(result, A).bad_rows.map((bad) => bad.row)).toEqual([1]);
    expect(storedOf(A).every((station) => station.name.trim() !== '')).toBe(true);
    expect(storedOf(A)).toHaveLength(1);
  });
});
