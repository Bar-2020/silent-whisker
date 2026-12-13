import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SNSClient } from '@aws-sdk/client-sns';
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { UpdateCommandInput } from '@aws-sdk/lib-dynamodb';
import { RECHECK_CLAIM_STALE_MS, RECHECK_SPOTS_PER_RUN } from '../../shared/constants/spot';
import { readSettings } from '../shared/env';
import { checkText } from '../shared/moderate-text';
import type { TextVerdict } from '../shared/moderate-text';
import { recheckSpotsSettings } from '../shared/schemas/settings.schema';
import { searchSpotRowSchema } from '../shared/schemas/spot-row.schema';
import { parseSpotItem } from '../shared/spot-reads';
import type { RecheckContext, RecheckSummary, WaitingSpot } from './recheck-spots.types';

// The hourly re-check (D-126, D-140): started by a schedule, with no member and no event. It finds
// the spots still `in_moderation` because their name check could not finish or run, oldest first.
// A spot is claimed in the table before the paid check, so two runs never pay twice for one spot.

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sns = new SNSClient({});

const waitingSpotSchema = searchSpotRowSchema.pick({ spot_id: true, spot_name: true });

/** Every update below holds only while the spot still waits under the name that was checked. */
const STILL_WAITING = 'spot_status = :waiting AND spot_name = :name';
const stillWaitingValues = (spot: WaitingSpot) => ({
  ':waiting': 'in_moderation',
  ':name': spot.spot_name,
});

async function waitingSpots({ db: client, settings }: RecheckContext): Promise<WaitingSpot[]> {
  const { Items = [] } = await client.send(
    new QueryCommand({
      TableName: settings.SPOTS_TABLE,
      IndexName: 'spot_status',
      KeyConditionExpression: 'spot_status = :waiting',
      ExpressionAttributeValues: { ':waiting': 'in_moderation' },
      Limit: RECHECK_SPOTS_PER_RUN,
    })
  );
  return Items.map((item) => parseSpotItem(waitingSpotSchema, item));
}

/** False when the spot no longer waits under that name (renamed, decided or claimed meanwhile). */
async function updateSpot(
  { db: client, settings }: RecheckContext,
  spot: WaitingSpot,
  update: Omit<UpdateCommandInput, 'TableName' | 'Key'>
): Promise<boolean> {
  try {
    await client.send(
      new UpdateCommand({
        ...update,
        TableName: settings.SPOTS_TABLE,
        Key: { spot_id: spot.spot_id },
      })
    );
    return true;
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return false;
    throw error;
  }
}

/** Only a spot nobody holds, or whose holder crashed (a stale claim), is taken. */
const claim = (context: RecheckContext, spot: WaitingSpot, now: Date): Promise<boolean> =>
  updateSpot(context, spot, {
    UpdateExpression: 'SET moderation_claimed_at = :now',
    ConditionExpression: `${STILL_WAITING} AND (attribute_not_exists(moderation_claimed_at) OR moderation_claimed_at <= :staleBefore)`,
    ExpressionAttributeValues: {
      ...stillWaitingValues(spot),
      ':now': now.toISOString(),
      ':staleBefore': new Date(now.getTime() - RECHECK_CLAIM_STALE_MS).toISOString(),
    },
  });

/** A check that could not run lets go of the spot, so the next run may take it at once. */
const release = (context: RecheckContext, spot: WaitingSpot): Promise<boolean> =>
  updateSpot(context, spot, {
    UpdateExpression: 'REMOVE moderation_claimed_at',
    ConditionExpression: STILL_WAITING,
    ExpressionAttributeValues: stillWaitingValues(spot),
  });

/** A pass waits for an admin; a rejection keeps its time, so the creator still sees it for 7 days (D-118). */
const decide = (
  context: RecheckContext,
  spot: WaitingSpot,
  verdict: 'passed' | 'rejected',
  now: Date
): Promise<boolean> =>
  updateSpot(context, spot, {
    UpdateExpression:
      verdict === 'passed'
        ? 'SET spot_status = :next REMOVE moderation_claimed_at'
        : 'SET spot_status = :next, reviewed_at = :now REMOVE moderation_claimed_at',
    ConditionExpression: STILL_WAITING,
    ExpressionAttributeValues: {
      ...stillWaitingValues(spot),
      ':next': verdict === 'passed' ? 'awaiting_admin' : 'rejected',
      ...(verdict === 'passed' ? {} : { ':now': now.toISOString() }),
    },
  });

/** One spot: claimed, checked, decided; `skipped` when another run holds it. */
async function recheck(
  context: RecheckContext,
  spot: WaitingSpot
): Promise<TextVerdict | 'skipped'> {
  const now = new Date();
  if (!(await claim(context, spot, now))) return 'skipped';
  const verdict = await checkText(context.guard, context.settings, spot.spot_name);
  if (verdict === 'unavailable') await release(context, spot);
  else await decide(context, spot, verdict, now);
  return verdict;
}

export async function handler(): Promise<RecheckSummary> {
  const settings = readSettings(recheckSpotsSettings);
  const context: RecheckContext = {
    db,
    settings,
    guard: { db, sns, tableName: settings.COUNTERS_TABLE, alertTopicArn: settings.ALERT_TOPIC_ARN },
  };
  const summary = { passed: 0, rejected: 0, stopped: false };
  for (const spot of await waitingSpots(context)) {
    const verdict = await recheck(context, spot);
    if (verdict === 'passed') summary.passed += 1;
    if (verdict === 'rejected') summary.rejected += 1;
    if (verdict === 'unavailable') {
      summary.stopped = true;
      break;
    }
  }
  console.log(JSON.stringify(summary));
  return summary;
}
