import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { STATUS_NOT_FOUND, STATUS_OK } from '../../shared/constants/http';
import { SPOT_ID_MAX_LENGTH } from '../../shared/constants/spot';
import { spotQuerySchema } from '../../shared/schemas/spot-query.schema';
import { canMemberSeeSpot } from '../../shared/spots/can-member-see-spot';
import { route, parseQuery, refuse, reply } from '../shared/api';
import type { ApiResult } from '../shared/api.types';
import { mapSpotRowSchema } from '../shared/schemas/spot-row.schema';
import { readSpotsSettings } from '../shared/schemas/settings.schema';
import { requireAcceptedTerms, requireLiveMember } from '../shared/session';
import { toSpot, viewerOf } from '../shared/spot-answer';
import { parseSpotItem } from '../shared/spot-reads';

// GET /api/spots/{id} (R-03): a spot the caller may not see answers exactly as a spot that does not
// exist, so the answer never tells that a hidden custom spot is there.

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const notFound = (): ApiResult => refuse(STATUS_NOT_FOUND, 'NOT_FOUND');

export const handler = route(readSpotsSettings, async (event, { USERS_TABLE, SPOTS_TABLE }) => {
  const user = requireAcceptedTerms(await requireLiveMember(event, db, USERS_TABLE));
  const id = event.pathParameters?.id ?? '';
  // A key of a table cannot be empty or too long: such an id is no spot.
  if (id === '' || id.length > SPOT_ID_MAX_LENGTH) return notFound();
  const { position } = parseQuery(spotQuerySchema, event.queryStringParameters);
  const { Item } = await db.send(new GetCommand({ TableName: SPOTS_TABLE, Key: { spot_id: id } }));
  if (Item === undefined) return notFound();
  const row = parseSpotItem(mapSpotRowSchema, Item);
  const now = new Date();
  const viewer = viewerOf(row, user, position);
  return canMemberSeeSpot(row, viewer, now)
    ? reply(STATUS_OK, toSpot(row, viewer, now))
    : notFound();
});
