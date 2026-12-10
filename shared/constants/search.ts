/** Search keeps its list of spots in memory and reads it again once it is this old (D-127). */
export const SEARCH_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

/** At most this many spots answer one search. */
export const SEARCH_RESULTS_LIMIT = 20;
