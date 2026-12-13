import { ApplyGuardrailCommand, BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { GEOCODER_SLOT_TRIES } from '../../shared/constants/geocode';
import { NEW_SPOTS_PER_DAY, WRITES_PER_DAY } from '../../shared/constants/limits';
import { FAILURES } from '../shared/test-support/fake-nominatim';
import {
  byAddress,
  byPoint,
  LOOKED_UP,
  REVERSED,
  soleSpot,
} from '../shared/test-support/create-spot-data';
import { commandsOf } from '../shared/test-support/fake-database';
import {
  bodyOfReply,
  claimsOf,
  countOf,
  createEvent,
  guardrailAnswer,
  guardrailChecks,
  MEMBER_ID,
  nextGeocoderSecond,
  newSpotsOf,
  putMembers,
  setCount,
  SPOTS,
  startWorld,
  START_MS,
  stopWorld,
  type World,
  writesOf,
} from '../shared/test-support/write-spots-fakes';
import { MS_PER_SECOND } from '../../shared/constants/cost';
import type { handler as handlerOfModule } from './handler';

// POST /api/spots when the address lookup has nothing or is down (docs/API.md "Create a spot", D-43, D-87, D-123)

// The text guardrail's answers are the helper's; this file only wires its client to them (see bedrock-fake.ts)
mockClient(BedrockRuntimeClient).on(ApplyGuardrailCommand).callsFake(guardrailAnswer);

let handler: typeof handlerOfModule;
let world: World;

beforeEach(async () => {
  vi.resetModules();
  ({ handler } = await import('./handler'));
  // setTimeout is faked too: a request that waits for the geocoder's slot waits on the fake clock
  world = startWorld({ settings: 'create-spot', timers: ['setTimeout', 'clearTimeout'] });
  putMembers(world.db);
  world.nominatim.findsAddress(LOOKED_UP);
  world.nominatim.findsPoint(REVERSED);
});

afterEach(stopWorld);

const ask = (body: unknown, who = MEMBER_ID) =>
  handler(createEvent(body, { claims: claimsOf(who) }));

type Mode = [string, (over?: Record<string, unknown>) => Record<string, unknown>];
const MODES: Mode[] = [
  ['a typed address', byAddress],
  ['"my location"', byPoint],
];

/** Nothing of the spot was made, and no paid check ran: the lookup stopped the request first. */
function expectNothingMade() {
  expect(world.db.spots.size).toBe(0);
  expect(commandsOf(world.db, 'put', SPOTS)).toHaveLength(0);
  expect(world.db.cache.size).toBe(0);
  expect(guardrailChecks()).toHaveLength(0);
  expect(countOf(world.db, 'breaker')).toBe(0);
}

describe('the lookup is down (SPOT-24, D-123, D-43)', () => {
  // SPOT-24: "my location" and a typed address, each with every way a lookup fails
  describe.each(MODES)('for %s', (_mode, body) => {
    it.each(FAILURES)(
      'answers CHECK_UNAVAILABLE for $name, saves no spot, and gives the new-spot allowance back',
      async (failure) => {
        world.nominatim.fails(failure);

        const result = await ask(body());

        expect(result.statusCode).toBe(503);
        expect(bodyOfReply(result)).toEqual({ code: 'CHECK_UNAVAILABLE' });
        expectNothingMade();
        expect(newSpotsOf(world.db)).toBe(0);
        // the write unit stays spent: it limits retries (docs/API.md "Create a spot")
        expect(writesOf(world.db)).toBe(1);
      }
    );
  });

  // SPOT-24, D-87: a lookup that never gets a slot of the one request a second
  it.each(MODES)(
    'answers CHECK_UNAVAILABLE for %s when no slot of the geocoder comes free',
    async (_mode, body) => {
      const second = Math.floor(START_MS / MS_PER_SECOND);
      for (let tries = 0; tries <= GEOCODER_SLOT_TRIES; tries += 1) {
        const key = `geocoder#${String(second + tries)}`;
        world.db.counters.set(key, { key });
      }

      const pending = ask(body());
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result.statusCode).toBe(503);
      expect(bodyOfReply(result)).toEqual({ code: 'CHECK_UNAVAILABLE' });
      expectNothingMade();
      expect(world.nominatim.fetch).not.toHaveBeenCalled();
      expect(newSpotsOf(world.db)).toBe(0);
    }
  );

  // SPOT-24: a lookup that is down is not remembered
  it.each(MODES)(
    'does not remember a failed lookup of %s: the next request works',
    async (_mode, body) => {
      world.nominatim.fails(FAILURES[0]);
      expect((await ask(body())).statusCode).toBe(503);
      world.nominatim.findsAddress(LOOKED_UP);
      world.nominatim.findsPoint(REVERSED);
      nextGeocoderSecond();

      const result = await ask(body());

      expect(result.statusCode).toBe(200);
      expect(soleSpot(world).address).toBeTruthy();
      expect(newSpotsOf(world.db)).toBe(1);
    }
  );
});

describe('the lookup knows nothing (SPOT-42, SPOT-14, D-43, D-87, D-123)', () => {
  beforeEach(() => {
    world.nominatim.findsNothing();
  });

  // SPOT-42: "my location" at a point the geocoder knows no address of, and a typed address with no result
  it.each(MODES)(
    'answers ADDRESS_NOT_FOUND for %s, saves and caches nothing, and gives the allowance back',
    async (_mode, body) => {
      const result = await ask(body());

      expect(result.statusCode).toBe(400);
      expect(bodyOfReply(result)).toEqual({ code: 'ADDRESS_NOT_FOUND' });
      expectNothingMade();
      expect(newSpotsOf(world.db)).toBe(0);
      // the write unit is used
      expect(writesOf(world.db)).toBe(1);
    }
  );

  // SPOT-42: a sixth try still works after five unknown addresses
  it('lets a try after five unknown addresses still make a spot, and counts the write units of all six', async () => {
    for (let attempt = 0; attempt < NEW_SPOTS_PER_DAY; attempt += 1) {
      nextGeocoderSecond();
      const [, body] = MODES[attempt % MODES.length];
      const refused = await ask(body());
      expect(bodyOfReply(refused)).toEqual({ code: 'ADDRESS_NOT_FOUND' });
    }
    expect(newSpotsOf(world.db)).toBe(0);
    expect(world.db.cache.size).toBe(0);
    world.nominatim.findsAddress(LOOKED_UP);
    nextGeocoderSecond();

    const result = await ask(byAddress());

    expect(result.statusCode).toBe(200);
    expect(newSpotsOf(world.db)).toBe(1);
    expect(writesOf(world.db)).toBe(NEW_SPOTS_PER_DAY + 1);
  });

  // SPOT-42: not a "spent" allowance, not an extra one either: the day's room is what it was
  it('leaves a member with one allowance left able to use it after an unknown address', async () => {
    setCount(world.db, 'new_spots', MEMBER_ID, NEW_SPOTS_PER_DAY - 1);

    const unknown = await ask(byAddress());
    expect(bodyOfReply(unknown)).toEqual({ code: 'ADDRESS_NOT_FOUND' });
    expect(newSpotsOf(world.db)).toBe(NEW_SPOTS_PER_DAY - 1);
    world.nominatim.findsAddress(LOOKED_UP);
    nextGeocoderSecond();

    const made = await ask(byAddress());

    expect(made.statusCode).toBe(200);
    expect(newSpotsOf(world.db)).toBe(NEW_SPOTS_PER_DAY);
  });

  // SPOT-42, D-87: nothing cached, so a typo does not fill the table and a later real answer is found
  it('asks the geocoder again for the same unknown address: the not-found is not remembered', async () => {
    await ask(byAddress());
    nextGeocoderSecond();
    await ask(byAddress());

    expect(world.nominatim.searches).toHaveLength(2);
    expect(world.db.cache.size).toBe(0);
  });

  // SPOT-42, COST-06, R-21: the write unit is what limits repeated typing
  it('spends a write unit on every unknown address, so repeated typing meets the daily writes', async () => {
    setCount(world.db, 'write_budget', MEMBER_ID, WRITES_PER_DAY - 1);

    const last = await ask(byAddress());
    const over = await ask(byAddress());

    expect(bodyOfReply(last)).toEqual({ code: 'ADDRESS_NOT_FOUND' });
    expect(over.statusCode).toBe(429);
    expect(bodyOfReply(over)).toEqual({ code: 'RATE_LIMITED' });
  });
});
