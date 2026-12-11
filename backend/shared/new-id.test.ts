import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { ID_ALPHABET, ID_RANDOM_CHARACTERS, ID_TIME_CHARACTERS } from '../../shared/constants/ids';
import type { newId as newIdOfModule } from './new-id';

// DATA-05, D-54: every id the app makes is a ULID, so sorting by id sorts by time (docs/DATA.md, Keys)

let newId: typeof newIdOfModule;

/** A new module each time, so an id made in an earlier test cannot be the one that a later id must follow. */
beforeEach(async () => {
  vi.resetModules();
  ({ newId } = await import('./new-id'));
});

afterEach(() => {
  vi.useRealTimers();
});

const ID_LENGTH = ID_TIME_CHARACTERS + ID_RANDOM_CHARACTERS;
const BASE = ID_ALPHABET.length;

/** The milliseconds a ULID's first characters write, most significant first. */
const timeOf = (id: string): number =>
  Array.from(id.slice(0, ID_TIME_CHARACTERS)).reduce(
    (total, letter) => total * BASE + ID_ALPHABET.indexOf(letter),
    0
  );

const NOW_MS = Date.parse('2026-12-10T12:00:00.000Z');
const IDS_IN_ONE_MS = 10_000;

describe('newId makes a ULID (DATA-05, D-54)', () => {
  it('is 26 characters of Crockford base32', () => {
    const id = newId(NOW_MS);

    expect(id).toHaveLength(ID_LENGTH);
    expect(Array.from(id).every((letter) => ID_ALPHABET.includes(letter))).toBe(true);
  });

  it('starts with the time in milliseconds it was given', () => {
    expect(timeOf(newId(NOW_MS))).toBe(NOW_MS);
    expect(timeOf(newId(NOW_MS + 1))).toBe(NOW_MS + 1);
  });

  it('starts with the time of the clock when it is given none', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(NOW_MS));

    expect(timeOf(newId())).toBe(NOW_MS);
  });

  it('writes the time at the very start of the clock as ten zeros', () => {
    expect(newId(0).slice(0, ID_TIME_CHARACTERS)).toBe(ID_ALPHABET[0].repeat(ID_TIME_CHARACTERS));
  });
});

describe('ids made in one millisecond (DATA-05, D-54)', () => {
  // DATA-05: 10,000 ids made in one millisecond are unique and sorted by time
  it('are unique, and each is greater than the one before it', () => {
    const ids = Array.from({ length: IDS_IN_ONE_MS }, () => newId(NOW_MS));

    expect(new Set(ids).size).toBe(IDS_IN_ONE_MS);
    for (let index = 1; index < ids.length; index += 1) {
      expect(ids[index] > ids[index - 1], `id ${String(index)} after id ${String(index - 1)}`).toBe(
        true
      );
    }
    expect(ids.toSorted()).toEqual(ids);
  });

  it('all keep the time they were made at, and the right length', () => {
    const ids = Array.from({ length: IDS_IN_ONE_MS }, () => newId(NOW_MS));

    expect(ids.every((id) => id.length === ID_LENGTH && timeOf(id) === NOW_MS)).toBe(true);
  });
});

describe('ids made over many milliseconds (DATA-05, D-54)', () => {
  const MILLISECONDS = 40;
  const IDS_EACH = 250;

  // The random part of a later millisecond may be smaller: the time decides
  it('sort in the order they were made, whatever their random parts', () => {
    const ids = Array.from({ length: MILLISECONDS }, (_, ms) =>
      Array.from({ length: IDS_EACH }, () => newId(NOW_MS + ms))
    ).flat();

    expect(new Set(ids).size).toBe(MILLISECONDS * IDS_EACH);
    expect(ids.toSorted()).toEqual(ids);
  });

  // Two Lambda instances never meet: the chance part (16 characters of it) is what keeps their ids apart
  it('are not the same in two instances that never met', async () => {
    const first = newId(NOW_MS);
    vi.resetModules();
    const { newId: otherInstance } = await import('./new-id');

    expect(otherInstance(NOW_MS)).not.toBe(first);
  });
});
