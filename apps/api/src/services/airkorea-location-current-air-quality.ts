/**
 * The AirKorea (에어코리아) **location current air-quality application service**: the orchestration
 * layer that connects an already-validated `WeatherLocation` to a `CurrentAirQuality`:
 *
 * ```text
 * { location }
 *   → weatherLocation.parse(location)                          // contracts runtime validation (upfront)
 *   → supported-location check (KR)
 *   → tmProjector({ latitude, longitude })                     // local projection, no request
 *   → nearbyStationProvider.fetchNearbyStations({ tmX, tmY })            // PR #83
 *   → closest-station selection (distance, then stationName tie-break)
 *   → currentAirQualityProvider.fetchCurrentAirQuality({ stationName })  // PR #82
 *   → normalizeAirKoreaCurrentAirQuality                                  // existing PR #82 normalizer
 *   → { ok: true, current }
 * ```
 *
 * ### The TM coordinates come from the location's own position
 *
 * The nearby-station lookup needs TM coordinates. They are computed from the location's
 * latitude/longitude by the injected projector (see `airkorea-tm-projection.ts`).
 *
 * Earlier this service asked AirKorea's `getTMStdrCrdnt` for the location's dong by name and
 * required an exact province/district/dong string match. A live check on 2026-12-02 showed that
 * match failing for most catalog locations — AirKorea lists 법정동 while the catalog lists 행정동,
 * renamed provinces differ, and district- or city-level locations have no dong at all — so air
 * quality was silently missing for them. Projecting the position supports every level of the
 * hierarchy and saves one upstream request per call.
 *
 * ### Supported-location policy
 *
 * A Korean location (`countryCode === 'KR'`) whose position the projector accepts. Any other
 * country fails closed as `UNSUPPORTED_COUNTRY`; a position the projector rejects (outside the
 * Korean TM area) as `UNSUPPORTED_LOCATION`. The administrative names are not used.
 *
 * ### Closest-station selection
 *
 * `distanceKm` is the primary key (smallest wins); `stationName` ascending (`<`/`>`, not
 * `localeCompare`) is a deterministic tie-break for equal distances only — never upstream array order.
 * PR #83 guarantees a provider success carries a non-empty station collection; if that invariant is
 * ever violated at runtime this service fails closed with a static `NEARBY_STATION_NOT_FOUND` LOCATION
 * error rather than fabricating a station.
 *
 * ### Execution and failure semantics
 *
 * Strictly sequential — at most two network calls (nearby-station lookup, current-AQ lookup), never
 * `Promise.all`, no retry/fallback/cache. Every provider-stage failure carries the losing provider's
 * own error **by exact reference**, never re-classified. `options` (and any `AbortSignal` inside it)
 * is forwarded to both providers by the same reference; no `AbortController` is constructed here.
 * The method is intentionally **not** `async`: `weatherLocation.parse`, a projector throw and a
 * first-provider synchronous throw propagate synchronously; every subsequent Promise rejection or
 * collaborator throw rejects the returned Promise with the same reference — there is no broad
 * `try`/`catch`.
 *
 * Construction is side-effect-free: it only closes over the three injected references.
 *
 * See `docs/airkorea-location-current-air-quality-service.md` for the policy record.
 */

import {
  weatherLocation,
  type CurrentAirQuality,
  type WeatherLocation,
} from '@life-weather/contracts';

import {
  normalizeAirKoreaCurrentAirQuality,
  type AirKoreaCurrentAirQualityProvider,
  type AirKoreaCurrentAirQualityProviderError,
  type AirKoreaCurrentNormalizationIssue,
  type AirKoreaNearbyStationCandidate,
  type AirKoreaNearbyStationProvider,
  type AirKoreaNearbyStationProviderError,
} from '../providers/airkorea/index.js';

import type { AirKoreaTmProjector } from './airkorea-tm-projection.js';

/** The caller-supplied input: a full contracts {@link WeatherLocation}. */
export interface AirKoreaLocationCurrentAirQualityInput {
  readonly location: WeatherLocation;
}

/** Per-call options, forwarded to both providers by the same reference. */
export interface AirKoreaLocationCurrentAirQualityOptions {
  readonly signal?: AbortSignal;
}

/** Value-free reasons a location cannot be served. No coordinate, name, or upstream value. */
export type AirKoreaLocationCurrentAirQualityLocationError =
  | { readonly kind: 'UNSUPPORTED_COUNTRY' }
  | { readonly kind: 'UNSUPPORTED_LOCATION' }
  | { readonly kind: 'NEARBY_STATION_NOT_FOUND' };

export type AirKoreaLocationCurrentAirQualityResult =
  | { readonly ok: true; readonly current: CurrentAirQuality }
  | {
      readonly ok: false;
      readonly stage: 'LOCATION';
      readonly error: AirKoreaLocationCurrentAirQualityLocationError;
    }
  | {
      readonly ok: false;
      readonly stage: 'NEARBY_STATION_PROVIDER';
      readonly error: AirKoreaNearbyStationProviderError;
    }
  | {
      readonly ok: false;
      readonly stage: 'CURRENT_PROVIDER';
      readonly error: AirKoreaCurrentAirQualityProviderError;
    }
  | {
      readonly ok: false;
      readonly stage: 'NORMALIZATION';
      readonly issues: readonly AirKoreaCurrentNormalizationIssue[];
    };

/** The service's single public method. */
export interface AirKoreaLocationCurrentAirQualityService {
  readonly fetchCurrentAirQualityForLocation: (
    input: AirKoreaLocationCurrentAirQualityInput,
    options?: AirKoreaLocationCurrentAirQualityOptions,
  ) => Promise<AirKoreaLocationCurrentAirQualityResult>;
}

/**
 * Pick the closest station: smallest `distanceKm`, ties broken by `stationName` ascending so the
 * choice never depends on upstream array order. `null` only for an empty collection.
 */
function selectClosestStation(
  stations: readonly AirKoreaNearbyStationCandidate[],
): AirKoreaNearbyStationCandidate | null {
  if (stations.length === 0) {
    return null;
  }
  let closest = stations[0]!;
  for (const candidate of stations.slice(1)) {
    if (
      candidate.distanceKm < closest.distanceKm ||
      (candidate.distanceKm === closest.distanceKm && candidate.stationName < closest.stationName)
    ) {
      closest = candidate;
    }
  }
  return closest;
}

/**
 * Create the location current air-quality service from a TM projector and the two AirKorea
 * providers it chains. Pure construction: no collaborator is called until the returned method runs.
 */
export function createAirKoreaLocationCurrentAirQualityService(
  tmProjector: AirKoreaTmProjector,
  nearbyStationProvider: AirKoreaNearbyStationProvider,
  currentAirQualityProvider: AirKoreaCurrentAirQualityProvider,
): AirKoreaLocationCurrentAirQualityService {
  return {
    fetchCurrentAirQualityForLocation(input, options) {
      // Validate upfront: an invalid location throws a synchronous Zod error and nothing else runs.
      const location = weatherLocation.parse(input.location);

      if (location.countryCode !== 'KR') {
        return Promise.resolve({
          ok: false,
          stage: 'LOCATION',
          error: { kind: 'UNSUPPORTED_COUNTRY' },
        });
      }

      // The location's own position, projected locally — no request and no name matching.
      const tm = tmProjector({ latitude: location.latitude, longitude: location.longitude });
      if (tm === null) {
        return Promise.resolve({
          ok: false,
          stage: 'LOCATION',
          error: { kind: 'UNSUPPORTED_LOCATION' },
        });
      }

      return nearbyStationProvider
        .fetchNearbyStations({ tmX: tm.tmX, tmY: tm.tmY }, options)
        .then((nearbyResult): AirKoreaLocationCurrentAirQualityResult | Promise<AirKoreaLocationCurrentAirQualityResult> => {
          if (!nearbyResult.ok) {
            return { ok: false, stage: 'NEARBY_STATION_PROVIDER', error: nearbyResult.error };
          }

          const closest = selectClosestStation(nearbyResult.stations);
          if (closest === null) {
            return {
              ok: false,
              stage: 'LOCATION',
              error: { kind: 'NEARBY_STATION_NOT_FOUND' },
            };
          }

          return currentAirQualityProvider
            .fetchCurrentAirQuality({ stationName: closest.stationName }, options)
            .then((currentResult): AirKoreaLocationCurrentAirQualityResult => {
              if (!currentResult.ok) {
                return { ok: false, stage: 'CURRENT_PROVIDER', error: currentResult.error };
              }

              const normalized = normalizeAirKoreaCurrentAirQuality(currentResult.observation);
              if (!normalized.ok) {
                return { ok: false, stage: 'NORMALIZATION', issues: normalized.issues };
              }

              return { ok: true, current: normalized.current };
            });
        });
    },
  };
}
