/**
 * The KMA (기상청) **day-anchor hourly fetcher**: fetches the short-forecast issuance that covers
 * every clock hour of the current KST day, so the daily section can include "today".
 *
 * ### Why an extra issuance
 *
 * A short-forecast issuance only forecasts forward from its own base time, so the issuance a
 * request normally selects (the latest one) has already lost the hours of today that have passed.
 * The daily derivation needs all 24 KST clock hours of a date, which is why "today" was missing
 * from `daily` for most of the day.
 *
 * The issuance published at 23:00 KST on the **previous** day is the one whose forecast starts at
 * 00:00 today, so it covers today in full. This fetcher asks for exactly that issuance. The caller
 * merges its hours underneath the selected issuance's hours (the newer forecast wins wherever both
 * have a value) and derives the daily section from the merged list.
 *
 * ### Behaviour
 *
 * - Only the short forecast has such an issuance; any other product resolves `null`.
 * - A location outside the forecast grid resolves `null` without any upstream call.
 * - A resolved provider or normalization failure resolves `null`: "today" is an addition to the
 *   daily section, never a reason to fail the request.
 * - The issuance is found by asking the base-time selector for the latest issuance one millisecond
 *   before today's KST midnight, so the base-time table is not duplicated here.
 * - The caller's `options` reference is forwarded unchanged. An unexpected throw or rejection from a
 *   collaborator is not caught.
 */

import type { HourlyForecast } from '@life-weather/contracts';
import { KmaForecastProduct, selectLatestKmaForecastBaseTime } from '@life-weather/weather-core';

import type {
  KmaForecastBaseTimeSelector,
  KmaForecastRequestClock,
} from './kma-forecast-request.js';
import type {
  KmaHourlyForecastService,
  KmaHourlyForecastServiceOptions,
} from './kma-hourly-forecast.js';
import type { KmaLocationForecastGridConverter } from './kma-location-scheduled-hourly-forecast.js';

export interface KmaDayAnchorHourlyInput {
  readonly product: KmaForecastProduct;
  readonly latitude: number;
  readonly longitude: number;
}

/**
 * Resolve the hourly forecasts of the issuance that covers the whole current KST day, or `null`
 * when there is none to use.
 */
export type KmaDayAnchorHourlyFetcher = (
  input: KmaDayAnchorHourlyInput,
  options?: KmaHourlyForecastServiceOptions,
) => Promise<readonly HourlyForecast[] | null>;

const KST_OFFSET_MILLISECONDS = 9 * 60 * 60 * 1000;
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;

/** The instant at which the KST calendar day containing `epochMilliseconds` began. */
function startOfKstDayEpochMilliseconds(epochMilliseconds: number): number {
  return (
    Math.floor((epochMilliseconds + KST_OFFSET_MILLISECONDS) / DAY_MILLISECONDS) *
      DAY_MILLISECONDS -
    KST_OFFSET_MILLISECONDS
  );
}

export function createKmaDayAnchorHourlyFetcher(
  clock: KmaForecastRequestClock,
  gridConverter: KmaLocationForecastGridConverter,
  hourlyForecastService: KmaHourlyForecastService,
  baseTimeSelector: KmaForecastBaseTimeSelector = selectLatestKmaForecastBaseTime,
): KmaDayAnchorHourlyFetcher {
  return (input, options) => {
    if (input.product !== KmaForecastProduct.SHORT_FORECAST) {
      return Promise.resolve(null);
    }

    const grid = gridConverter({ latitude: input.latitude, longitude: input.longitude });
    if (grid === null) {
      return Promise.resolve(null);
    }

    // The last issuance of the previous KST day: the latest base time strictly before today began.
    const { baseDate, baseTime } = baseTimeSelector({
      product: input.product,
      referenceEpochMilliseconds: startOfKstDayEpochMilliseconds(clock.nowEpochMilliseconds()) - 1,
    });

    return hourlyForecastService
      .fetchHourlyForecast(
        { product: input.product, baseDate, baseTime, nx: grid.nx, ny: grid.ny },
        options,
      )
      .then((result) => (result.ok ? result.hourly : null));
  };
}
