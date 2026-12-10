import { SEARCH_RESULTS_LIMIT } from '../../shared/constants/search';
import type { SpotSearchResponse } from '../../shared/schemas/spot-search.schema';
import { canMemberSeeSpot } from '../../shared/spots/can-member-see-spot';
import type { UserRow } from '../shared/schemas/user-row.schema';
import { isKittensSeenActive, viewerOf } from '../shared/spot-answer';
import type { SearchEntry } from './search-spots.types';

const byKittensThenName = (a: SearchEntry, b: SearchEntry, now: Date): number =>
  Number(isKittensSeenActive(b.row.kittens_seen_at, now)) -
    Number(isKittensSeenActive(a.row.kittens_seen_at, now)) ||
  Number(a.prepared > b.prepared) - Number(a.prepared < b.prepared);

/**
 * The spots of the list whose name holds `wanted` (both prepared) and that the member may see with
 * no phone position (R-03, D-127): kittens seen first, then by name, at most `SEARCH_RESULTS_LIMIT`.
 */
export function findSpots(
  entries: readonly SearchEntry[],
  wanted: string,
  user: UserRow,
  now: Date
): SpotSearchResponse['spots'] {
  return entries
    .filter(
      ({ row, prepared }) =>
        prepared.includes(wanted) && canMemberSeeSpot(row, viewerOf(row, user), now)
    )
    .sort((a, b) => byKittensThenName(a, b, now))
    .slice(0, SEARCH_RESULTS_LIMIT)
    .map(({ row }) => ({
      spot_id: row.spot_id,
      spot_name: row.spot_name,
      lat: row.lat,
      lng: row.lng,
      kittens_seen: isKittensSeenActive(row.kittens_seen_at, now),
    }));
}
