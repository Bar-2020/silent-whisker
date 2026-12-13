import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  ADMIN_ID,
  adminRow,
  bboxAround,
  bodyOf,
  callsOtherThanReads,
  claimsOf,
  customRow,
  dbMock,
  type FakeTables,
  GREEN,
  GREY,
  HERE,
  installFakeTables,
  MEMBER_ID,
  memberRow,
  moved,
  NOW,
  OTHER_MEMBER_ID,
  positionQuery,
  putSpot,
  putUser,
  readEvent,
  RED,
  SPOTS,
  spotsTableCalls,
  stationRow,
  tablesTouched,
  USERS,
} from '../backend/shared/test-support/read-spots-fakes';
import { LOCATION_MAX_ACCURACY_M, SPOT_VISIBILITY_RADIUS_M } from '../shared/constants/location';
import { TERMS_VERSION } from '../shared/constants/profile';
import { spotSchema, spotsResponseSchema } from '../shared/schemas/spot.schema';
import { spotSearchResponseSchema } from '../shared/schemas/spot-search.schema';

// The three read routes, as one group: who may call them, what they leave behind and what they reveal
// (docs/API.md "The read routes", docs/TESTS-BACKEND-PEOPLE.md, docs/TESTS-BACKEND-CONTENT.md)

type Claims = Record<string, string> | null;
type Extra = Record<string, string>;
interface Reply {
  statusCode: number;
  body: string;
}

interface Route {
  name: string;
  call: (claims: Claims, extra?: Extra) => Promise<Reply>;
}

let routes: Route[];
let askMap: Route['call'];
let askSearch: (q: string, claims: Claims, extra?: Extra) => Promise<Reply>;
let askOne: (id: string, claims: Claims, extra?: Extra) => Promise<Reply>;
let tables: FakeTables;
let station: ReturnType<typeof stationRow>;

beforeEach(async () => {
  process.env.USERS_TABLE = USERS;
  process.env.SPOTS_TABLE = SPOTS;
  vi.resetModules();
  const [{ handler: list }, { handler: one }, { handler: search }] = await Promise.all([
    import('../backend/get-spots/handler'),
    import('../backend/get-spot/handler'),
    import('../backend/search-spots/handler'),
  ]);
  tables = installFakeTables();
  putUser(tables, memberRow());
  putUser(tables, memberRow({ user_id: OTHER_MEMBER_ID }));
  putUser(tables, adminRow());
  station = stationRow({ spot_name: 'cats station' });
  putSpot(tables, station);

  askMap = (claims, extra = {}) =>
    list(readEvent({ claims, query: { bbox: bboxAround(HERE), ...extra } }));
  askOne = (id, claims, extra) => one(readEvent({ claims, id, query: extra }));
  askSearch = (q, claims, extra = {}) => search(readEvent({ claims, query: { q, ...extra } }));
  routes = [
    { name: 'GET /spots', call: askMap },
    { name: 'GET /spots/{id}', call: (claims, extra) => askOne(station.spot_id, claims, extra) },
    { name: 'GET /search', call: (claims, extra) => askSearch('cats', claims, extra) },
  ];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Runs `check` for each of the three routes, naming the route in the failure. */
async function onEveryRoute(check: (route: Route) => Promise<void>) {
  for (const route of routes) {
    try {
      await check(route);
    } catch (error) {
      throw new Error(`${route.name}: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }
}

const idsOf = (reply: Reply): string[] =>
  spotsResponseSchema.parse(bodyOf(reply)).spots.map((spot) => spot.spot_id);

describe('a call that is not signed in with an ID token (AUTH-01, AUTH-02, R-22, D-59)', () => {
  // AUTH-01, R-22: what the authorizer would have stopped
  it.each<[string, Claims]>([
    ['no claims at all', null],
    ['empty claims', {}],
    ['claims with no sub', { token_use: 'id' }],
    ['an empty sub', { sub: '', token_use: 'id' }],
    ['claims with no token_use', { sub: MEMBER_ID }],
  ])('answers UNAUTHORIZED, reading and writing nothing, for %s', async (_name, claims) => {
    await onEveryRoute(async (route) => {
      dbMock.resetHistory();

      const result = await route.call(claims);

      expect(result.statusCode).toBe(401);
      expect(bodyOf(result)).toEqual({ code: 'UNAUTHORIZED' });
      expect(dbMock.calls()).toHaveLength(0);
    });
  });

  // AUTH-02, R-22, D-59
  it.each([
    ['an access token', 'access'],
    ['a token of another use', 'refresh'],
    ['an empty token_use', ''],
  ])('answers UNAUTHORIZED, with no spot read, for %s', async (_name, token_use) => {
    await onEveryRoute(async (route) => {
      dbMock.resetHistory();

      const result = await route.call(claimsOf(MEMBER_ID, { token_use }));

      expect(result.statusCode).toBe(401);
      expect(bodyOf(result)).toEqual({ code: 'UNAUTHORIZED' });
      expect(spotsTableCalls()).toBe(0);
      expect(callsOtherThanReads()).toBe(0);
    });
  });
});

describe("the member is the token's and no one else (AUTH-03, R-01, D-59)", () => {
  const CRAFTED = {
    user_id: ADMIN_ID,
    sub: ADMIN_ID,
    created_by: 'member-3',
    is_admin: 'true',
    status: 'admin',
  };

  // AUTH-03, R-01: a grey spot of a third member, which an admin may see and a member far away may not
  it("does not take another member's name from the query", async () => {
    const grey = customRow({ created_by: 'member-3', spot_name: 'cats grey', ...GREY });
    putSpot(tables, grey);
    const reaches = {
      'GET /spots': async (claims: Claims, extra?: Extra) =>
        idsOf(await askMap(claims, extra)).includes(grey.spot_id),
      'GET /spots/{id}': async (claims: Claims, extra?: Extra) =>
        (await askOne(grey.spot_id, claims, extra)).statusCode === 200,
      'GET /search': async (claims: Claims, extra?: Extra) =>
        (await askSearch('cats grey', claims, extra)).body.includes(grey.spot_name),
    };

    for (const [name, reach] of Object.entries(reaches)) {
      expect(await reach(claimsOf(ADMIN_ID)), `${name}: the admin`).toBe(true);
      expect(await reach(claimsOf(MEMBER_ID)), `${name}: the member`).toBe(false);
      expect(
        await reach(claimsOf(MEMBER_ID), CRAFTED),
        `${name}: the member, with an admin's name`
      ).toBe(false);
    }
  });

  // AUTH-03
  it('gives the same answer with the extras as without', async () => {
    await onEveryRoute(async (route) => {
      const plain = await route.call(claimsOf(OTHER_MEMBER_ID));
      const crafted = await route.call(claimsOf(OTHER_MEMBER_ID), CRAFTED);

      expect(crafted.statusCode).toBe(plain.statusCode);
      expect(crafted.body).toBe(plain.body);
    });
  });
});

describe('a banned member reads (AUTH-05, R-08, D-72)', () => {
  // AUTH-05, R-08, D-72
  it('gets the same answer as an active member, and writes nothing', async () => {
    putSpot(tables, customRow({ created_by: 'member-3', spot_name: 'cats red', ...RED }));
    putUser(tables, memberRow({ user_id: 'banned-1', status: 'banned' }));
    putUser(tables, memberRow({ user_id: 'active-1' }));

    await onEveryRoute(async (route) => {
      dbMock.resetHistory();

      const banned = await route.call(claimsOf('banned-1'));
      const active = await route.call(claimsOf('active-1'));

      expect(banned.statusCode).toBe(200);
      expect(banned.body).toBe(active.body);
      expect(callsOtherThanReads()).toBe(0);
    });
  });
});

describe('the terms (AUTH-07, AUTH-08, R-36, D-69)', () => {
  const NOT_ACCEPTED: [string, ReturnType<typeof memberRow> | null][] = [
    ['has accepted nothing', memberRow({ terms_version: undefined, terms_accepted_at: undefined })],
    ['accepted an older version', memberRow({ terms_version: TERMS_VERSION - 1 })],
    ['accepted version 0', memberRow({ terms_version: 0 })],
    ['has no row yet', null],
  ];

  // AUTH-07, R-36: the gate comes before any spot is read
  it.each(NOT_ACCEPTED)(
    'answers TERMS_REQUIRED, reading no spot, for a member who %s',
    async (_name, row) => {
      tables.users.delete(MEMBER_ID);
      if (row !== null) putUser(tables, row);

      await onEveryRoute(async (route) => {
        dbMock.resetHistory();

        const result = await route.call(claimsOf(MEMBER_ID));

        expect(result.statusCode).toBe(403);
        expect(bodyOf(result)).toEqual({ code: 'TERMS_REQUIRED' });
        expect(spotsTableCalls()).toBe(0);
        expect(callsOtherThanReads()).toBe(0);
      });
    }
  );

  // AUTH-07, R-36: an admin has no way round it
  it('asks an admin who has not accepted the terms too', async () => {
    putUser(tables, adminRow({ terms_version: TERMS_VERSION - 1 }));

    await onEveryRoute(async (route) => {
      const result = await route.call(claimsOf(ADMIN_ID));

      expect(result.statusCode).toBe(403);
      expect(bodyOf(result)).toEqual({ code: 'TERMS_REQUIRED' });
    });
  });

  // AUTH-07: a banned member is asked for the terms on a read too, as everyone is (API.md)
  it('asks a banned member who has not accepted the terms for them', async () => {
    putUser(tables, memberRow({ status: 'banned', terms_version: TERMS_VERSION - 1 }));

    await onEveryRoute(async (route) => {
      const result = await route.call(claimsOf(MEMBER_ID));

      expect(result.statusCode).toBe(403);
      expect(bodyOf(result)).toEqual({ code: 'TERMS_REQUIRED' });
    });
  });

  // AUTH-08, R-36, D-69: the terms version is raised, then the member accepts
  it('answers TERMS_REQUIRED after the version is raised, until the member accepts it', async () => {
    await onEveryRoute(async (route) => {
      putUser(tables, memberRow());
      expect((await route.call(claimsOf(MEMBER_ID))).statusCode).toBe(200);

      // the version is raised: what the member accepted is one behind
      putUser(tables, memberRow({ terms_version: TERMS_VERSION - 1 }));
      const refused = await route.call(claimsOf(MEMBER_ID));
      expect(refused.statusCode).toBe(403);
      expect(bodyOf(refused)).toEqual({ code: 'TERMS_REQUIRED' });

      // what PATCH /profile with accept_terms writes
      putUser(tables, memberRow({ terms_version: TERMS_VERSION, terms_accepted_at: NOW }));
      expect((await route.call(claimsOf(MEMBER_ID))).statusCode).toBe(200);
    });
  });
});

describe('an account that was deleted (PROF-14, D-71, D-109)', () => {
  const MARK = '2026-11-28T00:00:00.000Z';

  // PROF-14, D-109: the old token is still valid for an hour, and is refused
  it.each([
    ['an active member', 'active'],
    ['a banned member', 'banned'],
  ])(
    'refuses the old token of %s with UNAUTHORIZED, reading no spot and writing nothing',
    async (_name, status) => {
      tables.users.set('gone-1', { user_id: 'gone-1', status, deleted_at: MARK });

      await onEveryRoute(async (route) => {
        dbMock.resetHistory();

        const result = await route.call(claimsOf('gone-1'));

        expect(result.statusCode).toBe(401);
        expect(bodyOf(result)).toEqual({ code: 'UNAUTHORIZED' });
        expect(spotsTableCalls()).toBe(0);
        expect(callsOtherThanReads()).toBe(0);
        expect(tables.users.get('gone-1')).toEqual({ user_id: 'gone-1', status, deleted_at: MARK });
      });
    }
  );

  // PROF-14: another member's token still works
  it('still answers another member with their own token', async () => {
    tables.users.set('gone-1', { user_id: 'gone-1', status: 'active', deleted_at: MARK });

    await onEveryRoute(async (route) => {
      expect((await route.call(claimsOf('gone-1'))).statusCode).toBe(401);
      expect((await route.call(claimsOf(OTHER_MEMBER_ID))).statusCode).toBe(200);
    });
  });
});

describe('the answers hold no cat photo record and no other table is read (CAT-08, R-28, D-138)', () => {
  const WAITING_KEY = 'quarantine/user-1/photo-waiting';
  const PHOTO_KEY = 'approved/secret-photo-key';

  beforeEach(() => {
    putSpot(
      tables,
      customRow({
        spot_name: 'cats custom',
        created_by: OTHER_MEMBER_ID,
        photo_key: PHOTO_KEY,
        photo_awaiting_admin: WAITING_KEY,
        ...RED,
      })
    );
    putSpot(tables, stationRow({ spot_name: 'cats photo', photo_key: PHOTO_KEY }));
  });

  // CAT-08, R-28
  it('give the fields of their schema and a photo_url of null, with no key of a photo', async () => {
    const list = await askMap(claimsOf(MEMBER_ID));
    const spots = spotsResponseSchema.parse(bodyOf(list)).spots;
    expect(spots.length).toBeGreaterThan(1);
    for (const spot of spots) {
      expect(Object.keys(spot).toSorted()).toEqual(Object.keys(spotSchema.shape).toSorted());
      expect(spot.photo_url).toBeNull();
    }
    const single = await askOne(station.spot_id, claimsOf(MEMBER_ID));
    expect(spotSchema.parse(bodyOf(single)).photo_url).toBeNull();
    const found = await askSearch('cats', claimsOf(MEMBER_ID));
    expect(spotSearchResponseSchema.parse(bodyOf(found)).spots.length).toBeGreaterThan(1);

    for (const result of [list, await askMap(claimsOf(ADMIN_ID)), single, found]) {
      expect(result.body).not.toContain(PHOTO_KEY);
      expect(result.body).not.toContain(WAITING_KEY);
      expect(result.body).not.toMatch(/quarantine|photo_key|photo_awaiting_admin/u);
    }
  });

  // CAT-08, R-28: only the members' table and the spots' table
  it('read the users table and the spots table and no other', async () => {
    await onEveryRoute(async (route) => {
      dbMock.resetHistory();

      await route.call(claimsOf(MEMBER_ID));

      expect(tablesTouched()).toEqual([SPOTS, USERS]);
      expect(callsOtherThanReads()).toBe(0);
    });
  });
});

describe("the phone's position is kept nowhere (PRIV-01, R-03, R-28, D-47)", () => {
  const PHONE = { lat: 32.123456789, lng: 34.987654321, accuracy_m: 37.3141 };
  const PIECES = ['32.123456789', '34.987654321', '123456789', '987654321', '37.3141'];

  // PRIV-01
  it('is in no table, no answer and no log, after each route is called with it', async () => {
    putSpot(tables, customRow({ created_by: OTHER_MEMBER_ID, spot_name: 'cats red', ...RED }));
    const logged: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => {
        logged.push(parts.map(String).join(' '));
      });
    }
    const snapshot = () =>
      JSON.stringify([tables.users, tables.spots].map((table) => [...table.entries()]));
    const before = snapshot();

    const answers: string[] = [];
    await onEveryRoute(async (route) => {
      dbMock.resetHistory();
      const result = await route.call(claimsOf(MEMBER_ID), {
        lat: String(PHONE.lat),
        lng: String(PHONE.lng),
        accuracy_m: String(PHONE.accuracy_m),
      });
      expect(result.statusCode).toBe(200);
      answers.push(result.body);
      expect(callsOtherThanReads()).toBe(0);
    });

    expect(snapshot()).toBe(before);
    for (const piece of PIECES) {
      expect(before).not.toContain(piece);
      for (const text of [...answers, ...logged]) expect(text).not.toContain(piece);
    }
  });
});

describe('a custom spot that is hidden, around it (PRIV-03, R-03, R-28, D-47)', () => {
  const STEP_M = 50;
  const SPAN_M = 300;
  /** The band round the limit of 150 m where the metre of the geodesy could tip a point either way. */
  const UNSURE_FROM_M = SPOT_VISIBILITY_RADIUS_M - 10;
  const UNSURE_TO_M = SPOT_VISIBILITY_RADIUS_M + 10;
  const OFFSETS = Array.from(
    { length: (SPAN_M * 2) / STEP_M + 1 },
    (_, index) => index * STEP_M - SPAN_M
  );
  const GRID = OFFSETS.flatMap((north) => OFFSETS.map((east) => ({ north, east }))).filter(
    ({ north, east }) => {
      const metres = Math.hypot(north, east);
      return metres < UNSURE_FROM_M || metres > UNSURE_TO_M;
    }
  );
  const insideOf = ({ north, east }: { north: number; east: number }) =>
    Math.hypot(north, east) < SPOT_VISIBILITY_RADIUS_M;

  // PRIV-03, R-03, D-47: a green custom spot of someone else, asked for by a member who is not its creator
  it('appears only to a phone inside 150 m, and in no other route', async () => {
    const hidden = customRow({ created_by: 'member-3', spot_name: 'cats hidden', ...GREEN });
    putSpot(tables, hidden);
    const accuracy_m = LOCATION_MAX_ACCURACY_M;
    expect(GRID.some(insideOf)).toBe(true);
    expect(GRID.some((point) => !insideOf(point))).toBe(true);

    for (const point of GRID) {
      const phone = positionQuery({ ...moved(HERE, point.north, point.east), accuracy_m });
      const where = `${String(point.north)} m north, ${String(point.east)} m east`;

      const listed = await askMap(claimsOf(MEMBER_ID), phone);
      expect(idsOf(listed).includes(hidden.spot_id), `the map, ${where}`).toBe(insideOf(point));

      const page = await askOne(hidden.spot_id, claimsOf(MEMBER_ID), phone);
      expect(page.statusCode, `the page, ${where}`).toBe(insideOf(point) ? 200 : 404);

      const found = await askSearch('cats hidden', claimsOf(MEMBER_ID), phone);
      expect(found.body, `search, ${where}`).not.toContain(hidden.spot_id);
    }
  });

  // PRIV-03, R-03, D-25: with a vague phone nothing is within reach
  it('does not appear to a phone whose accuracy is over 50, wherever it is', async () => {
    const hidden = customRow({ created_by: 'member-3', spot_name: 'cats hidden', ...GREEN });
    putSpot(tables, hidden);

    for (const point of GRID.filter(insideOf)) {
      const phone = positionQuery({
        ...moved(HERE, point.north, point.east),
        accuracy_m: LOCATION_MAX_ACCURACY_M + 1,
      });

      expect(idsOf(await askMap(claimsOf(MEMBER_ID), phone))).not.toContain(hidden.spot_id);
      expect((await askOne(hidden.spot_id, claimsOf(MEMBER_ID), phone)).statusCode).toBe(404);
    }
  });

  // PRIV-03: the creator and an admin reach it from a far phone
  it('is for its creator and for an admin at any distance', async () => {
    const hidden = customRow({ created_by: 'member-3', spot_name: 'cats hidden', ...GREEN });
    putSpot(tables, hidden);
    putUser(tables, memberRow({ user_id: 'member-3' }));
    const far = positionQuery({ ...moved(HERE, SPAN_M * 20), accuracy_m: LOCATION_MAX_ACCURACY_M });

    for (const who of ['member-3', ADMIN_ID]) {
      expect(idsOf(await askMap(claimsOf(who), far))).toContain(hidden.spot_id);
      expect((await askOne(hidden.spot_id, claimsOf(who), far)).statusCode).toBe(200);
    }
  });
});

describe('the reads have no per-member limit of their own (LIM-08, D-131, R-21)', () => {
  const CALLS = 60;

  // LIM-08: the front door's throttle is the only limit, so no counter is written and no 429 comes from the handler
  it('answers every one of a long run of calls and writes no counter', async () => {
    await onEveryRoute(async (route) => {
      dbMock.resetHistory();

      for (let call = 0; call < CALLS; call += 1) {
        expect((await route.call(claimsOf(MEMBER_ID))).statusCode).toBe(200);
      }

      expect(callsOtherThanReads()).toBe(0);
    });
  });
});

describe('the database fails (ROB-06, R-01)', () => {
  /** A table whose every read throws what the SDK would. */
  class FailingTable extends Map<string, Record<string, unknown>> {
    private readonly failure: Error;

    constructor(failure: Error) {
      super();
      this.failure = failure;
    }

    override get(): never {
      throw this.failure;
    }

    override values(): never {
      throw this.failure;
    }
  }

  const FAILURES: [string, Error][] = [
    [
      'access denied',
      Object.assign(
        new Error(
          'User: arn:aws:sts::253792400530:assumed-role/spots-reader is not authorized to perform: dynamodb:Query on resource: arn:aws:dynamodb:eu-north-1:253792400530:table/spots/index/geo_cell'
        ),
        { name: 'AccessDeniedException' }
      ),
    ],
    [
      'throttling',
      Object.assign(
        new Error('The level of configured provisioned throughput for the table was exceeded.'),
        { name: 'ProvisionedThroughputExceededException' }
      ),
    ],
    [
      'a timeout',
      Object.assign(new Error('socket hang up 10.0.0.7:443'), { name: 'TimeoutError' }),
    ],
  ];

  /** API.md: a failure nobody expected answers 500 with this body only, so no message, table name or ARN gets out. */
  function expectServerError(result: Reply) {
    expect(result.statusCode).toBe(500);
    expect(bodyOf(result)).toEqual({ code: 'SERVER_ERROR' });
  }

  // ROB-06, R-01
  it.each(FAILURES)(
    'answers 500 SERVER_ERROR only when the spots table fails by %s',
    async (_name, error) => {
      await onEveryRoute(async (route) => {
        tables.spots = new FailingTable(error);

        expectServerError(await route.call(claimsOf(MEMBER_ID)));
      });
    }
  );

  // ROB-06, R-01
  it.each(FAILURES)(
    'answers 500 SERVER_ERROR only when the users table fails by %s',
    async (_name, error) => {
      await onEveryRoute(async (route) => {
        tables.users = new FailingTable(error);

        expectServerError(await route.call(claimsOf(MEMBER_ID)));
      });
    }
  );
});
