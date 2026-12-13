import { STATUS_BAD_REQUEST, STATUS_UNAVAILABLE } from '../../shared/constants/http';
import { LOCATION_MAX_ACCURACY_M } from '../../shared/constants/location';
import type { SpotCreate } from '../../shared/schemas/spot-create.schema';
import { Refusal, refuse } from '../shared/api';
import { GeocoderUnavailable, lookupAddress, lookupPlace } from '../shared/geocode';
import type { GeocodeDeps } from '../shared/geocode.types';
import type { SpotPlace, Whereabouts } from './create-spot.types';

/** A refusal before the paid check ran: the day's new-spot allowance goes back (docs/API.md "Create a spot"). */
export class NothingSpent extends Refusal {}

/** A pin must be 50 m or better (D-25); a missing or vaguer position is `LOCATION_REQUIRED`. */
export function whereaboutsOf(request: SpotCreate): Whereabouts {
  if ('address' in request) return { kind: 'typed', address: request.address };
  if (request.accuracy_m === undefined || request.accuracy_m > LOCATION_MAX_ACCURACY_M) {
    throw new Refusal(refuse(STATUS_BAD_REQUEST, 'LOCATION_REQUIRED'));
  }
  return { kind: 'pin', point: { lat: request.lat, lng: request.lng } };
}

/**
 * The place of the spot and its address: only what the geocoder returned is the address (D-124). A
 * typed address takes the geocoder's point, a pin keeps the phone's own exact one (D-47).
 */
export async function locate(deps: GeocodeDeps, where: Whereabouts): Promise<SpotPlace> {
  try {
    const found =
      where.kind === 'typed'
        ? await lookupPlace(deps, where.address)
        : await lookupAddress(deps, where.point);
    if (!found) throw new NothingSpent(refuse(STATUS_BAD_REQUEST, 'ADDRESS_NOT_FOUND'));
    const point = where.kind === 'typed' ? found : where.point;
    return { lat: point.lat, lng: point.lng, address: found.place };
  } catch (error) {
    if (!(error instanceof GeocoderUnavailable)) throw error;
    throw new NothingSpent(refuse(STATUS_UNAVAILABLE, 'CHECK_UNAVAILABLE'));
  }
}
