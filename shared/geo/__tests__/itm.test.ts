import { describe, expect, it } from 'vite-plus/test';
import { ISRAEL_BOUNDS } from '../../constants/municipal';
import { greatCircleDistanceMeters } from '../great-circle-distance';
import { itmToPoint } from '../itm';

// IMP-09, D-34, D-141: the Israeli grid (ITM) to GPS, for a city's file and the city list job

/** The row's own tolerance: within 5 m of the reference. */
const TOLERANCE_M = 5;

const insideIsrael = ({ lat, lng }: { lat: number; lng: number }) =>
  lat >= ISRAEL_BOUNDS.south &&
  lat <= ISRAEL_BOUNDS.north &&
  lng >= ISRAEL_BOUNDS.west &&
  lng <= ISRAEL_BOUNDS.east;

describe('itmToPoint', () => {
  it.each([
    ["a Tel Aviv station, on the city's own server", 178674.5, 666655.6, 32.092482, 34.772426],
    ['the city hall of Tel Aviv', 179441, 665368, 32.0809, 34.7806],
    ['the city hall of Jerusalem', 221271, 631702, 31.778, 35.2236],
    ['the city hall of Eilat', 194982, 385575, 29.5577, 34.9519],
  ])('puts %s within 5 m of its reference', (_name, x, y, lat, lng) => {
    const point = itmToPoint(x, y);

    expect(greatCircleDistanceMeters(point, { lat, lng })).toBeLessThanOrEqual(TOLERANCE_M);
    expect(insideIsrael(point)).toBe(true);
  });

  it('answers latitude and longitude, not the other way round', () => {
    const { lat, lng } = itmToPoint(178674.5, 666655.6);

    expect(lat).toBeCloseTo(32.09, 1);
    expect(lng).toBeCloseTo(34.77, 1);
  });

  it('puts a point with x and y swapped outside Israel, where the import refuses it', () => {
    expect(insideIsrael(itmToPoint(666655.6, 178674.5))).toBe(false);
    expect(insideIsrael(itmToPoint(665368, 179441))).toBe(false);
  });

  it.each([
    ['the origin of the numbers', 0, 0],
    ['a point east of Israel', 900000, 700000],
    ['a point far south of Israel', 200000, 0],
  ])('puts %s outside Israel', (_name, x, y) => {
    expect(insideIsrael(itmToPoint(x, y))).toBe(false);
  });
});
