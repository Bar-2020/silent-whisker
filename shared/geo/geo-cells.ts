import {
  BINARY_RADIX,
  GEOHASH_ALPHABET,
  GEOHASH_AXES,
  GEO_CELL_LENGTH,
  MAP_MAX_CELLS,
  MAX_LATITUDE,
  MAX_LONGITUDE,
} from '../constants/geo';
import type { MapBox } from '../schemas/spot.schema';
import type { GeoPoint } from './great-circle-distance';

// A geohash cell is a square in a grid: its string is the column and row bits taken in turn,
// longitude first. Working with column and row numbers lets one rounding rule decide both which
// cell a spot is in and which cells a box covers.
const BITS_PER_CHAR = Math.log2(GEOHASH_ALPHABET.length);
const BITS = GEO_CELL_LENGTH * BITS_PER_CHAR;
const COLUMN_BITS = Math.ceil(BITS / GEOHASH_AXES);
const ROW_BITS = BITS - COLUMN_BITS;

/** A point on a cell's edge belongs to the higher cell; the very last edge, to the last cell. */
const indexOf = (degrees: number, max: number, bits: number): number => {
  const count = 1 << bits;
  return Math.min(count - 1, Math.floor(((degrees + max) / (max + max)) * count));
};
const columnOf = (lng: number) => indexOf(lng, MAX_LONGITUDE, COLUMN_BITS);
const rowOf = (lat: number) => indexOf(lat, MAX_LATITUDE, ROW_BITS);

function hashOf(column: number, row: number): string {
  const columnBits = column.toString(BINARY_RADIX).padStart(COLUMN_BITS, '0');
  const rowBits = row.toString(BINARY_RADIX).padStart(ROW_BITS, '0');
  const bits = Array.from(columnBits, (bit, i) => bit + rowBits.charAt(i)).join('');
  return Array.from({ length: GEO_CELL_LENGTH }, (_, i) => {
    const group = bits.slice(i * BITS_PER_CHAR, (i + 1) * BITS_PER_CHAR);
    return GEOHASH_ALPHABET.charAt(parseInt(group, BINARY_RADIX));
  }).join('');
}

/** The `geo_cell` of a point. */
export const geoCellOfPoint = ({ lat, lng }: GeoPoint): string => hashOf(columnOf(lng), rowOf(lat));

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** Every cell the box touches, or `undefined` above the limit (`AREA_TOO_LARGE`, D-121). */
export function geoCellsCoveringMapBox({ south, west, north, east }: MapBox): string[] | undefined {
  const [left, right] = [columnOf(west), columnOf(east)];
  const [bottom, top] = [rowOf(south), rowOf(north)];
  // Counted before any list is made: a box of the whole world has millions of cells.
  if ((right - left + 1) * (top - bottom + 1) > MAP_MAX_CELLS) return undefined;
  return range(left, right).flatMap((column) =>
    range(bottom, top).map((row) => hashOf(column, row))
  );
}
