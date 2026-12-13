import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { z } from 'zod';
import {
  CAN_SEE_SPOT_CASES,
  type SeenSpot,
  type Viewer,
} from '../../shared/__tests__/can-see-spot-table';
import { MS_PER_SECOND } from '../../shared/constants/cost';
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
  SPOT_ID_MAX_LENGTH,
} from '../../shared/constants/spot';
import { spotSchema, spotsResponseSchema } from '../../shared/schemas/spot.schema';
import type { SpotRow } from '../shared/schemas/spot-row.schema';
import {
  ADMIN_ID,
  adminRow,
  bboxAround,
  bodyOf,
  callsOtherThanReads,
  claimsOf,
  customRow,
  type FakeTables,
  GREEN,
  GREY,
  HERE,
  installFakeTables,
  MEMBER_ID,
  memberRow,
  moved,
  msAgo,
  NOW,
  OTHER_MEMBER_ID,
  positionQuery,
  putSpot,
  putUser,
  readEvent,
  RED,
  spotRow,
  SPOTS,
  spotsTableCalls,
  stationRow,
  USERS,
} from '../shared/test-support/read-spots-fakes';
import type { handler as listOfModule } from '../get-spots/handler';
import type { handler as handlerOfModule } from './handler';

// GET /api/spots/{id} : one spot, as the member may see it (docs/API.md "The read routes")

let handler: typeof handlerOfModule;
let listHandler: typeof listOfModule;
let tables: FakeTables;

beforeEach(async () => {
  process.env.USERS_TABLE = USERS;
  process.env.SPOTS_TABLE = SPOTS;
  vi.resetModules();
  ({ handler } = await import('./handler'));
  ({ handler: listHandler } = await import('../get-spots/handler'));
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

interface Position {
  lat: number;
  lng: number;
  accuracy_m?: number;
}

/** `GET /spots/{id}` as `caller`, with the phone's position when given. */
const ask = (id: string, position?: Position, caller = MEMBER_ID) =>
  handler(
    readEvent({
      claims: claimsOf(caller),
      id,
      ...(position === undefined ? {} : { query: positionQuery(position) }),
    })
  );

/** The same member's `GET /spots` over the box round the spot. */
async function listed(position?: Position, caller = MEMBER_ID) {
  const result = await listHandler(
    readEvent({
      claims: claimsOf(caller),
      query: { bbox: bboxAround(HERE), ...positionQuery(position) },
    })
  );
  return spotsResponseSchema.parse(bodyOf(result)).spots;
}

const NOT_FOUND = { code: 'NOT_FOUND' };

/** A spot of the golden table as a stored row. */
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

describe('the golden table of who sees a spot, through the spot page (SPOT-39, SPOT-34, R-03, R-27)', () => {
  // SPOT-39, SPOT-03, SPOT-04, SPOT-05, SPOT-07, R-03, R-27, D-47, D-118, D-135
  it.each(CAN_SEE_SPOT_CASES)('$name', async ({ spot, viewer, visible }) => {
    const row = rowOfSeen(spot, viewer);
    putSpot(tables, row);

    const result = await ask(row.spot_id, viewer.position, viewer.isAdmin ? ADMIN_ID : MEMBER_ID);

    if (visible) {
      expect(result.statusCode).toBe(200);
      expect(spotSchema.parse(bodyOf(result)).spot_id).toBe(row.spot_id);
    } else {
      expect(result.statusCode).toBe(404);
      expect(bodyOf(result)).toEqual(NOT_FOUND);
    }
  });
});

describe('the spot is the one the map gives that member (SPOT-39, R-03, R-27, D-118)', () => {
  // SPOT-39
  it.each([
    {
      name: 'a station, with no position',
      arrange: () => stationRow({ ...GREY }),
      caller: MEMBER_ID,
      position: undefined,
    },
    {
      name: "the creator's own awaiting_admin spot",
      arrange: () => customRow({ spot_status: 'awaiting_admin', ...RED }),
      caller: MEMBER_ID,
      position: undefined,
    },
    {
      name: 'an awaiting_admin spot, for an admin',
      arrange: () =>
        customRow({ created_by: OTHER_MEMBER_ID, spot_status: 'awaiting_admin', ...GREY }),
      caller: ADMIN_ID,
      position: undefined,
    },
    {
      name: 'a custom spot, with the phone at 100 m',
      arrange: () => customRow({ created_by: OTHER_MEMBER_ID, ...GREEN }),
      caller: MEMBER_ID,
      position: { ...moved(HERE, 100), accuracy_m: LOCATION_MAX_ACCURACY_M },
    },
  ])('gives $name the same Spot as GET /spots', async ({ arrange, caller, position }) => {
    const row = arrange();
    putSpot(tables, row);

    const single = await ask(row.spot_id, position, caller);

    expect(single.statusCode).toBe(200);
    const inTheList = (await listed(position, caller)).find((spot) => spot.spot_id === row.spot_id);
    expect(inTheList).toBeDefined();
    expect(spotSchema.parse(bodyOf(single))).toEqual(inTheList);
  });
});

describe('a spot that is hidden looks like one that is missing (SPOT-08, SPOT-21, SPOT-09, R-03, R-27)', () => {
  const MISSING = '01JE9999999999999999999999';

  /** Spots the member of the test may not see, each of another member's. */
  const HIDDEN: [string, () => SpotRow][] = [
    ['a grey custom spot, far away', () => customRow({ created_by: OTHER_MEMBER_ID, ...GREY })],
    ['a green custom spot, far away', () => customRow({ created_by: OTHER_MEMBER_ID, ...GREEN })],
    [
      'an inactive red custom spot',
      () => customRow({ created_by: OTHER_MEMBER_ID, active: false, ...RED }),
    ],
    [
      'an in_moderation spot',
      () => customRow({ created_by: OTHER_MEMBER_ID, spot_status: 'in_moderation', ...RED }),
    ],
    [
      'an awaiting_admin spot',
      () => customRow({ created_by: OTHER_MEMBER_ID, spot_status: 'awaiting_admin', ...RED }),
    ],
    [
      'a rejected spot',
      () =>
        customRow({
          created_by: OTHER_MEMBER_ID,
          spot_status: 'rejected',
          reviewed_at: msAgo(MS_PER_HOUR),
          ...RED,
        }),
    ],
    [
      'a removed spot',
      () => customRow({ created_by: OTHER_MEMBER_ID, spot_status: 'removed', ...RED }),
    ],
    ['a removed station', () => stationRow({ spot_status: 'removed' })],
  ];

  // SPOT-08, SPOT-21, SPOT-09, R-03: the status, the body, byte for byte
  it.each(HIDDEN)('answers for %s as for an id that never existed', async (_name, arrange) => {
    const row = arrange();
    putSpot(tables, row);

    const hidden = await ask(row.spot_id);
    const missing = await ask(MISSING);

    expect(hidden.statusCode).toBe(404);
    expect(bodyOf(hidden)).toEqual(NOT_FOUND);
    expect(hidden.statusCode).toBe(missing.statusCode);
    expect(hidden.body).toBe(missing.body);
    expect(hidden.headers).toEqual(missing.headers);
  });

  // SPOT-21: the creator's own rejected spot after the 7 days is hidden from them too
  it("answers for the creator's own rejected spot, after the 7 days, as for a missing one", async () => {
    const row = customRow({
      spot_status: 'rejected',
      reviewed_at: msAgo(REJECTED_SPOT_CREATOR_VISIBLE_MS + MS_PER_SECOND),
      ...RED,
    });
    putSpot(tables, row);

    const result = await ask(row.spot_id);
    const missing = await ask(MISSING);

    expect(result.statusCode).toBe(404);
    expect(result.body).toBe(missing.body);
  });

  // SPOT-09: a share link of a hidden spot opens nothing; the same link opens it for the one who may see it
  it('opens a shared link of a hidden spot for no one but those who may see it', async () => {
    const row = customRow({ created_by: OTHER_MEMBER_ID, ...GREY });
    putSpot(tables, row);

    expect((await ask(row.spot_id)).statusCode).toBe(404);
    expect((await ask(row.spot_id, undefined, OTHER_MEMBER_ID)).statusCode).toBe(200);
    expect((await ask(row.spot_id, undefined, ADMIN_ID)).statusCode).toBe(200);
    const near = {
      ...moved(HERE, SPOT_VISIBILITY_RADIUS_M - 1),
      accuracy_m: LOCATION_MAX_ACCURACY_M,
    };
    expect((await ask(row.spot_id, near)).statusCode).toBe(200);
    const far = { ...moved(HERE, FEED_LIST_RADIUS_M), accuracy_m: LOCATION_MAX_ACCURACY_M };
    expect((await ask(row.spot_id, far)).statusCode).toBe(404);
  });
});

describe('an id that is odd (SPOT-39, ROB-02, R-01)', () => {
  const MISSING = '01JE9999999999999999999999';

  // SPOT-39, ROB-02: an id longer than SPOT_ID_MAX_LENGTH is no spot; the fake refuses such a key, so a read of it would be a 500
  it.each([
    ['3,000 characters', 'a'.repeat(3000)],
    ['3,000 Hebrew characters', 'א'.repeat(3000)],
    ['a slash', '01JE/../../etc/passwd'],
    ['two dots', '..'],
    ['one dot', '.'],
    ['dots and slashes', '../../'],
    ['an encoded slash', '%2F%2e%2e%2F'],
    ['a space', 'a b'],
    ['only spaces', '   '],
    ['markup', '<script>alert(1)</script>'],
    ['an image with a handler', '"><img src=x onerror=alert(1)>'],
    ['a right-to-left mark', `01JE‏0001`],
    ['a right-to-left override', '‮01JE0001'],
    ['a null byte', '01JE\u00000001'],
    ['a JSON operator', '{"$ne":1}'],
    ['a query', "' OR '1'='1"],
    ['emoji', '🐱🐱🐱'],
    ['Arabic and Russian', 'شارع-улица'],
    ['the id of a member, which is another table', MEMBER_ID],
    ['the word undefined', 'undefined'],
    ['the word null', 'null'],
    ['a number', '12345'],
  ])('answers an id of %s with the NOT_FOUND of an id that never existed', async (_name, id) => {
    const missing = await ask(MISSING);

    const result = await ask(id);

    expect(result.statusCode).toBe(404);
    expect(bodyOf(result)).toEqual(NOT_FOUND);
    expect(result.body).toBe(missing.body);
    expect(callsOtherThanReads()).toBe(0);
  });

  // SPOT-39, D-142: the limit of an id comes from the constant: an id of the longest length is a spot
  it('finds a station whose id is the longest an id may be', async () => {
    const id = `tel_aviv-${'x'.repeat(SPOT_ID_MAX_LENGTH - 'tel_aviv-'.length)}`;
    expect(id).toHaveLength(SPOT_ID_MAX_LENGTH);
    putSpot(tables, stationRow({ spot_id: id }));

    const result = await ask(id);

    expect(result.statusCode).toBe(200);
    expect(spotSchema.parse(bodyOf(result)).spot_id).toBe(id);
  });

  // SPOT-39: one more than the longest is no spot
  it('answers NOT_FOUND for an id one longer than the longest an id may be', async () => {
    const id = 'x'.repeat(SPOT_ID_MAX_LENGTH + 1);

    const result = await ask(id);

    expect(result.statusCode).toBe(404);
    expect(bodyOf(result)).toEqual(NOT_FOUND);
  });

  // SPOT-39, R-03: one spot is read, by its key, and nothing else of the table
  it('reads one spot by its key, from the table, and writes nothing', async () => {
    const row = stationRow({});
    putSpot(tables, row);

    await ask(row.spot_id);

    expect(tables.queries).toEqual([]);
    expect(spotsTableCalls()).toBe(1);
    expect(callsOtherThanReads()).toBe(0);
  });

  // SPOT-39, AUTH-03: the id is the path's, whatever the query says
  it('takes the spot from the path and ignores an id in the query', async () => {
    const wanted = stationRow({ spot_name: 'the one asked for' });
    const other = stationRow({ spot_name: 'another' });
    putSpot(tables, wanted);
    putSpot(tables, other);

    const result = await handler(
      readEvent({
        id: wanted.spot_id,
        query: { id: other.spot_id, spot_id: other.spot_id, user_id: OTHER_MEMBER_ID },
      })
    );

    expect(spotSchema.parse(bodyOf(result)).spot_id).toBe(wanted.spot_id);
  });
});

describe('what the spot page holds (SPOT-38, SPOT-39, R-01, R-28, R-35, D-118)', () => {
  const SECRET_CREATOR = 'creator-secret-id';
  const SECRET_PHOTO = 'approved/photo-key-secret';
  const SECRET_WAITING_PHOTO = 'quarantine/waiting-photo-secret';
  const SECRET_REPORTER = 'kittens-reporter-secret';
  const rawSchema = z.record(z.string(), z.unknown());

  const full = (creator: string): SpotRow =>
    customRow({
      created_by: creator,
      reviewed_at: msAgo(5 * MS_PER_HOUR),
      inactive_requested: true,
      chat_paused: true,
      removed_photo_keys: ['quarantine/old-photo-secret'],
      photo_key: SECRET_PHOTO,
      photo_awaiting_admin: SECRET_WAITING_PHOTO,
      kittens_seen_at: msAgo(MS_PER_HOUR),
      kittens_seen_by: SECRET_REPORTER,
      ...RED,
    });

  // SPOT-38, SPOT-39, R-01, R-28, D-118
  it.each([
    ['the creator', MEMBER_ID, MEMBER_ID, true, true],
    ['an admin', ADMIN_ID, SECRET_CREATOR, true, false],
    ['another member', OTHER_MEMBER_ID, SECRET_CREATOR, false, false],
  ])(
    'gives %s exactly the fields of Spot, the private three only when it may',
    async (_who, caller, creator, privileged, isCreator) => {
      const row = full(creator);
      putSpot(tables, row);

      const result = await ask(row.spot_id, undefined, caller);

      expect(result.statusCode).toBe(200);
      const spot = rawSchema.parse(bodyOf(result));
      expect(Object.keys(spot).toSorted()).toEqual(Object.keys(spotSchema.shape).toSorted());
      for (const secret of [SECRET_CREATOR, SECRET_PHOTO, SECRET_WAITING_PHOTO, SECRET_REPORTER]) {
        expect(result.body).not.toContain(secret);
      }
      expect(spot).toMatchObject({
        is_creator: isCreator,
        reviewed_at: privileged ? row.reviewed_at : null,
        inactive_requested: privileged,
        photo_waiting_for_admin: privileged,
        photo_url: null,
        kittens_seen: true,
      });
    }
  );

  // SPOT-38, R-35
  it.each([
    ['13 d 23 h 59 min 59 s ago', KITTENS_SEEN_DURATION_MS - MS_PER_SECOND, true],
    ['14 d ago', KITTENS_SEEN_DURATION_MS, false],
  ])('says kittens_seen for kittens reported %s', async (_name, age, expected) => {
    const row = stationRow({ kittens_seen_at: msAgo(age) });
    putSpot(tables, row);

    expect(spotSchema.parse(bodyOf(await ask(row.spot_id))).kittens_seen).toBe(expected);
  });

  // SPOT-39, D-138: the page of a spot is no cat page yet: no cats, no logs, no messages
  it('holds no other field than the spot: the cats and the logs join with their phases', async () => {
    const row = stationRow({});
    putSpot(tables, row);

    const spot = rawSchema.parse(bodyOf(await ask(row.spot_id)));

    expect(Object.keys(spot).toSorted()).toEqual(Object.keys(spotSchema.shape).toSorted());
  });
});
