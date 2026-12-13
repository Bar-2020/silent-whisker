import { STATUS_TOO_MANY_REQUESTS } from '../../shared/constants/http';
import {
  ADMIN_WRITES_PER_DAY,
  NEW_SPOTS_PER_DAY,
  WRITES_PER_DAY,
} from '../../shared/constants/limits';
import { PROFILE_SAVES_PER_DAY } from '../../shared/constants/profile';
import { Refusal, rateLimited } from './api';
import { giveBackDailyAllowance, secondsUntilNextUtcDay, takeDailyAllowance } from './metered-call';
import type { CounterTable } from './metered-call.types';
import type { UserRow } from './schemas/user-row.schema';

/** A per-member daily limit: its counter's name (DATA.md), how many a day, and the answer past it. */
export interface MemberLimit {
  readonly name: string;
  readonly max: number;
  readonly code: string;
}

/** The day's writes over every route (R-21); an admin's budget is bigger so the limits of their own actions can be reached (D-131). */
export const writeBudgetOf = (user: Pick<UserRow, 'is_admin'>): MemberLimit => ({
  name: 'write_budget',
  max: user.is_admin ? ADMIN_WRITES_PER_DAY : WRITES_PER_DAY,
  code: 'RATE_LIMITED',
});

export const NEW_SPOT: MemberLimit = {
  name: 'new_spots',
  max: NEW_SPOTS_PER_DAY,
  code: 'DAILY_LIMIT',
};

export const PROFILE_SAVE: MemberLimit = {
  name: 'profile_save',
  max: PROFILE_SAVES_PER_DAY,
  code: 'PROFILE_SAVE_DAILY_LIMIT',
};

/** Who is asking and when: one reading of the clock, so a request is about one UTC day. */
export interface MemberDay {
  readonly guard: CounterTable;
  readonly userId: string;
  readonly now: Date;
}

/** True for the 429 a daily limit answers with. */
export const isDailyLimitRefusal = (error: unknown): boolean =>
  error instanceof Refusal && error.result.statusCode === STATUS_TOO_MANY_REQUESTS;

/**
 * Takes one unit of the member's limit, or refuses with 429 and the time to midnight UTC (R-21);
 * then runs the action. The unit goes back when `refund(error)` says the action never really
 * ran (D-62); any other failure keeps it spent.
 */
export async function withMemberLimit<T>(
  { guard, userId, now }: MemberDay,
  limit: MemberLimit,
  action: () => Promise<T>,
  refund: (error: unknown) => boolean
): Promise<T> {
  const counter = `${limit.name}#${userId}`;
  if (!(await takeDailyAllowance(guard, counter, 1, limit.max, now))) {
    throw new Refusal(rateLimited(limit.code, secondsUntilNextUtcDay(now)));
  }
  try {
    return await action();
  } catch (error) {
    if (refund(error)) await giveBackDailyAllowance(guard, counter, 1, now);
    throw error;
  }
}
