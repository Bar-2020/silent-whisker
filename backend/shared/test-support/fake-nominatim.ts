import { vi } from 'vite-plus/test';
import { GEOCODER_REVERSE_URL, GEOCODER_URL } from '../../../shared/constants/geocode';
import {
  STATUS_OK,
  STATUS_SERVER_ERROR,
  STATUS_TOO_MANY_REQUESTS,
} from '../../../shared/constants/http';
import type { Place } from '../schemas/geocode.schema';

/**
 * Nominatim behind a faked global `fetch` (docs/API.md "Create a spot", D-87, D-123): the typed-address search and the
 * lookup back from a point, each answering as the real service does. A request to any other address throws, so a
 * handler that calls somewhere else fails.
 */

export interface FakeNominatim {
  fetch: ReturnType<typeof vi.fn<typeof fetch>>;
  /** Every search request (a typed address), in order. */
  searches: URL[];
  /** Every request back from a point, in order. */
  reverses: URL[];
  /** What the next search answers: a list with a hit, an empty list, or a failure. */
  onSearch: () => Response | Promise<Response>;
  /** What the next lookup back from a point answers. */
  onReverse: () => Response | Promise<Response>;
  /** Every typed address finds this place. */
  findsAddress: (place: Place) => void;
  /** Every point finds this address. */
  findsPoint: (place: Place) => void;
  /** No typed address is known and no point has an address (the answers of an unknown place). */
  findsNothing: () => void;
  /** Both kinds of question fail as `failure` says. */
  fails: (failure: Failure) => void;
}

export interface Failure {
  name: string;
  /** The answer to a search; a rejected promise is a call that could not be made. */
  search: () => Response | Promise<Response>;
  reverse: () => Response | Promise<Response>;
}

const reply = (body: unknown, status = STATUS_OK): Response =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

/** A hit as Nominatim writes it: the point as text. */
export const hitOf = (place: Place) => ({
  lat: String(place.lat),
  lon: String(place.lng),
  display_name: place.place,
});

/** What the reverse lookup answers with HTTP 200 for a point it knows no address of. */
export const NO_ADDRESS_ANSWER = { error: 'Unable to geocode' };

const rejected = (error: Error) => (): Promise<Response> => Promise.reject(error);

/** The ways a lookup fails that are neither "no such place" nor a place (SPOT-24, D-123, D-87). */
export const FAILURES: Failure[] = [
  {
    name: 'an error status',
    search: () => reply({}, STATUS_SERVER_ERROR),
    reverse: () => reply({}, STATUS_SERVER_ERROR),
  },
  {
    name: 'a refusal to answer so often (429)',
    search: () => reply({}, STATUS_TOO_MANY_REQUESTS),
    reverse: () => reply({}, STATUS_TOO_MANY_REQUESTS),
  },
  {
    name: 'a page that is not JSON',
    search: () => reply('<html>nonsense</html>'),
    reverse: () => reply('<html>nonsense</html>'),
  },
  {
    name: 'an answer of the wrong shape',
    search: () => reply({ unexpected: true }),
    reverse: () => reply({ unexpected: true }),
  },
  {
    name: 'a hit with no address text',
    search: () => reply([{ lat: '32.08', lon: '34.78' }]),
    reverse: () => reply({ lat: '32.08', lon: '34.78' }),
  },
  {
    name: 'a hit whose point is not a number',
    search: () => reply([{ lat: 'north', lon: 'east', display_name: 'הרצל 1' }]),
    reverse: () => reply({ lat: 'north', lon: 'east', display_name: 'הרצל 1' }),
  },
  {
    name: 'an error text that is not "Unable to geocode"',
    search: () => reply({ error: 'Rate limit exceeded' }),
    reverse: () => reply({ error: 'Rate limit exceeded' }),
  },
  {
    name: 'a call that times out',
    search: rejected(new DOMException('The operation timed out', 'TimeoutError')),
    reverse: rejected(new DOMException('The operation timed out', 'TimeoutError')),
  },
  {
    name: 'a service that cannot be reached',
    search: rejected(new TypeError('fetch failed')),
    reverse: rejected(new TypeError('fetch failed')),
  },
];

/** Replaces the global `fetch`; the test's own `afterEach` calls `vi.unstubAllGlobals()`. */
export function installFakeNominatim(): FakeNominatim {
  const fake: FakeNominatim = {
    fetch: vi.fn<typeof fetch>(),
    searches: [],
    reverses: [],
    onSearch: () => reply([]),
    onReverse: () => reply(NO_ADDRESS_ANSWER),
    findsAddress(place) {
      fake.onSearch = () => reply([hitOf(place)]);
    },
    findsPoint(place) {
      fake.onReverse = () => reply(hitOf(place));
    },
    findsNothing() {
      fake.onSearch = () => reply([]);
      fake.onReverse = () => reply(NO_ADDRESS_ANSWER);
    },
    fails(failure) {
      fake.onSearch = failure.search;
      fake.onReverse = failure.reverse;
    },
  };
  fake.fetch.mockImplementation((input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.href.startsWith(GEOCODER_REVERSE_URL)) {
      fake.reverses.push(url);
      return Promise.resolve(fake.onReverse());
    }
    if (url.href.startsWith(GEOCODER_URL)) {
      fake.searches.push(url);
      return Promise.resolve(fake.onSearch());
    }
    throw new Error(`a request to an address the app has no reason to call: ${url.href}`);
  });
  vi.stubGlobal('fetch', fake.fetch);
  return fake;
}
