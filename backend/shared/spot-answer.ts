import { KITTENS_SEEN_DURATION_MS } from '../../shared/constants/spot';
import type { GeoPoint } from '../../shared/geo/great-circle-distance';
import type { Spot } from '../../shared/schemas/spot.schema';
import type { MemberViewingSpot } from '../../shared/spots/can-member-see-spot';
import type { MapSpotRow } from './schemas/spot-row.schema';
import type { UserRow } from './schemas/user-row.schema';

/** Whether a kittens report still shows (R-35): worked out when the server answers, no job. */
export const isKittensSeenActive = (seenAt: string | undefined, now: Date): boolean =>
  seenAt !== undefined && now.getTime() - Date.parse(seenAt) < KITTENS_SEEN_DURATION_MS;

/** How `canMemberSeeSpot` sees the caller of a spot (R-03). */
export const viewerOf = (
  spot: Pick<MapSpotRow, 'created_by'>,
  user: UserRow,
  position?: GeoPoint & { accuracy_m?: number }
): MemberViewingSpot => ({
  isCreator: spot.created_by === user.user_id,
  isAdmin: user.is_admin,
  position,
});

const orNull = <T>(value: T | undefined): T | null => value ?? null;

/** One spot as the app gets it: named field by field, so nothing outside `Spot` can leave (PRIV-02). */
export function toSpot(row: MapSpotRow, viewer: MemberViewingSpot, now: Date): Spot {
  const forStaff = viewer.isCreator || viewer.isAdmin;
  return {
    spot_id: row.spot_id,
    spot_name: row.spot_name,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    active: row.active,
    data_source: row.data_source,
    spot_status: row.spot_status,
    is_creator: viewer.isCreator,
    point_precision: orNull(row.point_precision),
    reviewed_at: forStaff ? orNull(row.reviewed_at) : null,
    inactive_requested: forStaff && row.inactive_requested,
    photo_waiting_for_admin: forStaff && row.photo_awaiting_admin !== undefined,
    // Photo links come with the photo bucket (D-138); no spot has a photo before that.
    photo_url: null,
    kittens_seen: isKittensSeenActive(row.kittens_seen_at, now),
    last_fed_at: orNull(row.last_fed_at),
    last_fed_amount: orNull(row.last_fed_amount),
    last_watered_at: orNull(row.last_watered_at),
    food_empty_at: orNull(row.food_empty_at),
    water_empty_at: orNull(row.water_empty_at),
  };
}
