/** What a spot waits for, or how it ended (D-118). */
export const SPOT_STATUSES = [
  'in_moderation',
  'awaiting_admin',
  'approved',
  'rejected',
  'removed',
] as const;

/** The `data_source` of a custom spot; a city station's is its municipal source id. */
export const CUSTOM_SPOT_DATA_SOURCE = 'user';

/** How a station's point was found (docs/SOURCES.md); `geocoded` shows as "approximate". */
export const POINT_PRECISIONS = ['source_point', 'geocoded', 'manual'] as const;

export const FEEDING_AMOUNTS = ['full', 'partial'] as const;

/** From least to most urgent: a spot takes the later of its food and water colours (D-17). */
export const NEED_COLORS = ['grey', 'green', 'orange', 'red'] as const;

/** How long a feeding or water log keeps a spot supplied (D-14, D-16). */
export const FOOD_WINDOW_HOURS = { full: 24, partial: 12 } as const;
export const WATER_WINDOW_HOURS = 24;

/** Orange from this fraction of the window, red from the whole of it (D-14). */
export const ORANGE_FROM_WINDOW_FRACTION = 0.75;

export const MS_PER_HOUR = 60 * 60 * 1000;

/** The creator still sees a rejected spot this long after `reviewed_at` (D-118). */
export const REJECTED_SPOT_CREATOR_VISIBLE_MS = 7 * 24 * MS_PER_HOUR;

/** A spot's name, in characters (R-41, D-142). */
export const SPOT_NAME_MAX_LENGTH = 60;
