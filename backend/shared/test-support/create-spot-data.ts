import { expect, vi } from 'vite-plus/test';
import { z } from 'zod';
import { type Spot, spotSchema } from '../../../shared/schemas/spot.schema';
import { guardrailAnswers, guardrailChecks } from '../__tests__/bedrock-fake';
import type { Place } from '../schemas/geocode.schema';
import type { SpotRow } from '../schemas/spot-row.schema';
import { snapshotOf } from './fake-database';
import { customRow, type Item } from './read-spots-fakes';
import { bodyOfReply, type World } from './write-spots-fakes';

/** The made-up data of the `POST /spots` tests: a Hebrew name, a typed address, the lookup's text and a phone's exact point. */

export const NAME = 'חתולי הגינה';
/** What the member typed. Never stored: the stored address is the lookup's (D-124). */
export const TYPED = 'הרצל 1 תל אביב';
/** What the geocoder turns the typed text into. */
export const LOOKED_UP: Place = { lat: 32.0853, lng: 34.7818, place: 'הרצל 1, תל אביב-יפו, ישראל' };

/** The phone's own point, with more decimals than any cache key keeps, and a distinctive accuracy. */
export const PHONE = { lat: 32.123456789, lng: 34.987654321, accuracy_m: 37.3141 };
/** What the lookup back from the phone's point answers: another point, as Nominatim's is the building's. */
export const REVERSED: Place = { lat: 32.1235, lng: 34.9877, place: 'רחוב הרצל 1, חיפה, ישראל' };

export const byAddress = (over: Record<string, unknown> = {}) => ({
  name: NAME,
  address: TYPED,
  ...over,
});

export const byPoint = (over: Record<string, unknown> = {}) => ({
  name: NAME,
  lat: PHONE.lat,
  lng: PHONE.lng,
  accuracy_m: PHONE.accuracy_m,
  ...over,
});

/** An existing custom spot with this name, for the tests of names that need not be unique (D-142). */
export const customSpotNamed = (spot_name: string, over: Partial<SpotRow> = {}): SpotRow =>
  customRow({ spot_name, ...over });

export interface Reply {
  statusCode: number;
  body: string;
  headers?: Record<string, unknown>;
}

/** The only spot saved, or a failure that says how many there were. */
export function soleSpot(world: World): Item {
  const rows = [...world.db.spots.values()];
  if (rows.length !== 1) throw new Error(`expected one saved spot, found ${String(rows.length)}`);
  return rows[0];
}

export const spotOf = (reply: Reply): Spot => spotSchema.parse(bodyOfReply(reply));

/** Every table's rows as one text, to look for what must be stored nowhere. */
export const everythingStored = (world: World): string =>
  JSON.stringify(
    [world.db.users, world.db.spots, world.db.counters, world.db.cache].map((rows) => [
      ...rows.entries(),
    ])
  );

/** Every line the code wrote to the console, to look for what must be in no log (SPOT-25, PRIV-01). */
export function captureLogs(): string[] {
  const logged: string[] = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => {
      logged.push(
        parts.map((part) => (part instanceof Error ? part.message : String(part))).join(' ')
      );
    });
  }
  return logged;
}

/**
 * A request that was refused before anything was taken: the answer, and then nothing saved, no allowance of anyone
 * touched, nothing cached, no question to the geocoder and no paid check (docs/API.md "Create a spot").
 */
export function expectRefusedAtTheDoor(
  world: World,
  result: Reply,
  statusCode: number,
  code: string,
  spotsBefore: string = snapshotOf(new Map())
): void {
  expect(result.statusCode).toBe(statusCode);
  expect(bodyOfReply(result)).toEqual({ code });
  expect(snapshotOf(world.db.spots)).toBe(spotsBefore);
  expect(world.db.counters.size).toBe(0);
  expect(world.db.cache.size).toBe(0);
  expect(world.nominatim.fetch).not.toHaveBeenCalled();
  expect(guardrailChecks()).toHaveLength(0);
}

const guardrailInputSchema = z.object({
  content: z.array(z.object({ text: z.object({ text: z.string() }) })),
});

/** The text of a guardrail request. */
export const textOfCheck = (input: unknown): string =>
  guardrailInputSchema.parse(input).content[0].text.text;

/** The texts the guardrail was asked about, in order. */
export const textsChecked = (): string[] => guardrailChecks().map((input) => textOfCheck(input));

export type Verdict = 'pass' | 'reject' | 'throw';

/** The guardrail answers by the text it is asked: a verdict for each name, `fallback` for the others. */
export function guardrailBy(
  verdicts: Partial<Record<string, Verdict>>,
  fallback: Verdict = 'pass',
  whenAsked?: (text: string) => void
): void {
  guardrailAnswers((input) => {
    const text = textOfCheck(input);
    whenAsked?.(text);
    const verdict = verdicts[text] ?? fallback;
    if (verdict === 'throw') return Promise.reject(new Error('Bedrock is down'));
    return Promise.resolve({ action: verdict === 'pass' ? 'NONE' : 'GUARDRAIL_INTERVENED' });
  });
}
