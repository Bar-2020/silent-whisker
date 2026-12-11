import { ApplyGuardrailCommand, BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { ID_RANDOM_CHARACTERS, ID_TIME_CHARACTERS } from '../../shared/constants/ids';
import { GEOCODER_POINT_DECIMALS, GEOCODER_QUERY_MAX_LENGTH } from '../../shared/constants/geocode';
import { LOCATION_MAX_ACCURACY_M } from '../../shared/constants/location';
import { CUSTOM_SPOT_DATA_SOURCE } from '../../shared/constants/spot';
import { TEXT_CHECK_COST_MICRO_USD } from '../../shared/constants/cost';
import { geoCellOfPoint } from '../../shared/geo/geo-cells';
import { spotSchema } from '../../shared/schemas/spot.schema';
import { spotRowSchema } from '../shared/schemas/spot-row.schema';
import {
  byAddress,
  byPoint,
  captureLogs,
  everythingStored,
  expectRefusedAtTheDoor,
  LOOKED_UP,
  NAME,
  PHONE,
  REVERSED,
  soleSpot,
  spotOf,
  textOfCheck,
  TYPED,
} from '../shared/test-support/create-spot-data';
import { commandsOf } from '../shared/test-support/fake-database';
import {
  ADMIN_ID,
  bodyOfReply,
  claimsOf,
  countOf,
  createEvent,
  guardrailAnswer,
  guardrailAnswers,
  guardrailChecks,
  MEMBER_ID,
  nextGeocoderSecond,
  newSpotsOf,
  OTHER_MEMBER_ID,
  putMembers,
  SPOTS,
  startWorld,
  START,
  stopWorld,
  type World,
  writesOf,
} from '../shared/test-support/write-spots-fakes';
import { moved, positionQuery, readEvent } from '../shared/test-support/read-spots-fakes';
import type { handler as getSpotOfModule } from '../get-spot/handler';
import type { handler as handlerOfModule } from './handler';

// POST /api/spots: a new custom spot from an address or from "my location" (docs/API.md "Create a spot")

// The text guardrail's answers are the helper's; this file only wires its client to them (see bedrock-fake.ts)
mockClient(BedrockRuntimeClient).on(ApplyGuardrailCommand).callsFake(guardrailAnswer);

let handler: typeof handlerOfModule;
let getSpot: typeof getSpotOfModule;
let world: World;

beforeEach(async () => {
  vi.resetModules();
  ({ handler } = await import('./handler'));
  ({ handler: getSpot } = await import('../get-spot/handler'));
  world = startWorld({ settings: 'create-spot' });
  putMembers(world.db);
  world.nominatim.findsAddress(LOOKED_UP);
  world.nominatim.findsPoint(REVERSED);
});

afterEach(stopWorld);

const ask = (body: unknown, who = MEMBER_ID) =>
  handler(createEvent(body, { claims: claimsOf(who) }));

const ULID = new RegExp(
  `^[0-9A-HJKMNP-TV-Z]{${String(ID_TIME_CHARACTERS + ID_RANDOM_CHARACTERS)}}$`,
  'u'
);

/** `GET /spots/{id}` as `who`, with the phone at `position` when given. */
const reads = (
  id: string,
  who: string,
  position?: { lat: number; lng: number; accuracy_m: number }
) =>
  getSpot(
    readEvent({
      claims: claimsOf(who),
      id,
      ...(position === undefined ? {} : { query: positionQuery(position) }),
    })
  );

/** Fields of a stored spot that a new custom spot must not have (docs/DATA.md, SPOT-44). */
const NOT_ON_A_NEW_SPOT = [
  'point_precision',
  'photo_key',
  'photo_awaiting_admin',
  'reviewed_at',
  'moderation_claimed_at',
  'last_fed_at',
  'last_watered_at',
  'kittens_seen_at',
  'accuracy_m',
  'accuracy',
  'typed_address',
];

describe('a spot made from a typed address (SPOT-13, SPOT-44, R-27, D-43, D-118, D-124)', () => {
  // SPOT-13, SPOT-44
  it('is saved awaiting_admin when the name check passes, in one write', async () => {
    const result = await ask(byAddress());

    expect(result.statusCode).toBe(200);
    expect(spotOf(result).spot_status).toBe('awaiting_admin');
    expect(soleSpot(world).spot_status).toBe('awaiting_admin');
    const puts = commandsOf(world.db, 'put', SPOTS);
    expect(puts).toHaveLength(1);
    expect(puts[0].input.Item?.spot_status).toBe('awaiting_admin');
    expect(commandsOf(world.db, 'update', SPOTS)).toHaveLength(0);
  });

  // SPOT-44, R-06, R-41, D-47, D-124
  it("stores the row as the docs say: the lookup's address and point, the name trimmed, the caller as creator", async () => {
    await ask(byAddress({ name: `  ${NAME}  ` }));

    const row = soleSpot(world);
    expect(row).toMatchObject({
      spot_name: NAME,
      address: LOOKED_UP.place,
      lat: LOOKED_UP.lat,
      lng: LOOKED_UP.lng,
      geo_cell: geoCellOfPoint(LOOKED_UP),
      active: true,
      data_source: CUSTOM_SPOT_DATA_SOURCE,
      created_by: MEMBER_ID,
      created_at: START,
      spot_status: 'awaiting_admin',
    });
    expect(String(row.spot_id)).toMatch(ULID);
    expect(spotRowSchema.safeParse(row).success).toBe(true);
    for (const field of NOT_ON_A_NEW_SPOT) expect(row, field).not.toHaveProperty(field);
    // no field the stored row does not have: nothing of the request is kept as it came
    expect(Object.keys(row).filter((field) => !(field in spotRowSchema.shape))).toEqual([]);
  });

  // SPOT-44, R-01, D-47
  it('answers the Spot its creator gets from GET /spots/{id}, never created_by', async () => {
    const result = await ask(byAddress());

    const spot = spotOf(result);
    expect(spot.is_creator).toBe(true);
    expect(Object.keys(bodyOfReply(result) as object).toSorted()).toEqual(
      Object.keys(spotSchema.shape).toSorted()
    );
    expect(result.body).not.toContain('created_by');
    expect(result.body).not.toContain(MEMBER_ID);
    expect(spot).toMatchObject({ spot_name: NAME, address: LOOKED_UP.place, lat: LOOKED_UP.lat });
    const again = await reads(spot.spot_id, MEMBER_ID);
    expect(again.statusCode).toBe(200);
    expect(JSON.parse(again.body)).toEqual(bodyOfReply(result));
  });

  // SPOT-44, SPOT-07, R-27, D-118
  it('is seen by its creator and by an admin, and not by another member 10 m away', async () => {
    const spot = spotOf(await ask(byAddress()));
    const nearby = { ...moved(LOOKED_UP, 10), accuracy_m: LOCATION_MAX_ACCURACY_M };

    expect((await reads(spot.spot_id, MEMBER_ID)).statusCode).toBe(200);
    expect((await reads(spot.spot_id, ADMIN_ID)).statusCode).toBe(200);
    const other = await reads(spot.spot_id, OTHER_MEMBER_ID, nearby);
    expect(other.statusCode).toBe(404);
    expect(bodyOfReply(other)).toEqual({ code: 'NOT_FOUND' });
  });

  // SPOT-44, DATA-05: a new id for each, made by the server, also for spots made at the same moment
  it('gives every spot its own ULID, also when made at the same moment', async () => {
    // one lookup first, so the requests at once find the address in the cache and none waits for the geocoder's slot
    await ask(byAddress(), ADMIN_ID);

    const results = await Promise.all(
      Array.from({ length: 3 }, () => ask(byAddress(), OTHER_MEMBER_ID))
    );

    const ids = [...world.db.spots.keys()];
    expect(results.map((result) => result.statusCode)).toEqual([200, 200, 200]);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => ULID.test(id))).toBe(true);
  });

  // SPOT-44, R-01: the body cannot say who made it, what it is, or where it stands
  it('takes nothing of the row from the body but the name and the place', async () => {
    const hostile = {
      spot_id: 'tel_aviv-hostile',
      created_by: 'victim-1',
      user_id: 'victim-1',
      spot_status: 'approved',
      active: false,
      data_source: 'tel_aviv',
      reviewed_at: '2020-01-01T00:00:00.000Z',
      created_at: '2020-01-01T00:00:00.000Z',
      geo_cell: 'zzzzz',
      point_precision: 'manual',
      kittens_seen_at: '2026-12-01T00:00:00.000Z',
      photo_key: 'quarantine/victim-1/01JE0000000000000000000000',
      is_admin: true,
      removed_photo_keys: ['x'],
      inactive_requested: true,
    };

    const result = await ask(byAddress(hostile));

    expect(result.statusCode).toBe(200);
    const row = soleSpot(world);
    expect(row.spot_id).not.toBe(hostile.spot_id);
    expect(String(row.spot_id)).toMatch(ULID);
    expect(row).toMatchObject({
      created_by: MEMBER_ID,
      spot_status: 'awaiting_admin',
      active: true,
      data_source: CUSTOM_SPOT_DATA_SOURCE,
      created_at: START,
      geo_cell: geoCellOfPoint(LOOKED_UP),
    });
    for (const field of NOT_ON_A_NEW_SPOT) expect(row, field).not.toHaveProperty(field);
    expect(row.inactive_requested ?? false).toBe(false);
    expect(row.removed_photo_keys ?? []).toEqual([]);
  });

  // SPOT-13, R-05, R-12, D-52: what a created spot costs the member and the day
  it('takes one write unit and one new-spot allowance, and one text check of the name', async () => {
    await ask(byAddress());

    expect(writesOf(world.db)).toBe(1);
    expect(newSpotsOf(world.db)).toBe(1);
    expect(countOf(world.db, 'breaker')).toBe(TEXT_CHECK_COST_MICRO_USD);
    const checks = guardrailChecks();
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({
      guardrailIdentifier: 'gr-id',
      guardrailVersion: '1',
      source: 'INPUT',
      content: [{ text: { text: NAME } }],
    });
  });

  // INFRA-17: the role of the function allows only these calls, so the fake lets only these through
  it('reads the member, the cache and the counters, and writes only a new spot row', async () => {
    await ask(byAddress());

    const used = new Set(world.db.commands.map((command) => `${command.kind} ${command.table}`));
    expect([...used].toSorted()).toEqual(
      [
        'get users',
        'get geocode_cache',
        'put geocode_cache',
        'put spots',
        'put daily_usage_counters',
        'update daily_usage_counters',
      ].toSorted()
    );
  });
});

describe('a spot made from "my location" (SPOT-13, SPOT-44, D-25, D-43, D-123, R-27)', () => {
  // SPOT-44, R-06, D-47, D-123
  it("keeps the phone's own exact point, with the address the lookup back from it gave", async () => {
    const result = await ask(byPoint());

    expect(result.statusCode).toBe(200);
    const row = soleSpot(world);
    expect(row).toMatchObject({
      spot_name: NAME,
      address: REVERSED.place,
      lat: PHONE.lat,
      lng: PHONE.lng,
      geo_cell: geoCellOfPoint(PHONE),
      active: true,
      data_source: CUSTOM_SPOT_DATA_SOURCE,
      created_by: MEMBER_ID,
      created_at: START,
      spot_status: 'awaiting_admin',
    });
    expect(row.lat).not.toBe(REVERSED.lat);
    expect(spotOf(result)).toMatchObject({ lat: PHONE.lat, lng: PHONE.lng, is_creator: true });
    for (const field of NOT_ON_A_NEW_SPOT) expect(row, field).not.toHaveProperty(field);
    expect(Object.keys(row).filter((field) => !(field in spotRowSchema.shape))).toEqual([]);
  });

  // SPOT-44, D-25, R-09: the phone's accuracy is stored nowhere, not in a row, an answer or a log
  it('keeps the accuracy of the phone nowhere: not in a table, an answer or a log', async () => {
    const logged = captureLogs();

    const result = await ask(byPoint());

    expect(result.statusCode).toBe(200);
    const piece = String(PHONE.accuracy_m);
    expect(everythingStored(world)).not.toContain(piece);
    expect(result.body).not.toContain(piece);
    expect(logged.join('\n')).not.toContain(piece);
    expect(JSON.stringify(world.nominatim.fetch.mock.calls)).not.toContain(piece);
  });

  // SPOT-13, D-29: the second lookup of a point comes from the cache
  it('looks a point up once: the same point again, and one a couple of metres away, come from the cache', async () => {
    const first = await ask(byPoint());
    const again = await ask(byPoint());
    // about 1 and 2 m north and east: the same point rounded to the key's decimals
    const metreAway = await ask(byPoint({ lat: PHONE.lat + 0.00001, lng: PHONE.lng + 0.00002 }));

    expect([first, again, metreAway].map((result) => result.statusCode)).toEqual([200, 200, 200]);
    expect(world.nominatim.reverses).toHaveLength(1);
    expect(world.db.cache.size).toBe(1);
    const [cached] = [...world.db.cache.values()];
    expect(String(cached.query).startsWith('point:')).toBe(true);
    expect(String(cached.query)).toContain(REVERSED.lat.toFixed(GEOCODER_POINT_DECIMALS));
    expect(cached.place).toBe(REVERSED.place);
    // each is a spot of its own, at its own exact point, with the one address
    const rows = [...world.db.spots.values()];
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.address)).toEqual([
      REVERSED.place,
      REVERSED.place,
      REVERSED.place,
    ]);
    expect(new Set(rows.map((row) => row.lat)).size).toBe(2);
    expect(newSpotsOf(world.db)).toBe(3);
  });

  // SPOT-13, D-25: accuracy 50 is good enough, 51 and none are not, zero is not an accuracy
  it.each([
    ['one under the limit', LOCATION_MAX_ACCURACY_M - 1],
    ['exactly the limit', LOCATION_MAX_ACCURACY_M],
  ])('is saved with an accuracy of %s', async (_name, accuracy_m) => {
    const result = await ask(byPoint({ accuracy_m }));

    expect(result.statusCode).toBe(200);
    expect(soleSpot(world).lat).toBe(PHONE.lat);
  });

  // SPOT-13, D-25, R-27
  it.each([
    ['one over the limit', LOCATION_MAX_ACCURACY_M + 1],
    ['a hair over the limit', LOCATION_MAX_ACCURACY_M + 0.01],
    ['a thousand metres', 1000],
    ['none', undefined],
  ])(
    'answers LOCATION_REQUIRED for an accuracy of %s, and saves and takes nothing',
    async (_name, accuracy_m) => {
      const result = await ask(byPoint({ accuracy_m }));

      expectRefusedAtTheDoor(world, result, 400, 'LOCATION_REQUIRED');
    }
  );

  // SPOT-13, D-25: zero or less is no accuracy at all
  it.each([
    ['zero', 0],
    ['negative', -5],
    ['text', 'precise'],
  ])(
    'answers INVALID_INPUT for an accuracy of %s, and saves and takes nothing',
    async (_name, accuracy_m) => {
      const result = await ask(byPoint({ accuracy_m }));

      expectRefusedAtTheDoor(world, result, 400, 'INVALID_INPUT');
    }
  );

  // SPOT-13, SPOT-44: a typed address, then a point, in one day
  it('gives a spot of each kind to the same member in turn', async () => {
    await ask(byAddress());
    nextGeocoderSecond();
    await ask(byPoint());

    const rows = [...world.db.spots.values()];
    expect(rows.map((row) => row.address).toSorted()).toEqual(
      [LOOKED_UP.place, REVERSED.place].toSorted()
    );
  });
});

describe('an address the geocoder does not know (SPOT-14, D-43)', () => {
  // SPOT-14
  it('answers ADDRESS_NOT_FOUND, saves no spot, and never one at 0,0', async () => {
    world.nominatim.findsNothing();

    const result = await ask(byAddress());

    expect(result.statusCode).toBe(400);
    expect(bodyOfReply(result)).toEqual({ code: 'ADDRESS_NOT_FOUND' });
    expect(world.db.spots.size).toBe(0);
    expect(commandsOf(world.db, 'put', SPOTS)).toHaveLength(0);
    expect(guardrailChecks()).toHaveLength(0);
  });

  // SPOT-14: a text too long to be an address is no address either, and no question is sent
  it('does not send a text longer than any address to the geocoder', async () => {
    const result = await ask(byAddress({ address: 'ש'.repeat(GEOCODER_QUERY_MAX_LENGTH + 1) }));

    expect(result.statusCode).toBe(400);
    expect(['ADDRESS_NOT_FOUND', 'INVALID_INPUT']).toContain(
      (bodyOfReply(result) as { code: string }).code
    );
    expect(world.nominatim.fetch).not.toHaveBeenCalled();
    expect(world.db.spots.size).toBe(0);
    expect(newSpotsOf(world.db)).toBe(0);
  });
});

describe('what was typed is not what is stored or checked (SPOT-25, D-124, R-04)', () => {
  const HOSTILE_TYPED = '‮הרצל 1 <img src=x onerror=alert(1)> ADDRESS-MARKER ‏תל אביב';
  const LOOKED_UP_WITH_MARKER = {
    ...LOOKED_UP,
    place: 'ADDRESS-MARKER הרצל 1, תל אביב-יפו, ישראל',
  };

  // SPOT-25: the address is the lookup's text; the typed text is in no row, no answer and no log
  it("stores the lookup's text, and what the member typed in no row, answer or log", async () => {
    world.nominatim.findsAddress(LOOKED_UP_WITH_MARKER);
    const logged = captureLogs();

    const result = await ask(byAddress({ address: HOSTILE_TYPED }));

    expect(result.statusCode).toBe(200);
    expect(soleSpot(world).address).toBe(LOOKED_UP_WITH_MARKER.place);
    expect(spotOf(result).address).toBe(LOOKED_UP_WITH_MARKER.place);
    for (const piece of ['onerror', 'alert(1)', '‮', 'img src']) {
      expect(JSON.stringify([...world.db.spots.values()]), piece).not.toContain(piece);
      expect(result.body, piece).not.toContain(piece);
      expect(logged.join('\n'), piece).not.toContain(piece);
    }
  });

  // SPOT-25, R-04, D-124: only the name is text-checked
  it('makes no text check of the address, typed or looked up', async () => {
    world.nominatim.findsAddress(LOOKED_UP_WITH_MARKER);
    // a guardrail that would stop any text holding the marker
    const asked: string[] = [];
    guardrailAnswers((input) => {
      const text = textOfCheck(input);
      asked.push(text);
      return Promise.resolve({
        action: text.includes('ADDRESS-MARKER') ? 'GUARDRAIL_INTERVENED' : 'NONE',
      });
    });

    const result = await ask(byAddress({ address: HOSTILE_TYPED }));

    expect(result.statusCode).toBe(200);
    expect(asked).toEqual([NAME]);
  });

  // SPOT-25, D-29: the typed text is the geocoder cache's key by design, and in no spot
  it("keeps the typed text in the geocoder's cache only, as D-29 says", async () => {
    await ask(byAddress());

    expect(world.db.cache.size).toBe(1);
    const [cached] = [...world.db.cache.values()];
    expect(cached.place).toBe(LOOKED_UP.place);
    expect(JSON.stringify([...world.db.spots.values()])).not.toContain(TYPED);
  });
});
