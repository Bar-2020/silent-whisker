import { ApplyGuardrailCommand, BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { TEXT_CHECK_COST_MICRO_USD } from '../../shared/constants/cost';
import { RECHECK_CLAIM_STALE_MS, RECHECK_SPOTS_PER_RUN } from '../../shared/constants/spot';
import type { SpotRow } from '../shared/schemas/spot-row.schema';
import { captureLogs, guardrailBy, textsChecked } from '../shared/test-support/create-spot-data';
import { commandsOf, snapshotOf } from '../shared/test-support/fake-database';
import {
  queueOf,
  SCHEDULE_EVENT,
  statusOf,
  storedRow,
  timesAsked,
  updatedSpotIds,
  waiting,
} from '../shared/test-support/recheck-spots-data';
import { customRow, stationRow } from '../shared/test-support/read-spots-fakes';
import {
  COUNTERS,
  countOf,
  guardrailAnswer,
  guardrailChecks,
  guardrailNonsense,
  putSpotRow,
  SPOTS,
  START,
  START_MS,
  startWorld,
  stopWorld,
  USERS,
  type World,
} from '../shared/test-support/write-spots-fakes';
import type { handler as handlerOfModule } from './handler';

// The hourly re-check job: it finishes the spots whose name check could not finish (docs/API.md "Create a spot", D-126)

// The text guardrail's answers are the helper's; this file only wires its client to them (see bedrock-fake.ts)
mockClient(BedrockRuntimeClient).on(ApplyGuardrailCommand).callsFake(guardrailAnswer);

let handler: typeof handlerOfModule;
let world: World;

beforeEach(async () => {
  vi.resetModules();
  ({ handler } = await import('./handler'));
  world = startWorld({ settings: 'recheck-spots' });
});

afterEach(stopWorld);

/** The job as the schedule starts it. It takes no event, so what is passed is not looked at. */
const run = (event: unknown = SCHEDULE_EVENT): Promise<unknown> =>
  Promise.resolve(Reflect.apply(handler, undefined, [event]));

const HOUR_MS = 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();

describe('a spot the check passes, rejects, or cannot run on (COST-10, D-126, R-04, R-05)', () => {
  // COST-10: a pass
  it('makes a spot whose name passes awaiting_admin and clears its claim', async () => {
    const spot = waiting('חתולי הגינה', 5);
    putSpotRow(world.db, spot);

    await run();

    const row = storedRow(world, spot);
    expect(row.spot_status).toBe('awaiting_admin');
    expect(row).not.toHaveProperty('moderation_claimed_at');
    // an admin has not looked at it: it is not reviewed
    expect(row).not.toHaveProperty('reviewed_at');
    expect(row.spot_name).toBe(spot.spot_name);
    expect(textsChecked()).toEqual([spot.spot_name]);
  });

  // COST-10: a rejection
  it('makes a spot whose name is rejected rejected, with reviewed_at, and clears its claim', async () => {
    const spot = waiting('שם גס', 5);
    putSpotRow(world.db, spot);
    guardrailBy({ [spot.spot_name]: 'reject' });

    await run();

    const row = storedRow(world, spot);
    expect(row.spot_status).toBe('rejected');
    expect(row.reviewed_at).toBe(START);
    expect(row).not.toHaveProperty('moderation_claimed_at');
    expect(row.created_by).toBe(spot.created_by);
  });

  // COST-10: one that cannot be checked stays as it was, and the run ends there
  it('leaves a spot the check cannot run on in_moderation with its claim cleared, and stops there', async () => {
    captureLogs();
    const [first, second, third, fourth] = queueOf(4);
    for (const spot of [first, second, third, fourth]) putSpotRow(world.db, spot);
    guardrailBy({ [second.spot_name]: 'throw' });

    await run();

    expect(statusOf(world, first)).toBe('awaiting_admin');
    expect(statusOf(world, second)).toBe('in_moderation');
    expect(storedRow(world, second)).not.toHaveProperty('moderation_claimed_at');
    // the younger ones are not claimed or checked
    for (const younger of [third, fourth]) {
      expect(storedRow(world, younger)).toEqual({ ...younger });
    }
    expect(textsChecked()).toEqual([first.spot_name, second.spot_name]);
    expect(updatedSpotIds(world.db.commands)).not.toContain(third.spot_id);
    expect(updatedSpotIds(world.db.commands)).not.toContain(fourth.spot_id);
  });

  // COST-10, R-04: a check that answers something it never answers cannot run either
  it('leaves a spot in_moderation when the check answers nonsense, and stops', async () => {
    captureLogs();
    const [first, second] = queueOf(2);
    putSpotRow(world.db, first);
    putSpotRow(world.db, second);
    guardrailNonsense();

    await run().catch(() => undefined);

    expect(statusOf(world, first)).toBe('in_moderation');
    expect(statusOf(world, second)).toBe('in_moderation');
    expect(storedRow(world, first)).not.toHaveProperty('moderation_claimed_at');
    expect(guardrailChecks()).toHaveLength(1);
  });

  // D-126: the spot is marked before the check spends anything
  it('marks a spot with the time of the claim before it spends on the check', async () => {
    const spot = waiting('חתולי הגינה', 5);
    putSpotRow(world.db, spot);
    let seen: Record<string, unknown> | undefined;
    guardrailBy({}, 'pass', () => {
      seen = { ...world.db.spots.get(spot.spot_id) };
    });

    await run();

    expect(seen).toMatchObject({ spot_status: 'in_moderation', moderation_claimed_at: START });
    const firstClaim = world.db.commands.findIndex(
      (command) => command.kind === 'update' && command.table === SPOTS
    );
    const firstSpend = world.db.commands.findIndex(
      (command) => command.kind === 'update' && command.table === COUNTERS
    );
    expect(firstClaim).toBeGreaterThanOrEqual(0);
    expect(firstClaim).toBeLessThan(firstSpend);
  });

  // COST-10: the creator renamed it while its check ran
  it.each([
    ['passes', 'pass'],
    ['rejects', 'reject'],
  ] as const)(
    'changes nothing for a spot renamed while its check %s the old name, and checks it again next run',
    async (_name, verdict) => {
      const [first, renamed] = queueOf(2);
      putSpotRow(world.db, first);
      putSpotRow(world.db, renamed);
      const RENAMED = 'שם חדש לגמרי';
      guardrailBy({ [renamed.spot_name]: verdict }, 'pass', (text) => {
        if (text === renamed.spot_name) {
          const row = world.db.spots.get(renamed.spot_id);
          if (row !== undefined) row.spot_name = RENAMED;
        }
      });

      await run();

      const row = storedRow(world, renamed);
      expect(row.spot_status).toBe('in_moderation');
      expect(row.spot_name).toBe(RENAMED);
      expect(row).not.toHaveProperty('reviewed_at');
      expect(statusOf(world, first)).toBe('awaiting_admin');

      // the next run, an hour later, checks the new name
      vi.setSystemTime(START_MS + HOUR_MS);
      guardrailBy({}, 'pass');
      await run();

      expect(statusOf(world, renamed)).toBe('awaiting_admin');
      expect(textsChecked()).toContain(RENAMED);
      expect(storedRow(world, renamed).spot_name).toBe(RENAMED);
    }
  );
});

describe('a claim: one that is younger is left, one as old as the limit is taken again (COST-10, D-126)', () => {
  const claimedAgo = (ms: number) => iso(START_MS - ms);

  it('skips a claim 1 ms younger than RECHECK_CLAIM_STALE_MS and takes one exactly that old, and one older', async () => {
    const young = waiting('צעיר', 40, {
      moderation_claimed_at: claimedAgo(RECHECK_CLAIM_STALE_MS - 1),
    });
    const exact = waiting('בדיוק', 30, {
      moderation_claimed_at: claimedAgo(RECHECK_CLAIM_STALE_MS),
    });
    const older = waiting('ישן', 20, {
      moderation_claimed_at: claimedAgo(RECHECK_CLAIM_STALE_MS + 1),
    });
    const fresh = waiting('טרי', 10, { moderation_claimed_at: claimedAgo(1000) });
    for (const spot of [young, exact, older, fresh]) putSpotRow(world.db, spot);
    const youngBefore = { ...storedRow(world, young) };
    const freshBefore = { ...storedRow(world, fresh) };

    await run();

    expect(storedRow(world, young)).toEqual(youngBefore);
    expect(storedRow(world, fresh)).toEqual(freshBefore);
    for (const taken of [exact, older]) {
      expect(statusOf(world, taken)).toBe('awaiting_admin');
      expect(storedRow(world, taken)).not.toHaveProperty('moderation_claimed_at');
    }
    expect(textsChecked()).toEqual([exact.spot_name, older.spot_name]);
  });

  // D-126: a claim is released when its work is done, so the next run does not wait for the clock
  it('has a stale claim of its own cleared when the spot is finished', async () => {
    const stale = waiting('ישן', 5, { moderation_claimed_at: claimedAgo(RECHECK_CLAIM_STALE_MS) });
    putSpotRow(world.db, stale);

    await run();

    expect(storedRow(world, stale)).not.toHaveProperty('moderation_claimed_at');
  });

  // COST-10: two runs at the same moment check each spot once
  it('checks each spot once when two runs start at the same moment', async () => {
    const spots = queueOf(6);
    for (const spot of spots) putSpotRow(world.db, spot);

    await Promise.all([run(), run()]);

    const asked = textsChecked();
    expect(asked.toSorted()).toEqual(spots.map((spot) => spot.spot_name).toSorted());
    for (const spot of spots) {
      expect(timesAsked(asked, spot.spot_name), spot.spot_name).toBe(1);
      expect(statusOf(world, spot)).toBe('awaiting_admin');
      expect(storedRow(world, spot)).not.toHaveProperty('moderation_claimed_at');
    }
    // one paid check each, counted once each
    expect(countOf(world.db, 'breaker')).toBe(spots.length * TEXT_CHECK_COST_MICRO_USD);
  });

  // COST-10: even a flood of runs
  it('checks each spot once when many runs start at the same moment', async () => {
    const spots = queueOf(5);
    for (const spot of spots) putSpotRow(world.db, spot);

    await Promise.all(Array.from({ length: 8 }, () => run()));

    expect(guardrailChecks()).toHaveLength(spots.length);
    expect(countOf(world.db, 'breaker')).toBe(spots.length * TEXT_CHECK_COST_MICRO_USD);
    for (const spot of spots) expect(statusOf(world, spot)).toBe('awaiting_admin');
  });
});

describe('how many a run takes (COST-10, D-126)', () => {
  // COST-10: RECHECK_SPOTS_PER_RUN plus one waiting
  it('takes the oldest RECHECK_SPOTS_PER_RUN and leaves the last for the next run', async () => {
    const spots = queueOf(RECHECK_SPOTS_PER_RUN + 1);
    for (const spot of spots) putSpotRow(world.db, spot);
    const last = spots[spots.length - 1];
    const lastBefore = { ...storedRow(world, last) };

    await run();

    expect(guardrailChecks()).toHaveLength(RECHECK_SPOTS_PER_RUN);
    expect(spots.filter((spot) => statusOf(world, spot) === 'awaiting_admin')).toHaveLength(
      RECHECK_SPOTS_PER_RUN
    );
    expect(storedRow(world, last)).toEqual(lastBefore);
    expect(textsChecked()).toEqual(
      spots.slice(0, RECHECK_SPOTS_PER_RUN).map((spot) => spot.spot_name)
    );

    vi.setSystemTime(START_MS + HOUR_MS);
    await run();

    expect(statusOf(world, last)).toBe('awaiting_admin');
    expect(guardrailChecks()).toHaveLength(RECHECK_SPOTS_PER_RUN + 1);
  });

  it('takes exactly RECHECK_SPOTS_PER_RUN when that many wait, and none are left behind', async () => {
    const spots = queueOf(RECHECK_SPOTS_PER_RUN);
    for (const spot of spots) putSpotRow(world.db, spot);

    await run();

    expect(spots.every((spot) => statusOf(world, spot) === 'awaiting_admin')).toBe(true);
    expect(guardrailChecks()).toHaveLength(RECHECK_SPOTS_PER_RUN);
  });
});

describe('what the job reads and touches (COST-10, D-126, INFRA-18)', () => {
  const OTHERS: [string, SpotRow][] = [
    ['awaiting_admin', customRow({ spot_status: 'awaiting_admin', spot_name: 'ממתין למנהל' })],
    ['approved', customRow({ spot_status: 'approved', spot_name: 'מאושר' })],
    [
      'rejected',
      customRow({
        spot_status: 'rejected',
        spot_name: 'נדחה',
        reviewed_at: '2026-12-09T08:00:00.000Z',
      }),
    ],
    ['removed', customRow({ spot_status: 'removed', spot_name: 'הוסר' })],
    ['a station that is approved', stationRow({ spot_name: 'תחנה' })],
  ];

  it('never reads or touches a spot in any other status', async () => {
    for (const [, spot] of OTHERS) putSpotRow(world.db, spot);
    const waitingSpot = waiting('ממתין לבדיקה', 5);
    putSpotRow(world.db, waitingSpot);
    const before = new Map(
      OTHERS.map(([, spot]) => [spot.spot_id, JSON.stringify(storedRow(world, spot))])
    );

    await run();

    for (const [name, spot] of OTHERS) {
      expect(JSON.stringify(storedRow(world, spot)), name).toBe(before.get(spot.spot_id));
    }
    expect(textsChecked()).toEqual([waitingSpot.spot_name]);
    expect(new Set(updatedSpotIds(world.db.commands))).toEqual(new Set([waitingSpot.spot_id]));
    // the only question put to the index is for in_moderation
    const queries = commandsOf(world.db, 'query', SPOTS);
    expect(queries.length).toBeGreaterThan(0);
    for (const query of queries) {
      const values = Object.values(query.input.ExpressionAttributeValues ?? {});
      expect(values).toContain('in_moderation');
      expect(
        values.filter((value) =>
          ['awaiting_admin', 'approved', 'rejected', 'removed'].includes(String(value))
        )
      ).toEqual([]);
    }
  });

  it('does nothing, and spends nothing, when no spot waits', async () => {
    for (const [, spot] of OTHERS) putSpotRow(world.db, spot);
    const before = snapshotOf(world.db.spots);

    await run();

    expect(snapshotOf(world.db.spots)).toBe(before);
    expect(guardrailChecks()).toHaveLength(0);
    expect(world.db.counters.size).toBe(0);
    expect(updatedSpotIds(world.db.commands)).toEqual([]);
  });

  // COST-10: no member, no users row, no event
  it('needs no member: it reads no users row, with no users table set', async () => {
    putSpotRow(world.db, waiting('חתולי הגינה', 5));

    await run();

    expect(world.db.commands.filter((command) => command.table === USERS)).toEqual([]);
    expect(process.env.USERS_TABLE).toBeUndefined();
  });

  // INFRA-18: the role may query the status index and update the table, never read it, put to it or touch the cache
  it('queries the status index, updates spots, and only spends on the counters', async () => {
    putSpotRow(world.db, waiting('חתולי הגינה', 5));

    await run();

    const used = new Set(world.db.commands.map((command) => `${command.kind} ${command.table}`));
    const allowed = new Set([
      `query ${SPOTS}`,
      `update ${SPOTS}`,
      `update ${COUNTERS}`,
      `put ${COUNTERS}`,
    ]);
    expect([...used].filter((use) => !allowed.has(use))).toEqual([]);
    expect(used.has(`update ${SPOTS}`)).toBe(true);
    for (const query of commandsOf(world.db, 'query', SPOTS)) {
      expect(query.index).toBe('spot_status');
    }
  });

  // COST-10: the event is not read, not even logged
  it.each([
    ['a scheduled event', { ...SCHEDULE_EVENT, marker: 'EVENT-MARKER-שלום' }],
    ['no event', undefined],
    ['null', null],
    ['text', 'EVENT-MARKER-שלום'],
    ['an event with a list of records', { Records: [{ body: 'EVENT-MARKER-שלום' }] }],
  ])('runs the same for %s, and logs nothing of it', async (_name, event) => {
    const logged = captureLogs();
    const spot = waiting('חתולי הגינה', 5);
    putSpotRow(world.db, spot);

    await run(event);

    expect(statusOf(world, spot)).toBe('awaiting_admin');
    expect(logged.join('\n')).not.toContain('EVENT-MARKER');
  });
});
