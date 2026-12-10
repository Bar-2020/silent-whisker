import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { z } from 'zod';
import { MS_PER_SECOND } from '../../shared/constants/cost';
import { SEARCH_REFRESH_INTERVAL_MS, SEARCH_RESULTS_LIMIT } from '../../shared/constants/search';
import {
  KITTENS_SEEN_DURATION_MS,
  MS_PER_HOUR,
  SPOT_NAME_MAX_LENGTH,
} from '../../shared/constants/spot';
import { spotSearchResponseSchema } from '../../shared/schemas/spot-search.schema';
import {
  ADMIN_ID,
  adminRow,
  bodyOf,
  callsOtherThanReads,
  claimsOf,
  customRow,
  type FakeTables,
  GREEN,
  GREY,
  HERE,
  installFakeTables,
  MEMBER_ID,
  memberRow,
  moved,
  msAgo,
  NOW,
  NOW_MS,
  ORANGE,
  OTHER_MEMBER_ID,
  putSpot,
  putUser,
  readEvent,
  RED,
  SEARCH_INDEX,
  SPOTS,
  spotsTableCalls,
  stationRow,
  USERS,
} from '../shared/test-support/read-spots-fakes';
import type { handler as handlerOfModule } from './handler';

// GET /api/search?q= : spots by name, in all of Israel, from a list kept in memory (D-127, D-143)

let handler: typeof handlerOfModule;
let tables: FakeTables;

beforeEach(async () => {
  process.env.USERS_TABLE = USERS;
  process.env.SPOTS_TABLE = SPOTS;
  vi.resetModules();
  ({ handler } = await import('./handler'));
  tables = installFakeTables();
  putUser(tables, memberRow());
  putUser(tables, memberRow({ user_id: OTHER_MEMBER_ID }));
  putUser(tables, adminRow());
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** `GET /search?q=` as `caller`, with any other query parameters given. */
const search = (q: string | undefined, caller = MEMBER_ID, more: Record<string, string> = {}) =>
  handler(
    readEvent({
      claims: claimsOf(caller),
      query: { ...(q === undefined ? {} : { q }), ...more },
    })
  );

function resultsOf(result: { statusCode: number; body: string }) {
  expect(result.statusCode).toBe(200);
  return spotSearchResponseSchema.parse(bodyOf(result)).spots;
}

/** The answer as it is on the wire: whatever it holds, not only what the result schema knows. */
const rawAnswerSchema = z.record(z.string(), z.unknown());

/** The names a search found, in the order of the answer. */
const namesOf = (result: { statusCode: number; body: string }): string[] =>
  resultsOf(result).map((spot) => spot.spot_name);

const found = async (q: string, caller = MEMBER_ID, more: Record<string, string> = {}) =>
  namesOf(await search(q, caller, more));

const refused = async (q: string | undefined, more: Record<string, string> = {}) => {
  const result = await search(q, MEMBER_ID, more);
  expect(result.statusCode).toBe(400);
  expect(bodyOf(result)).toEqual({ code: 'INVALID_INPUT' });
};

/** Another member of Israel, whose spots the others look for. */
const THIRD_MEMBER = 'member-3';

describe('a name found as the member types it, in three languages (SPOT-20, SPOT-32, D-127)', () => {
  const NAMES = [
    'גן מאיר',
    'פארק הירקון',
    'שָׁלוֹם עליכם',
    'מלך ישראל',
    'حديقة الاستقلال',
    'مدرسة النور',
    'أحمد شوقي',
    'Парк Горького',
    'Ёлочный рынок',
    'Cat Corner',
    "Be'er Park",
  ];

  beforeEach(() => {
    for (const spot_name of NAMES) putSpot(tables, stationRow({ spot_name }));
  });

  // SPOT-20, SPOT-32, D-127
  it.each([
    ['a name in Hebrew, by its start', 'גן', ['גן מאיר']],
    ['a name in Hebrew, by a part of it', 'ירקון', ['פארק הירקון']],
    ['a name in Hebrew, by all of it', 'פארק הירקון', ['פארק הירקון']],
    ['a Hebrew name with vowel marks, by the plain letters', 'שלום', ['שָׁלוֹם עליכם']],
    ['a Hebrew name of plain letters, by vowel marks', 'שָׁלוֹם', ['שָׁלוֹם עליכם']],
    ['a Hebrew final letter, by the plain one', 'מלכ', ['מלך ישראל']],
    ['a Hebrew plain letter, by the final one', 'מלך', ['מלך ישראל']],
    ['a name in Arabic, by a part of it', 'الاستقلال', ['حديقة الاستقلال']],
    ['an Arabic ta marbuta, by the ha', 'مدرسه', ['مدرسة النور']],
    ['an Arabic ha, by the ta marbuta', 'مدرسة', ['مدرسة النور']],
    ['an Arabic hamza on an alef, by the plain alef', 'احمد', ['أحمد شوقي']],
    ['a name in Russian, in small letters', 'горького', ['Парк Горького']],
    ['a name in Russian, in capitals', 'ГОРЬКОГО', ['Парк Горького']],
    ['a Russian yo, by ye', 'елочный', ['Ёлочный рынок']],
    ['a Russian ye, by yo', 'ёлочный', ['Ёлочный рынок']],
    ['a Latin name, in capitals', 'CORNER', ['Cat Corner']],
    ['a Latin name, by a part of two words', 't cor', ['Cat Corner']],
    ['a Latin name, with its space', 'cat corner', ['Cat Corner']],
    ['an apostrophe, as it is typed', "be'er", ["Be'er Park"]],
    ['a query with spaces around it', '   גן   ', ['גן מאיר']],
    ['a name nothing holds', 'qqqzzz', []],
    ['a name in another language that nothing holds', 'ניקוד', []],
  ])('finds %s', async (_name, q, expected) => {
    expect(await found(q)).toEqual(expected);
  });
});

describe('who finds which spot (SPOT-20, SPOT-09, R-03, D-127, D-135)', () => {
  const EILAT = { lat: 29.5577, lng: 34.9519 };
  const METULA = { lat: 33.278, lng: 35.5731 };

  // names that sort in this order, so the answers below read as lists
  const spots = {
    green: customRow({ created_by: THIRD_MEMBER, spot_name: 'cats a green', ...GREEN }),
    grey: customRow({ created_by: THIRD_MEMBER, spot_name: 'cats b grey', ...GREY }),
    inactive: customRow({
      created_by: THIRD_MEMBER,
      spot_name: 'cats c inactive red',
      active: false,
      ...RED,
    }),
    mine: customRow({ created_by: MEMBER_ID, spot_name: 'cats d mine, grey', ...GREY }),
    orange: customRow({ created_by: THIRD_MEMBER, spot_name: 'cats e orange', ...ORANGE }),
    red: customRow({ created_by: THIRD_MEMBER, spot_name: 'cats f red', ...RED }),
    south: stationRow({ spot_name: 'cats g station, Eilat', ...EILAT, ...GREY }),
    north: stationRow({ spot_name: 'cats h station, Metula', ...METULA, ...GREEN }),
    stationInactive: stationRow({ spot_name: 'cats i station, inactive', active: false }),
  };

  beforeEach(() => {
    for (const row of Object.values(spots)) putSpot(tables, row);
  });

  // SPOT-20, R-03, D-127, D-135: the member who made 'mine'
  it('gives a member the stations of all of Israel, their own spots and the custom spots that are red or orange', async () => {
    expect(await found('cats')).toEqual([
      'cats d mine, grey',
      'cats e orange',
      'cats f red',
      'cats g station, Eilat',
      'cats h station, Metula',
      'cats i station, inactive',
    ]);
  });

  // SPOT-20, R-03, D-127: another member: not the first member's own grey spot
  it('gives another member the same, without the grey spot of the first', async () => {
    expect(await found('cats', OTHER_MEMBER_ID)).toEqual([
      'cats e orange',
      'cats f red',
      'cats g station, Eilat',
      'cats h station, Metula',
      'cats i station, inactive',
    ]);
  });

  // SPOT-20, D-127: an admin finds every approved spot
  it('gives an admin every approved spot', async () => {
    expect(await found('cats', ADMIN_ID)).toEqual([
      'cats a green',
      'cats b grey',
      'cats c inactive red',
      'cats d mine, grey',
      'cats e orange',
      'cats f red',
      'cats g station, Eilat',
      'cats h station, Metula',
      'cats i station, inactive',
    ]);
  });

  // SPOT-20, SPOT-09, R-03, D-127: a spot R-03 hides is found by no phrase of its name
  it.each(['cats a green', 'cats b grey', 'green', 'grey', 'inactive red', 'cats c'])(
    'never finds the hidden spots of someone else for a member, by %s',
    async (q) => {
      const names = await found(q);

      expect(names).not.toContain('cats a green');
      expect(names).not.toContain('cats b grey');
      expect(names).not.toContain('cats c inactive red');
    }
  );

  // SPOT-20, R-03, D-127, D-47: a position typed in the request cannot be checked, so search reads none
  it('reads no position: a lat, a lng and an accuracy next to a hidden spot reveal nothing', async () => {
    const plain = await search('cats');
    const withPosition = await search('cats', MEMBER_ID, {
      lat: String(spots.grey.lat),
      lng: String(spots.grey.lng),
      accuracy_m: '5',
    });
    const withNonsense = await search('cats', MEMBER_ID, {
      lat: 'north',
      lng: '999',
      accuracy_m: '-1',
    });

    expect(withPosition.body).toBe(plain.body);
    expect(withNonsense.body).toBe(plain.body);
    expect(
      await found('cats b grey', MEMBER_ID, {
        lat: String(spots.grey.lat),
        lng: String(spots.grey.lng),
      })
    ).toEqual([]);
  });

  // SPOT-20, D-88: spots only; the places of the geocoder are searched on the phone
  it('answers spots only, also with places=1', async () => {
    const result = await search('cats', MEMBER_ID, { places: '1' });

    expect(Object.keys(rawAnswerSchema.parse(bodyOf(result)))).toEqual(['spots']);
    expect(result.body).toBe((await search('cats')).body);
  });

  // SPOT-20: an admin's search is no wider for what the request says
  it('is not widened by is_admin, user_id or status in the query', async () => {
    const plain = await search('cats', OTHER_MEMBER_ID);

    const crafted = await search('cats', OTHER_MEMBER_ID, {
      is_admin: 'true',
      user_id: ADMIN_ID,
      created_by: THIRD_MEMBER,
      status: 'all',
    });

    expect(crafted.body).toBe(plain.body);
  });

  // SPOT-20, SPOT-41: the stations are far apart and a no-match is an empty list
  it('answers a list that is empty, with a 200, for a name that nothing holds', async () => {
    const result = await search('no such name anywhere');

    expect(result.statusCode).toBe(200);
    expect(bodyOf(result)).toEqual({ spots: [] });
  });

  // SPOT-20: the answer holds what a row of results needs and not the position of a member or a creator
  it('gives exactly the fields of a result and no other', async () => {
    const result = await search('cats e orange');

    const [only] = z
      .object({ spots: z.array(z.record(z.string(), z.unknown())) })
      .parse(bodyOf(result)).spots;
    expect(Object.keys(only).toSorted()).toEqual([
      'kittens_seen',
      'lat',
      'lng',
      'spot_id',
      'spot_name',
    ]);
    expect(only).toEqual({
      spot_id: spots.orange.spot_id,
      spot_name: spots.orange.spot_name,
      lat: spots.orange.lat,
      lng: spots.orange.lng,
      kittens_seen: false,
    });
    expect(result.body).not.toContain(THIRD_MEMBER);
  });
});

describe('only an approved spot is found (SPOT-40, R-27, D-118, D-127)', () => {
  const approved = customRow({ spot_name: 'cats approved', ...RED });
  const others = [
    customRow({ spot_name: 'cats in_moderation', spot_status: 'in_moderation', ...RED }),
    customRow({ spot_name: 'cats awaiting_admin', spot_status: 'awaiting_admin', ...RED }),
    customRow({
      spot_name: 'cats rejected',
      spot_status: 'rejected',
      reviewed_at: msAgo(MS_PER_HOUR),
      ...RED,
    }),
    customRow({ spot_name: 'cats removed', spot_status: 'removed', ...RED }),
    stationRow({ spot_name: 'cats removed station', spot_status: 'removed' }),
    stationRow({ spot_name: 'cats awaiting station', spot_status: 'awaiting_admin' }),
  ];

  beforeEach(() => {
    for (const row of [approved, ...others]) putSpot(tables, row);
  });

  // SPOT-40, R-27, D-118
  it.each([
    ['the creator', MEMBER_ID],
    ['an admin', ADMIN_ID],
    ['another member', OTHER_MEMBER_ID],
  ])('finds only the approved spot, for %s', async (_who, caller) => {
    expect(await found('cats', caller)).toEqual(['cats approved']);
  });

  // SPOT-40, SPOT-33, D-143: the list comes from the index of the approved spots, and from nothing else
  it('reads the list from the spot_status index, asking for approved only', async () => {
    await search('cats');

    expect(tables.queries).toEqual([{ index: SEARCH_INDEX, key: 'approved' }]);
    expect(spotsTableCalls()).toBe(1);
    expect(callsOtherThanReads()).toBe(0);
  });
});

describe('the query (SPOT-41, D-127, R-41)', () => {
  const A_NAME_OF_60 = 'א'.repeat(SPOT_NAME_MAX_LENGTH);

  // SPOT-41, D-127
  it.each([
    ['no q at all', undefined],
    ['an empty q', ''],
    ['spaces only', '    '],
    ['tabs and line breaks only', '\t\n \r'],
    ['61 characters', 'a'.repeat(SPOT_NAME_MAX_LENGTH + 1)],
    ['61 Hebrew letters', `${A_NAME_OF_60}ב`],
    ['61 emoji', '🐱'.repeat(SPOT_NAME_MAX_LENGTH + 1)],
    ['61 characters with spaces around them', `  ${'a'.repeat(SPOT_NAME_MAX_LENGTH + 1)}  `],
    ['1,000 characters', 'a'.repeat(1000)],
    ['100,000 characters', 'a'.repeat(100_000)],
  ])('refuses %s with INVALID_INPUT', async (_name, q) => {
    await refused(q);
    expect(spotsTableCalls()).toBe(0);
  });

  // SPOT-41, R-41: 1 and 60 are in, counted in characters, after trimming
  it.each([
    ['1 character', 'a'],
    ['60 characters', 'a'.repeat(SPOT_NAME_MAX_LENGTH)],
    ['60 Hebrew letters', A_NAME_OF_60],
    ['60 emoji', '🐱'.repeat(SPOT_NAME_MAX_LENGTH)],
    ['60 characters with spaces around them', `   ${'a'.repeat(SPOT_NAME_MAX_LENGTH)}   `],
  ])('takes %s', async (_name, q) => {
    const result = await search(q);

    expect(result.statusCode).toBe(200);
  });

  // SPOT-41, R-41: a spot with the longest name is found by all of its name
  it('finds a spot by all 60 characters of its name', async () => {
    const name = `${'a'.repeat(SPOT_NAME_MAX_LENGTH - 1)}b`;
    putSpot(tables, stationRow({ spot_name: name }));

    expect(await found(name)).toEqual([name]);
    expect(await found(`${name}c`.slice(1))).toEqual([]);
  });

  // SPOT-41, D-127: a q twice reaches the route as one joined text or as two; either way it is no 500
  it.each([
    ['joined with a comma, as the API gateway gives it', { q: 'cats,dogs' }],
    ['with an empty second', { q: 'cats,' }],
  ])('answers a q twice, %s, with no 500', async (_name, query) => {
    putSpot(tables, stationRow({ spot_name: 'cats' }));

    const result = await handler(
      readEvent({ claims: claimsOf(MEMBER_ID), query, rawQuery: 'q=cats&q=dogs' })
    );

    expect([200, 400]).toContain(result.statusCode);
    expect(() => bodyOf(result)).not.toThrow();
  });

  // SPOT-41, D-127: the characters of a pattern are plain text that only a name holding them matches
  describe('the characters of a pattern', () => {
    const NAMES = [
      'a.*b',
      '(cat)',
      'back\\slash',
      '100%',
      '50% off',
      'x[1]',
      'y+z',
      'what?',
      '^caret$',
      'p|q',
      '{curly}',
      'under_score',
      'plain',
      'abc',
      'cat',
    ];
    beforeEach(() => {
      for (const spot_name of NAMES) putSpot(tables, stationRow({ spot_name }));
    });

    it.each([
      ['.*', ['a.*b']],
      ['.', ['a.*b']],
      ['*', ['a.*b']],
      ['(', ['(cat)']],
      [')', ['(cat)']],
      ['(cat', ['(cat)']],
      ['\\', ['back\\slash']],
      ['%', ['100%', '50% off']],
      ['[1]', ['x[1]']],
      ['[', ['x[1]']],
      ['+', ['y+z']],
      ['?', ['what?']],
      ['^', ['^caret$']],
      ['$', ['^caret$']],
      ['|', ['p|q']],
      ['{', ['{curly}']],
      ['_', ['under_score']],
      ['a.c', []],
    ])('matches only a name that holds %j', async (q, expected) => {
      expect(await found(q)).toEqual(expected);
    });
  });

  // SPOT-41, D-127, R-35: 25 spots whose names hold the text, some with kittens seen
  describe('25 spots that hold the text', () => {
    const number = (n: number) => String(n).padStart(2, '0');
    const TOTAL = SEARCH_RESULTS_LIMIT + 5;
    const ALL = Array.from({ length: TOTAL }, (_, index) => index + 1);
    /** Kittens seen: three recently, one a second inside the 14 days and one at the 14 days (not seen any more). */
    const KITTENS = [3, 6, 10, 17, 24];
    const NOT_ANY_MORE = 5;
    const ageOf = (n: number): number | undefined => {
      if (n === 6) return KITTENS_SEEN_DURATION_MS - MS_PER_SECOND;
      if (n === NOT_ANY_MORE) return KITTENS_SEEN_DURATION_MS;
      return KITTENS.includes(n) ? n * MS_PER_HOUR : undefined;
    };

    beforeEach(() => {
      for (const n of ALL) {
        const age = ageOf(n);
        putSpot(
          tables,
          stationRow({
            spot_name: `cat ${number(n)}`,
            ...(age === undefined ? {} : { kittens_seen_at: msAgo(age) }),
          })
        );
      }
    });

    it('answers at most the limit, the spots with kittens seen first, then by name', async () => {
      const expected = [...KITTENS, ...ALL.filter((n) => !KITTENS.includes(n))]
        .slice(0, SEARCH_RESULTS_LIMIT)
        .map((n) => `cat ${number(n)}`);

      const results = resultsOf(await search('cat'));

      expect(results.map((spot) => spot.spot_name)).toEqual(expected);
      expect(results).toHaveLength(SEARCH_RESULTS_LIMIT);
      expect(results.map((spot) => spot.kittens_seen)).toEqual(
        results.map((_, index) => index < KITTENS.length)
      );
    });

    // SPOT-41: "found" is decided by the name, not by the kittens
    it('does not count the kittens that are 14 days old, and does count those a second inside', async () => {
      const names = await found('cat');

      expect(names.indexOf(`cat ${number(6)}`)).toBeLessThan(KITTENS.length);
      expect(names.indexOf(`cat ${number(NOT_ANY_MORE)}`)).toBeGreaterThanOrEqual(KITTENS.length);
    });

    it.each([
      [SEARCH_RESULTS_LIMIT - 1, SEARCH_RESULTS_LIMIT - 1],
      [SEARCH_RESULTS_LIMIT, SEARCH_RESULTS_LIMIT],
      [SEARCH_RESULTS_LIMIT + 1, SEARCH_RESULTS_LIMIT],
    ])('answers %i spots that match, with %i of them', async (matching, answered) => {
      tables.spots.clear();
      for (const n of Array.from({ length: matching }, (_, index) => index + 1)) {
        putSpot(tables, stationRow({ spot_name: `cat ${number(n)}` }));
      }

      expect(await found('cat')).toHaveLength(answered);
    });

    it('matches a part of the names under the limit, the kittens first', async () => {
      // "cat 1" is in cat 10 to cat 19; of those 10 and 17 have kittens seen
      const names = await found('cat 1');

      expect(names).toEqual(
        [10, 17, 11, 12, 13, 14, 15, 16, 18, 19].map((n) => `cat ${number(n)}`)
      );
    });
  });
});

describe('kittens seen come first and are worked out at each request (SPOT-41, LOG-18, R-35, D-127)', () => {
  const TWO_MINUTES = 2 * 60 * MS_PER_SECOND;

  // LOG-18, R-35: the list is kept 5 minutes, the kittens are counted when the answer is made
  it('stops putting a spot first when its 14 days end inside the 5 minutes of the list, with no refresh', async () => {
    putSpot(
      tables,
      stationRow({
        spot_name: 'cat z',
        kittens_seen_at: msAgo(KITTENS_SEEN_DURATION_MS - TWO_MINUTES),
      })
    );
    putSpot(tables, stationRow({ spot_name: 'cat a' }));

    expect(await found('cat')).toEqual(['cat z', 'cat a']);
    vi.setSystemTime(NOW_MS + TWO_MINUTES - MS_PER_SECOND);
    expect(await found('cat')).toEqual(['cat z', 'cat a']);
    vi.setSystemTime(NOW_MS + TWO_MINUTES);
    expect(
      resultsOf(await search('cat')).map((spot) => [spot.spot_name, spot.kittens_seen])
    ).toEqual([
      ['cat a', false],
      ['cat z', false],
    ]);
    expect(tables.queries).toHaveLength(1);
  });
});

describe('the list kept in memory and read again every 5 minutes (SPOT-33, R-03, D-127, D-143)', () => {
  const at = (ms: number) => vi.setSystemTime(NOW_MS + ms);
  const readsOfSpots = () => tables.queries.length;

  // SPOT-33, D-127
  it('shows a new spot at the next refresh: not at 4 min 59 s, found at 5 min, and a request inside reads nothing', async () => {
    putSpot(tables, stationRow({ spot_name: 'cats old' }));
    expect(await found('cats')).toEqual(['cats old']);
    expect(readsOfSpots()).toBe(1);

    putSpot(tables, stationRow({ spot_name: 'cats new' }));
    at(SEARCH_REFRESH_INTERVAL_MS - MS_PER_SECOND);
    expect(await found('cats')).toEqual(['cats old']);
    expect(await found('cats', OTHER_MEMBER_ID)).toEqual(['cats old']);
    expect(readsOfSpots()).toBe(1);
    expect(spotsTableCalls()).toBe(1);

    at(SEARCH_REFRESH_INTERVAL_MS);
    expect(await found('cats')).toEqual(['cats new', 'cats old']);
    expect(readsOfSpots()).toBe(2);
  });

  // SPOT-33: the age is counted from the last refresh
  it('counts the 5 minutes from the last refresh, not from the first', async () => {
    putSpot(tables, stationRow({ spot_name: 'cats one' }));
    await found('cats');
    at(SEARCH_REFRESH_INTERVAL_MS);
    await found('cats');
    expect(readsOfSpots()).toBe(2);

    putSpot(tables, stationRow({ spot_name: 'cats two' }));
    at(SEARCH_REFRESH_INTERVAL_MS * 2 - MS_PER_SECOND);
    expect(await found('cats')).toEqual(['cats one']);
    expect(readsOfSpots()).toBe(2);

    at(SEARCH_REFRESH_INTERVAL_MS * 2);
    expect(await found('cats')).toEqual(['cats one', 'cats two']);
    expect(readsOfSpots()).toBe(3);
  });

  // SPOT-33, R-27, D-118: a spot that becomes removed is gone at the next refresh
  it('drops a spot that became removed at the next refresh', async () => {
    const leaving = stationRow({ spot_name: 'cats leaving' });
    putSpot(tables, leaving);
    putSpot(tables, stationRow({ spot_name: 'cats staying' }));
    expect(await found('cats')).toEqual(['cats leaving', 'cats staying']);

    putSpot(tables, { ...leaving, spot_status: 'removed' });
    at(SEARCH_REFRESH_INTERVAL_MS);

    expect(await found('cats')).toEqual(['cats staying']);
  });

  // SPOT-33, R-03: the refresh does not widen who may see a spot
  it('does not show a new grey spot of someone else to a member after the refresh, but shows it to its creator and an admin', async () => {
    await found('cats');
    const grey = customRow({ created_by: THIRD_MEMBER, spot_name: 'cats grey new', ...GREY });
    putSpot(tables, grey);
    at(SEARCH_REFRESH_INTERVAL_MS);

    expect(await found('cats')).toEqual([]);
    expect(await found('cats', OTHER_MEMBER_ID)).toEqual([]);
    expect(await found('cats', ADMIN_ID)).toEqual(['cats grey new']);
    putUser(tables, memberRow({ user_id: THIRD_MEMBER }));
    expect(await found('cats', THIRD_MEMBER)).toEqual(['cats grey new']);
  });

  // SPOT-33, D-143: a refresh is one query, and one more for each further page
  it.each([
    [undefined, 1],
    [5, 1],
    [2, 3],
    [1, 5],
  ])('reads %s rows a page: %i query for 5 spots', async (pageSize, queries) => {
    tables.pageSize = pageSize;
    for (const n of [1, 2, 3, 4, 5])
      putSpot(tables, stationRow({ spot_name: `cats ${String(n)}` }));

    expect(await found('cats')).toEqual(['cats 1', 'cats 2', 'cats 3', 'cats 4', 'cats 5']);

    expect(tables.queries).toEqual(
      Array.from({ length: queries }, () => ({ index: SEARCH_INDEX, key: 'approved' }))
    );
    expect(spotsTableCalls()).toBe(queries);
    expect(callsOtherThanReads()).toBe(0);
  });

  // SPOT-33, D-143: a list over several pages is whole after the next refresh too
  it('reads every page again at the next refresh', async () => {
    tables.pageSize = 2;
    for (const n of [1, 2, 3, 4, 5])
      putSpot(tables, stationRow({ spot_name: `cats ${String(n)}` }));
    await found('cats');
    putSpot(tables, stationRow({ spot_name: 'cats 6' }));

    at(SEARCH_REFRESH_INTERVAL_MS);

    expect(await found('cats')).toHaveLength(6);
    expect(tables.queries).toHaveLength(3 + 3);
  });

  // SPOT-33: the members table is read at each request, whatever the age of the list
  it('reads the member at each request: a ban or a deleted account is seen at once', async () => {
    putSpot(tables, stationRow({ spot_name: 'cats' }));
    await found('cats');
    putUser(tables, memberRow({ deleted_at: '2026-11-28T00:00:00.000Z' }));

    const result = await search('cats');

    expect(result.statusCode).toBe(401);
    expect(bodyOf(result)).toEqual({ code: 'UNAUTHORIZED' });
  });

  // SPOT-33: no row of the list has a position that moves with the members
  it('keeps the answer the same for the same member inside the 5 minutes', async () => {
    putSpot(tables, stationRow({ spot_name: 'cats', ...moved(HERE, 1) }));

    const first = await search('cats');
    at(MS_PER_SECOND);
    const second = await search('cats');

    expect(second.body).toBe(first.body);
  });
});
