import { ID_ALPHABET, ID_RANDOM_CHARACTERS, ID_TIME_CHARACTERS } from '../../shared/constants/ids';

// A ULID (docs/DATA.md, Keys): the time first, so sorting by id sorts by time.

const BASE = ID_ALPHABET.length;
let lastTime = -1;
let lastChance: number[] = [];

/** 256 is a multiple of 32, so a byte taken `% BASE` is unbiased. */
const freshChance = (): number[] =>
  Array.from(crypto.getRandomValues(new Uint8Array(ID_RANDOM_CHARACTERS)), (byte) => byte % BASE);

/** The digits plus one, carrying left; 32 to the 16th ids in one millisecond is not a thing that happens. */
function increment(digits: number[]): number[] {
  const next = [...digits];
  for (let place = next.length - 1; place >= 0; place -= 1) {
    if (next[place] < BASE - 1) {
      next[place] += 1;
      return next;
    }
    next[place] = 0;
  }
  throw new RangeError('Too many ids in one millisecond');
}

function timePart(ms: number): string {
  let rest = ms;
  let text = '';
  for (let place = 0; place < ID_TIME_CHARACTERS; place += 1) {
    text = ID_ALPHABET.charAt(rest % BASE) + text;
    rest = Math.floor(rest / BASE);
  }
  return text;
}

/**
 * A new id. Within one millisecond each id is greater than the one before, and one never goes below
 * an earlier one if the clock steps back.
 */
export function newId(nowMs = Date.now()): string {
  const time = Math.max(nowMs, lastTime);
  lastChance = time === lastTime ? increment(lastChance) : freshChance();
  lastTime = time;
  return timePart(time) + lastChance.map((digit) => ID_ALPHABET.charAt(digit)).join('');
}
