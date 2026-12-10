import { z } from 'zod';
import { MAX_LATITUDE, MAX_LONGITUDE } from '../constants/geo.ts';

// Imports carry their `.ts` extension: Node runs this file as it is for `scripts/build-cities.ts`.

/** A place's centre as [lat, lng] in GPS degrees. */
const positionSchema = z.tuple([
  z.number().min(-MAX_LATITUDE).max(MAX_LATITUDE),
  z.number().min(-MAX_LONGITUDE).max(MAX_LONGITUDE),
]);

const codeSchema = z.number().int().positive();

/**
 * A city file, `cities/<code>.json` on the site, built by `scripts/build-cities.ts` (D-117): one row
 * per place with its code, its name in that language (the English one where the list has none),
 * its English name (so Latin letters find it in any language) and its position, null where the
 * list has none. Better-known places come first.
 */
export const cityNamesSchema = z.array(
  z.tuple([codeSchema, z.string(), z.string(), positionSchema.nullable()])
);

/** The row shapes the codes can be read from: the rows before positions were added have three elements. */
const cityCodesSchema = z.array(z.tuple([codeSchema], z.unknown()));

/** The codes of the places in the text of a city file; throws when the text is not rows of a city file. */
export const parseCityCodes = (text: string): Set<number> =>
  new Set(cityCodesSchema.parse(JSON.parse(text)).map(([code]) => code));
