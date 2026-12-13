import { z } from 'zod';
import { SPOT_NAME_MAX_LENGTH } from '../constants/spot';
import { countCharacters } from '../text';
import { latitudeSchema, longitudeSchema } from './spot.schema';

/**
 * Trimmed and at most 60 characters (R-41). A missing or blank name passes here: the route answers
 * `NAME_REQUIRED` for it, which is not `INVALID_INPUT`.
 */
const nameField = z
  .string()
  .trim()
  .refine((text) => countCharacters(text) <= SPOT_NAME_MAX_LENGTH)
  .optional();

/**
 * The body of `POST /spots` (docs/API.md): a typed address, or the phone's position ("my location").
 * With both, the address wins; a blank address is no address. `accuracy_m` is optional here because
 * a missing or vague one is `LOCATION_REQUIRED`, which the route decides. Any other field is dropped.
 */
export const spotCreateSchema = z.union([
  z.object({ name: nameField, address: z.string().trim().min(1) }),
  z.object({
    name: nameField,
    lat: latitudeSchema,
    lng: longitudeSchema,
    accuracy_m: z.number().positive().optional(),
  }),
]);
export type SpotCreate = z.infer<typeof spotCreateSchema>;
