import { ApplyGuardrailCommand, BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  BREAKER_DAILY_MICRO_USD,
  MS_PER_SECOND,
  TEXT_CHECK_COST_MICRO_USD,
} from '../../shared/constants/cost';
import { NEW_SPOT_DEADLINE_MS } from '../../shared/constants/spot';
import { spotSchema } from '../../shared/schemas/spot.schema';
import {
  byAddress,
  captureLogs,
  guardrailBy,
  LOOKED_UP,
  spotOf,
  textsChecked,
} from '../shared/test-support/create-spot-data';
import { commandsOf, type Fault, snapshotOf } from '../shared/test-support/fake-database';
import { readEvent } from '../shared/test-support/read-spots-fakes';
import {
  queueOf,
  SCHEDULE_EVENT,
  statusOf,
  storedRow,
  timesAsked,
  updatedSpotIds,
} from '../shared/test-support/recheck-spots-data';
import {
  ADMIN_ID,
  alertsSent,
  claimsOf,
  countOf,
  counterKey,
  createEvent,
  guardrailAnswer,
  guardrailAnswersAfter,
  guardrailChecks,
  guardrailPasses,
  guardrailThrows,
  MEMBER_ID,
  OTHER_MEMBER_ID,
  putMembers,
  putSpotRow,
  setCount,
  SPOTS,
  START,
  START_MS,
  startWorld,
  stopWorld,
  type World,
} from '../shared/test-support/write-spots-fakes';
import type { handler as createSpotOfModule } from '../create-spot/handler';
import type { handler as getSpotOfModule } from '../get-spot/handler';
import type { handler as handlerOfModule } from './handler';

// The hourly re-check job and the cost breaker: oldest first, through meteredCall, once, and not while tripped (D-53, D-126)

// The text guardrail's answers are the helper's; this file only wires its client to them (see bedrock-fake.ts)
mockClient(BedrockRuntimeClient).on(ApplyGuardrailCommand).callsFake(guardrailAnswer);

let handler: typeof handlerOfModule;
let createSpot: typeof createSpotOfModule;
let getSpot: typeof getSpotOfModule;
let world: World;

beforeEach(async () => {
  vi.resetModules();
  ({ handler } = await import('./handler'));
  ({ handler: createSpot } = await import('../create-spot/handler'));
  ({ handler: getSpot } = await import('../get-spot/handler'));
  // the settings of POST /spots hold everything the job needs; the job reads no users table of them
  world = startWorld({ settings: 'create-spot', timers: ['setTimeout', 'clearTimeout'] });
  putMembers(world.db);
  world.nominatim.findsAddress(LOOKED_UP);
});

afterEach(stopWorld);

const run = (): Promise<unknown> =>
  Promise.resolve(Reflect.apply(handler, undefined, [SCHEDULE_EVENT]));

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * MS_PER_SECOND;
const NEXT_DAY = '2026-12-11';
const NEXT_DAY_START_MS = Date.parse(`${NEXT_DAY}T00:05:00.000Z`);

const trip = (day?: string) => {
  setCount(world.db, 'breaker', undefined, BREAKER_DAILY_MICRO_USD, day);
};

describe('the next hour, or the next UTC day (COST-04, D-53, D-126, R-05)', () => {
  // COST-04: oldest first, each through meteredCall
  it('takes the spots oldest first whatever order they were saved in, and counts each check once', async () => {
    const spots = queueOf(6);
    for (const spot of [...spots].reverse()) putSpotRow(world.db, spot);

    await run();

    expect(textsChecked()).toEqual(spots.map((spot) => spot.spot_name));
    expect(countOf(world.db, 'breaker')).toBe(spots.length * TEXT_CHECK_COST_MICRO_USD);
    for (const spot of spots) expect(statusOf(world, spot)).toBe('awaiting_admin');
  });

  // COST-04: approved or rejected, once each
  it('approves or rejects each spot once, as its name decides', async () => {
    const spots = queueOf(4);
    for (const spot of spots) putSpotRow(world.db, spot);
    guardrailBy({ [spots[1].spot_name]: 'reject', [spots[3].spot_name]: 'reject' });

    await run();

    expect(spots.map((spot) => statusOf(world, spot))).toEqual([
      'awaiting_admin',
      'rejected',
      'awaiting_admin',
      'rejected',
    ]);
    for (const spot of spots) expect(timesAsked(textsChecked(), spot.spot_name)).toBe(1);
    expect(storedRow(world, spots[1]).reviewed_at).toBe(START);
    expect(storedRow(world, spots[0])).not.toHaveProperty('reviewed_at');
  });

  // COST-04: run it twice
  it('does nothing more when it runs twice: no check, no spend, no write', async () => {
    const spots = queueOf(3);
    for (const spot of spots) putSpotRow(world.db, spot);
    await run();
    const spotsAfterFirst = snapshotOf(world.db.spots);
    const countersAfterFirst = snapshotOf(world.db.counters);
    const writesAfterFirst = world.db.commands.filter((command) => command.kind !== 'query').length;
    const checksAfterFirst = guardrailChecks().length;
    vi.setSystemTime(START_MS + HOUR_MS);

    await run();

    expect(snapshotOf(world.db.spots)).toBe(spotsAfterFirst);
    expect(snapshotOf(world.db.counters)).toBe(countersAfterFirst);
    expect(world.db.commands.filter((command) => command.kind !== 'query')).toHaveLength(
      writesAfterFirst
    );
    expect(guardrailChecks()).toHaveLength(checksAfterFirst);
  });

  // COST-04: the next UTC day counts in its own breaker row
  it("counts the checks of a new UTC day in that day's breaker row", async () => {
    const spots = queueOf(3);
    for (const spot of spots) putSpotRow(world.db, spot);
    vi.setSystemTime(NEXT_DAY_START_MS);

    await run();

    expect(countOf(world.db, 'breaker', undefined, NEXT_DAY)).toBe(
      spots.length * TEXT_CHECK_COST_MICRO_USD
    );
    expect(world.db.counters.has(counterKey('breaker'))).toBe(false);
  });
});

describe('a run that crashes midway (COST-04, COST-09, D-126)', () => {
  /** The write that finishes a spot is the second update of its row: the first is the claim. */
  function crashOnFinishing(spotId: string): Fault {
    let updates = 0;
    return {
      when: (command) =>
        command.kind === 'update' &&
        command.table === SPOTS &&
        command.input.Key?.spot_id === spotId &&
        (updates += 1) === 2,
      error: new Error('the function was stopped'),
      once: true,
    };
  }

  // COST-04, D-126: a crash costs at most one repeated check
  it('costs at most one repeated check: the next run, an hour later, finishes every spot', async () => {
    captureLogs();
    const spots = queueOf(5);
    for (const spot of spots) putSpotRow(world.db, spot);
    world.db.faults.push(crashOnFinishing(spots[1].spot_id));

    await run().catch(() => undefined);

    expect(statusOf(world, spots[0])).toBe('awaiting_admin');
    expect(statusOf(world, spots[1])).toBe('in_moderation');
    vi.setSystemTime(START_MS + HOUR_MS);
    await run();

    for (const spot of spots) expect(statusOf(world, spot), spot.spot_name).toBe('awaiting_admin');
    const asked = textsChecked();
    for (const spot of spots.filter((_, index) => index !== 1)) {
      expect(timesAsked(asked, spot.spot_name), spot.spot_name).toBe(1);
    }
    expect(timesAsked(asked, spots[1].spot_name)).toBeLessThanOrEqual(2);
    expect(asked.length).toBeLessThanOrEqual(spots.length + 1);
    expect(countOf(world.db, 'breaker')).toBe(asked.length * TEXT_CHECK_COST_MICRO_USD);
  });

  // COST-04, D-126: the spot is marked before anything is spent, so a mark that cannot be written spends nothing
  it('spends nothing on a spot whose mark could not be written', async () => {
    captureLogs();
    const spots = queueOf(2);
    for (const spot of spots) putSpotRow(world.db, spot);
    world.db.faults.push({
      when: (command) =>
        command.kind === 'update' &&
        command.table === SPOTS &&
        command.input.Key?.spot_id === spots[0].spot_id,
      error: new Error('the table is not answering'),
      once: true,
    });

    await run().catch(() => undefined);

    expect(guardrailChecks().length).toBeLessThanOrEqual(1);
    expect(textsChecked()).not.toContain(spots[0].spot_name);
    expect(statusOf(world, spots[0])).toBe('in_moderation');
    vi.setSystemTime(START_MS + HOUR_MS);

    await run();

    for (const spot of spots) expect(statusOf(world, spot)).toBe('awaiting_admin');
    expect(timesAsked(textsChecked(), spots[0].spot_name)).toBe(1);
  });
});

describe('the breaker trips during the run (COST-04, R-05, D-52, D-53)', () => {
  // COST-04: stops when tripped, the rest waits
  it('stops at the first check the breaker refuses, and leaves that spot and the younger ones as they were', async () => {
    const [first, second, third, fourth, fifth] = queueOf(5);
    for (const spot of [first, second, third, fourth, fifth]) putSpotRow(world.db, spot);
    setCount(
      world.db,
      'breaker',
      undefined,
      BREAKER_DAILY_MICRO_USD - 2 * TEXT_CHECK_COST_MICRO_USD
    );
    const waitingBefore = [third, fourth, fifth].map((spot) => ({ ...storedRow(world, spot) }));

    await run();

    expect(statusOf(world, first)).toBe('awaiting_admin');
    expect(statusOf(world, second)).toBe('awaiting_admin');
    // the third was refused by the breaker: it stays as it was, with no claim left, and the run ends
    expect([third, fourth, fifth].map((spot) => ({ ...storedRow(world, spot) }))).toEqual(
      waitingBefore
    );
    expect(textsChecked()).toEqual([first.spot_name, second.spot_name]);
    expect(updatedSpotIds(world.db.commands)).not.toContain(fourth.spot_id);
    expect(updatedSpotIds(world.db.commands)).not.toContain(fifth.spot_id);
    // never spent over the day's limit
    expect(countOf(world.db, 'breaker')).toBe(BREAKER_DAILY_MICRO_USD);
    expect(alertsSent()).toHaveLength(1);
  });

  // COST-04: the rest is taken by the next day's run
  it('has the rest taken, oldest first, by the run of the next UTC day', async () => {
    const spots = queueOf(5);
    for (const spot of spots) putSpotRow(world.db, spot);
    setCount(
      world.db,
      'breaker',
      undefined,
      BREAKER_DAILY_MICRO_USD - 2 * TEXT_CHECK_COST_MICRO_USD
    );
    await run();
    expect(guardrailChecks()).toHaveLength(2);

    vi.setSystemTime(NEXT_DAY_START_MS);
    await run();

    for (const spot of spots) expect(statusOf(world, spot), spot.spot_name).toBe('awaiting_admin');
    expect(textsChecked()).toEqual(spots.map((spot) => spot.spot_name));
    expect(countOf(world.db, 'breaker', undefined, NEXT_DAY)).toBe(3 * TEXT_CHECK_COST_MICRO_USD);
  });
});

describe('spots waiting for a tripped breaker (COST-09, D-53, D-126, R-05)', () => {
  // COST-09: nothing is checked while the breaker is tripped
  it('checks nothing while the breaker is tripped, hour after hour, and leaves every spot as it was', async () => {
    const spots = queueOf(3);
    for (const spot of spots) putSpotRow(world.db, spot);
    trip();
    const before = snapshotOf(world.db.spots);

    await run();
    vi.setSystemTime(START_MS + HOUR_MS);
    await run();
    vi.setSystemTime(START_MS + 2 * HOUR_MS);
    await run();

    expect(guardrailChecks()).toHaveLength(0);
    expect(snapshotOf(world.db.spots)).toBe(before);
    expect(countOf(world.db, 'breaker')).toBe(BREAKER_DAILY_MICRO_USD);
    // the owner is told once on the day it trips, not every hour
    expect(alertsSent().length).toBeLessThanOrEqual(1);
  });

  // COST-09: after the reset it takes the oldest first, once each, and never spends twice
  it('takes them oldest first after the reset, checks each once, and spends once for each', async () => {
    const spots = queueOf(4);
    for (const spot of spots) putSpotRow(world.db, spot);
    trip();
    await run();
    vi.setSystemTime(NEXT_DAY_START_MS);
    guardrailBy({ [spots[2].spot_name]: 'reject' });

    await run();
    await run();

    expect(textsChecked()).toEqual(spots.map((spot) => spot.spot_name));
    expect(spots.map((spot) => statusOf(world, spot))).toEqual([
      'awaiting_admin',
      'awaiting_admin',
      'rejected',
      'awaiting_admin',
    ]);
    expect(countOf(world.db, 'breaker', undefined, NEXT_DAY)).toBe(
      spots.length * TEXT_CHECK_COST_MICRO_USD
    );
  });

  // COST-09: stops if the breaker trips again
  it('stops again if the breaker trips again, and leaves the rest for the next run', async () => {
    const spots = queueOf(4);
    for (const spot of spots) putSpotRow(world.db, spot);
    vi.setSystemTime(NEXT_DAY_START_MS);
    setCount(
      world.db,
      'breaker',
      undefined,
      BREAKER_DAILY_MICRO_USD - TEXT_CHECK_COST_MICRO_USD,
      NEXT_DAY
    );

    await run();

    expect(spots.map((spot) => statusOf(world, spot))).toEqual([
      'awaiting_admin',
      'in_moderation',
      'in_moderation',
      'in_moderation',
    ]);
    expect(guardrailChecks()).toHaveLength(1);
  });
});

describe('the spots that POST /spots leaves for the job (COST-09, SPOT-26, SPOT-16, D-126, R-27)', () => {
  const LATE = NEW_SPOT_DEADLINE_MS + MS_PER_SECOND;
  const TIMED_OUT = 'חתולי הגינה האיטית';
  const THREW = 'חתולי הגינה השבורה';
  const WAITED = 'חתולי הגינה בזמן החסימה';

  const create = (name: string) =>
    createSpot(createEvent(byAddress({ name }), { claims: claimsOf(MEMBER_ID) }));

  const reads = (id: string, who: string) => getSpot(readEvent({ claims: claimsOf(who), id }));

  it('finishes a spot whose check timed out, one that threw and one that waited for the breaker, oldest first', async () => {
    captureLogs();
    guardrailAnswersAfter(LATE, 'NONE');
    const pending = create(TIMED_OUT);
    await vi.advanceTimersByTimeAsync(LATE);
    const timedOut = spotOf(await pending);
    vi.setSystemTime(Date.now() + 2 * MINUTE_MS);
    guardrailThrows();
    const threw = spotOf(await create(THREW));
    vi.setSystemTime(Date.now() + 2 * MINUTE_MS);
    trip();
    const waited = spotOf(await create(WAITED));
    const ids = [timedOut, threw, waited].map((spot) => spot.spot_id);
    expect([timedOut, threw, waited].map((spot) => spot.spot_status)).toEqual([
      'in_moderation',
      'in_moderation',
      'in_moderation',
    ]);
    // the check works again, the breaker has reset with the new UTC day, and the check rejects one name
    guardrailPasses();
    guardrailBy({ [THREW]: 'reject' });
    vi.setSystemTime(NEXT_DAY_START_MS);
    const checksBefore = guardrailChecks().length;

    await run();

    const asked = textsChecked().slice(checksBefore);
    expect(asked).toEqual([TIMED_OUT, THREW, WAITED]);
    expect(ids.map((id) => world.db.spots.get(id)?.spot_status)).toEqual([
      'awaiting_admin',
      'rejected',
      'awaiting_admin',
    ]);
    expect(countOf(world.db, 'breaker', undefined, NEXT_DAY)).toBe(3 * TEXT_CHECK_COST_MICRO_USD);
    // R-27, D-118: the admin sees what passed, never what was rejected; the creator sees all three
    for (const id of [ids[0], ids[2]]) expect((await reads(id, ADMIN_ID)).statusCode).toBe(200);
    expect((await reads(ids[1], ADMIN_ID)).statusCode).toBe(404);
    for (const id of ids) {
      const seen = await reads(id, MEMBER_ID);
      expect(seen.statusCode).toBe(200);
      expect(spotSchema.parse(JSON.parse(seen.body)).is_creator).toBe(true);
    }
    expect((await reads(ids[0], OTHER_MEMBER_ID)).statusCode).toBe(404);
    expect(commandsOf(world.db, 'put', SPOTS)).toHaveLength(3);
  });
});
