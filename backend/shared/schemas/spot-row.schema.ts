import { z } from 'zod';
import { GEO_CELL_LENGTH } from '../../../shared/constants/geo';
import { FEEDING_AMOUNTS, POINT_PRECISIONS } from '../../../shared/constants/spot';
import { spotBaseSchema, utcTimeSchema } from '../../../shared/schemas/spot.schema';

/** One row of the `spots` table (docs/DATA.md). */
export const spotRowSchema = spotBaseSchema.extend({
  geo_cell: z.string().length(GEO_CELL_LENGTH),
  created_at: utcTimeSchema,
  inactive_requested: z.boolean().default(false),
  chat_paused: z.boolean().default(false),
  removed_photo_keys: z.array(z.string()).default([]),
  photo_key: z.string().optional(),
  photo_awaiting_admin: z.string().optional(),
  created_by: z.string().optional(),
  source_id: z.string().optional(),
  point_precision: z.enum(POINT_PRECISIONS).optional(),
  reviewed_at: utcTimeSchema.optional(),
  last_fed_at: utcTimeSchema.optional(),
  last_fed_amount: z.enum(FEEDING_AMOUNTS).optional(),
  last_watered_at: utcTimeSchema.optional(),
  food_empty_at: utcTimeSchema.optional(),
  water_empty_at: utcTimeSchema.optional(),
  kittens_seen_at: utcTimeSchema.optional(),
  kittens_seen_by: z.string().optional(),
  moderation_claimed_at: utcTimeSchema.optional(),
});
export type SpotRow = z.infer<typeof spotRowSchema>;

/** What the `geo_cell` index holds of a row (`map_fields` in `shared/constants/spot-index.json`): all a map read needs. */
export const mapSpotRowSchema = spotRowSchema.omit({
  geo_cell: true,
  created_at: true,
  chat_paused: true,
  removed_photo_keys: true,
  source_id: true,
  kittens_seen_by: true,
  moderation_claimed_at: true,
});
export type MapSpotRow = z.infer<typeof mapSpotRowSchema>;

/** What the `spot_status` index holds of a row (`search_fields`): what search needs to list a spot and decide who sees it. */
export const searchSpotRowSchema = spotRowSchema.pick({
  spot_id: true,
  spot_name: true,
  lat: true,
  lng: true,
  active: true,
  data_source: true,
  spot_status: true,
  reviewed_at: true,
  created_by: true,
  kittens_seen_at: true,
  last_fed_at: true,
  last_fed_amount: true,
  last_watered_at: true,
  food_empty_at: true,
  water_empty_at: true,
});
export type SearchSpotRow = z.infer<typeof searchSpotRowSchema>;
