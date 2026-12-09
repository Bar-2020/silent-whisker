// The Israeli grid to GPS, through `proj4` (D-141). Imports carry their `.ts` extension, so the city
// list script can run this file as it is.
import proj4 from 'proj4';
import { ITM_PROJECTION } from '../constants/geo.ts';
import type { GeoPoint } from './great-circle-distance.ts';

const grid = proj4(ITM_PROJECTION, 'WGS84');

/** `x` is the easting and `y` the northing, in metres. */
export function itmToPoint(x: number, y: number): GeoPoint {
  const [lng, lat] = grid.forward([x, y]);
  return { lat, lng };
}
