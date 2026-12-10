import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { STATUS_BAD_REQUEST, STATUS_OK } from '../../shared/constants/http';
import { geoCellsCoveringMapBox } from '../../shared/geo/geo-cells';
import { inBox } from '../../shared/geo/in-box';
import { spotsQuerySchema } from '../../shared/schemas/spot-query.schema';
import type { SpotsResponse } from '../../shared/schemas/spot.schema';
import { canMemberSeeSpot } from '../../shared/spots/can-member-see-spot';
import { route, parseQuery, refuse, reply } from '../shared/api';
import { mapSpotRowSchema } from '../shared/schemas/spot-row.schema';
import { readSpotsSettings } from '../shared/schemas/settings.schema';
import { requireAcceptedTerms, requireLiveMember } from '../shared/session';
import { toSpot, viewerOf } from '../shared/spot-answer';
import { parseSpotItem, queryAll } from '../shared/spot-reads';

// GET /api/spots?bbox= (R-03, D-121): one query of the `geo_cell` index for each cell of the box.
// The phone's position comes with the request and is never stored or logged (D-47).

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

async function spotsOfCell(table: string, cell: string) {
  const items = await queryAll(db, {
    TableName: table,
    IndexName: 'geo_cell',
    KeyConditionExpression: 'geo_cell = :cell',
    ExpressionAttributeValues: { ':cell': cell },
  });
  return items.map((item) => parseSpotItem(mapSpotRowSchema, item));
}

export const handler = route(readSpotsSettings, async (event, { USERS_TABLE, SPOTS_TABLE }) => {
  const user = requireAcceptedTerms(await requireLiveMember(event, db, USERS_TABLE));
  const { box, position } = parseQuery(spotsQuerySchema, event.queryStringParameters);
  const cells = geoCellsCoveringMapBox(box);
  if (cells === undefined) return refuse(STATUS_BAD_REQUEST, 'AREA_TOO_LARGE');
  const now = new Date();
  const rows = (await Promise.all(cells.map((cell) => spotsOfCell(SPOTS_TABLE, cell)))).flat();
  const spots = rows.flatMap((row) => {
    const viewer = viewerOf(row, user, position);
    return inBox(row, box) && canMemberSeeSpot(row, viewer, now) ? [toSpot(row, viewer, now)] : [];
  });
  const body: SpotsResponse = { spots };
  return reply(STATUS_OK, body);
});
