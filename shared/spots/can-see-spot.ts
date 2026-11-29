import { LOCATION_MAX_ACCURACY_M, SPOT_VISIBILITY_RADIUS_M } from '../constants/location';
import { REJECTED_SPOT_VISIBLE_MS, USER_DATA_SOURCE } from '../constants/spot';
import { distanceMeters } from '../geo/distance';
import type { Point } from '../geo/distance';
import type { Spot } from '../schemas/spot.schema';
import { needColors } from './need-colors';
import type { SpotTimers } from './need-colors';

export type SeenSpot = Pick<Spot, 'spot_status' | 'data_source' | 'lat' | 'lng' | 'active'> &
  Partial<Pick<Spot, 'reviewed_at'>> &
  SpotTimers;

export interface SpotViewer {
  readonly isCreator: boolean;
  readonly isAdmin: boolean;
  /** The phone's position as sent with the request, never stored (D-47). */
  readonly position?: Point & { readonly accuracy_m?: number };
}

/**
 * Whether an approved custom spot is shown to a member who is neither its creator nor an admin
 * (R-03, D-135): the phone is at the spot, or the spot needs food or water.
 */
function passerBySees(spot: SeenSpot, position: SpotViewer['position'], now: Date): boolean {
  // Without `accuracy_m` the reading cannot be trusted: not at the spot.
  const atTheSpot =
    position?.accuracy_m !== undefined &&
    position.accuracy_m <= LOCATION_MAX_ACCURACY_M &&
    distanceMeters(position, spot) <= SPOT_VISIBILITY_RADIUS_M;
  if (atTheSpot) return true;
  const { worst } = needColors(spot, now);
  return spot.active && (worst === 'orange' || worst === 'red');
}

const isRecentlyRejected = (reviewedAt: string | null | undefined, now: Date): boolean =>
  // No `reviewed_at` gives NaN, which is never smaller: hidden.
  now.getTime() - Date.parse(reviewedAt ?? '') < REJECTED_SPOT_VISIBLE_MS;

/** The one answer to "may this member get this spot" (R-03, R-27), for every route and the app. */
export function canSeeSpot(spot: SeenSpot, viewer: SpotViewer, now: Date): boolean {
  if (spot.spot_status === 'removed') return false;
  if (viewer.isCreator) {
    return spot.spot_status !== 'rejected' || isRecentlyRejected(spot.reviewed_at, now);
  }
  if (spot.spot_status === 'awaiting_admin') return viewer.isAdmin;
  // Whatever is left but `approved` is for its creator only.
  if (spot.spot_status !== 'approved') return false;
  return (
    spot.data_source !== USER_DATA_SOURCE ||
    viewer.isAdmin ||
    passerBySees(spot, viewer.position, now)
  );
}
