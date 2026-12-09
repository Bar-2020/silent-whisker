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

/** EPSG:2039, the Israeli grid (ITM) that a city's file may use, with its shift to GPS, for `proj4`. */
export const ITM_PROJECTION =
  '+proj=tmerc +lat_0=31.7343936111111 +lon_0=35.2045169444444 +k=1.0000067 +x_0=219529.584 +y_0=626907.39 +ellps=GRS80 +towgs84=-24.0024,-17.1032,-17.8444,-0.33009,-1.85269,1.66969,5.4248 +units=m +no_defs';
