import { z } from 'zod';
import { latitudeSchema, longitudeSchema, mapBoxSchema } from './spot.schema';

/** A number in a query string: `z.coerce.number()` alone would turn an empty text into 0. */
const queryNumber = z.string().trim().min(1).pipe(z.coerce.number());

/** The phone's position of a read (R-03), sent with the request and never stored (D-47). */
const positionFields = {
  lat: queryNumber.pipe(latitudeSchema).optional(),
  lng: queryNumber.pipe(longitudeSchema).optional(),
  accuracy_m: queryNumber.pipe(z.number().positive()).optional(),
};

interface PositionFields {
  lat?: number;
  lng?: number;
  accuracy_m?: number;
}

/** `lat` and `lng` come together, and `accuracy_m` only with them. */
const isWholePosition = ({ lat, lng, accuracy_m }: PositionFields): boolean =>
  (lat === undefined) === (lng === undefined) && (accuracy_m === undefined || lat !== undefined);

const positionOf = ({ lat, lng, accuracy_m }: PositionFields) =>
  lat === undefined || lng === undefined ? undefined : { lat, lng, accuracy_m };

/** `bbox=south,west,north,east` in degrees. */
const boxField = z
  .string()
  .transform((text) => text.split(','))
  .pipe(z.tuple([queryNumber, queryNumber, queryNumber, queryNumber]))
  .transform(([south, west, north, east]) => ({ south, west, north, east }))
  .pipe(mapBoxSchema);

/** The query of `GET /spots` (docs/API.md): the box and, optionally, the phone's position. */
export const spotsQuerySchema = z
  .object({ bbox: boxField, ...positionFields })
  .refine(isWholePosition)
  .transform((query) => ({ box: query.bbox, position: positionOf(query) }));

/** The query of `GET /spots/{id}`: only the phone's position. */
export const spotQuerySchema = z
  .object(positionFields)
  .refine(isWholePosition)
  .transform((query) => ({ position: positionOf(query) }));
