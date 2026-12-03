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
 *   → stations ordered by distance (then stationName tie-break)
 *   → for the closest station, then the next ones only while a station yields no PM value:
 *       currentAirQualityProvider.fetchCurrentAirQuality({ stationName })  // PR #82
 *       normalizeAirKoreaCurrentAirQuality                                  // existing PR #82 normalizer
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
 * ### Station order
 *
 * `distanceKm` is the primary key (smallest first); `stationName` ascending (`<`/`>`, not
 * `localeCompare`) is a deterministic tie-break for equal distances only — never upstream array order.
 * PR #83 guarantees a provider success carries a non-empty station collection; if that invariant is
 * ever violated at runtime this service fails closed with a static `NEARBY_STATION_NOT_FOUND` LOCATION
 * error rather than fabricating a station.
 *
 * ### Next-station fallback
 *
 * A station that is out of service still answers, with every measurement reported as missing (live
 * check 2026-12-03: the 중구 station, 0.8 km from 종로구, reported "통신장애" while the 종로 station
 * 1.3 km away had values). So the closest station is asked first, and the next one is asked only when
 * a station's answer was received but carries no fine-dust value — its normalized PM10 and PM2.5 are
 * both missing — or could not be normalized. The first station with a PM value wins. At most
 * `MAX_STATIONS_TRIED` stations are asked.
 *
 * A measurement request that itself fails (timeout, network, upstream error) ends the search: when
 * AirKorea is down, asking further stations would only add one timeout per station. If no station
 * supplied a PM value, the result is exactly what the closest station alone gave — its values-missing
 * success, its normalization failure, or its provider error — so nothing is reported from a station
 * that had nothing to add.
 *
 * ### Execution and failure semantics
 *
 * Strictly sequential — one nearby-station lookup, then one current-AQ lookup per station tried
 * (normally one, at most `MAX_STATIONS_TRIED`), never `Promise.all`, no retry/cache. A
 * provider-stage failure carries the losing provider's own error **by exact reference**, never
 * re-classified. `options` (and any `AbortSignal` inside it) is forwarded to every provider call by
 * the same reference; no `AbortController` is constructed here.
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
 * How many stations are asked for a measurement at most. The nearby-station lookup returns the
 * three nearest stations, so this covers all of them and bounds the calls if it ever returns more.
 */
const MAX_STATIONS_TRIED = 3;

/**
 * Order stations nearest first: smallest `distanceKm`, ties broken by `stationName` ascending so
 * the order never depends on upstream array order. Returns a new array; the input is not mutated.
 */
function orderStationsByDistance(
  stations: readonly AirKoreaNearbyStationCandidate[],
): AirKoreaNearbyStationCandidate[] {
  return [...stations].sort((a, b) => {
    if (a.distanceKm !== b.distanceKm) {
      return a.distanceKm < b.distanceKm ? -1 : 1;
    }
    if (a.stationName === b.stationName) {
      return 0;
    }
    return a.stationName < b.stationName ? -1 : 1;
  });
}

/** Whether a normalized measurement carries at least one fine-dust value. */
function hasParticulateValue(current: CurrentAirQuality): boolean {
  return current.pm10MicrogramsPerCubicMeter !== null || current.pm25MicrogramsPerCubicMeter !== null;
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

          const candidates = orderStationsByDistance(nearbyResult.stations).slice(
            0,
            MAX_STATIONS_TRIED,
          );
          if (candidates.length === 0) {
            return {
              ok: false,
              stage: 'LOCATION',
              error: { kind: 'NEARBY_STATION_NOT_FOUND' },
            };
          }

          // Ask the station at `index`. `closestOutcome` is what the closest station gave once it
          // has been asked; it is the answer whenever no station supplies a PM value.
          const askStation = (
            index: number,
            closestOutcome: AirKoreaLocationCurrentAirQualityResult | null,
          ): Promise<AirKoreaLocationCurrentAirQualityResult> =>
            currentAirQualityProvider
              .fetchCurrentAirQuality({ stationName: candidates[index]!.stationName }, options)
              .then((currentResult): AirKoreaLocationCurrentAirQualityResult | Promise<AirKoreaLocationCurrentAirQualityResult> => {
                if (!currentResult.ok) {
                  // The request itself failed: stop here rather than queue more calls behind it.
                  return (
                    closestOutcome ?? {
                      ok: false,
                      stage: 'CURRENT_PROVIDER',
                      error: currentResult.error,
                    }
                  );
                }

                const normalized = normalizeAirKoreaCurrentAirQuality(currentResult.observation);
                if (normalized.ok && hasParticulateValue(normalized.current)) {
                  return { ok: true, current: normalized.current };
                }

                const outcome: AirKoreaLocationCurrentAirQualityResult =
                  closestOutcome ??
                  (normalized.ok
                    ? { ok: true, current: normalized.current }
                    : { ok: false, stage: 'NORMALIZATION', issues: normalized.issues });

                return index + 1 < candidates.length ? askStation(index + 1, outcome) : outcome;
              });

          return askStation(0, null);
        });
    },
  };
}
