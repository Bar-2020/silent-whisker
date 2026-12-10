import type { SearchSpotRow } from '../shared/schemas/spot-row.schema';

/** A spot of the list search keeps in memory: its row, and its name in the form names are compared in. */
export interface SearchEntry {
  readonly row: SearchSpotRow;
  readonly prepared: string;
}
