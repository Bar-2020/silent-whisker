import { describe, expect, it } from 'vite-plus/test';
import { CAN_SEE_SPOT_CASES } from '../shared/__tests__/can-see-spot-table';
import { NEED_COLOR_CASES, NOW } from '../shared/__tests__/need-colors-table';
import { canSeeSpot } from '../shared/spots/can-see-spot';
import { needColors } from '../shared/spots/need-colors';

// SPOT-06, D-14, D-17, D-19
describe('needColors against the golden table', () => {
  it.each(NEED_COLOR_CASES)('$name', ({ spot, food, water, worst }) => {
    expect(needColors(spot, new Date(NOW))).toEqual({ food, water, worst });
  });
});

// SPOT-34, SPOT-03, SPOT-04, SPOT-05, R-03, R-27, D-47, D-118, D-135
describe('canSeeSpot against the golden table', () => {
  it.each(CAN_SEE_SPOT_CASES)('$name', ({ spot, viewer, visible }) => {
    expect(canSeeSpot(spot, viewer, new Date(NOW))).toBe(visible);
  });
});
