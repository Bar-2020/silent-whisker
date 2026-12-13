import { SEARCH_RESULTS_LIMIT } from '../../shared/constants/search';
import type { SpotSearchResponse } from '../../shared/schemas/spot-search.schema';
import { canMemberSeeSpot } from '../../shared/spots/can-member-see-spot';
import type { UserRow } from '../shared/schemas/user-row.schema';
import { isKittensReportActive, buildSpotViewer } from '../shared/spot-answer';
import type { SearchEntry } from './search-spots.types';

const sortByKittensThenName = (a: SearchEntry, b: SearchEntry, now: Date): number =>
  Number(isKittensReportActive(b.row.kittens_seen_at, now)) -
    Number(isKittensReportActive(a.row.kittens_seen_at, now)) ||
  Number(a.prepared > b.prepared) - Number(a.prepared < b.prepared);

/**
 * The spots of the list whose name holds `wanted` (both prepared) and that the member may see with
 * no phone position (R-03, D-127): kittens seen first, then by name, at most `SEARCH_RESULTS_LIMIT`.
 */
export function findSpots(
  entries: readonly SearchEntry[],
  wanted: string,
  user: UserRow
): SpotSearchResponse['spots'] {
  const now = new Date();
  return entries
    .filter(
      ({ row, prepared }) =>
        prepared.includes(wanted) && canMemberSeeSpot(row, buildSpotViewer(row, user))
    )
    .sort((a, b) => sortByKittensThenName(a, b, now))
    .slice(0, SEARCH_RESULTS_LIMIT)
    .map(({ row }) => ({
      spot_id: row.spot_id,
      spot_name: row.spot_name,
      lat: row.lat,
      lng: row.lng,
      kittens_seen: isKittensReportActive(row.kittens_seen_at, now),
    }));
}
