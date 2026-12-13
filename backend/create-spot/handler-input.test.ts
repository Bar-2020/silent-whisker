import { ApplyGuardrailCommand, BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { TERMS_VERSION } from '../../shared/constants/profile';
import { SPOT_NAME_MAX_LENGTH } from '../../shared/constants/spot';
import { geoCellOfPoint } from '../../shared/geo/geo-cells';
import {
  byAddress,
  byPoint,
  customSpotNamed,
  expectRefusedAtTheDoor,
  LOOKED_UP,
  NAME,
  PHONE,
  REVERSED,
  soleSpot,
  textsChecked,
  TYPED,
} from '../shared/test-support/create-spot-data';
import {
  ADMIN_ID,
  adminRow,
  bodyOfReply,
  claimsOf,
  countersOf,
  createEvent,
  guardrailAnswer,
  guardrailChecks,
  MEMBER_ID,
  memberRow,
  NAMES,
  OTHER_MEMBER_ID,
  putMember,
  putMembers,
  putSpotRow,
  startWorld,
  stopWorld,
  type World,
} from '../shared/test-support/write-spots-fakes';
import type { handler as handlerOfModule } from './handler';

// POST /api/spots: what a request may say, and who may say it (docs/API.md "Create a spot")

// The text guardrail's answers are the helper's; this file only wires its client to them (see bedrock-fake.ts)
mockClient(BedrockRuntimeClient).on(ApplyGuardrailCommand).callsFake(guardrailAnswer);

let handler: typeof handlerOfModule;
let world: World;

beforeEach(async () => {
  vi.resetModules();
  ({ handler } = await import('./handler'));
  world = startWorld({ settings: 'create-spot' });
  putMembers(world.db);
  world.nominatim.findsAddress(LOOKED_UP);
  world.nominatim.findsPoint(REVERSED);
});

afterEach(stopWorld);

const ask = (body: unknown, who = MEMBER_ID) =>
  handler(createEvent(body, { claims: claimsOf(who) }));

/** `length` characters of Hebrew: the same two letters over and over. */
const hebrew = (length: number): string => 'אב'.repeat(length).slice(0, length);

describe('the name is required (SPOT-23, R-41, D-142)', () => {
  // SPOT-23, R-41: a missing name, a blank one and one of only spaces and direction marks
  it.each([
    ['no name', undefined],
    ['an empty name', ''],
    ['a name of only spaces', '     '],
    ['a name of only tabs and line breaks', '\t \n\r '],
  ])('answers NAME_REQUIRED for %s, saves nothing and takes no allowance', async (_name, name) => {
    const result = await ask(byAddress({ name }));

    expectRefusedAtTheDoor(world, result, 400, 'NAME_REQUIRED');
  });

  // SPOT-23, R-41: with a position instead of an address too
  it('answers NAME_REQUIRED for "my location" without a name, and asks the geocoder nothing', async () => {
    const result = await ask(byPoint({ name: '   ' }));

    expectRefusedAtTheDoor(world, result, 400, 'NAME_REQUIRED');
  });

  // SPOT-23, R-41: a body that is only a place
  it('answers NAME_REQUIRED, not INVALID_INPUT, for a good place and no name', async () => {
    const withoutName = Object.fromEntries(
      Object.entries(byAddress()).filter(([field]) => field !== 'name')
    );

    const result = await ask(withoutName);

    expectRefusedAtTheDoor(world, result, 400, 'NAME_REQUIRED');
  });

  // SPOT-23, R-41: 1 and 60 are in, 61 is out
  it.each([
    ['one character', hebrew(1)],
    ['two characters', hebrew(2)],
    ['one under the longest', hebrew(SPOT_NAME_MAX_LENGTH - 1)],
    ['the longest', hebrew(SPOT_NAME_MAX_LENGTH)],
    ['the longest in Arabic', 'ع'.repeat(SPOT_NAME_MAX_LENGTH)],
    ['the longest in Russian', 'Ё'.repeat(SPOT_NAME_MAX_LENGTH)],
    ['the longest in Latin', 'A'.repeat(SPOT_NAME_MAX_LENGTH)],
  ])('saves a name of %s, trimmed, and text-checks it', async (_name, name) => {
    const result = await ask(byAddress({ name }));

    expect(result.statusCode).toBe(200);
    expect(soleSpot(world).spot_name).toBe(name);
    expect(textsChecked()).toEqual([name]);
  });

  // SPOT-23, R-41, D-92: characters are counted, not bytes or UTF-16 units
  it('counts characters: the longest name with an emoji in it is still in', async () => {
    const name = `${hebrew(SPOT_NAME_MAX_LENGTH - 1)}\u{1F408}`;

    const result = await ask(byAddress({ name }));

    expect(result.statusCode).toBe(200);
    expect(soleSpot(world).spot_name).toBe(name);
  });

  // SPOT-23, R-41
  it.each([
    ['one over the longest', hebrew(SPOT_NAME_MAX_LENGTH + 1)],
    ['a thousand characters', hebrew(1000)],
    ['a hundred thousand characters', hebrew(100_000)],
    ['the longest and an emoji', `${hebrew(SPOT_NAME_MAX_LENGTH)}\u{1F408}`],
  ])(
    'answers INVALID_INPUT for a name of %s, saves nothing and takes no allowance',
    async (_name, name) => {
      const result = await ask(byAddress({ name }));

      expectRefusedAtTheDoor(world, result, 400, 'INVALID_INPUT');
    }
  );

  // SPOT-23, R-41: the length is of the trimmed name
  it('counts the name after trimming: the longest with spaces round it is in', async () => {
    const name = hebrew(SPOT_NAME_MAX_LENGTH);

    const result = await ask(byAddress({ name: `   ${name}\n  ` }));

    expect(result.statusCode).toBe(200);
    expect(soleSpot(world).spot_name).toBe(name);
    expect(textsChecked()).toEqual([name]);
  });

  // SPOT-23, R-41, D-142: not a text
  it.each([
    ['a number', 7],
    ['a list', ['a']],
    ['an object', { text: 'a' }],
    ['null', null],
    ['true', true],
  ])('answers INVALID_INPUT for a name that is %s', async (_name, name) => {
    const result = await ask(byAddress({ name }));

    expectRefusedAtTheDoor(world, result, 400, 'INVALID_INPUT');
  });

  // SPOT-23, D-142: names need not be unique, the address tells spots apart
  it("accepts a name equal to an existing spot's, and checks it again", async () => {
    putSpotRow(
      world.db,
      customSpotNamed(NAME, { created_by: OTHER_MEMBER_ID, spot_status: 'approved' })
    );
    putSpotRow(world.db, customSpotNamed(NAME, { created_by: MEMBER_ID, spot_status: 'approved' }));

    const result = await ask(byAddress());

    expect(result.statusCode).toBe(200);
    const sameName = [...world.db.spots.values()].filter((row) => row.spot_name === NAME);
    expect(sameName).toHaveLength(3);
    expect(textsChecked()).toEqual([NAME]);
  });

  // SPOT-23, R-41: the names of a day's members, in each language, are saved as they were sent
  it.each(Object.entries(NAMES))('saves a name in %s as it was sent', async (_language, name) => {
    const result = await ask(byAddress({ name }));

    expect(result.statusCode).toBe(200);
    expect(soleSpot(world).spot_name).toBe(name);
    expect(textsChecked()).toEqual([name]);
  });

  // SPOT-23, D-142, R-04: every accepted name is text-checked, as typed and trimmed
  it.each([
    ['Hebrew', ' חתולי הגינה '],
    ['Arabic', 'قطط الحديقة'],
    ['Russian', 'Кошки у школы'],
    ['an emoji', '🐱 האכלה 🐈'],
    ['direction marks', '‏חתולים‎ בגינה‫'],
    ['markup', '<script>alert("חתולים")</script>'],
    ['a quote and a backslash', 'a "b" \\ \'c\''],
    ['a hyphen first', '-- DROP TABLE spots --'],
  ])('saves a name with %s as it was sent but trimmed, and checks it', async (_name, name) => {
    const result = await ask(byAddress({ name }));

    expect(result.statusCode).toBe(200);
    expect(soleSpot(world).spot_name).toBe(name.trim());
    expect(textsChecked()).toEqual([name.trim()]);
    expect(bodyOfReply(result)).toMatchObject({ spot_name: name.trim() });
  });
});

describe('the body (SPOT-43, R-01, D-123)', () => {
  const LAT = PHONE.lat;
  const LNG = PHONE.lng;
  const ACCURACY = PHONE.accuracy_m;

  // SPOT-43: the first eight refusals, each before anything is taken
  it.each([
    ['neither address nor position', { name: NAME }],
    ['a blank address alone', { name: NAME, address: '   ' }],
    ['an empty address alone', { name: NAME, address: '' }],
    ['a latitude of 91', { name: NAME, lat: 91, lng: LNG, accuracy_m: ACCURACY }],
    ['a latitude of -91', { name: NAME, lat: -91, lng: LNG, accuracy_m: ACCURACY }],
    ['a longitude of 181', { name: NAME, lat: LAT, lng: 181, accuracy_m: ACCURACY }],
    ['a latitude as text', { name: NAME, lat: String(LAT), lng: LNG, accuracy_m: ACCURACY }],
    ['a longitude as text', { name: NAME, lat: LAT, lng: String(LNG), accuracy_m: ACCURACY }],
    ['a latitude without a longitude', { name: NAME, lat: LAT, accuracy_m: ACCURACY }],
    ['a longitude without a latitude', { name: NAME, lng: LNG, accuracy_m: ACCURACY }],
    ['a negative accuracy', { name: NAME, lat: LAT, lng: LNG, accuracy_m: -1 }],
    ['an address that is not text', { name: NAME, address: 7 }],
    ['an address that is a list', { name: NAME, address: [TYPED] }],
    ['an address that is an object', { name: NAME, address: { text: TYPED } }],
  ])('answers INVALID_INPUT for %s, with nothing saved or taken', async (_name, body) => {
    const result = await ask(body);

    expectRefusedAtTheDoor(world, result, 400, 'INVALID_INPUT');
  });

  // SPOT-43: a body that is not an object or not JSON at all
  it.each([
    ['not JSON', 'not json {'],
    ['an empty text', ''],
    ['a JSON list', '[1, 2]'],
    ['a JSON null', 'null'],
    ['a JSON number', '7'],
    ['a JSON text', '"hello"'],
    ['no body at all', undefined],
  ])('answers INVALID_INPUT for a body that is %s', async (_name, body) => {
    const result = await ask(body);

    expectRefusedAtTheDoor(world, result, 400, 'INVALID_INPUT');
  });

  // SPOT-43, D-123: a blank address with a position uses the position
  it('uses the position when the address is blank', async () => {
    const result = await ask(byPoint({ address: '   ' }));

    expect(result.statusCode).toBe(200);
    expect(soleSpot(world)).toMatchObject({ lat: LAT, lng: LNG, address: REVERSED.place });
    expect(world.nominatim.searches).toHaveLength(0);
    expect(world.nominatim.reverses).toHaveLength(1);
  });

  // SPOT-43, D-123: with both, the address is used and the position ignored
  it('uses the address and ignores the position when both come', async () => {
    const result = await ask(byPoint({ address: TYPED }));

    expect(result.statusCode).toBe(200);
    expect(soleSpot(world)).toMatchObject({
      lat: LOOKED_UP.lat,
      lng: LOOKED_UP.lng,
      address: LOOKED_UP.place,
      geo_cell: geoCellOfPoint(LOOKED_UP),
    });
    expect(world.nominatim.searches).toHaveLength(1);
    expect(world.nominatim.reverses).toHaveLength(0);
  });

  // SPOT-43: the position beside an address is ignored whatever it holds, so a vague one asks for nothing more
  it.each([
    ['a vague accuracy', { accuracy_m: 5000 }],
    ['no accuracy', { accuracy_m: undefined }],
  ])('ignores a position with %s beside an address', async (_name, position) => {
    const result = await ask(byPoint({ address: TYPED, ...position }));

    expect(result.statusCode).toBe(200);
    expect(soleSpot(world).address).toBe(LOOKED_UP.place);
  });

  // SPOT-43, R-39: a photo comes with the photos PR; until then the key is ignored and nothing is claimed
  it.each([
    ["the member's own key", `quarantine/${MEMBER_ID}/01JE0000000000000000000000`],
    ["another member's key", `quarantine/${OTHER_MEMBER_ID}/01JE0000000000000000000000`],
    ['a path that climbs out', '../../quarantine/x'],
    ['a key that is not text', 7],
  ])('ignores a photo_key of %s: no photo, nothing claimed', async (_name, photo_key) => {
    const result = await ask(byAddress({ photo_key }));

    expect(result.statusCode).toBe(200);
    const row = soleSpot(world);
    expect(row).not.toHaveProperty('photo_key');
    expect(row).not.toHaveProperty('photo_awaiting_admin');
    expect(JSON.stringify(row)).not.toContain('quarantine');
    expect(countersOf(world.db, 'photo#')).toHaveLength(0);
    expect(JSON.stringify([...world.db.counters.values()])).not.toContain('quarantine');
    expect(bodyOfReply(result)).toMatchObject({ photo_url: null });
  });

  // SPOT-43, R-39: ignored also with no position at all
  it('ignores a photo_key with a typed address and no position, instead of asking for one', async () => {
    const result = await ask(byAddress({ photo_key: `quarantine/${MEMBER_ID}/x` }));

    expect(result.statusCode).toBe(200);
  });
});

describe('who may ask (SPOT-43, R-08, R-22, R-36, D-109)', () => {
  /** The refusal must be before everything: no allowance, no lookup, no check, no spot. */
  const refusedForGood = (
    result: { statusCode: number; body: string },
    status: number,
    code: string
  ) => {
    expect(result.statusCode).toBe(status);
    expect(bodyOfReply(result)).toEqual({ code });
    expect(world.db.spots.size).toBe(0);
    expect(world.db.counters.size).toBe(0);
    expect(world.db.cache.size).toBe(0);
    expect(world.nominatim.fetch).not.toHaveBeenCalled();
    expect(guardrailChecks()).toHaveLength(0);
  };

  // SPOT-43, R-08
  it.each([
    ['an address', byAddress()],
    ['a position', byPoint()],
  ])('answers BANNED to a banned member with %s', async (_name, body) => {
    putMember(world.db, memberRow({ status: 'banned' }));

    refusedForGood(await ask(body), 403, 'BANNED');
  });

  // SPOT-43, R-36
  it.each([
    ['accepted nothing', memberRow({ terms_version: undefined, terms_accepted_at: undefined })],
    ['accepted an older version', memberRow({ terms_version: TERMS_VERSION - 1 })],
    ['accepted version 0', memberRow({ terms_version: 0 })],
  ])('answers TERMS_REQUIRED to a member who %s', async (_name, row) => {
    putMember(world.db, row);

    refusedForGood(await ask(byAddress()), 403, 'TERMS_REQUIRED');
  });

  // SPOT-43, R-36: not even an admin
  it('answers TERMS_REQUIRED to an admin who has not accepted the terms', async () => {
    putMember(world.db, adminRow({ terms_version: TERMS_VERSION - 1 }));

    refusedForGood(await ask(byAddress(), ADMIN_ID), 403, 'TERMS_REQUIRED');
  });

  // SPOT-43, R-36: a member whose row GET /profile has not made yet
  it('answers TERMS_REQUIRED to a member with no row', async () => {
    world.db.users.delete(MEMBER_ID);

    refusedForGood(await ask(byAddress()), 403, 'TERMS_REQUIRED');
  });

  // SPOT-43, D-109: the token of an account that was deleted, which is valid for an hour at the front door
  it.each([
    ['an active member', 'active'],
    ['a banned member', 'banned'],
  ])(
    'answers UNAUTHORIZED to the old token of %s whose account was deleted',
    async (_name, status) => {
      world.db.users.set(MEMBER_ID, {
        user_id: MEMBER_ID,
        status,
        deleted_at: '2026-12-09T00:00:00.000Z',
      });

      refusedForGood(await ask(byAddress()), 401, 'UNAUTHORIZED');
      expect(world.db.users.get(MEMBER_ID)).toEqual({
        user_id: MEMBER_ID,
        status,
        deleted_at: '2026-12-09T00:00:00.000Z',
      });
    }
  );

  // SPOT-43, R-22: what the authorizer would have stopped, and a token that is not an ID token
  it.each([
    ['no claims at all', null],
    ['empty claims', {}],
    ['claims with no sub', { token_use: 'id' }],
    ['an empty sub', { sub: '', token_use: 'id' }],
    ['an access token', claimsOf(MEMBER_ID, { token_use: 'access' })],
    ['a token of another use', claimsOf(MEMBER_ID, { token_use: 'refresh' })],
  ])('answers UNAUTHORIZED for %s, reading and writing nothing', async (_name, claims) => {
    const result = await handler(createEvent(byAddress(), { claims }));

    refusedForGood(result, 401, 'UNAUTHORIZED');
    expect(world.db.commands).toHaveLength(0);
  });

  // SPOT-43, R-01: the member is the token's, whatever the body says
  it("makes the spot the token's member's, not the one the body names", async () => {
    const result = await ask(byAddress({ user_id: OTHER_MEMBER_ID, created_by: OTHER_MEMBER_ID }));

    expect(result.statusCode).toBe(200);
    expect(soleSpot(world).created_by).toBe(MEMBER_ID);
  });
});
