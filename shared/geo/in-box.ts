// Only type imports, so Node runs this file as it is for `scripts/build-cities.ts`.
import type { MapBox } from '../schemas/spot.schema';
import type { GeoPoint } from './great-circle-distance';

/** Whether a point is in the box, its edges included; false for a point that is not a number too. */
export const checkIfInMapBox = (
  { lat, lng }: GeoPoint,
  { south, west, north, east }: MapBox
): boolean => lat >= south && lat <= north && lng >= west && lng <= east;
