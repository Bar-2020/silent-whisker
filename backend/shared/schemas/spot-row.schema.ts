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
});
export type SpotRow = z.infer<typeof spotRowSchema>;
