import {
  FOOD_WINDOW_HOURS,
  MS_PER_HOUR,
  NEED_COLORS,
  ORANGE_FROM_WINDOW_FRACTION,
  WATER_WINDOW_HOURS,
} from '../constants/spot';
import type { Spot } from '../schemas/spot.schema';

export type SpotNeedColor = (typeof NEED_COLORS)[number];

/** A stored row leaves an unset time out; an answer carries it as null. */
export type SpotSupplyTimes = Partial<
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

function colorOf({ lastAt, emptyAt, windowHours, hasData }: NeedState, now: Date): SpotNeedColor {
  // "Was empty" holds until the next counted log (D-19).
  if (emptyAt && (!lastAt || Date.parse(emptyAt) > Date.parse(lastAt))) return 'red';
  if (!lastAt) return hasData ? 'red' : 'grey';
  const windowFractionUsed = (now.getTime() - Date.parse(lastAt)) / (windowHours * MS_PER_HOUR);
  if (windowFractionUsed >= 1) return 'red';
  return windowFractionUsed >= ORANGE_FROM_WINDOW_FRACTION ? 'orange' : 'green';
}

const moreUrgent = (a: SpotNeedColor, b: SpotNeedColor): SpotNeedColor =>
  NEED_COLORS.indexOf(a) >= NEED_COLORS.indexOf(b) ? a : b;

/** The colours of a spot's food and water, and the one its marker takes (D-14, D-17). */
export function spotNeedColors(
  spot: SpotSupplyTimes,
  now: Date
): { food: SpotNeedColor; water: SpotNeedColor; worst: SpotNeedColor } {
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
