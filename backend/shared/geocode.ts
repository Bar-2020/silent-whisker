import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { COUNTER_TTL_SECONDS, MS_PER_SECOND } from '../../shared/constants/cost';
import {
  GEOCODER_LANGUAGES,
  GEOCODER_POINT_DECIMALS,
  GEOCODER_QUERY_MAX_LENGTH,
  GEOCODER_REVERSE_URL,
  GEOCODER_SLOT_MS,
  GEOCODER_SLOT_TRIES,
  GEOCODER_TIMEOUT_MS,
  GEOCODER_URL,
  GEOCODER_USER_AGENT,
} from '../../shared/constants/geocode';
import type { GeoPoint } from '../../shared/geo/great-circle-distance';
import type { GeocodeDeps } from './geocode.types';
import {
  nominatimAnswerSchema,
  nominatimHitSchema,
  nominatimNoAddressSchema,
  placeSchema,
} from './schemas/geocode.schema';
import type { Place } from './schemas/geocode.schema';
import { sleep } from './sleep';

/** The geocoder cannot be reached, is too busy, or gave an answer this app does not understand. */
export class GeocoderUnavailable extends Error {}

const normaliseQuery = (text: string): string =>
  text.normalize('NFC').trim().replaceAll(/\s+/gu, ' ').toLowerCase();

/** A damaged row counts as a miss: the lookup asks again and writes the row over (D-87). */
async function readCache(deps: GeocodeDeps, query: string): Promise<Place | undefined> {
  const { Item } = await deps.db.send(
    new GetCommand({ TableName: deps.cacheTable, Key: { query } })
  );
  return placeSchema.safeParse(Item).data;
}

/** One row per second, written only if absent, so every instance together sends one request a second (D-87). */
async function takeSlot(deps: GeocodeDeps, nowMs: number): Promise<boolean> {
  const second = Math.floor(nowMs / MS_PER_SECOND);
  try {
    await deps.db.send(
      new PutCommand({
        TableName: deps.counterTable,
        Item: { key: `geocoder#${String(second)}`, expires_at: second + COUNTER_TTL_SECONDS },
        ConditionExpression: 'attribute_not_exists(#key)',
        ExpressionAttributeNames: { '#key': 'key' },
      })
    );
    return true;
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return false;
    throw error;
  }
}

async function waitForSlot(deps: GeocodeDeps): Promise<void> {
  for (let attempt = 0; attempt < GEOCODER_SLOT_TRIES; attempt += 1) {
    const nowMs = Date.now();
    if (await takeSlot(deps, nowMs)) return;
    if (attempt < GEOCODER_SLOT_TRIES - 1)
      await sleep(GEOCODER_SLOT_MS - (nowMs % GEOCODER_SLOT_MS));
  }
  throw new GeocoderUnavailable('No geocoder slot was free in time');
}

async function askNominatim(url: URL): Promise<unknown> {
  try {
    const response = await fetch(url, {
      headers: { 'user-agent': GEOCODER_USER_AGENT },
      signal: AbortSignal.timeout(GEOCODER_TIMEOUT_MS),
    });
    if (!response.ok)
      throw new GeocoderUnavailable(`The geocoder answered ${String(response.status)}`);
    return await response.json();
  } catch (error) {
    if (error instanceof GeocoderUnavailable) throw error;
    throw new GeocoderUnavailable('The geocoder could not be reached', { cause: error });
  }
}

function searchUrl(query: string): URL {
  const url = new URL(GEOCODER_URL);
  url.search = new URLSearchParams({
    q: query,
    format: 'jsonv2',
    limit: '1',
    'accept-language': GEOCODER_LANGUAGES,
  }).toString();
  return url;
}

function reverseUrl(point: GeoPoint): URL {
  const url = new URL(GEOCODER_REVERSE_URL);
  url.search = new URLSearchParams({
    lat: String(point.lat),
    lon: String(point.lng),
    format: 'jsonv2',
    'accept-language': GEOCODER_LANGUAGES,
  }).toString();
  return url;
}

/** No hit is a normal answer (undefined); a shape this app does not know is an outage. */
function placeFromAnswer(answer: unknown): Place | undefined {
  const hits = nominatimAnswerSchema.safeParse(answer);
  if (!hits.success) throw new GeocoderUnavailable('The geocoder answer was not a list');
  if (hits.data.length === 0) return undefined;
  const hit = nominatimHitSchema.safeParse(hits.data[0]);
  if (!hit.success) throw new GeocoderUnavailable('The geocoder answer had no point');
  return hit.data;
}

/** A point the geocoder knows no address of is a normal answer (undefined); any other shape is an outage. */
function addressFromAnswer(answer: unknown): Place | undefined {
  if (nominatimNoAddressSchema.safeParse(answer).success) return undefined;
  const hit = nominatimHitSchema.safeParse(answer);
  if (!hit.success) throw new GeocoderUnavailable('The geocoder answer had no address');
  return hit.data;
}

/** The cache first, then one slot and one question; a place the geocoder does not know is not saved (D-87). */
async function lookup(
  deps: GeocodeDeps,
  query: string,
  ask: () => Promise<Place | undefined>
): Promise<Place | undefined> {
  const cached = await readCache(deps, query);
  if (cached) return cached;
  await deps.beforeAsking?.();
  await waitForSlot(deps);
  const place = await ask();
  if (place) {
    await deps.db.send(new PutCommand({ TableName: deps.cacheTable, Item: { query, ...place } }));
  }
  return place;
}

/**
 * The point of a typed place (D-29): the cache first, Nominatim only on a miss. A place the
 * geocoder does not know is `undefined` and is not saved, so typos never fill the cache (D-87).
 */
export async function lookupPlace(deps: GeocodeDeps, text: string): Promise<Place | undefined> {
  const query = normaliseQuery(text);
  if (!query || query.length > GEOCODER_QUERY_MAX_LENGTH) return undefined;
  return lookup(deps, query, async () => placeFromAnswer(await askNominatim(searchUrl(query))));
}

/**
 * The address of a point, for a "my location" spot (D-123): cached under the point rounded to about
 * 11 m. `undefined` when the geocoder knows no address there; its `lat` and `lng` are the address's
 * own, not the point asked.
 */
export async function lookupAddress(
  deps: GeocodeDeps,
  point: GeoPoint
): Promise<Place | undefined> {
  const key = `point:${point.lat.toFixed(GEOCODER_POINT_DECIMALS)},${point.lng.toFixed(GEOCODER_POINT_DECIMALS)}`;
  return lookup(deps, key, async () => addressFromAnswer(await askNominatim(reverseUrl(point))));
}
