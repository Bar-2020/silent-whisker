import { ApplyGuardrailCommand, BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { NEW_SPOTS_PER_DAY } from '../../shared/constants/limits';
import {
  BREAKER_DAILY_MICRO_USD,
  MS_PER_SECOND,
  TEXT_CHECK_COST_MICRO_USD,
} from '../../shared/constants/cost';
import { LOCATION_MAX_ACCURACY_M } from '../../shared/constants/location';
import { NEW_SPOT_DEADLINE_MS } from '../../shared/constants/spot';
import { spotSchema } from '../../shared/schemas/spot.schema';
import {
  byAddress,
  byPoint,
  captureLogs,
  guardrailBy,
  LOOKED_UP,
  NAME,
  REVERSED,
  soleSpot,
  spotOf,
  textsChecked,
} from '../shared/test-support/create-spot-data';
import { commandsOf } from '../shared/test-support/fake-database';
import { moved, positionQuery, readEvent } from '../shared/test-support/read-spots-fakes';
import {
  ADMIN_ID,
  alertsSent,
  bodyOfReply,
  claimsOf,
  countOf,
  counterKey,
  createEvent,
  DAY,
  guardrailAnswer,
  guardrailAnswersAfter,
  guardrailChecks,
  guardrailNonsense,
  guardrailRejects,
  guardrailThrows,
  MEMBER_ID,
  memberRow,
  newSpotsOf,
  OTHER_MEMBER_ID,
  putMember,
  putMembers,
  setCount,
  SPOTS,
  startWorld,
  stopWorld,
  type World,
  writesOf,
} from '../shared/test-support/write-spots-fakes';
import type { handler as getSpotOfModule } from '../get-spot/handler';
import type { handler as handlerOfModule } from './handler';

// POST /api/spots and the name check: rejected, deferred by the breaker, or too slow (docs/API.md "Create a spot")

// The text guardrail's answers are the helper's; this file only wires its client to them (see bedrock-fake.ts)
mockClient(BedrockRuntimeClient).on(ApplyGuardrailCommand).callsFake(guardrailAnswer);

let handler: typeof handlerOfModule;
let getSpot: typeof getSpotOfModule;
let world: World;

beforeEach(async () => {
  vi.resetModules();
  ({ handler } = await import('./handler'));
  ({ handler: getSpot } = await import('../get-spot/handler'));
  world = startWorld({ settings: 'create-spot', timers: ['setTimeout', 'clearTimeout'] });
  putMembers(world.db);
  world.nominatim.findsAddress(LOOKED_UP);
  world.nominatim.findsPoint(REVERSED);
});

afterEach(stopWorld);

const ask = (body: unknown, who = MEMBER_ID) =>
  handler(createEvent(body, { claims: claimsOf(who) }));

const trip = (day = DAY) => {
  setCount(world.db, 'breaker', undefined, BREAKER_DAILY_MICRO_USD, day);
};

const reads = (id: string, who: string, near?: { lat: number; lng: number }) =>
  getSpot(
    readEvent({
      claims: claimsOf(who),
      id,
      ...(near === undefined
        ? {}
        : { query: positionQuery({ ...near, accuracy_m: LOCATION_MAX_ACCURACY_M }) }),
    })
  );

describe('a name the check rejects (SPOT-16, R-04, D-62, D-118)', () => {
  // SPOT-16: nothing saved, and both allowances stay spent as a rejected profile name's do
  it('answers MODERATION_REJECTED, saves nothing, and keeps the write unit and the allowance spent', async () => {
    guardrailRejects();

    const result = await ask(byAddress());

    expect(result.statusCode).toBe(422);
    expect(bodyOfReply(result)).toEqual({ code: 'MODERATION_REJECTED' });
    expect(world.db.spots.size).toBe(0);
    expect(commandsOf(world.db, 'put', SPOTS)).toHaveLength(0);
    expect(writesOf(world.db)).toBe(1);
    expect(newSpotsOf(world.db)).toBe(1);
    expect(countOf(world.db, 'breaker')).toBe(TEXT_CHECK_COST_MICRO_USD);
  });

  // SPOT-16, R-12: a rejected name still counts toward the day's five
  it('counts a rejected name toward the day: the sixth try of the day is DAILY_LIMIT', async () => {
    guardrailRejects();
    for (let attempt = 0; attempt < NEW_SPOTS_PER_DAY; attempt += 1) {
      expect((await ask(byAddress())).statusCode, `try ${String(attempt + 1)}`).toBe(422);
    }

    const sixth = await ask(byAddress());

    expect(sixth.statusCode).toBe(429);
    expect(bodyOfReply(sixth)).toEqual({ code: 'DAILY_LIMIT' });
    expect(world.db.spots.size).toBe(0);
  });

  // SPOT-16: it is the name that is judged, and what the guardrail answers for it
  it('rejects only the name the check stops: another name of the same member passes', async () => {
    const rude = 'שם גס';
    guardrailBy({ [rude]: 'reject' }, 'pass');

    const refused = await ask(byAddress({ name: rude }));
    const accepted = await ask(byAddress({ name: NAME }));

    expect(refused.statusCode).toBe(422);
    expect(accepted.statusCode).toBe(200);
    expect(soleSpot(world).spot_name).toBe(NAME);
    expect(textsChecked()).toEqual([rude, NAME]);
  });

  // SPOT-16, R-04: "my location" too
  it('rejects a name for "my location" the same way, and saves no point', async () => {
    guardrailRejects();

    const result = await ask(byPoint());

    expect(result.statusCode).toBe(422);
    expect(world.db.spots.size).toBe(0);
  });
});

describe('the breaker has tripped: the spot waits in_moderation (SPOT-16, COST-03, R-05, D-52, D-120, D-126)', () => {
  // SPOT-16, COST-03
  it('saves the spot in_moderation, in one write, and answers a success with the Spot', async () => {
    trip();

    const result = await ask(byAddress());

    expect(result.statusCode).toBe(200);
    expect(spotOf(result)).toMatchObject({
      spot_status: 'in_moderation',
      spot_name: NAME,
      is_creator: true,
    });
    expect(soleSpot(world)).toMatchObject({ spot_status: 'in_moderation', created_by: MEMBER_ID });
    expect(commandsOf(world.db, 'put', SPOTS)).toHaveLength(1);
    expect(commandsOf(world.db, 'update', SPOTS)).toHaveLength(0);
    expect(guardrailChecks()).toHaveLength(0);
    // nothing spent on the breaker over its limit
    expect(countOf(world.db, 'breaker')).toBe(BREAKER_DAILY_MICRO_USD);
    expect(newSpotsOf(world.db)).toBe(1);
    expect(writesOf(world.db)).toBe(1);
  });

  // SPOT-16, R-27, D-118: hidden from everyone but its creator, an admin included
  it('hides the spot from an admin and from another member 10 m away, and shows it to its creator', async () => {
    trip();
    const spot = spotOf(await ask(byAddress()));
    const nearby = moved(LOOKED_UP, 10);

    expect((await reads(spot.spot_id, MEMBER_ID)).statusCode).toBe(200);
    const admin = await reads(spot.spot_id, ADMIN_ID);
    const other = await reads(spot.spot_id, OTHER_MEMBER_ID, nearby);
    for (const hidden of [admin, other]) {
      expect(hidden.statusCode).toBe(404);
      expect(bodyOfReply(hidden)).toEqual({ code: 'NOT_FOUND' });
    }
  });

  // COST-03, R-05, D-52
  it('emails the owner once, to the alert topic', async () => {
    trip();

    await ask(byAddress());

    const sent = alertsSent();
    expect(sent).toHaveLength(1);
    expect(sent[0].args[0].input.TopicArn).toBe(world.topic);
    expect(world.db.counters.has(counterKey('breaker_alert'))).toBe(true);
  });

  // COST-03: 50 trips in a row: never refused, one email a day
  it('saves every one of 50 spots from 50 members while it is tripped, with one email', async () => {
    trip();
    const members = Array.from({ length: 50 }, (_, index) => `member-trip-${String(index)}`);
    for (const user_id of members) putMember(world.db, memberRow({ user_id }));

    const results = [];
    for (const who of members) results.push(await ask(byAddress(), who));

    expect(results.map((result) => result.statusCode)).toEqual(members.map(() => 200));
    expect(
      results.every(
        (result) => spotSchema.parse(bodyOfReply(result)).spot_status === 'in_moderation'
      )
    ).toBe(true);
    expect(world.db.spots.size).toBe(members.length);
    expect([...world.db.spots.values()].every((row) => row.spot_status === 'in_moderation')).toBe(
      true
    );
    expect(guardrailChecks()).toHaveLength(0);
    expect(alertsSent()).toHaveLength(1);
    expect(countOf(world.db, 'breaker')).toBe(BREAKER_DAILY_MICRO_USD);
  });

  // COST-03, D-52: a new day, a new email, and the check runs again until it trips
  it('emails again the next UTC day it trips, once, and checks names again once the day has reset', async () => {
    trip();
    await ask(byAddress());
    expect(alertsSent()).toHaveLength(1);

    vi.setSystemTime(new Date('2026-12-11T00:00:01.000Z'));
    const fresh = await ask(byAddress(), OTHER_MEMBER_ID);
    expect(spotOf(fresh).spot_status).toBe('awaiting_admin');
    expect(guardrailChecks()).toHaveLength(1);

    trip('2026-12-11');
    await ask(byAddress(), ADMIN_ID);
    await ask(byAddress(), ADMIN_ID);

    expect(alertsSent()).toHaveLength(2);
  });

  // COST-03, COST-02: one cost under the limit still runs the check, one more does not
  it.each([
    [
      'room for one check',
      BREAKER_DAILY_MICRO_USD - TEXT_CHECK_COST_MICRO_USD,
      'awaiting_admin',
      1,
    ],
    [
      'a millionth short of room for one',
      BREAKER_DAILY_MICRO_USD - TEXT_CHECK_COST_MICRO_USD + 1,
      'in_moderation',
      0,
    ],
  ])('with %s, saves the spot %s and runs %i check', async (_name, spent, status, checks) => {
    setCount(world.db, 'breaker', undefined, spent);

    const result = await ask(byAddress());

    expect(result.statusCode).toBe(200);
    expect(spotOf(result).spot_status).toBe(status);
    expect(guardrailChecks()).toHaveLength(checks);
    expect(countOf(world.db, 'breaker')).toBeLessThanOrEqual(BREAKER_DAILY_MICRO_USD);
  });
});

describe('the name check has 28 seconds (SPOT-26, D-126, R-04)', () => {
  /** Starts a request, lets `ms` of the fake clock pass, and gives the answer. */
  async function askAndWait(ms: number, body: unknown = byAddress()) {
    const pending = ask(body);
    await vi.advanceTimersByTimeAsync(ms);
    return pending;
  }

  const SAFE = NEW_SPOT_DEADLINE_MS - MS_PER_SECOND;
  const LATE = NEW_SPOT_DEADLINE_MS + MS_PER_SECOND;

  // SPOT-26: 27 s is the normal outcome
  it('gives the normal outcome when the check passes at 27 s', async () => {
    guardrailAnswersAfter(SAFE, 'NONE');

    const result = await askAndWait(SAFE);

    expect(result.statusCode).toBe(200);
    expect(spotOf(result).spot_status).toBe('awaiting_admin');
    expect(soleSpot(world).spot_status).toBe('awaiting_admin');
    expect(commandsOf(world.db, 'put', SPOTS)).toHaveLength(1);
  });

  // SPOT-26: and the normal outcome of a rejection too
  it('refuses a name the check rejects at 27 s, and saves nothing', async () => {
    guardrailAnswersAfter(SAFE, 'GUARDRAIL_INTERVENED');

    const result = await askAndWait(SAFE);

    expect(result.statusCode).toBe(422);
    expect(bodyOfReply(result)).toEqual({ code: 'MODERATION_REJECTED' });
    expect(world.db.spots.size).toBe(0);
  });

  // SPOT-26: a check that is not done by 28 s leaves the spot in_moderation, as a success
  it('saves the spot in_moderation and answers a success when the check finishes at 29 s', async () => {
    guardrailAnswersAfter(LATE, 'NONE');

    const result = await askAndWait(LATE);

    expect(result.statusCode).toBe(200);
    expect(spotOf(result)).toMatchObject({
      spot_status: 'in_moderation',
      spot_name: NAME,
      is_creator: true,
    });
    expect(soleSpot(world).spot_status).toBe('in_moderation');
    expect(commandsOf(world.db, 'put', SPOTS)).toHaveLength(1);
  });

  // SPOT-26, D-126: the re-check job decides, not the late answer
  it.each([
    ['passes', 'NONE'],
    ['rejects', 'GUARDRAIL_INTERVENED'],
  ] as const)('leaves the spot in_moderation when the late check %s it', async (_name, action) => {
    guardrailAnswersAfter(LATE, action);

    const result = await askAndWait(LATE);
    await vi.advanceTimersByTimeAsync(MS_PER_SECOND * 60);

    expect(result.statusCode).toBe(200);
    expect(soleSpot(world).spot_status).toBe('in_moderation');
    expect(commandsOf(world.db, 'put', SPOTS)).toHaveLength(1);
    expect(commandsOf(world.db, 'update', SPOTS)).toHaveLength(0);
    expect(soleSpot(world)).not.toHaveProperty('reviewed_at');
  });

  // SPOT-26: each side of the 28 s
  it.each([
    ['1 ms before 28 s', NEW_SPOT_DEADLINE_MS - 1, 'awaiting_admin'],
    ['1 ms after 28 s', NEW_SPOT_DEADLINE_MS + 1, 'in_moderation'],
  ])('answers by the time of the check: %s gives %s', async (_name, ms, status) => {
    guardrailAnswersAfter(ms, 'NONE');

    const result = await askAndWait(ms);

    expect(result.statusCode).toBe(200);
    expect(spotOf(result).spot_status).toBe(status);
  });

  // SPOT-26: a check that throws is a spot that waits, never a 5xx
  it('saves the spot in_moderation and answers a success when the check throws', async () => {
    captureLogs();
    guardrailThrows();

    const result = await askAndWait(0);

    expect(result.statusCode).toBe(200);
    expect(spotOf(result).spot_status).toBe('in_moderation');
    expect(soleSpot(world).spot_status).toBe('in_moderation');
    expect(newSpotsOf(world.db)).toBe(1);
  });

  // SPOT-26, R-04, D-126: an answer that is not one of the check's is a check that failed (PROF-07 treats it so for the profile)
  it('saves the spot in_moderation, not a 5xx, when the check answers something it never answers', async () => {
    captureLogs();
    guardrailNonsense();

    const result = await askAndWait(0);

    expect(result.statusCode).toBe(200);
    expect(spotOf(result).spot_status).toBe('in_moderation');
  });

  // SPOT-26: "my location" has the same 28 seconds
  it('does the same for "my location" at 29 s', async () => {
    guardrailAnswersAfter(LATE, 'NONE');

    const result = await askAndWait(LATE, byPoint());

    expect(result.statusCode).toBe(200);
    expect(spotOf(result).spot_status).toBe('in_moderation');
  });

  // SPOT-26: whatever the check does, the spot is never visible before it passes (R-04)
  it('shows a spot that waited to nobody but its creator', async () => {
    guardrailAnswersAfter(LATE, 'NONE');
    const spot = spotOf(await askAndWait(LATE));

    expect((await reads(spot.spot_id, MEMBER_ID)).statusCode).toBe(200);
    expect((await reads(spot.spot_id, ADMIN_ID)).statusCode).toBe(404);
    expect((await reads(spot.spot_id, OTHER_MEMBER_ID, moved(LOOKED_UP, 10))).statusCode).toBe(404);
  });
});
