/** Search keeps its list of spots in memory and reads it again once it is this old (D-127): 5 * 60 * 1000 ms, 5 minutes. */
export const SEARCH_REFRESH_INTERVAL_MS = 300_000;

/** At most this many spots answer one search. */
export const SEARCH_RESULTS_LIMIT = 20;
