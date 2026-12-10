import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { z } from 'zod';
import {
  CAN_SEE_SPOT_CASES,
  type SeenSpot,
  type Viewer,
} from '../../shared/__tests__/can-see-spot-table';
import { MS_PER_SECOND } from '../../shared/constants/cost';
import { MAP_MAX_CELLS, MAX_LATITUDE, MAX_LONGITUDE } from '../../shared/constants/geo';
import {
  FEED_LIST_RADIUS_M,
  LOCATION_MAX_ACCURACY_M,
  SPOT_VISIBILITY_RADIUS_M,
} from '../../shared/constants/location';
import {
  CUSTOM_SPOT_DATA_SOURCE,
  KITTENS_SEEN_DURATION_MS,
  MS_PER_HOUR,
  REJECTED_SPOT_CREATOR_VISIBLE_MS,
} from '../../shared/constants/spot';
import { spotSchema, spotsResponseSchema } from '../../shared/schemas/spot.schema';
import type { SpotRow } from '../shared/schemas/spot-row.schema';
import {
  ADMIN_ID,
  bboxAround,
  bodyOf,
  boxOfCells,
  CELL_HEIGHT,
  CELL_WIDTH,
  callsOtherThanReads,
  claimsOf,
  columnOf,
  customRow,
  type FakeTables,
  GREEN,
  GREY,
  HERE,
  installFakeTables,
  latAt,
  lngAt,
  MAP_INDEX,
  MEMBER_ID,
  memberRow,
  adminRow,
  moved,
  msAgo,
  NOW,
  ORANGE,
  OTHER_MEMBER_ID,
  positionQuery,
  putSpot,
  putUser,
  readEvent,
  RED,
  rowOf,
  spotRow,
  spotsTableCalls,
  stationRow,
  USERS,
  SPOTS,
} from '../shared/test-support/read-spots-fakes';
import type { handler as handlerOfModule } from './handler';

// GET /api/spots?bbox= : the spots of a box, and who may see which (docs/API.md "The read routes")

let handler: typeof handlerOfModule;
let tables: FakeTables;

beforeEach(async () => {
  process.env.USERS_TABLE = USERS;
  process.env.SPOTS_TABLE = SPOTS;
  vi.resetModules();
  ({ handler } = await import('./handler'));
  tables = installFakeTables();
  putUser(tables, memberRow());
  putUser(tables, memberRow({ user_id: OTHER_MEMBER_ID }));
  putUser(tables, adminRow());
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** `GET /spots` as `caller` (the member of the test unless told otherwise). */
const ask = (query: Record<string, string>, caller = MEMBER_ID) =>
  handler(readEvent({ claims: claimsOf(caller), query }));

/** The spots of a good answer. */
function spotsOf(result: { statusCode: number; body: string }) {
  expect(result.statusCode).toBe(200);
  return spotsResponseSchema.parse(bodyOf(result)).spots;
}

const idsOf = (result: { statusCode: number; body: string }): string[] =>
  spotsOf(result).map((spot) => spot.spot_id);

const sorted = (ids: string[]): string[] => ids.toSorted();

/** A spot of the golden table as a stored row; the creator of a custom spot is the member of the test, or another. */
function rowOfSeen(seen: SeenSpot, viewer: Viewer): SpotRow {
  const custom = seen.data_source === CUSTOM_SPOT_DATA_SOURCE;
  return spotRow({
    spot_name: seen.spot_name,
    spot_status: seen.spot_status,
    data_source: seen.data_source,
    active: seen.active,
    lat: seen.lat,
    lng: seen.lng,
    reviewed_at: seen.reviewed_at ?? undefined,
    last_fed_at: seen.last_fed_at ?? undefined,
    last_fed_amount: seen.last_fed_amount ?? undefined,
    last_watered_at: seen.last_watered_at ?? undefined,
    food_empty_at: seen.food_empty_at ?? undefined,
    water_empty_at: seen.water_empty_at ?? undefined,
    ...(custom ? { created_by: viewer.isCreator ? MEMBER_ID : OTHER_MEMBER_ID } : {}),
  });
}

// ---- who sees which spot

describe('the golden table of who sees a spot, through the route (SPOT-02 to SPOT-05, SPOT-07, SPOT-12, SPOT-34, R-03, R-27)', () => {
  // SPOT-02, SPOT-03, SPOT-04, SPOT-05, SPOT-07, SPOT-12, R-03, R-27, D-47, D-118, D-135
  it.each(CAN_SEE_SPOT_CASES)('$name', async ({ spot, viewer, visible }) => {
    const row = rowOfSeen(spot, viewer);
    putSpot(tables, row);

    const result = await ask(
      { bbox: bboxAround(spot), ...positionQuery(viewer.position) },
      viewer.isAdmin ? ADMIN_ID : MEMBER_ID
    );

    expect(idsOf(result).includes(row.spot_id)).toBe(visible);
  });
});

describe('a city station (SPOT-02, R-03)', () => {
  // SPOT-02, R-03
  it('is returned to any member with no position, a far position, or a vague one', async () => {
    const station = stationRow({ spot_name: 'תחנה', ...GREY });
    const inactive = stationRow({ active: false, ...GREEN });
    putSpot(tables, station);
    putSpot(tables, inactive);
    const far = moved(HERE, FEED_LIST_RADIUS_M * 5);

    for (const query of [
      {},
      positionQuery({ ...far, accuracy_m: LOCATION_MAX_ACCURACY_M }),
      positionQuery({ ...far, accuracy_m: LOCATION_MAX_ACCURACY_M + 1 }),
      positionQuery({ ...HERE, accuracy_m: LOCATION_MAX_ACCURACY_M * 10 }),
    ]) {
      const result = await ask({ bbox: bboxAround(HERE), ...query });
      expect(sorted(idsOf(result))).toEqual(sorted([station.spot_id, inactive.spot_id]));
    }
  });
});

describe('a custom spot and the phone (SPOT-03, SPOT-04, R-03, D-25, D-47)', () => {
  const asked = (position?: { lat: number; lng: number; accuracy_m?: number }) =>
    ask({ bbox: bboxAround(HERE), ...positionQuery(position) });

  // SPOT-03, R-03, D-47: a green, active custom spot of someone else
  it('is returned at 149 m and hidden at 151 m and far away, with accuracy 50', async () => {
    const spot = customRow({ created_by: OTHER_MEMBER_ID, ...GREEN });
    putSpot(tables, spot);
    const accuracy_m = LOCATION_MAX_ACCURACY_M;

    const at = async (metres: number) => idsOf(await asked({ ...moved(HERE, metres), accuracy_m }));

    expect(await at(SPOT_VISIBILITY_RADIUS_M - 1)).toEqual([spot.spot_id]);
    expect(await at(0)).toEqual([spot.spot_id]);
    expect(await at(SPOT_VISIBILITY_RADIUS_M + 1)).toEqual([]);
    expect(await at(FEED_LIST_RADIUS_M)).toEqual([]);
  });

  // SPOT-03: the distance counts on both axes
  it('counts the distance east and west too', async () => {
    const spot = customRow({ created_by: OTHER_MEMBER_ID, ...GREEN });
    putSpot(tables, spot);
    const accuracy_m = LOCATION_MAX_ACCURACY_M;

    for (const [north, east, shown] of [
      [0, SPOT_VISIBILITY_RADIUS_M - 1, true],
      [0, -(SPOT_VISIBILITY_RADIUS_M - 1), true],
      [-(SPOT_VISIBILITY_RADIUS_M - 1), 0, true],
      [0, SPOT_VISIBILITY_RADIUS_M + 1, false],
      [0, -(SPOT_VISIBILITY_RADIUS_M + 1), false],
      [-(SPOT_VISIBILITY_RADIUS_M + 1), 0, false],
    ] as const) {
      const ids = idsOf(await asked({ ...moved(HERE, north, east), accuracy_m }));
      expect(ids.includes(spot.spot_id), `${String(north)} north, ${String(east)} east`).toBe(
        shown
      );
    }
  });

  // SPOT-04, R-03, D-25
  it('is returned at 100 m only with an accuracy of 50 or better', async () => {
    const spot = customRow({ created_by: OTHER_MEMBER_ID, ...GREEN });
    putSpot(tables, spot);
    const near = moved(HERE, SPOT_VISIBILITY_RADIUS_M - LOCATION_MAX_ACCURACY_M);

    expect(idsOf(await asked({ ...near, accuracy_m: LOCATION_MAX_ACCURACY_M - 1 }))).toEqual([
      spot.spot_id,
    ]);
    expect(idsOf(await asked({ ...near, accuracy_m: LOCATION_MAX_ACCURACY_M }))).toEqual([
      spot.spot_id,
    ]);
    expect(idsOf(await asked({ ...near, accuracy_m: LOCATION_MAX_ACCURACY_M + 1 }))).toEqual([]);
    expect(idsOf(await asked(near))).toEqual([]);
    expect(idsOf(await asked())).toEqual([]);
  });
});

describe('a custom spot that needs food or water (SPOT-05, R-03, D-47, D-135)', () => {
  // SPOT-05, R-03, D-135: for a member far away, with no position
  it('reaches a member with no position only when it is active and red or orange', async () => {
    const red = customRow({ created_by: OTHER_MEMBER_ID, ...RED });
    const orange = customRow({ created_by: OTHER_MEMBER_ID, ...ORANGE });
    const grey = customRow({ created_by: OTHER_MEMBER_ID, ...GREY });
    const green = customRow({ created_by: OTHER_MEMBER_ID, ...GREEN });
    const inactiveRed = customRow({ created_by: OTHER_MEMBER_ID, active: false, ...RED });
    const inactiveOrange = customRow({ created_by: OTHER_MEMBER_ID, active: false, ...ORANGE });
    for (const row of [red, orange, grey, green, inactiveRed, inactiveOrange]) putSpot(tables, row);

    const ids = idsOf(await ask({ bbox: bboxAround(HERE) }));

    expect(sorted(ids)).toEqual(sorted([red.spot_id, orange.spot_id]));
  });

  // SPOT-05, R-03: the phone is far and vague, and the answer is the same
  it('is not hidden by a far or a vague phone', async () => {
    const red = customRow({ created_by: OTHER_MEMBER_ID, ...RED });
    putSpot(tables, red);
    const far = moved(HERE, FEED_LIST_RADIUS_M * 5);

    expect(idsOf(await ask({ bbox: bboxAround(HERE), ...positionQuery(far) }))).toEqual([
      red.spot_id,
    ]);
    expect(
      idsOf(
        await ask({
          bbox: bboxAround(HERE),
          ...positionQuery({ ...far, accuracy_m: LOCATION_MAX_ACCURACY_M + 1 }),
        })
      )
    ).toEqual([red.spot_id]);
  });

  // SPOT-05, R-03: a grey spot is seen within 150 m, by its creator and by admins
  it('shows a grey spot to its creator, to an admin and to a member within 150 m, and to no one else', async () => {
    const grey = customRow({ created_by: OTHER_MEMBER_ID, ...GREY });
    putSpot(tables, grey);
    const bbox = bboxAround(HERE);
    const near = positionQuery({
      ...moved(HERE, SPOT_VISIBILITY_RADIUS_M - 1),
      accuracy_m: LOCATION_MAX_ACCURACY_M,
    });

    expect(idsOf(await ask({ bbox }, OTHER_MEMBER_ID))).toEqual([grey.spot_id]);
    expect(idsOf(await ask({ bbox }, ADMIN_ID))).toEqual([grey.spot_id]);
    expect(idsOf(await ask({ bbox, ...near }))).toEqual([grey.spot_id]);
    expect(idsOf(await ask({ bbox }))).toEqual([]);
  });
});

describe('a spot that waits for a check, an admin or was rejected (SPOT-07, SPOT-12, R-27, D-118)', () => {
  const REJECTED_INSIDE_MS = REJECTED_SPOT_CREATOR_VISIBLE_MS - 60 * MS_PER_SECOND;
  const REJECTED_OUTSIDE_MS = REJECTED_SPOT_CREATOR_VISIBLE_MS + MS_PER_SECOND;

  // SPOT-07, R-27, D-118
  it('shows the creator both waiting spots, an admin only the one for admins, and another member neither', async () => {
    const inModeration = customRow({ spot_status: 'in_moderation', ...RED });
    const awaitingAdmin = customRow({ spot_status: 'awaiting_admin', ...RED });
    putSpot(tables, inModeration);
    putSpot(tables, awaitingAdmin);
    const tenMetres = positionQuery({
      ...moved(HERE, 10),
      accuracy_m: LOCATION_MAX_ACCURACY_M,
    });
    const bbox = bboxAround(HERE);

    expect(sorted(idsOf(await ask({ bbox })))).toEqual(
      sorted([inModeration.spot_id, awaitingAdmin.spot_id])
    );
    expect(idsOf(await ask({ bbox }, ADMIN_ID))).toEqual([awaitingAdmin.spot_id]);
    expect(idsOf(await ask({ bbox, ...tenMetres }, OTHER_MEMBER_ID))).toEqual([]);
  });

  // SPOT-12, R-27, D-118
  it('gives each caller the spots R-27 allows: the creator their own, an admin every awaiting_admin one, no one a removed one', async () => {
    const own = {
      inModeration: customRow({ spot_status: 'in_moderation', ...RED }),
      awaiting: customRow({ spot_status: 'awaiting_admin', ...RED }),
      rejectedInside: customRow({
        spot_status: 'rejected',
        reviewed_at: msAgo(REJECTED_INSIDE_MS),
        ...RED,
      }),
      rejectedOutside: customRow({
        spot_status: 'rejected',
        reviewed_at: msAgo(REJECTED_OUTSIDE_MS),
        ...RED,
      }),
      removed: customRow({ spot_status: 'removed', ...RED }),
      approved: customRow({ ...RED }),
    };
    // a third member's: neither the creator above nor the other member asking below
    const someoneElses = customRow({
      created_by: 'member-3',
      spot_status: 'awaiting_admin',
      ...RED,
    });
    for (const row of [...Object.values(own), someoneElses]) putSpot(tables, row);
    const bbox = bboxAround(HERE);

    // the creator: their own waiting and recently rejected spots and the approved one, not another's waiting one
    expect(sorted(idsOf(await ask({ bbox })))).toEqual(
      sorted([
        own.inModeration.spot_id,
        own.awaiting.spot_id,
        own.rejectedInside.spot_id,
        own.approved.spot_id,
      ])
    );
    // an admin: every awaiting_admin spot, never an in_moderation one, and not a rejected one
    expect(sorted(idsOf(await ask({ bbox }, ADMIN_ID)))).toEqual(
      sorted([own.awaiting.spot_id, someoneElses.spot_id, own.approved.spot_id])
    );
    // another member: only what R-03 gives anyone, here the red approved spot
    expect(idsOf(await ask({ bbox }, OTHER_MEMBER_ID))).toEqual([own.approved.spot_id]);
  });

  // SPOT-12, D-118: the rejected spot is the creator's for 7 days and no other member's or admin's at any time
  it('shows a rejected spot to its creator only, until 7 days after the review', async () => {
    const rejected = customRow({
      spot_status: 'rejected',
      reviewed_at: msAgo(REJECTED_INSIDE_MS),
      ...RED,
    });
    putSpot(tables, rejected);
    const bbox = bboxAround(HERE);

    expect(idsOf(await ask({ bbox }))).toEqual([rejected.spot_id]);
    expect(idsOf(await ask({ bbox }, ADMIN_ID))).toEqual([]);
    expect(idsOf(await ask({ bbox }, OTHER_MEMBER_ID))).toEqual([]);

    // the clock moves on past the 7 days of the same spot
    vi.setSystemTime(Date.parse(NOW) + 2 * 60 * MS_PER_SECOND);
    expect(idsOf(await ask({ bbox }))).toEqual([]);
  });
});

// ---- the box

/** A box of a few degrees, in the order the route wants it: south, west, north, east. */
const box = (south: number, west: number, north: number, east: number): string =>
  [south, west, north, east].join(',');

describe('the box over the cell limit and the cells it reads (SPOT-22, R-03, D-121)', () => {
  /** Every shape of `count` cells: rows by columns. */
  const shapes = (count: number) =>
    Array.from({ length: count }, (_, index) => index + 1)
      .filter((rows) => count % rows === 0)
      .map((rows) => ({ rows, columns: count / rows }));

  // SPOT-22, D-121: the limit is read from the constant
  it.each(shapes(MAP_MAX_CELLS))(
    'serves $rows by $columns cells (the limit), reading each cell once and nothing else',
    async ({ rows, columns }) => {
      const grid = boxOfCells(rows, columns);
      const placed = grid.centres.map((centre) => stationRow(centre));
      for (const row of placed) putSpot(tables, row);

      const result = await ask({ bbox: grid.bbox });

      expect(sorted(idsOf(result))).toEqual(sorted(placed.map((row) => row.spot_id)));
      expect(tables.queries.map((query) => query.index)).toEqual(grid.cells.map(() => MAP_INDEX));
      expect(tables.queries.map((query) => query.key).toSorted()).toEqual(grid.cells.toSorted());
      expect(spotsTableCalls()).toBe(MAP_MAX_CELLS);
    }
  );

  it.each(shapes(MAP_MAX_CELLS + 1))(
    'refuses $rows by $columns cells (one over the limit) with AREA_TOO_LARGE before any read of spots',
    async ({ rows, columns }) => {
      // SPOT-22, SPOT-10, D-121
      const grid = boxOfCells(rows, columns);
      for (const centre of grid.centres) putSpot(tables, stationRow(centre));

      const result = await ask({ bbox: grid.bbox });

      expect(result.statusCode).toBe(400);
      expect(bodyOf(result)).toEqual({ code: 'AREA_TOO_LARGE' });
      expect(spotsTableCalls()).toBe(0);
      expect(tables.queries).toEqual([]);
    }
  );

  // SPOT-10, SPOT-22, D-121
  it.each([
    ['the whole world', box(-MAX_LATITUDE, -MAX_LONGITUDE, MAX_LATITUDE, MAX_LONGITUDE)],
    ['the whole of Israel', box(29.4, 34.2, 33.4, 35.9)],
    ['a city', box(32.0, 34.7, 32.2, 34.9)],
  ])('refuses %s with AREA_TOO_LARGE', async (_name, bbox) => {
    const result = await ask({ bbox });

    expect(result.statusCode).toBe(400);
    expect(bodyOf(result)).toEqual({ code: 'AREA_TOO_LARGE' });
    expect(spotsTableCalls()).toBe(0);
  });

  // SPOT-22: a box with a point for sides is one cell
  it('reads one cell for a box that is a single point', async () => {
    const station = stationRow({});
    putSpot(tables, station);

    const result = await ask({ bbox: box(HERE.lat, HERE.lng, HERE.lat, HERE.lng) });

    expect(idsOf(result)).toEqual([station.spot_id]);
    expect(tables.queries).toHaveLength(1);
  });
});

describe('a box and the spots in it, against a brute-force filter (SPOT-11, R-03, D-121)', () => {
  /** The same run every time: a failure can be looked at again. */
  function seeded(seed: number) {
    let state = seed;
    return (from = 0, to = 1) => {
      state = (state * 48_271) % 2_147_483_647;
      return from + (state / 2_147_483_647) * (to - from);
    };
  }
  const COUNTRY = { south: 29.4, north: 33.4, west: 34.2, east: 35.9 };
  const RUNS = 150;
  const SCATTERED = 40;
  const NUDGES = [-1e-9, 0, 1e-9];

  interface Bounds {
    south: number;
    west: number;
    north: number;
    east: number;
  }
  const inside = (bounds: Bounds, point: { lat: number; lng: number }) =>
    point.lat >= bounds.south &&
    point.lat <= bounds.north &&
    point.lng >= bounds.west &&
    point.lng <= bounds.east;

  const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, index) => from + index);

  /** Random spots, the box's corners, and spots on and beside every cell edge in and around it. */
  function spotsFor(bounds: Bounds, random: ReturnType<typeof seeded>) {
    const lats = range(rowOf(bounds.south) - 1, rowOf(bounds.north) + 2).map(latAt);
    const lngs = range(columnOf(bounds.west) - 1, columnOf(bounds.east) + 2).map(lngAt);
    const onEdges = lats.flatMap((lat) =>
      lngs.flatMap((lng) => NUDGES.map((nudge) => ({ lat: lat + nudge, lng: lng + nudge })))
    );
    const corners = [bounds.south, bounds.north].flatMap((lat) =>
      [bounds.west, bounds.east].map((lng) => ({ lat, lng }))
    );
    const scattered = Array.from({ length: SCATTERED }, () => ({
      lat: random(bounds.south - CELL_HEIGHT, bounds.north + CELL_HEIGHT),
      lng: random(bounds.west - CELL_WIDTH, bounds.east + CELL_WIDTH),
    }));
    return [...onEdges, ...corners, ...scattered];
  }

  async function check(bounds: Bounds, random: ReturnType<typeof seeded>) {
    const label = JSON.stringify(bounds);
    tables.spots.clear();
    const placed = spotsFor(bounds, random).map((point) => ({
      row: stationRow(point),
      in: inside(bounds, point),
    }));
    for (const { row } of placed) putSpot(tables, row);

    const result = await ask({
      bbox: box(bounds.south, bounds.west, bounds.north, bounds.east),
    });

    const answer = idsOf(result);
    expect(new Set(answer).size, `${label}: no spot twice`).toBe(answer.length);
    expect(sorted(answer), label).toEqual(
      sorted(placed.filter((spot) => spot.in).map((spot) => spot.row.spot_id))
    );
  }

  // SPOT-11: under two cells a side, so never more than three by three cells
  it('answers like a filter of every spot, for random boxes', async () => {
    const random = seeded(11);
    for (let run = 0; run < RUNS; run += 1) {
      const south = random(COUNTRY.south, COUNTRY.north);
      const west = random(COUNTRY.west, COUNTRY.east);
      await check(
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

  // SPOT-11: the edges of the box are inside it, whichever cell edge they are on
  it('answers like a filter of every spot, for boxes whose sides lie exactly on cell edges', async () => {
    const random = seeded(12);
    const row = rowOf(31.7683);
    const column = columnOf(35.2137);
    for (const rows of [0, 1, 2]) {
      for (const columns of [0, 1, 2]) {
        await check(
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

// ---- hostile and broken input

describe('a query that is not good (SPOT-37, SPOT-10, R-03, R-01, D-121, ROB-04)', () => {
  const GOOD_BOX = box(32.08, 34.77, 32.09, 34.79);

  const refused = async (query: Record<string, string> | undefined) => {
    const result = await handler(readEvent(query === undefined ? {} : { query }));
    expect(result.statusCode).toBe(400);
    expect(bodyOf(result)).toEqual({ code: 'INVALID_INPUT' });
    expect(spotsTableCalls()).toBe(0);
    expect(callsOtherThanReads()).toBe(0);
  };

  // SPOT-37, R-03, D-121
  it.each([
    ['no query at all', undefined],
    ['no bbox', {}],
    ['an empty bbox', { bbox: '' }],
    ['spaces for a bbox', { bbox: '   ' }],
    ['three numbers', { bbox: '32,34,32.1' }],
    ['five numbers', { bbox: '32,34,32.1,34.1,0' }],
    ['a trailing comma', { bbox: '32,34,32.1,34.1,' }],
    ['only commas', { bbox: ',,,' }],
    ['words', { bbox: 'south,west,north,east' }],
    ['NaN', { bbox: 'NaN,NaN,NaN,NaN' }],
    ['one number that is NaN', { bbox: '32,34,32.1,NaN' }],
    ['Infinity', { bbox: '32,34,32.1,Infinity' }],
    ['a latitude of 91', { bbox: box(91, 34, 91.5, 35) }],
    ['a latitude of -91', { bbox: box(-91.5, 34, -91, 35) }],
    ['a longitude of 181', { bbox: box(32, 181, 32.1, 181.5) }],
    ['a longitude of -181', { bbox: box(32, -181.5, 32.1, -181) }],
    ['an inverted box: south above north', { bbox: box(32.1, 34, 32, 35) }],
    ['an inverted box: west past east', { bbox: box(32, 35, 32.1, 34) }],
    ['a box over the date line', { bbox: box(0, 179, 1, -179) }],
    ['a text of 100,000 characters', { bbox: '9'.repeat(100_000) }],
    ['markup', { bbox: '<script>alert(1)</script>' }],
    ['a right-to-left mark in a number', { bbox: `32,34,‏32.1,34.1` }],
  ])('refuses %s with INVALID_INPUT, reading no spot', async (_name, query) => {
    await refused(query);
  });

  // SPOT-37, R-03
  it.each([
    ['lat without lng', { lat: '32.08' }],
    ['lng without lat', { lng: '34.77' }],
    ['accuracy_m without a position', { accuracy_m: '10' }],
    ['accuracy_m and lat without lng', { lat: '32.08', accuracy_m: '10' }],
    ['a lat that is text', { lat: 'north', lng: '34.77' }],
    ['a lng that is text', { lat: '32.08', lng: 'east' }],
    ['a lat of 91', { lat: '91', lng: '34.77' }],
    ['a lat of -91', { lat: '-91', lng: '34.77' }],
    ['a lng of 181', { lat: '32.08', lng: '181' }],
    ['a lng of -181', { lat: '32.08', lng: '-181' }],
    ['an empty lat', { lat: '', lng: '34.77' }],
    ['a lat that is NaN', { lat: 'NaN', lng: '34.77' }],
    ['an accuracy that is text', { lat: '32.08', lng: '34.77', accuracy_m: 'good' }],
    ['an accuracy of 0', { lat: '32.08', lng: '34.77', accuracy_m: '0' }],
    ['a negative accuracy', { lat: '32.08', lng: '34.77', accuracy_m: '-5' }],
  ])('refuses %s with INVALID_INPUT, reading no spot', async (_name, position) => {
    await refused({ bbox: GOOD_BOX, ...position });
  });

  // SPOT-37, R-01: a parameter the route does not know changes nothing
  it('ignores a parameter it does not know: status, user_id and created_by change nothing', async () => {
    const own = customRow({ spot_status: 'in_moderation', ...RED });
    const station = stationRow({});
    const removed = stationRow({ spot_status: 'removed' });
    for (const row of [own, station, removed]) putSpot(tables, row);
    const bbox = bboxAround(HERE);

    const plain = await ask({ bbox }, OTHER_MEMBER_ID);
    const withExtras = await ask(
      {
        bbox,
        status: 'removed',
        spot_status: 'removed',
        user_id: MEMBER_ID,
        created_by: MEMBER_ID,
        is_admin: 'true',
        active: 'false',
      },
      OTHER_MEMBER_ID
    );

    expect(idsOf(plain)).toEqual([station.spot_id]);
    expect(withExtras.body).toBe(plain.body);
  });
});

// ---- the answer

describe('what a spot in the answer holds (SPOT-38, R-01, R-28, R-35, D-118)', () => {
  /** The answer as it is on the wire: every field it holds, whether `Spot` knows it or not. */
  const rawSpotsSchema = z.object({ spots: z.array(z.record(z.string(), z.unknown())) });
  const SECRET_CREATOR = 'creator-secret-id';
  const SECRET_PHOTO = 'approved/photo-key-secret';
  const SECRET_WAITING_PHOTO = 'quarantine/waiting-photo-secret';
  const SECRET_OLD_PHOTO = 'quarantine/old-photo-secret';
  const SECRET_REPORTER = 'kittens-reporter-secret';
  const SOURCE = 'source-secret-id';

  /** A custom spot with every field set, red so that every member may see it. */
  const full = (creator: string): SpotRow =>
    customRow({
      created_by: creator,
      spot_name: '‏חתולי הגן 🐱 <b>"Fed"</b> & ’quotes’',
      address: 'شارع هرتسل 1, Тель-Авив',
      reviewed_at: msAgo(5 * MS_PER_HOUR),
      inactive_requested: true,
      chat_paused: true,
      removed_photo_keys: [SECRET_OLD_PHOTO],
      photo_key: SECRET_PHOTO,
      photo_awaiting_admin: SECRET_WAITING_PHOTO,
      kittens_seen_at: msAgo(MS_PER_HOUR),
      kittens_seen_by: SECRET_REPORTER,
      source_id: SOURCE,
      ...RED,
      food_empty_at: msAgo(MS_PER_SECOND),
      water_empty_at: msAgo(2 * MS_PER_HOUR),
    });

  const HIDDEN = [
    'created_by',
    'created_at',
    'geo_cell',
    'photo_key',
    'photo_awaiting_admin',
    'removed_photo_keys',
    'chat_paused',
    'kittens_seen_by',
    'source_id',
  ];
  const SECRETS = [
    SECRET_CREATOR,
    SECRET_PHOTO,
    SECRET_WAITING_PHOTO,
    SECRET_OLD_PHOTO,
    SECRET_REPORTER,
    SOURCE,
  ];

  /** The caller, whose id the creator of the row is, and what each of the three fields for the creator and admins holds. */
  const VIEWERS = [
    {
      who: 'the creator',
      caller: MEMBER_ID,
      creator: MEMBER_ID,
      privileged: true,
      isCreator: true,
    },
    {
      who: 'an admin',
      caller: ADMIN_ID,
      creator: SECRET_CREATOR,
      privileged: true,
      isCreator: false,
    },
    {
      who: 'another member',
      caller: OTHER_MEMBER_ID,
      creator: SECRET_CREATOR,
      privileged: false,
      isCreator: false,
    },
  ];

  // SPOT-38, R-01, R-28, D-118
  it.each(VIEWERS)(
    'gives $who exactly the fields of Spot and no other, with the three private ones only when it may',
    async ({ caller, creator, privileged, isCreator }) => {
      const row = full(creator);
      putSpot(tables, row);

      const result = await ask({ bbox: bboxAround(HERE) }, caller);

      expect(result.statusCode).toBe(200);
      const [spot] = rawSpotsSchema.parse(bodyOf(result)).spots;
      expect(Object.keys(spot).toSorted()).toEqual(Object.keys(spotSchema.shape).toSorted());
      for (const name of HIDDEN) expect(spot).not.toHaveProperty(name);
      for (const secret of SECRETS) expect(result.body).not.toContain(secret);
      expect(spot).toMatchObject({
        spot_id: row.spot_id,
        spot_name: row.spot_name,
        address: row.address,
        lat: row.lat,
        lng: row.lng,
        active: true,
        data_source: CUSTOM_SPOT_DATA_SOURCE,
        spot_status: 'approved',
        is_creator: isCreator,
        point_precision: null,
        reviewed_at: privileged ? row.reviewed_at : null,
        inactive_requested: privileged,
        photo_waiting_for_admin: privileged,
        photo_url: null,
        kittens_seen: true,
        last_fed_at: row.last_fed_at,
        last_fed_amount: row.last_fed_amount,
        last_watered_at: row.last_watered_at,
        food_empty_at: row.food_empty_at,
        water_empty_at: row.water_empty_at,
      });
      expect(spotSchema.safeParse(spot).success).toBe(true);
    }
  );

  // SPOT-38, R-28: a city station has no creator, for anyone, an admin included
  it.each(VIEWERS)('says is_creator false for a station, for $who', async ({ caller }) => {
    const station = stationRow({
      point_precision: 'geocoded',
      spot_name: 'תחנה',
      photo_key: SECRET_PHOTO,
      reviewed_at: undefined,
    });
    putSpot(tables, station);

    const result = await ask({ bbox: bboxAround(HERE) }, caller);

    const [spot] = spotsOf(result);
    expect(spot).toMatchObject({
      spot_id: station.spot_id,
      is_creator: false,
      point_precision: 'geocoded',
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
    });
    expect(result.body).not.toContain(SECRET_PHOTO);
  });

  // SPOT-38, R-35: kittens seen is worked out when the server answers
  it.each([
    ['13 d 23 h 59 min 59 s ago', KITTENS_SEEN_DURATION_MS - MS_PER_SECOND, true],
    ['14 d ago', KITTENS_SEEN_DURATION_MS, false],
    ['14 d and a second ago', KITTENS_SEEN_DURATION_MS + MS_PER_SECOND, false],
    ['a second ago', MS_PER_SECOND, true],
  ])('says kittens_seen for kittens reported %s', async (_name, age, expected) => {
    putSpot(tables, stationRow({ kittens_seen_at: msAgo(age) }));

    const [spot] = spotsOf(await ask({ bbox: bboxAround(HERE) }));

    expect(spot.kittens_seen).toBe(expected);
  });

  // SPOT-38, R-35
  it('says kittens_seen false for a spot with no kittens report', async () => {
    putSpot(tables, stationRow({}));

    const [spot] = spotsOf(await ask({ bbox: bboxAround(HERE) }));

    expect(spot.kittens_seen).toBe(false);
  });

  // SPOT-38, D-138: until photos are built the link is null, and the key never leaves
  it('gives photo_url null for a spot with a photo, and never the key of the photo', async () => {
    putSpot(tables, stationRow({ photo_key: SECRET_PHOTO }));

    const result = await ask({ bbox: bboxAround(HERE) });

    expect(spotsOf(result)[0].photo_url).toBeNull();
    expect(result.body).not.toContain(SECRET_PHOTO);
  });

  // SPOT-38, R-01: hostile text comes back as plain JSON text, unchanged
  it('returns a name and an address with markup and direction marks as the plain text they are', async () => {
    const name = '‮</script><img src=x onerror=alert(1)>‏ {"$ne":1} \u0000 עברית عربى русский 🐱';
    putSpot(tables, stationRow({ spot_name: name, address: name }));

    const [spot] = spotsOf(await ask({ bbox: bboxAround(HERE) }));

    expect(spot.spot_name).toBe(name);
    expect(spot.address).toBe(name);
  });

  // SPOT-38: the supply times are carried as stored
  it('carries the supply times as stored, in UTC', async () => {
    const station = stationRow({
      last_fed_at: '2026-11-28T08:15:30.000Z',
      last_fed_amount: 'partial',
      last_watered_at: '2026-11-28T09:00:00.000Z',
      food_empty_at: '2026-11-28T10:00:00.000Z',
      water_empty_at: '2026-11-28T11:00:00.000Z',
    });
    putSpot(tables, station);

    const [spot] = spotsOf(await ask({ bbox: bboxAround(HERE) }));

    expect(spot).toMatchObject({
      last_fed_at: '2026-11-28T08:15:30.000Z',
      last_fed_amount: 'partial',
      last_watered_at: '2026-11-28T09:00:00.000Z',
      food_empty_at: '2026-11-28T10:00:00.000Z',
      water_empty_at: '2026-11-28T11:00:00.000Z',
    });
  });

  // SPOT-37, D-121: an empty box answers an empty list
  it('answers an empty list for a box with no spot in it', async () => {
    const result = await ask({ bbox: bboxAround(HERE) });

    expect(result.statusCode).toBe(200);
    expect(bodyOf(result)).toEqual({ spots: [] });
  });
});

describe('what the route reads and writes (SPOT-36, R-03, D-121)', () => {
  // SPOT-36, D-121: a map read never has to read the table
  it('reads the geo_cell index and the members table, never the spots table itself, and writes nothing', async () => {
    putSpot(tables, stationRow({}));

    await ask({ bbox: bboxAround(HERE) });

    expect(tables.queries.every((query) => query.index === MAP_INDEX)).toBe(true);
    expect(spotsTableCalls()).toBe(tables.queries.length);
    expect(callsOtherThanReads()).toBe(0);
  });
});
