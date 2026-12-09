import { describe, expect, it } from 'vite-plus/test';
import {
  EARTH_RADIUS_M,
  GEO_CELL_LENGTH,
  GEOHASH_ALPHABET,
  GEOHASH_AXES,
  MAP_MAX_CELLS,
  MAX_LATITUDE,
  MAX_LONGITUDE,
} from '../shared/constants/geo';
import { FEED_LIST_RADIUS_M } from '../shared/constants/location';
import { geoCellOfPoint, geoCellsCoveringMapBox } from '../shared/geo/geo-cells';
import { greatCircleDistanceMeters } from '../shared/geo/great-circle-distance';
import { mapBoxSchema, type MapBox } from '../shared/schemas/spot.schema';

interface Point {
  lat: number;
  lng: number;
}

const radians = (degrees: number) => (degrees * Math.PI) / MAX_LONGITUDE;
const METRES_PER_DEGREE = radians(1) * EARTH_RADIUS_M;

/** The same run every time: a failure can be looked at again. */
function seeded(seed: number) {
  let state = seed;
  return (from = 0, to = 1) => {
    state = (state * 48_271) % 2_147_483_647;
    return from + (state / 2_147_483_647) * (to - from);
  };
}

/** Israel and a little around it. */
const COUNTRY = { south: 29.4, north: 33.4, west: 34.2, east: 35.9 };

// The geohash grid: the bits are shared by the two axes, longitude first
const BITS = GEO_CELL_LENGTH * Math.log2(GEOHASH_ALPHABET.length);
const CELL_WIDTH = (MAX_LONGITUDE * 2) / 2 ** Math.ceil(BITS / GEOHASH_AXES);
const CELL_HEIGHT = (MAX_LATITUDE * 2) / 2 ** Math.floor(BITS / GEOHASH_AXES);
/** The south edge of a grid row and the west edge of a grid column; both are exact numbers. */
const latAt = (row: number) => -MAX_LATITUDE + row * CELL_HEIGHT;
const lngAt = (column: number) => -MAX_LONGITUDE + column * CELL_WIDTH;
const rowOf = (lat: number) => Math.floor((lat + MAX_LATITUDE) / CELL_HEIGHT);
const columnOf = (lng: number) => Math.floor((lng + MAX_LONGITUDE) / CELL_WIDTH);

const cellsOf = (box: MapBox): string[] | undefined => {
  const cells = geoCellsCoveringMapBox(box);
  return cells === undefined ? undefined : [...cells];
};

// SPOT-01, R-03, R-09
describe('greatCircleDistanceMeters', () => {
  const TOLERANCE_M = 2;

  function reference(a: Point, b: Point) {
    const latA = radians(a.lat);
    const latB = radians(b.lat);
    const turn = radians(b.lng - a.lng);
    const across = Math.hypot(
      Math.cos(latB) * Math.sin(turn),
      Math.cos(latA) * Math.sin(latB) - Math.sin(latA) * Math.cos(latB) * Math.cos(turn)
    );
    const along =
      Math.sin(latA) * Math.sin(latB) + Math.cos(latA) * Math.cos(latB) * Math.cos(turn);
    return EARTH_RADIUS_M * Math.atan2(across, along);
  }

  function agrees(a: Point, b: Point) {
    const there = greatCircleDistanceMeters(a, b);
    const label = JSON.stringify([a, b]);
    expect(there, label).toBeGreaterThanOrEqual(0);
    expect(Math.abs(there - reference(a, b)), label).toBeLessThanOrEqual(TOLERANCE_M);
    expect(Math.abs(there - greatCircleDistanceMeters(b, a)), label).toBeLessThanOrEqual(
      TOLERANCE_M
    );
  }

  const home = { lat: 32.0853, lng: 34.7818 };

  it('is zero from a point to itself', () => {
    expect(greatCircleDistanceMeters(home, home)).toBeCloseTo(0);
  });

  it('sees two points a metre apart', () => {
    const next = { lat: home.lat + 1 / METRES_PER_DEGREE, lng: home.lng };

    agrees(home, next);
    expect(greatCircleDistanceMeters(home, next)).toBeGreaterThan(0);
  });

  it.each([
    ['across the date line', { lat: 0, lng: 179.9999 }, { lat: 0, lng: -179.9999 }],
    ['across the date line, north', { lat: 60, lng: -179.999 }, { lat: 60.001, lng: 179.999 }],
    ['over the north pole', { lat: 89.9999, lng: 0 }, { lat: 89.9999, lng: 180 }],
    ['at the pole, two longitudes', { lat: 90, lng: 0 }, { lat: 90, lng: 123 }],
    ['near the south pole', { lat: -89.999, lng: 45 }, { lat: -89.998, lng: -100 }],
    ['opposite sides of the Earth', { lat: 0, lng: 0 }, { lat: 0, lng: 180 }],
  ])('agrees with the reference %s', (_name, a, b) => {
    agrees(a, b);
  });

  it('agrees with the reference on random pairs, near and far', () => {
    const random = seeded(1);
    for (let run = 0; run < 1000; run++) {
      const anywhere = () => ({
        lat: random(-MAX_LATITUDE, MAX_LATITUDE),
        lng: random(-MAX_LONGITUDE, MAX_LONGITUDE),
      });
      agrees(anywhere(), anywhere());

      const a = {
        lat: random(COUNTRY.south, COUNTRY.north),
        lng: random(COUNTRY.west, COUNTRY.east),
      };
      agrees(a, { lat: a.lat + random(-0.01, 0.01), lng: a.lng + random(-0.01, 0.01) });
    }
  });
});

// D-121: `geo_cell` is the geohash cut to a constant length (the published example point)
it('geoCellOfPoint is the standard geohash cut to the cell length', () => {
  expect(geoCellOfPoint({ lat: 57.64911, lng: 10.40744 })).toBe(
    'u4pruydqqvj'.slice(0, GEO_CELL_LENGTH)
  );
});

// SPOT-10, R-03, D-121
describe('boxes that are refused or at the end of the world', () => {
  const good = { south: 32, west: 34.7, north: 32.01, east: 34.71 };

  it.each([
    ['south above north', { ...good, south: good.north, north: good.south }],
    ['west past east', { ...good, west: good.east, east: good.west }],
    ['over the date line', { ...good, west: 179.99, east: -179.99 }],
    ['NaN in the south', { ...good, south: Number.NaN }],
    ['NaN in the west', { ...good, west: Number.NaN }],
    ['NaN in the north', { ...good, north: Number.NaN }],
    ['NaN in the east', { ...good, east: Number.NaN }],
    ['an endless north', { ...good, north: Number.POSITIVE_INFINITY }],
    ['a latitude out of range', { ...good, north: MAX_LATITUDE + 1 }],
    ['a longitude out of range', { ...good, west: -MAX_LONGITUDE - 1 }],
  ])('the box schema refuses %s', (_name, box) => {
    expect(mapBoxSchema.safeParse(box).success).toBe(false);
  });

  it('the schema takes a box over the cell limit, which then has no cell list', () => {
    const country = mapBoxSchema.parse(COUNTRY);

    expect(geoCellsCoveringMapBox(country)).toBeUndefined();
  });

  it('refuses the whole world without listing it', () => {
    const world = mapBoxSchema.parse({
      south: -MAX_LATITUDE,
      west: -MAX_LONGITUDE,
      north: MAX_LATITUDE,
      east: MAX_LONGITUDE,
    });

    expect(geoCellsCoveringMapBox(world)).toBeUndefined();
  });

  it.each([
    ['the north-east corner', { south: 89.99, west: 179.99, north: 90, east: 180 }],
    ['the south-west corner', { south: -90, west: -180, north: -89.99, east: -179.99 }],
  ])('lists the cells at %s of the world without failing', (_name, box) => {
    const cells = cellsOf(mapBoxSchema.parse(box)) ?? [];

    expect(cells.length).toBeGreaterThan(0);
    expect(new Set(cells).size).toBe(cells.length);
    expect(cells).toContain(geoCellOfPoint({ lat: box.south, lng: box.west }));
    expect(cells).toContain(geoCellOfPoint({ lat: box.north, lng: box.east }));
    for (const cell of cells) expect(cell).toHaveLength(GEO_CELL_LENGTH);
  });
});

// SPOT-22 (the cell count), R-03, D-121
describe('the cell limit', () => {
  const ROW = rowOf(32.0853);
  const COLUMN = columnOf(34.7818);

  /** From the middle of one cell to the middle of another: exactly rows by columns cells. */
  const shapes = [MAP_MAX_CELLS - 1, MAP_MAX_CELLS, MAP_MAX_CELLS + 1].flatMap((count) =>
    Array.from({ length: count }, (_, index) => index + 1)
      .filter((rows) => count % rows === 0)
      .map((rows) => ({ count, rows, columns: count / rows }))
  );

  it.each(shapes)('$count cells as $rows by $columns', ({ count, rows, columns }) => {
    const box = mapBoxSchema.parse({
      south: latAt(ROW + 0.5),
      north: latAt(ROW + rows - 0.5),
      west: lngAt(COLUMN + 0.5),
      east: lngAt(COLUMN + columns - 0.5),
    });
    const expected = Array.from({ length: rows }, (_, row) =>
      Array.from({ length: columns }, (__, column) =>
        geoCellOfPoint({ lat: latAt(ROW + row + 0.5), lng: lngAt(COLUMN + column + 0.5) })
      )
    ).flat();
    expect(new Set(expected).size).toBe(count);

    const cells = cellsOf(box);

    if (count > MAP_MAX_CELLS) expect(cells).toBeUndefined();
    else expect(cells?.toSorted()).toEqual(expected.toSorted());
  });
});

// SPOT-11, R-03: reading the listed cells and then filtering by the box equals filtering every spot
describe('the cells of a box against a brute-force filter', () => {
  const inside = (box: MapBox, point: Point) =>
    point.lat >= box.south &&
    point.lat <= box.north &&
    point.lng >= box.west &&
    point.lng <= box.east;

  const around = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, index) => from + index);

  /** Random spots, the box's corners, and spots on and beside every cell edge in and around it. */
  function spotsFor(box: MapBox, random: ReturnType<typeof seeded>): Point[] {
    const lats = around(rowOf(box.south) - 1, rowOf(box.north) + 2).map(latAt);
    const lngs = around(columnOf(box.west) - 1, columnOf(box.east) + 2).map(lngAt);
    const nudges = [-1e-9, 0, 1e-9];
    const onEdges = lats.flatMap((lat) =>
      lngs.flatMap((lng) => nudges.map((nudge) => ({ lat: lat + nudge, lng: lng + nudge })))
    );
    const corners = [box.south, box.north].flatMap((lat) =>
      [box.west, box.east].map((lng) => ({ lat, lng }))
    );
    const scattered = Array.from({ length: 60 }, () => ({
      lat: random(box.south - CELL_HEIGHT, box.north + CELL_HEIGHT),
      lng: random(box.west - CELL_WIDTH, box.east + CELL_WIDTH),
    }));
    return [...onEdges, ...corners, ...scattered];
  }

  function check(box: MapBox, random: ReturnType<typeof seeded>) {
    const label = JSON.stringify(box);
    const spots = spotsFor(box, random);
    const cells = cellsOf(mapBoxSchema.parse(box));
    expect(cells, label).toBeDefined();

    const placed = spots.map((spot, id) => ({
      id,
      cell: geoCellOfPoint(spot),
      in: inside(box, spot),
    }));
    const answer = (cells ?? [])
      .flatMap((cell) => placed.filter((spot) => spot.cell === cell))
      .filter((spot) => spot.in)
      .map((spot) => spot.id);
    const bruteForce = placed.filter((spot) => spot.in).map((spot) => spot.id);

    expect(
      answer.toSorted((a, b) => a - b),
      label
    ).toEqual(bruteForce);
  }

  // Under two cells a side, so never more than three by three cells
  it('random boxes', () => {
    const random = seeded(11);
    for (let run = 0; run < 200; run++) {
      const south = random(COUNTRY.south, COUNTRY.north);
      const west = random(COUNTRY.west, COUNTRY.east);
      check(
        {
          south,
          west,
          north: south + random(0, CELL_HEIGHT * 1.99),
          east: west + random(0, CELL_WIDTH * 1.99),
        },
        random
      );
    }
  });

  it('boxes whose sides lie exactly on cell edges', () => {
    const random = seeded(12);
    const row = rowOf(31.7683);
    const column = columnOf(35.2137);
    for (const rows of [0, 1, 2]) {
      for (const columns of [0, 1, 2]) {
        check(
          {
            south: latAt(row),
            north: latAt(row + rows),
            west: lngAt(column),
            east: lngAt(column + columns),
          },
          random
        );
      }
    }
  });
});

// SPOT-35, D-103, D-121: the list of spots to feed is always served
describe('the box of the list radius', () => {
  function listBox({ lat, lng }: Point): MapBox {
    const up = FEED_LIST_RADIUS_M / METRES_PER_DEGREE;
    const sideways = up / Math.cos(radians(lat));
    return { south: lat - up, north: lat + up, west: lng - sideways, east: lng + sideways };
  }

  it('is never over the cell limit, from Eilat to the far north', () => {
    const random = seeded(35);
    const towns = [
      { lat: 29.5577, lng: 34.9519 }, // Eilat
      { lat: 31.7683, lng: 35.2137 }, // Jerusalem
      { lat: 32.0853, lng: 34.7818 }, // Tel Aviv
      { lat: 33.278, lng: 35.5731 }, // Metula
      { lat: 33.34, lng: 35.8 }, // the far north-east
    ];
    // The worst places to stand: on and between the cell edges
    const corners = [29.6, 31.5, 33.3].flatMap((lat) =>
      [0, 0.5].map((part) => ({
        lat: latAt(rowOf(lat) + part),
        lng: lngAt(columnOf(35) + part),
      }))
    );
    const anywhere = Array.from({ length: 5000 }, () => ({
      lat: random(COUNTRY.south, COUNTRY.north),
      lng: random(COUNTRY.west, COUNTRY.east),
    }));

    const refused = [...towns, ...corners, ...anywhere].filter(
      (point) => geoCellsCoveringMapBox(mapBoxSchema.parse(listBox(point))) === undefined
    );

    expect(refused).toEqual([]);
  });
});
