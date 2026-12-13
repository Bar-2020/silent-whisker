import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { CostGuard } from '../shared/metered-call.types';
import type { RecheckSpotsSettings } from '../shared/schemas/settings.schema';

/** A spot that waits for its name check: the two fields the job needs (docs/DATA.md). */
export interface WaitingSpot {
  readonly spot_id: string;
  readonly spot_name: string;
}

export interface RecheckContext {
  readonly db: DynamoDBDocumentClient;
  readonly guard: CostGuard;
  readonly settings: RecheckSpotsSettings;
}

/** What one run did, for the log. */
export interface RecheckSummary {
  /** Spots the name check passed: now `awaiting_admin`. */
  readonly passed: number;
  /** Spots the name check rejected: now `rejected`. */
  readonly rejected: number;
  /** The run ended early because a check could not run (the breaker has tripped, or the call failed). */
  readonly stopped: boolean;
}
