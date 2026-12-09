import { EARTH_RADIUS_M, MAX_LONGITUDE } from '../constants/geo';

/** A point on the Earth, in degrees. */
export interface GeoPoint {
  readonly lat: number;
  readonly lng: number;
}

const radians = (degrees: number): number => (degrees * Math.PI) / MAX_LONGITUDE;

/**
 * The great-circle distance. This form (not the arc cosine one) stays exact for points a metre
 * apart, which the 150 m rule needs, and for points on both sides of the date line or by a pole.
 */
export function greatCircleDistanceMeters(from: GeoPoint, to: GeoPoint): number {
  const lat1 = radians(from.lat);
  const lat2 = radians(to.lat);
  const turn = radians(to.lng - from.lng);
  const across = Math.cos(lat2) * Math.sin(turn);
  const along = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(turn);
  const dot = Math.sin(lat1) * Math.sin(lat2) + Math.cos(lat1) * Math.cos(lat2) * Math.cos(turn);
  return EARTH_RADIUS_M * Math.atan2(Math.hypot(across, along), dot);
}
