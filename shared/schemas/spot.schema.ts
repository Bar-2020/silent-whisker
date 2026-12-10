import { z } from 'zod';
import { MAX_LATITUDE, MAX_LONGITUDE } from '../constants/geo';
import { FEEDING_AMOUNTS, POINT_PRECISIONS, SPOT_STATUSES } from '../constants/spot';

export const latitudeSchema = z.number().min(-MAX_LATITUDE).max(MAX_LATITUDE);
export const longitudeSchema = z.number().min(-MAX_LONGITUDE).max(MAX_LONGITUDE);

/** A box on the map, in degrees. An inverted one is refused, and so a box over the date line. */
export const mapBoxSchema = z
  .object({
    south: latitudeSchema,
    west: longitudeSchema,
    north: latitudeSchema,
    east: longitudeSchema,
  })
  .refine((box) => box.south <= box.north && box.west <= box.east);
export type MapBox = z.infer<typeof mapBoxSchema>;

export const utcTimeSchema = z.iso.datetime();

/** What a stored spot and an answer have alike (docs/DATA.md says what each field means). */
export const spotBaseSchema = z.object({
  spot_id: z.string().min(1),
  /** Never empty or blank (R-41, D-142); the length limit is checked where a name comes in. */
  spot_name: z.string().trim().min(1),
  address: z.string(),
  lat: latitudeSchema,
  lng: longitudeSchema,
  active: z.boolean(),
  data_source: z.string().min(1),
  spot_status: z.enum(SPOT_STATUSES),
});

/** One spot as the app gets it. Never `created_by`: another member's id stays on the server. */
export const spotSchema = spotBaseSchema.extend({
  is_creator: z.boolean(),
  point_precision: z.enum(POINT_PRECISIONS).nullable(),
  /** The next three are for the creator and admins; anyone else gets null or false. */
  reviewed_at: utcTimeSchema.nullable(),
  inactive_requested: z.boolean(),
  photo_waiting_for_admin: z.boolean(),
  /** A short-lived link to the approved photo (D-138). */
  photo_url: z.string().nullable(),
  /** Whether a kittens report is still active, decided by the server (R-35). */
  kittens_seen: z.boolean(),
  last_fed_at: utcTimeSchema.nullable(),
  last_fed_amount: z.enum(FEEDING_AMOUNTS).nullable(),
  last_watered_at: utcTimeSchema.nullable(),
  food_empty_at: utcTimeSchema.nullable(),
  water_empty_at: utcTimeSchema.nullable(),
});
export type Spot = z.infer<typeof spotSchema>;

/** The answer of `GET /spots` (docs/API.md). */
export const spotsResponseSchema = z.object({ spots: z.array(spotSchema) });
export type SpotsResponse = z.infer<typeof spotsResponseSchema>;
