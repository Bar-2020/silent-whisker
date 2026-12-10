import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { STATUS_OK } from '../../shared/constants/http';
import { SEARCH_REFRESH_INTERVAL_MS } from '../../shared/constants/search';
import { searchQuerySchema } from '../../shared/schemas/spot-search.schema';
import type { SpotSearchResponse } from '../../shared/schemas/spot-search.schema';
import { route, parseQuery, reply } from '../shared/api';
import { readSpotsSettings } from '../shared/schemas/settings.schema';
import { searchSpotRowSchema } from '../shared/schemas/spot-row.schema';
import { requireAcceptedTerms, requireLiveMember } from '../shared/session';
import { parseSpotItem, queryAll } from '../shared/spot-reads';
import { findSpots } from './find-spots';
import { prepareSearchText } from './prepare-search-text';
import type { SearchEntry } from './search-spots.types';

// GET /api/search?q= (D-127, D-143): all of Israel and no phone position. The function keeps the
// approved spots in memory and reads them again once the list is 5 minutes old, so a keystroke costs
// no database read; who may see a spot is decided here at each request, with the same function as the map.

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

let list: { readonly readAt: number; readonly entries: SearchEntry[] } | undefined;

async function currentEntries(table: string): Promise<SearchEntry[]> {
  if (list !== undefined && Date.now() - list.readAt < SEARCH_REFRESH_INTERVAL_MS) {
    return list.entries;
  }
  const readAt = Date.now();
  const items = await queryAll(db, {
    TableName: table,
    IndexName: 'spot_status',
    KeyConditionExpression: 'spot_status = :approved',
    ExpressionAttributeValues: { ':approved': 'approved' },
  });
  const entries = items.map((item) => {
    const row = parseSpotItem(searchSpotRowSchema, item);
    return { row, prepared: prepareSearchText(row.spot_name) };
  });
  list = { readAt, entries };
  return entries;
}

export const handler = route(readSpotsSettings, async (event, { USERS_TABLE, SPOTS_TABLE }) => {
  const user = requireAcceptedTerms(await requireLiveMember(event, db, USERS_TABLE));
  const { q } = parseQuery(searchQuerySchema, event.queryStringParameters);
  const wanted = prepareSearchText(q);
  // Only marks were typed: nothing to look for.
  if (wanted === '') return reply(STATUS_OK, { spots: [] } satisfies SpotSearchResponse);
  const spots = findSpots(await currentEntries(SPOTS_TABLE), wanted, user, new Date());
  return reply(STATUS_OK, { spots } satisfies SpotSearchResponse);
});
