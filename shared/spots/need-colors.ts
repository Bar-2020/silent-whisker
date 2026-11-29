import {
  FOOD_WINDOW_HOURS,
  MS_PER_HOUR,
  NEED_COLORS,
  ORANGE_FROM_SHARE,
  WATER_WINDOW_HOURS,
} from '../constants/spot';
import type { Spot } from '../schemas/spot.schema';

export type NeedColor = (typeof NEED_COLORS)[number];

/** A stored row leaves an unset time out; an answer carries it as null. */
export type SpotTimers = Partial<
  Pick<
    Spot,
    'last_fed_at' | 'last_fed_amount' | 'last_watered_at' | 'food_empty_at' | 'water_empty_at'
  >
>;

interface NeedState {
  readonly lastAt: string | null | undefined;
  readonly emptyAt: string | null | undefined;
  readonly windowHours: number;
  /** Whether the spot has a counted log of either kind (D-14). */
  readonly hasData: boolean;
}

function colorOf({ lastAt, emptyAt, windowHours, hasData }: NeedState, now: Date): NeedColor {
  // "Was empty" holds until the next counted log (D-19).
  if (emptyAt && (!lastAt || Date.parse(emptyAt) > Date.parse(lastAt))) return 'red';
  if (!lastAt) return hasData ? 'red' : 'grey';
  const share = (now.getTime() - Date.parse(lastAt)) / (windowHours * MS_PER_HOUR);
  if (share >= 1) return 'red';
  return share >= ORANGE_FROM_SHARE ? 'orange' : 'green';
}

const moreUrgent = (a: NeedColor, b: NeedColor): NeedColor =>
  NEED_COLORS.indexOf(a) >= NEED_COLORS.indexOf(b) ? a : b;

/** The colours of a spot's food and water, and the one its marker takes (D-14, D-17). */
export function needColors(
  spot: SpotTimers,
  now: Date
): { food: NeedColor; water: NeedColor; worst: NeedColor } {
  const hasData = Boolean(spot.last_fed_at ?? spot.last_watered_at);
  const food = colorOf(
    {
      lastAt: spot.last_fed_at,
      emptyAt: spot.food_empty_at,
      windowHours: FOOD_WINDOW_HOURS[spot.last_fed_amount ?? 'full'],
      hasData,
    },
    now
  );
  const water = colorOf(
    {
      lastAt: spot.last_watered_at,
      emptyAt: spot.water_empty_at,
      windowHours: WATER_WINDOW_HOURS,
      hasData,
    },
    now
  );
  return { food, water, worst: moreUrgent(food, water) };
}
