import { ApplyGuardrailCommand, BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  ADMIN_WRITES_PER_DAY,
  NEW_SPOTS_PER_DAY,
  WRITES_PER_DAY,
} from '../../shared/constants/limits';
import { byAddress, LOOKED_UP, REVERSED, spotOf } from '../shared/test-support/create-spot-data';
import { bboxAround, HERE, readEvent } from '../shared/test-support/read-spots-fakes';
import {
  ADMIN_ID,
  bodyOfReply,
  claimsOf,
  counterKey,
  countOf,
  createEvent,
  DAY,
  guardrailAnswer,
  guardrailChecks,
  MEMBER_ID,
  memberRow,
  nextGeocoderSecond,
  newSpotsOf,
  OTHER_MEMBER_ID,
  putMember,
  putMembers,
  SECONDS_TO_MIDNIGHT,
  setCount,
  startWorld,
  stopWorld,
  type World,
  writesOf,
} from '../shared/test-support/write-spots-fakes';
import type { handler as getSpotsOfModule } from '../get-spots/handler';
import type { handler as handlerOfModule } from './handler';

// POST /api/spots and its two daily limits: five new spots, and the day's writes (docs/API.md "Create a spot" and "Daily limits")

// The text guardrail's answers are the helper's; this file only wires its client to them (see bedrock-fake.ts)
mockClient(BedrockRuntimeClient).on(ApplyGuardrailCommand).callsFake(guardrailAnswer);

let handler: typeof handlerOfModule;
let getSpots: typeof getSpotsOfModule;
let world: World;

const PRIMER_ID = 'member-primer';

beforeEach(async () => {
  vi.resetModules();
  ({ handler } = await import('./handler'));
  ({ handler: getSpots } = await import('../get-spots/handler'));
  world = startWorld({ settings: 'create-spot' });
  putMembers(world.db);
  putMember(world.db, memberRow({ user_id: PRIMER_ID }));
  world.nominatim.findsAddress(LOOKED_UP);
  world.nominatim.findsPoint(REVERSED);
});

afterEach(stopWorld);

const ask = (body: unknown, who = MEMBER_ID) =>
  handler(createEvent(body, { claims: claimsOf(who) }));

/**
 * The geocoder gives the whole app one request a second, so requests made at the same moment would wait for each
 * other's slot. A lookup by someone else first puts the address in the cache, and then the requests at once read it.
 */
async function primeTheCache(): Promise<void> {
  expect((await ask(byAddress(), PRIMER_ID)).statusCode).toBe(200);
}

const savedBy = (who: string) =>
  [...world.db.spots.values()].filter((row) => row.created_by === who);

const retryAfter = (result: { headers?: Record<string, unknown> }) =>
  result.headers?.['retry-after'];

type Caller = [string, string, number];
/** Who asks, with the day's writes each may make (R-21, D-61, D-131). */
const CALLERS: Caller[] = [
  ['a member', MEMBER_ID, WRITES_PER_DAY],
  ['an admin', ADMIN_ID, ADMIN_WRITES_PER_DAY],
];

describe('five new spots a day (SPOT-15, R-12, R-40, D-131)', () => {
  // SPOT-15, LIM-06: the limit, then one more
  it.each(CALLERS)(
    'lets %s make five and answers DAILY_LIMIT to the sixth, saving nothing',
    async (_name, who) => {
      await primeTheCache();
      const answers = [];
      for (let count = 0; count < NEW_SPOTS_PER_DAY; count += 1)
        answers.push(await ask(byAddress(), who));
      expect(answers.map((answer) => answer.statusCode)).toEqual(answers.map(() => 200));
      const lookupsBefore = world.nominatim.searches.length;
      const checksBefore = guardrailChecks().length;

      // an address nobody looked up yet: a request over the limit must not even ask for it
      const sixth = await ask(byAddress({ address: 'דיזנגוף 99 תל אביב' }), who);

      expect(sixth.statusCode).toBe(429);
      expect(bodyOfReply(sixth)).toEqual({ code: 'DAILY_LIMIT' });
      expect(retryAfter(sixth)).toBe(String(SECONDS_TO_MIDNIGHT));
      expect(savedBy(who)).toHaveLength(NEW_SPOTS_PER_DAY);
      expect(newSpotsOf(world.db, who)).toBe(NEW_SPOTS_PER_DAY);
      // the write unit goes back only when the new-spot limit refuses
      expect(writesOf(world.db, who)).toBe(NEW_SPOTS_PER_DAY);
      expect(world.nominatim.searches).toHaveLength(lookupsBefore);
      expect(guardrailChecks()).toHaveLength(checksBefore);
    }
  );

  // SPOT-15, LIM-07: six at once, exactly five pass
  it.each(CALLERS)(
    'lets exactly five of six requests at once of %s through',
    async (_name, who) => {
      await primeTheCache();

      const results = await Promise.all(
        Array.from({ length: NEW_SPOTS_PER_DAY + 1 }, () => ask(byAddress(), who))
      );

      expect(results.filter((result) => result.statusCode === 200)).toHaveLength(NEW_SPOTS_PER_DAY);
      const refused = results.filter((result) => result.statusCode === 429);
      expect(refused).toHaveLength(1);
      expect(bodyOfReply(refused[0])).toEqual({ code: 'DAILY_LIMIT' });
      expect(retryAfter(refused[0])).toBe(String(SECONDS_TO_MIDNIGHT));
      const saved = savedBy(who);
      expect(saved).toHaveLength(NEW_SPOTS_PER_DAY);
      expect(new Set(saved.map((row) => row.spot_id)).size).toBe(NEW_SPOTS_PER_DAY);
      expect(newSpotsOf(world.db, who)).toBe(NEW_SPOTS_PER_DAY);
      expect(writesOf(world.db, who)).toBe(NEW_SPOTS_PER_DAY);
      expect(guardrailChecks()).toHaveLength(NEW_SPOTS_PER_DAY + 1);
    }
  );

  // SPOT-15, LIM-07: a flood far over the limit
  it('lets exactly five of forty requests at once through, whatever the order', async () => {
    await primeTheCache();

    const results = await Promise.all(Array.from({ length: 40 }, () => ask(byAddress())));

    expect(results.filter((result) => result.statusCode === 200)).toHaveLength(NEW_SPOTS_PER_DAY);
    expect(results.filter((result) => result.statusCode === 429)).toHaveLength(
      40 - NEW_SPOTS_PER_DAY
    );
    expect(savedBy(MEMBER_ID)).toHaveLength(NEW_SPOTS_PER_DAY);
    expect(newSpotsOf(world.db)).toBe(NEW_SPOTS_PER_DAY);
  });

  // SPOT-15, R-06, LIM-06: the day is the UTC day
  it('counts the UTC day: refused until 00:00:00 UTC, then five more', async () => {
    setCount(world.db, 'new_spots', MEMBER_ID, NEW_SPOTS_PER_DAY);
    await primeTheCache();

    vi.setSystemTime(new Date('2026-12-10T23:59:59.999Z'));
    const lastMoment = await ask(byAddress());
    vi.setSystemTime(new Date('2026-12-11T00:00:00.000Z'));
    const firstMoment = await ask(byAddress());

    expect(lastMoment.statusCode).toBe(429);
    expect(firstMoment.statusCode).toBe(200);
    expect(countOf(world.db, 'new_spots', MEMBER_ID, '2026-12-11')).toBe(1);
    expect(newSpotsOf(world.db)).toBe(NEW_SPOTS_PER_DAY);
  });

  // SPOT-15, R-21: how long to wait
  it.each([
    ['2026-12-10T12:00:00.000Z', 43_200],
    ['2026-12-10T23:59:59.000Z', 1],
    ['2026-12-10T00:00:00.000Z', 86_400],
  ])('says how long until 00:00 UTC in Retry-After: at %s, %i seconds', async (now, seconds) => {
    await primeTheCache();
    setCount(world.db, 'new_spots', MEMBER_ID, NEW_SPOTS_PER_DAY);
    vi.setSystemTime(new Date(now));

    const result = await ask(byAddress());

    expect(result.statusCode).toBe(429);
    expect(retryAfter(result)).toBe(String(seconds));
  });

  // SPOT-15: every spot of the day counts, from an address and from a point alike
  it('counts spots from an address and from "my location" together', async () => {
    for (let count = 0; count < NEW_SPOTS_PER_DAY; count += 1) {
      nextGeocoderSecond();
      const body =
        count % 2 === 0
          ? byAddress({ address: `הרצל ${String(count)} תל אביב` })
          : { name: 'א', lat: 32.08 + count / 1000, lng: 34.78, accuracy_m: 10 };
      expect((await ask(body)).statusCode).toBe(200);
    }
    nextGeocoderSecond();

    const sixth = await ask({ name: 'א', lat: 32.5, lng: 34.9, accuracy_m: 10 });

    expect(sixth.statusCode).toBe(429);
    expect(bodyOfReply(sixth)).toEqual({ code: 'DAILY_LIMIT' });
  });
});

describe('one member at the limit and another (LIM-04, R-21)', () => {
  // LIM-04: keys hold the member and the UTC day
  it('leaves another member and an admin unaffected, in keys of their own', async () => {
    await primeTheCache();
    for (let count = 0; count < NEW_SPOTS_PER_DAY; count += 1) await ask(byAddress());
    expect((await ask(byAddress())).statusCode).toBe(429);

    const other = await ask(byAddress(), OTHER_MEMBER_ID);
    const admin = await ask(byAddress(), ADMIN_ID);

    expect(other.statusCode).toBe(200);
    expect(admin.statusCode).toBe(200);
    expect(newSpotsOf(world.db, OTHER_MEMBER_ID)).toBe(1);
    expect(newSpotsOf(world.db, ADMIN_ID)).toBe(1);
    expect(writesOf(world.db, OTHER_MEMBER_ID)).toBe(1);
    expect(newSpotsOf(world.db)).toBe(NEW_SPOTS_PER_DAY);
    for (const who of [MEMBER_ID, OTHER_MEMBER_ID, ADMIN_ID]) {
      expect(world.db.counters.has(counterKey('new_spots', who, DAY)), who).toBe(true);
      expect(world.db.counters.has(counterKey('write_budget', who, DAY)), who).toBe(true);
    }
  });

  // LIM-04: the limit is of the member, and the day's writes are too
  it("keeps the day's writes of one member from another's", async () => {
    await primeTheCache();
    setCount(world.db, 'write_budget', MEMBER_ID, WRITES_PER_DAY);

    const refused = await ask(byAddress());
    const other = await ask(byAddress(), OTHER_MEMBER_ID);

    expect(refused.statusCode).toBe(429);
    expect(bodyOfReply(refused)).toEqual({ code: 'RATE_LIMITED' });
    expect(other.statusCode).toBe(200);
  });
});

describe("the day's writes (LIM-01, COST-06, LIM-06, LIM-07, R-21, D-61, D-131)", () => {
  // LIM-01, R-21: the write over the day's budget
  it.each(CALLERS)(
    'answers RATE_LIMITED with Retry-After to the write after the budget of %s, saving and taking nothing',
    async (_name, who, budget) => {
      setCount(world.db, 'write_budget', who, budget);

      const result = await ask(byAddress(), who);

      expect(result.statusCode).toBe(429);
      expect(bodyOfReply(result)).toEqual({ code: 'RATE_LIMITED' });
      expect(retryAfter(result)).toBe(String(SECONDS_TO_MIDNIGHT));
      expect(world.db.spots.size).toBe(0);
      expect(newSpotsOf(world.db, who)).toBe(0);
      expect(writesOf(world.db, who)).toBe(budget);
      // no lookup, no paid check: the request stopped at the door
      expect(world.nominatim.fetch).not.toHaveBeenCalled();
      expect(world.db.cache.size).toBe(0);
      expect(guardrailChecks()).toHaveLength(0);
      expect(countOf(world.db, 'breaker')).toBe(0);
    }
  );

  // COST-06: the last write of the day is let through
  it.each(CALLERS)('lets the last write of %s through', async (_name, who, budget) => {
    setCount(world.db, 'write_budget', who, budget - 1);

    const result = await ask(byAddress(), who);

    expect(result.statusCode).toBe(200);
    expect(writesOf(world.db, who)).toBe(budget);
  });

  // COST-06, D-131: an admin's budget is more than a member's
  it("lets an admin make writes after a member's budget would be over", async () => {
    setCount(world.db, 'write_budget', ADMIN_ID, WRITES_PER_DAY);

    const result = await ask(byAddress(), ADMIN_ID);

    expect(result.statusCode).toBe(200);
  });

  // COST-06: reached one request at a time, as the limit of the day meets typing and retrying
  it.each(CALLERS)(
    'answers RATE_LIMITED to the write after the budget of %s, reached by unknown addresses',
    async (_name, who, budget) => {
      world.nominatim.findsNothing();
      for (let write = 1; write <= budget; write += 1) {
        nextGeocoderSecond();
        const refused = await ask(byAddress(), who);
        expect(bodyOfReply(refused), `write ${String(write)}`).toEqual({
          code: 'ADDRESS_NOT_FOUND',
        });
      }
      expect(writesOf(world.db, who)).toBe(budget);
      world.nominatim.findsAddress(LOOKED_UP);
      nextGeocoderSecond();

      const over = await ask(byAddress(), who);

      expect(over.statusCode).toBe(429);
      expect(bodyOfReply(over)).toEqual({ code: 'RATE_LIMITED' });
      expect(retryAfter(over)).toBeDefined();
      expect(world.db.spots.size).toBe(0);
      expect(newSpotsOf(world.db, who)).toBe(0);
    }
  );

  // COST-06: reads are not counted
  it.each(CALLERS)(
    'leaves the reads of %s unaffected after the budget is spent',
    async (_name, who, budget) => {
      setCount(world.db, 'write_budget', who, budget);
      expect((await ask(byAddress(), who)).statusCode).toBe(429);
      const before = JSON.stringify([...world.db.counters.entries()]);

      const read = await getSpots(
        readEvent({ claims: claimsOf(who), query: { bbox: bboxAround(HERE) } })
      );

      expect(read.statusCode).toBe(200);
      expect(JSON.stringify([...world.db.counters.entries()])).toBe(before);
    }
  );

  // COST-06, LIM-06, R-06: a new UTC day, a new budget
  it('gives a new budget at 00:00:00 UTC', async () => {
    setCount(world.db, 'write_budget', MEMBER_ID, WRITES_PER_DAY);
    vi.setSystemTime(new Date('2026-12-10T23:59:59.999Z'));
    expect((await ask(byAddress())).statusCode).toBe(429);
    vi.setSystemTime(new Date('2026-12-11T00:00:00.000Z'));

    const result = await ask(byAddress());

    expect(result.statusCode).toBe(200);
    expect(countOf(world.db, 'write_budget', MEMBER_ID, '2026-12-11')).toBe(1);
  });

  // LIM-07: the limit plus one at once, as a member and as an admin
  it.each(CALLERS)(
    "lets exactly the room of the day's writes of %s through when more ask at once",
    async (_name, who, budget) => {
      const room = 3;
      await primeTheCache();
      setCount(world.db, 'write_budget', who, budget - room);

      const results = await Promise.all(
        Array.from({ length: room + 1 }, () => ask(byAddress(), who))
      );

      expect(results.filter((result) => result.statusCode === 200)).toHaveLength(room);
      const refused = results.filter((result) => result.statusCode === 429);
      expect(refused).toHaveLength(1);
      expect(bodyOfReply(refused[0])).toEqual({ code: 'RATE_LIMITED' });
      expect(writesOf(world.db, who)).toBe(budget);
      expect(newSpotsOf(world.db, who)).toBe(room);
      expect(savedBy(who)).toHaveLength(room);
    }
  );

  // LIM-06: a spot that is refused for the new-spot limit does not use up the day's writes
  it("does not spend the day's writes on requests the new-spot limit refuses", async () => {
    await primeTheCache();
    setCount(world.db, 'new_spots', MEMBER_ID, NEW_SPOTS_PER_DAY);

    for (let refused = 0; refused < 10; refused += 1) {
      expect((await ask(byAddress())).statusCode).toBe(429);
    }

    expect(writesOf(world.db)).toBe(0);
    expect(spotOf(await ask(byAddress(), OTHER_MEMBER_ID)).is_creator).toBe(true);
  });
});
