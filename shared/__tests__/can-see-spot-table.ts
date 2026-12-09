import { MS_PER_SECOND } from '../constants/cost';
import { EARTH_RADIUS_M, MAX_LONGITUDE } from '../constants/geo';
import {
  FEED_LIST_RADIUS_M,
  LOCATION_MAX_ACCURACY_M,
  SPOT_VISIBILITY_RADIUS_M,
} from '../constants/location';
import {
  FOOD_WINDOW_HOURS,
  MS_PER_HOUR,
  ORANGE_FROM_WINDOW_FRACTION,
  REJECTED_SPOT_CREATOR_VISIBLE_MS,
  SPOT_STATUSES,
  CUSTOM_SPOT_DATA_SOURCE,
  WATER_WINDOW_HOURS,
} from '../constants/spot';
import type { Spot } from '../schemas/spot.schema';
import { msAgo, NO_DATA, type SpotTimers } from './need-colors-table';

/**
 * The golden table of who sees a spot (SPOT-34, with SPOT-03 to SPOT-05; R-03, R-27). Plain data, so the app can run
 * the same table as the server (MAP-02, D-47). `NOW` of the colour table is the time of every case.
 */
export interface SeenSpot extends SpotTimers {
  spot_name: Spot['spot_name'];
  spot_status: Spot['spot_status'];
  data_source: Spot['data_source'];
  reviewed_at: Spot['reviewed_at'];
  lat: Spot['lat'];
  lng: Spot['lng'];
  active: Spot['active'];
}

export interface Viewer {
  isCreator: boolean;
  isAdmin: boolean;
  position?: { lat: number; lng: number; accuracy_m?: number };
}

export interface CanSeeSpotCase {
  name: string;
  spot: SeenSpot;
  viewer: Viewer;
  visible: boolean;
}

/** 1 sees it, 0 does not. */
type Seen = 0 | 1;
/** Its creator, an admin, another member near, another member far. */
type OfCustom = [Seen, Seen, Seen, Seen];
/** An admin, a member near, a member far. */
type OfStation = [Seen, Seen, Seen];

const HERE = { lat: 32.0853, lng: 34.7818 };
const METRES_PER_DEGREE = (EARTH_RADIUS_M * Math.PI) / MAX_LONGITUDE;

const north = (metres: number) => ({ lat: HERE.lat + metres / METRES_PER_DEGREE, lng: HERE.lng });
const east = (metres: number) => {
  const shrink = Math.cos((HERE.lat * Math.PI) / MAX_LONGITUDE);
  return { lat: HERE.lat, lng: HERE.lng + metres / (METRES_PER_DEGREE * shrink) };
};

const hoursAgo = (hours: number) => msAgo(hours * MS_PER_HOUR);

const GREEN: SpotTimers = {
  ...NO_DATA,
  last_fed_at: hoursAgo(1),
  last_fed_amount: 'full',
  last_watered_at: hoursAgo(1),
};
const ORANGE: SpotTimers = {
  ...GREEN,
  last_fed_at: hoursAgo(FOOD_WINDOW_HOURS.full * ORANGE_FROM_WINDOW_FRACTION),
};
const RED: SpotTimers = { ...GREEN, last_fed_at: hoursAgo(FOOD_WINDOW_HOURS.full + 1) };
const THIRSTY: SpotTimers = { ...GREEN, last_watered_at: hoursAgo(WATER_WINDOW_HOURS + 1) };

const BASE: SeenSpot = {
  ...GREEN,
  spot_name: 'רחוב הרצל',
  spot_status: 'approved',
  data_source: CUSTOM_SPOT_DATA_SOURCE,
  // Approved long ago: the 7 days are for a rejection only
  reviewed_at: msAgo(REJECTED_SPOT_CREATOR_VISIBLE_MS + REJECTED_SPOT_CREATOR_VISIBLE_MS),
  ...HERE,
  active: true,
};
const STATION: SeenSpot = { ...BASE, data_source: 'tel_aviv', reviewed_at: null };

const MEMBER = { isCreator: false, isAdmin: false };
const at = (point: { lat: number; lng: number }, accuracy_m?: number): Viewer => ({
  ...MEMBER,
  position: accuracy_m === undefined ? point : { ...point, accuracy_m },
});

const CREATOR: Viewer = { isCreator: true, isAdmin: false };
const ADMIN: Viewer = { isCreator: false, isAdmin: true };
const NEAR = at(north(SPOT_VISIBILITY_RADIUS_M - 1), LOCATION_MAX_ACCURACY_M);
/** Far away and no position. */
const FAR = MEMBER;

/** One spot against several viewers. */
function seenBy(label: string, spot: SeenSpot, viewers: [string, Viewer, Seen][]) {
  return viewers.map(([who, viewer, seen]): CanSeeSpotCase => ({
    name: `${label}: ${who}`,
    spot,
    viewer,
    visible: seen === 1,
  }));
}

function custom(label: string, spot: Partial<SeenSpot>, [creator, admin, near, far]: OfCustom) {
  return seenBy(`custom spot, ${label}`, { ...BASE, ...spot }, [
    ['its creator', CREATOR, creator],
    ['an admin', ADMIN, admin],
    ['another member near', NEAR, near],
    ['another member far', FAR, far],
  ]);
}

function station(label: string, spot: Partial<SeenSpot>, [admin, near, far]: OfStation) {
  return seenBy(`city station, ${label}`, { ...STATION, ...spot }, [
    ['an admin', ADMIN, admin],
    ['a member near', NEAR, near],
    ['a member far', FAR, far],
  ]);
}

// A new status fails the type check here until the table says who sees it
type NotApproved = Exclude<(typeof SPOT_STATUSES)[number], 'approved'>;
const NOT_APPROVED: Record<NotApproved, { custom: OfCustom; station: OfStation }> = {
  in_moderation: { custom: [1, 0, 0, 0], station: [0, 0, 0] },
  awaiting_admin: { custom: [1, 1, 0, 0], station: [1, 0, 0] },
  rejected: { custom: [1, 0, 0, 0], station: [0, 0, 0] },
  removed: { custom: [0, 0, 0, 0], station: [0, 0, 0] },
};

// Needing food, so only the status can hide it
const notApproved = SPOT_STATUSES.flatMap((spot_status) => {
  if (spot_status === 'approved') return [];
  const spot = {
    ...RED,
    spot_status,
    reviewed_at: spot_status === 'rejected' ? hoursAgo(1) : null,
  };
  return [
    ...custom(spot_status, spot, NOT_APPROVED[spot_status].custom),
    ...station(spot_status, spot, NOT_APPROVED[spot_status].station),
  ];
});

const approved = [
  ...custom('grey', NO_DATA, [1, 1, 1, 0]),
  ...custom('green', GREEN, [1, 1, 1, 0]),
  ...custom('orange', ORANGE, [1, 1, 1, 1]),
  ...custom('red for food', RED, [1, 1, 1, 1]),
  ...custom('red for water', THIRSTY, [1, 1, 1, 1]),
  ...custom('inactive and red', { ...RED, active: false }, [1, 1, 1, 0]),
  ...custom('inactive and orange', { ...ORANGE, active: false }, [1, 1, 1, 0]),
  ...station('grey', NO_DATA, [1, 1, 1]),
  ...station('green', GREEN, [1, 1, 1]),
  ...station('orange', ORANGE, [1, 1, 1]),
  ...station('red', RED, [1, 1, 1]),
  ...station('inactive', { active: false }, [1, 1, 1]),
];

// SPOT-34: a rejection a second inside the 7 days and a second past them
const REJECTED: Partial<SeenSpot> = { ...RED, spot_status: 'rejected' };
const STILL_SHOWN_AT = msAgo(REJECTED_SPOT_CREATOR_VISIBLE_MS - MS_PER_SECOND);
const GONE_AT = msAgo(REJECTED_SPOT_CREATOR_VISIBLE_MS + MS_PER_SECOND);
const rejectedAges = [
  ...custom('rejected, still in time', { ...REJECTED, reviewed_at: STILL_SHOWN_AT }, [1, 0, 0, 0]),
  ...custom('rejected, time over', { ...REJECTED, reviewed_at: GONE_AT }, [0, 0, 0, 0]),
];

// SPOT-03, SPOT-04: an approved, active, green custom spot and another member
const INSIDE_M = SPOT_VISIBILITY_RADIUS_M - LOCATION_MAX_ACCURACY_M;
const FAR_AWAY_M = FEED_LIST_RADIUS_M;
const JUST_IN_M = SPOT_VISIBILITY_RADIUS_M - 1;
const JUST_OUT_M = SPOT_VISIBILITY_RADIUS_M + 1;
const GOOD = LOCATION_MAX_ACCURACY_M;
const byPosition = seenBy('green custom spot', BASE, [
  ['SPOT-03 a metre inside, north', at(north(JUST_IN_M), GOOD), 1],
  ['SPOT-03 a metre outside, north', at(north(JUST_OUT_M), GOOD), 0],
  ['SPOT-03 a metre inside, east', at(east(JUST_IN_M), GOOD), 1],
  ['SPOT-03 a metre outside, east', at(east(JUST_OUT_M), GOOD), 0],
  ['SPOT-03 phone far away', at(north(FAR_AWAY_M), GOOD), 0],
  ['SPOT-04 accuracy a metre better', at(north(INSIDE_M), GOOD - 1), 1],
  ['SPOT-04 accuracy at the limit', at(north(INSIDE_M), GOOD), 1],
  ['SPOT-04 accuracy a metre worse', at(north(INSIDE_M), GOOD + 1), 0],
  ['SPOT-04 no accuracy', at(north(INSIDE_M)), 0],
  ['SPOT-04 no position', MEMBER, 0],
]);

// SPOT-05: needing help, a spot reaches a member however far the phone is
const farPhone = seenBy('red custom spot', { ...BASE, ...RED }, [
  ['SPOT-05 phone far away', at(north(FAR_AWAY_M), GOOD), 1],
  ['SPOT-05 phone far away and vague', at(north(FAR_AWAY_M), GOOD + 1), 1],
]);

export const CAN_SEE_SPOT_CASES: CanSeeSpotCase[] = [
  ...approved,
  ...notApproved,
  ...rejectedAges,
  ...byPosition,
  ...farPhone,
];
