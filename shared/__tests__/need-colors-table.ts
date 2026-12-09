import { MS_PER_SECOND } from '../constants/cost';
import {
  FOOD_WINDOW_HOURS,
  MS_PER_HOUR,
  ORANGE_FROM_WINDOW_FRACTION,
  WATER_WINDOW_HOURS,
  type NEED_COLORS,
} from '../constants/spot';
import type { Spot } from '../schemas/spot.schema';

/**
 * The golden table of the need colours (SPOT-06, D-14, D-17). Plain data, so the app can run the same table as the
 * server (MAP-02, D-47).
 */
export type SpotTimers = Pick<
  Spot,
  'last_fed_at' | 'last_fed_amount' | 'last_watered_at' | 'food_empty_at' | 'water_empty_at'
>;
export type NeedColor = (typeof NEED_COLORS)[number];

export interface NeedColorCase {
  name: string;
  spot: SpotTimers;
  food: NeedColor;
  water: NeedColor;
  worst: NeedColor;
}

/** Just after 00:00 UTC, so every age below reaches back over the day boundary (R-06). */
export const NOW = '2026-11-29T00:30:00.000Z';

export function msAgo(ms: number): string {
  return new Date(Date.parse(NOW) - ms).toISOString();
}

export const NO_DATA: SpotTimers = {
  last_fed_at: null,
  last_fed_amount: null,
  last_watered_at: null,
  food_empty_at: null,
  water_empty_at: null,
};

const hoursAgo = (hours: number) => msAgo(hours * MS_PER_HOUR);
const RECENT = msAgo(MS_PER_SECOND);
const EARLIER = hoursAgo(1);
const LONG_AGO = hoursAgo(FOOD_WINDOW_HOURS.full + WATER_WINDOW_HOURS);

/** Both just done: green and green. */
const SUPPLIED: SpotTimers = {
  ...NO_DATA,
  last_fed_at: RECENT,
  last_fed_amount: 'full',
  last_watered_at: RECENT,
};

/** The four ages of SPOT-06 around the two changes of colour of one window. */
function edges(windowHours: number): [string, string, NeedColor][] {
  const red = windowHours * MS_PER_HOUR;
  const orange = red * ORANGE_FROM_WINDOW_FRACTION;
  return [
    ['a second before orange', msAgo(orange - MS_PER_SECOND), 'green'],
    ['where orange starts', msAgo(orange), 'orange'],
    ['a second before red', msAgo(red - MS_PER_SECOND), 'orange'],
    ['where the window ends', msAgo(red), 'red'],
  ];
}

const foodEdges = (['full', 'partial'] as const).flatMap((amount) =>
  edges(FOOD_WINDOW_HOURS[amount]).map(([when, at, colour]): NeedColorCase => ({
    name: `${amount} bowl, ${when}`,
    spot: { ...SUPPLIED, last_fed_at: at, last_fed_amount: amount },
    food: colour,
    water: 'green',
    worst: colour,
  }))
);

const waterEdges = edges(WATER_WINDOW_HOURS).map(([when, at, colour]): NeedColorCase => ({
  name: `water, ${when}`,
  spot: { ...SUPPLIED, last_watered_at: at },
  food: 'green',
  water: colour,
  worst: colour,
}));

const FOOD_ORANGE_AT = hoursAgo(FOOD_WINDOW_HOURS.full * ORANGE_FROM_WINDOW_FRACTION);
const FOOD_RED_AT = hoursAgo(FOOD_WINDOW_HOURS.full + 1);
const WATER_ORANGE_AT = hoursAgo(WATER_WINDOW_HOURS * ORANGE_FROM_WINDOW_FRACTION);
const WATER_RED_AT = hoursAgo(WATER_WINDOW_HOURS + 1);

export const NEED_COLOR_CASES: NeedColorCase[] = [
  ...foodEdges,
  ...waterEdges,
  {
    name: 'no data at all',
    spot: NO_DATA,
    food: 'grey',
    water: 'grey',
    worst: 'grey',
  },
  {
    name: 'fed, never watered',
    spot: { ...SUPPLIED, last_watered_at: null },
    food: 'green',
    water: 'red',
    worst: 'red',
  },
  {
    name: 'watered, never fed',
    spot: { ...SUPPLIED, last_fed_at: null, last_fed_amount: null },
    food: 'red',
    water: 'green',
    worst: 'red',
  },
  {
    name: 'an old feeding, never watered',
    spot: { ...SUPPLIED, last_fed_at: LONG_AGO, last_watered_at: null },
    food: 'red',
    water: 'red',
    worst: 'red',
  },
  {
    name: 'food orange, water red: the worse one',
    spot: { ...SUPPLIED, last_fed_at: FOOD_ORANGE_AT, last_watered_at: WATER_RED_AT },
    food: 'orange',
    water: 'red',
    worst: 'red',
  },
  {
    name: 'food red, water orange: the worse one',
    spot: { ...SUPPLIED, last_fed_at: FOOD_RED_AT, last_watered_at: WATER_ORANGE_AT },
    food: 'red',
    water: 'orange',
    worst: 'red',
  },
  {
    name: 'food was empty after the feeding',
    spot: { ...SUPPLIED, last_fed_at: EARLIER, food_empty_at: RECENT },
    food: 'red',
    water: 'green',
    worst: 'red',
  },
  {
    name: 'water was empty after the watering',
    spot: { ...SUPPLIED, last_watered_at: EARLIER, water_empty_at: RECENT },
    food: 'green',
    water: 'red',
    worst: 'red',
  },
  {
    name: 'food was empty before the last feeding',
    spot: { ...SUPPLIED, food_empty_at: EARLIER },
    food: 'green',
    water: 'green',
    worst: 'green',
  },
  {
    name: 'water was empty before the last watering',
    spot: { ...SUPPLIED, water_empty_at: EARLIER },
    food: 'green',
    water: 'green',
    worst: 'green',
  },
  {
    name: 'food was empty, never fed, but watered',
    spot: { ...SUPPLIED, last_fed_at: null, last_fed_amount: null, food_empty_at: RECENT },
    food: 'red',
    water: 'green',
    worst: 'red',
  },
];
