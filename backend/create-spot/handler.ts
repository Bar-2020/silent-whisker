import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SNSClient } from '@aws-sdk/client-sns';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { STATUS_BAD_REQUEST, STATUS_OK } from '../../shared/constants/http';
import { CUSTOM_SPOT_DATA_SOURCE, NEW_SPOT_DEADLINE_MS } from '../../shared/constants/spot';
import { geoCellOfPoint } from '../../shared/geo/geo-cells';
import { spotCreateSchema } from '../../shared/schemas/spot-create.schema';
import { hasVisibleCharacter } from '../../shared/text';
import { parseBody, refuse, Refusal, reply, route } from '../shared/api';
import {
  isDailyLimitRefusal,
  NEW_SPOT,
  withMemberLimit,
  writeBudgetOf,
} from '../shared/member-limits';
import { checkText, ModerationRejected } from '../shared/moderate-text';
import type { TextVerdict } from '../shared/moderate-text';
import { newId } from '../shared/new-id';
import { spotRowSchema } from '../shared/schemas/spot-row.schema';
import type { SpotRow } from '../shared/schemas/spot-row.schema';
import { createSpotSettings } from '../shared/schemas/settings.schema';
import { requireAcceptedTerms, requireLiveMember, requireNotBanned } from '../shared/session';
import { toSpot, viewerOf } from '../shared/spot-answer';
import { withinTime } from '../shared/with-deadline';
import type { CreateSpotContext } from './create-spot.types';
import { locate, NothingSpent, whereaboutsOf } from './locate';

// POST /api/spots (R-27, D-118, D-126): the place is looked up, the name is checked, and the spot is
// saved in one write: `awaiting_admin` when the check passed, `in_moderation` when it did not finish.

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sns = new SNSClient({});

/** The name check, which has what is left of the 28 seconds; a check that is late waits like one that could not run. */
async function checkName(context: CreateSpotContext): Promise<TextVerdict> {
  const left = Math.max(0, context.startedAt + NEW_SPOT_DEADLINE_MS - Date.now());
  const verdict = await withinTime(checkText(context.guard, context.settings, context.name), left);
  return verdict ?? 'unavailable';
}

/** A paid check that rejects the name keeps both allowances spent (D-62); nothing is saved. */
async function makeSpot(context: CreateSpotContext): Promise<SpotRow> {
  const { settings, whereabouts, name, now, userId } = context;
  const place = await locate(
    { db, cacheTable: settings.GEOCODE_CACHE_TABLE, counterTable: settings.COUNTERS_TABLE },
    whereabouts
  );
  const verdict = await checkName(context);
  if (verdict === 'rejected') throw new ModerationRejected();
  const row = spotRowSchema.parse({
    spot_id: newId(),
    spot_name: name,
    address: place.address,
    lat: place.lat,
    lng: place.lng,
    active: true,
    data_source: CUSTOM_SPOT_DATA_SOURCE,
    spot_status: verdict === 'passed' ? 'awaiting_admin' : 'in_moderation',
    geo_cell: geoCellOfPoint(place),
    created_at: now.toISOString(),
    created_by: userId,
  });
  await db.send(
    new PutCommand({
      TableName: settings.SPOTS_TABLE,
      Item: row,
      ConditionExpression: 'attribute_not_exists(spot_id)',
    })
  );
  return row;
}

export const handler = route(createSpotSettings, async (event, settings) => {
  const startedAt = Date.now();
  const member = await requireLiveMember(event, db, settings.USERS_TABLE, true);
  requireNotBanned(member);
  const user = requireAcceptedTerms(member);
  const request = parseBody(spotCreateSchema, event.body);
  const name = request.name ?? '';
  if (!hasVisibleCharacter(name)) throw new Refusal(refuse(STATUS_BAD_REQUEST, 'NAME_REQUIRED'));
  const context: CreateSpotContext = {
    settings,
    db,
    startedAt,
    name,
    whereabouts: whereaboutsOf(request),
    userId: user.user_id,
    now: new Date(startedAt),
    guard: {
      db,
      sns,
      tableName: settings.COUNTERS_TABLE,
      alertTopicArn: settings.ALERT_TOPIC_ARN,
    },
  };
  const row = await withMemberLimit(
    context,
    writeBudgetOf(user),
    () =>
      withMemberLimit(
        context,
        NEW_SPOT,
        () => makeSpot(context),
        (e) => e instanceof NothingSpent
      ),
    isDailyLimitRefusal
  );
  return reply(STATUS_OK, toSpot(row, viewerOf(row, user), context.now));
});
