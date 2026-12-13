import { z } from 'zod';
import { SPOT_NAME_MAX_LENGTH } from '../constants/spot';
import { spotBaseSchema } from './spot.schema';

/** What a search finds of a spot: enough to show a row and move the map there (docs/API.md). */
export const spotSearchResultSchema = spotBaseSchema
  .pick({ spot_id: true, spot_name: true, lat: true, lng: true })
  .extend({ kittens_seen: z.boolean() });

/** The answer of `GET /search`. */
export const spotSearchResponseSchema = z.object({ spots: z.array(spotSearchResultSchema) });
export type SpotSearchResponse = z.infer<typeof spotSearchResponseSchema>;

/** The query of `GET /search`: 1 to 60 characters, the most a name can have (R-41). */
export const searchQuerySchema = z.object({
  q: z
    .string()
    .trim()
    .min(1)
    .refine((text) => Array.from(text).length <= SPOT_NAME_MAX_LENGTH),
});
