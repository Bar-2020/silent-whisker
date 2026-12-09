import { z } from 'zod';
import { MUNICIPAL_PERMISSIONS } from '../../../shared/constants/municipal';
import { POINT_PRECISIONS } from '../../../shared/constants/spot';
import { utcTimeSchema } from '../../../shared/schemas/spot.schema';

/** One station of `municipal-spots.geojson`, the import's record of its last run (docs/SOURCES.md). */
const stationFeatureSchema = z.object({
  type: z.literal('Feature'),
  geometry: z.object({ type: z.literal('Point'), coordinates: z.tuple([z.number(), z.number()]) }),
  properties: z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    address: z.string(),
    city: z.string(),
    source: z.string().min(1),
    precision: z.enum(POINT_PRECISIONS),
    status: z.enum(['active', 'removed']),
  }),
});
export type StationFeature = z.infer<typeof stationFeatureSchema>;

export const municipalSpotsSchema = z.object({
  type: z.literal('FeatureCollection'),
  sources: z.record(
    z.string(),
    z.object({
      url: z.string(),
      permission: z.enum(MUNICIPAL_PERMISSIONS),
      fetched_at: utcTimeSchema.nullable(),
    })
  ),
  features: z.array(stationFeatureSchema),
});
export type MunicipalSpots = z.infer<typeof municipalSpotsSchema>;

/** A map server's or a GeoJSON file's answer. Each feature is read on its own: one bad one is one bad row. */
export const cityCollectionSchema = z.object({
  features: z.array(z.unknown()),
  exceededTransferLimit: z.boolean().optional(),
  properties: z.object({ exceededTransferLimit: z.boolean().optional() }).nullish(),
});

export const cityFeatureSchema = z.object({
  geometry: z.object({ type: z.literal('Point'), coordinates: z.array(z.number()) }).nullish(),
  properties: z.record(z.string(), z.unknown()).nullish(),
});

/** The rows of a city's file, the first one naming the columns. */
export const cityTableSchema = z.array(z.array(z.unknown()));

/** A cell or property as text: newlines become spaces, invisible direction marks go, anything else is empty. */
export const cellTextSchema = z
  .union([z.string(), z.number()])
  .transform((value) =>
    String(value)
      .replaceAll(/\p{Cf}/gu, '')
      .replaceAll(/\p{Cc}/gu, ' ')
      .replaceAll(/\s+/gu, ' ')
      .trim()
  )
  .catch('');

/** A coordinate, written as a number or as text; empty text is no number, not zero. */
export const coordinateSchema = z.union([
  z.number(),
  z.string().trim().min(1).pipe(z.coerce.number()),
]);
