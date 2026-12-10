import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { GeoPoint } from '../../shared/geo/great-circle-distance';
import type { MemberDay } from '../shared/member-limits';
import type { CostGuard } from '../shared/metered-call.types';
import type { CreateSpotSettings } from '../shared/schemas/settings.schema';

/** Where the member says the spot is: a typed address to look up, or the phone's own point to find an address for. */
export type Whereabouts =
  | { readonly kind: 'typed'; readonly address: string }
  | { readonly kind: 'pin'; readonly point: GeoPoint };

/** What the spot's place comes to once the geocoder has answered. */
export interface SpotPlace extends GeoPoint {
  readonly address: string;
}

/** Everything one new spot needs: who, when, the settings, and what was asked. */
export interface CreateSpotContext extends MemberDay {
  readonly guard: CostGuard;
  readonly settings: CreateSpotSettings;
  readonly db: DynamoDBDocumentClient;
  /** When the request began: the name check must be done 28 seconds after it (D-126). */
  readonly startedAt: number;
  readonly name: string;
  readonly whereabouts: Whereabouts;
}
