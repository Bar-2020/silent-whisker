import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { STATUS_BAD_REQUEST, STATUS_OK } from '../../shared/constants/http';
import { geoCellsCoveringMapBox } from '../../shared/geo/geo-cells';
import { checkIfInMapBox } from '../../shared/geo/in-box';
import { spotsQuerySchema } from '../../shared/schemas/spot-query.schema';
import type { SpotsResponse } from '../../shared/schemas/spot.schema';
import { canMemberSeeSpot } from '../../shared/spots/can-member-see-spot';
import { createRouteHandler, parseQuery, refuse, reply } from '../shared/api';
import { mapSpotRowSchema } from '../shared/schemas/spot-row.schema';
import { readSpotsSettings } from '../shared/schemas/settings.schema';
import { readMemberWithAcceptedTerms } from '../shared/session';
import { buildSpotResponse, buildSpotViewer } from '../shared/spot-answer';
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

export const handler = createRouteHandler(readSpotsSettings, async (event, env) => {
  const member = await readMemberWithAcceptedTerms(event, db, env.USERS_TABLE);
  const { box, position } = parseQuery(spotsQuerySchema, event.queryStringParameters);
  const cells = geoCellsCoveringMapBox(box);
  if (cells === undefined) return refuse(STATUS_BAD_REQUEST, 'AREA_TOO_LARGE');
  const rows = (await Promise.all(cells.map((cell) => spotsOfCell(env.SPOTS_TABLE, cell)))).flat();
  const spots = rows.flatMap((row) => {
    const viewer = buildSpotViewer(row, member, position);
    return checkIfInMapBox(row, box) && canMemberSeeSpot(row, viewer)
      ? [buildSpotResponse(row, viewer)]
      : [];
  });
  const body: SpotsResponse = { spots };
  return reply(STATUS_OK, body);
});
