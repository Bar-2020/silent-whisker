import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { mockClient } from 'aws-sdk-client-mock';
import { vi } from 'vite-plus/test';
import { MS_PER_SECOND } from '../../../shared/constants/cost';
import type { ApiEvent } from '../api.types';
import {
  guardrailAnswer,
  guardrailAnswers,
  guardrailAnswersAfter,
  guardrailChecks,
  guardrailNonsense,
  guardrailPasses,
  guardrailRejects,
  guardrailThrows,
  resetGuardrail,
} from '../__tests__/bedrock-fake';
import type { SpotRow } from '../schemas/spot-row.schema';
import type { UserRow } from '../schemas/user-row.schema';
import { CACHE, COUNTERS, type FakeDatabase, installFakeDatabase } from './fake-database';
import { type FakeNominatim, installFakeNominatim } from './fake-nominatim';
import {
  ADMIN_ID,
  adminRow,
  claimsOf,
  type Item,
  MEMBER_ID,
  memberRow,
  OTHER_MEMBER_ID,
  SPOTS,
  USERS,
} from './read-spots-fakes';

/**
 * Everything a test of `POST /spots` and of the re-check job stands on (docs/API.md "Create a spot", docs/TESTING.md):
 * the four tables with real conditional writes, Nominatim behind `fetch`, the text guardrail and the alert topic, the
 * settings the two functions are given, and a clock that stands at one UTC moment. The made-up data is Hebrew, Arabic,
 * Russian, emoji and direction marks, as TESTING.md asks.
 */

export { adminRow, ADMIN_ID, claimsOf, MEMBER_ID, memberRow, OTHER_MEMBER_ID };
export { COUNTERS, SPOTS, USERS };

export {
  guardrailAnswer,
  guardrailAnswers,
  guardrailAnswersAfter,
  guardrailChecks,
  guardrailNonsense,
  guardrailPasses,
  guardrailRejects,
  guardrailThrows,
};
const snsMock = mockClient(SNSClient);

/** The moment every test starts at: noon UTC, so the day has half of itself left either way. */
export const START = '2026-12-10T12:00:00.000Z';
export const START_MS = Date.parse(START);
/** The UTC day of `START`, as the counters keys write it. */
export const DAY = '2026-12-10';
const MIDNIGHT_AFTER_START = '2026-12-11T00:00:00.000Z';
/** What `Retry-After` says at `START`: the seconds to 00:00 UTC. */
export const SECONDS_TO_MIDNIGHT = (Date.parse(MIDNIGHT_AFTER_START) - START_MS) / MS_PER_SECOND;

export interface World {
  db: FakeDatabase;
  nominatim: FakeNominatim;
  /** The alert topic the function was given, for this test only. */
  topic: string;
}

let worlds = 0;

export interface WorldOptions {
  /** The timers to fake, `Date` always; add `setTimeout` for the rows that wait. */
  timers?: ('Date' | 'setTimeout' | 'clearTimeout')[];
  /** The settings of the function under test: the new-spot route has a `users` table, the re-check job none. */
  settings: 'create-spot' | 'recheck-spots';
}

export const alertsSent = () => snsMock.commandCalls(PublishCommand);

/** Gives the function its settings (INFRA-17, INFRA-18), fresh fakes and a clock; call it in `beforeEach`. */
export function startWorld(options: WorldOptions): World {
  worlds += 1;
  resetGuardrail();
  snsMock.reset();
  snsMock.on(PublishCommand).resolves({});
  const db = installFakeDatabase();
  const nominatim = installFakeNominatim();
  const topic = `arn:aws:sns:eu-north-1:123456789012:alerts-${String(worlds)}`;
  process.env.SPOTS_TABLE = SPOTS;
  process.env.COUNTERS_TABLE = COUNTERS;
  process.env.ALERT_TOPIC_ARN = topic;
  process.env.GUARDRAIL_ID = 'gr-id';
  process.env.GUARDRAIL_VERSION = '1';
  if (options.settings === 'create-spot') {
    process.env.USERS_TABLE = USERS;
    process.env.GEOCODE_CACHE_TABLE = CACHE;
  } else {
    delete process.env.USERS_TABLE;
    delete process.env.GEOCODE_CACHE_TABLE;
  }
  vi.useFakeTimers({ toFake: ['Date', ...(options.timers ?? [])] });
  vi.setSystemTime(new Date(START));
  return { db, nominatim, topic };
}

/** Puts the real clock and `fetch` back; call it in `afterEach`. */
export function stopWorld(): void {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}

/** The next second: the geocoder gives the whole app one request a second (D-87), so a test that looks up twice moves on. */
export const nextGeocoderSecond = (): void => {
  vi.setSystemTime(Date.now() + MS_PER_SECOND);
};

// ---- members and their counters

export const putMember = (db: FakeDatabase, row: UserRow): void => {
  db.users.set(row.user_id, { ...row });
};

/** The members of most tests: an active member, another one and an admin, all with the terms accepted. */
export function putMembers(db: FakeDatabase): void {
  putMember(db, memberRow());
  putMember(db, memberRow({ user_id: OTHER_MEMBER_ID }));
  putMember(db, adminRow());
}

export const putSpotRow = (db: FakeDatabase, row: SpotRow): void => {
  db.spots.set(row.spot_id, { ...row });
};

/** The key of a counter: `<limit>#<user_id>#<UTC day>`, or `<name>#<UTC day>` for a global one (docs/DATA.md). */
export const counterKey = (name: string, userId?: string, day = DAY): string =>
  userId === undefined ? `${name}#${day}` : `${name}#${userId}#${day}`;

export const countOf = (db: FakeDatabase, name: string, userId?: string, day = DAY): number => {
  const count = db.counters.get(counterKey(name, userId, day))?.count;
  return typeof count === 'number' ? count : 0;
};

export const setCount = (
  db: FakeDatabase,
  name: string,
  userId: string | undefined,
  count: number,
  day = DAY
): void => {
  const key = counterKey(name, userId, day);
  db.counters.set(key, { key, count });
};

/** The counters of the member's limits (docs/DATA.md): the write unit and the new-spot allowance. */
export const writesOf = (db: FakeDatabase, userId: string = MEMBER_ID): number =>
  countOf(db, 'write_budget', userId);
export const newSpotsOf = (db: FakeDatabase, userId: string = MEMBER_ID): number =>
  countOf(db, 'new_spots', userId);

/** Every counter row whose key starts with `prefix`: for a check that no allowance of a member was touched. */
export const countersOf = (db: FakeDatabase, prefix: string): Item[] =>
  [...db.counters.values()].filter((row) => String(row.key).startsWith(prefix));

// ---- the request

export interface CreateEventOptions {
  claims?: Record<string, string> | null;
}

/** A `POST /spots` as API Gateway hands it over; `body` is sent as it is when it is text, as JSON otherwise, and not at all when `undefined`. */
export function createEvent(
  body: unknown,
  { claims = claimsOf() }: CreateEventOptions = {}
): ApiEvent {
  return {
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    requestContext: { authorizer: claims === null ? undefined : { jwt: { claims } } },
  };
}

export const bodyOfReply = (result: { body: string }): unknown => JSON.parse(result.body);

/** A day's worth of names, places and points that look like the app's members', not like a test. */
export const NAMES = {
  hebrew: 'חתולי הגינה ליד בית הספר',
  arabic: 'قطط الحديقة قرب المدرسة',
  russian: 'Кошки у школы',
  emoji: '🐱 האכלה 🐈',
  marks: '‏חתולים‎ ‏בגינה',
} as const;
