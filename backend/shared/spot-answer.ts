import { KITTENS_SEEN_DURATION_MS } from '../../shared/constants/spot';
import type { GeoPoint } from '../../shared/geo/great-circle-distance';
import type { Spot } from '../../shared/schemas/spot.schema';
import type { MemberViewingSpot } from '../../shared/spots/can-member-see-spot';
import type { MapSpotRow } from './schemas/spot-row.schema';
import type { UserRow } from './schemas/user-row.schema';

/** Whether a kittens report still shows (R-35): worked out when the server answers, no job. */
export const isKittensReportActive = (seenAt: string | undefined, now = new Date()): boolean =>
  seenAt !== undefined && now.getTime() - Date.parse(seenAt) < KITTENS_SEEN_DURATION_MS;

/** How `canMemberSeeSpot` sees the caller of a spot (R-03). */
export const buildSpotViewer = (
  spot: Pick<MapSpotRow, 'created_by'>,
  user: UserRow,
  position?: GeoPoint & { accuracy_m?: number }
): MemberViewingSpot => ({
  isCreator: spot.created_by === user.user_id,
  isAdmin: user.is_admin,
  position,
});

const nullIfMissing = <T>(value: T | undefined): T | null => value ?? null;

/** One spot as the app gets it: named field by field, so nothing outside `Spot` can leave (PRIV-02). */
export function buildSpotResponse(spotRow: MapSpotRow, viewer: MemberViewingSpot): Spot {
  const isCreatorOrAdmin = viewer.isCreator || viewer.isAdmin;
  return {
    spot_id: spotRow.spot_id,
    spot_name: spotRow.spot_name,
    address: spotRow.address,
    lat: spotRow.lat,
    lng: spotRow.lng,
    active: spotRow.active,
    data_source: spotRow.data_source,
    spot_status: spotRow.spot_status,
    is_creator: viewer.isCreator,
    point_precision: nullIfMissing(spotRow.point_precision),
    reviewed_at: isCreatorOrAdmin ? nullIfMissing(spotRow.reviewed_at) : null,
    inactive_requested: isCreatorOrAdmin && spotRow.inactive_requested,
    photo_waiting_for_admin: isCreatorOrAdmin && spotRow.photo_awaiting_admin !== undefined,
    // Photo links come with the photo bucket (D-138); no spot has a photo before that.
    photo_url: null,
    kittens_seen: isKittensReportActive(spotRow.kittens_seen_at),
    last_fed_at: nullIfMissing(spotRow.last_fed_at),
    last_fed_amount: nullIfMissing(spotRow.last_fed_amount),
    last_watered_at: nullIfMissing(spotRow.last_watered_at),
    food_empty_at: nullIfMissing(spotRow.food_empty_at),
    water_empty_at: nullIfMissing(spotRow.water_empty_at),
  };
}
