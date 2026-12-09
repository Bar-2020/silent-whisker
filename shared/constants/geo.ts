/** `geo_cell` is the geohash cut to this length: squares of about 4 by 5 km in Israel (D-121). */
export const GEO_CELL_LENGTH = 5;

/** A map box may cover this many cells; one more is `AREA_TOO_LARGE` (D-121). */
export const MAP_MAX_CELLS = 9;

/** The geohash standard: 32 characters, so 5 bits each, taken from two axes in turn. */
export const GEOHASH_ALPHABET = '0123456789bcdefghjkmnpqrstuvwxyz';
export const GEOHASH_AXES = 2;
export const BINARY_RADIX = 2;

export const MAX_LATITUDE = 90;
export const MAX_LONGITUDE = 180;

/** The Earth's mean radius. */
export const EARTH_RADIUS_M = 6_371_008.8;
