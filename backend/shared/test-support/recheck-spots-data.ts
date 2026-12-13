import { MS_PER_SECOND } from '../../../shared/constants/cost';
import type { SpotRow } from '../schemas/spot-row.schema';
import type { CommandRecord } from './fake-database';
import { customRow, type Item, SPOTS } from './read-spots-fakes';
import { START_MS, type World } from './write-spots-fakes';

/** The made-up spots of the re-check job's tests (docs/API.md "Create a spot", D-126, COST-10). */

/** A custom spot `in_moderation` that was made `secondsAgo` before the clock of the test starts: bigger is older. */
export const waiting = (
  spot_name: string,
  secondsAgo: number,
  over: Partial<SpotRow> = {}
): SpotRow =>
  customRow({
    spot_name,
    spot_status: 'in_moderation',
    created_at: new Date(START_MS - secondsAgo * MS_PER_SECOND).toISOString(),
    ...over,
  });

/** What the schedule sends: the job reads none of it. */
export const SCHEDULE_EVENT = {
  version: '0',
  'detail-type': 'Scheduled Event',
  source: 'aws.events',
  detail: {},
};

/** The stored row of a spot, as the job left it. */
export const storedRow = (world: World, spot: SpotRow): Item => {
  const row = world.db.spots.get(spot.spot_id);
  if (row === undefined) throw new Error(`the spot ${spot.spot_id} is gone`);
  return row;
};

export const statusOf = (world: World, spot: SpotRow): unknown =>
  storedRow(world, spot).spot_status;

/** The spot ids that an `UpdateItem` of the `spots` table named, in order. */
export const updatedSpotIds = (commands: CommandRecord[]): string[] =>
  commands
    .filter((command) => command.kind === 'update' && command.table === SPOTS)
    .map((command) => String(command.input.Key?.spot_id));

/** How many times the name was the text of a check. */
export const timesAsked = (asked: string[], name: string): number =>
  asked.filter((text) => text === name).length;

/** `count` spots made one second apart, the first the oldest, named `<prefix> 1`, `<prefix> 2` and so on. */
export const queueOf = (count: number, prefix = 'חתולים'): SpotRow[] =>
  Array.from({ length: count }, (_, index) =>
    waiting(`${prefix} ${String(index + 1)}`, count - index)
  );
