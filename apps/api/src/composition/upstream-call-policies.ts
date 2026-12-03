/**
 * Cache policy for each upstream provider on the production `POST /weather` path.
 *
 * Each `protect*` function returns a provider with the same interface whose single method goes
 * through {@link createCachedUpstreamCall}. Keys contain only request fields, never the service key.
 *
 * TTL rationale:
 *
 * - KMA short forecast and current observation are keyed by their issuance (`baseDate`/`baseTime`)
 *   and grid cell. One issuance never changes, and the next issuance has a different key, so the
 *   TTL only needs to outlive the period in which that issuance is the one being requested.
 * - AirKorea TM coordinates and nearby stations are reference data that changes when stations are
 *   added or renamed, so a day is safe.
 * - AirKorea measurements carry no issuance in the request and are published hourly, so they get a
 *   short TTL instead.
 */

import type {
  AirKoreaCurrentAirQualityProvider,
  AirKoreaNearbyStationProvider,
  AirKoreaTmCoordinateProvider,
} from '../providers/airkorea/index.js';
import type {
  KmaCurrentObservationProvider,
  KmaForecastProvider,
} from '../providers/kma/index.js';

import { createCachedUpstreamCall, type UpstreamCallRuntime } from './upstream-call-cache.js';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

/** Short forecasts are issued every three hours. */
export const KMA_FORECAST_CACHE_TTL_MS = 3 * HOUR_MS;
/** A forecast result holds roughly three days of hourly items, so the count is kept modest. */
export const KMA_FORECAST_CACHE_MAX_ENTRIES = 300;

/** Current observations are issued hourly. */
export const KMA_CURRENT_OBSERVATION_CACHE_TTL_MS = HOUR_MS;
export const KMA_CURRENT_OBSERVATION_CACHE_MAX_ENTRIES = 2_000;

export const AIRKOREA_TM_COORDINATE_CACHE_TTL_MS = 24 * HOUR_MS;
export const AIRKOREA_TM_COORDINATE_CACHE_MAX_ENTRIES = 5_000;

export const AIRKOREA_NEARBY_STATION_CACHE_TTL_MS = 24 * HOUR_MS;
export const AIRKOREA_NEARBY_STATION_CACHE_MAX_ENTRIES = 5_000;

export const AIRKOREA_CURRENT_AIR_QUALITY_CACHE_TTL_MS = 10 * MINUTE_MS;
export const AIRKOREA_CURRENT_AIR_QUALITY_CACHE_MAX_ENTRIES = 1_000;

export function protectKmaForecastProvider(
  provider: KmaForecastProvider,
  runtime: UpstreamCallRuntime,
): KmaForecastProvider {
  return {
    fetchForecast: createCachedUpstreamCall(
      (request, options) => provider.fetchForecast(request, options),
      {
        upstream: 'kma_forecast',
        keyOf: (request) =>
          [request.product, request.baseDate, request.baseTime, request.nx, request.ny].join('|'),
        ttlMs: KMA_FORECAST_CACHE_TTL_MS,
        maxEntries: KMA_FORECAST_CACHE_MAX_ENTRIES,
        abortedResult: () => ({ ok: false, error: { kind: 'ABORTED' } }),
      },
      runtime,
    ),
  };
}

export function protectKmaCurrentObservationProvider(
  provider: KmaCurrentObservationProvider,
  runtime: UpstreamCallRuntime,
): KmaCurrentObservationProvider {
  return {
    fetchCurrentObservation: createCachedUpstreamCall(
      (request, options) => provider.fetchCurrentObservation(request, options),
      {
        upstream: 'kma_current_observation',
        keyOf: (request) =>
          [request.baseDate, request.baseTime, request.nx, request.ny].join('|'),
        ttlMs: KMA_CURRENT_OBSERVATION_CACHE_TTL_MS,
        maxEntries: KMA_CURRENT_OBSERVATION_CACHE_MAX_ENTRIES,
        abortedResult: () => ({ ok: false, error: { kind: 'ABORTED' } }),
      },
      runtime,
    ),
  };
}

export function protectAirKoreaTmCoordinateProvider(
  provider: AirKoreaTmCoordinateProvider,
  runtime: UpstreamCallRuntime,
): AirKoreaTmCoordinateProvider {
  return {
    fetchTmCoordinates: createCachedUpstreamCall(
      (request, options) => provider.fetchTmCoordinates(request, options),
      {
        upstream: 'airkorea_tm_coordinate',
        keyOf: (request) => request.umdName,
        ttlMs: AIRKOREA_TM_COORDINATE_CACHE_TTL_MS,
        maxEntries: AIRKOREA_TM_COORDINATE_CACHE_MAX_ENTRIES,
        abortedResult: () => ({ ok: false, error: { kind: 'ABORTED' } }),
      },
      runtime,
    ),
  };
}

export function protectAirKoreaNearbyStationProvider(
  provider: AirKoreaNearbyStationProvider,
  runtime: UpstreamCallRuntime,
): AirKoreaNearbyStationProvider {
  return {
    fetchNearbyStations: createCachedUpstreamCall(
      (request, options) => provider.fetchNearbyStations(request, options),
      {
        upstream: 'airkorea_nearby_station',
        keyOf: (request) => [request.tmX, request.tmY].join('|'),
        ttlMs: AIRKOREA_NEARBY_STATION_CACHE_TTL_MS,
        maxEntries: AIRKOREA_NEARBY_STATION_CACHE_MAX_ENTRIES,
        abortedResult: () => ({ ok: false, error: { kind: 'ABORTED' } }),
      },
      runtime,
    ),
  };
}

export function protectAirKoreaCurrentAirQualityProvider(
  provider: AirKoreaCurrentAirQualityProvider,
  runtime: UpstreamCallRuntime,
): AirKoreaCurrentAirQualityProvider {
  return {
    fetchCurrentAirQuality: createCachedUpstreamCall(
      (request, options) => provider.fetchCurrentAirQuality(request, options),
      {
        upstream: 'airkorea_current_air_quality',
        keyOf: (request) => request.stationName,
        ttlMs: AIRKOREA_CURRENT_AIR_QUALITY_CACHE_TTL_MS,
        maxEntries: AIRKOREA_CURRENT_AIR_QUALITY_CACHE_MAX_ENTRIES,
        abortedResult: () => ({ ok: false, error: { kind: 'ABORTED' } }),
      },
      runtime,
    ),
  };
}
