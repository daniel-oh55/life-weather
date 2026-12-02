import { describe, expect, it, vi } from 'vitest';

import type { HourlyForecast } from '@life-weather/contracts';
import { convertKmaLatitudeLongitudeToGrid, KmaForecastProduct } from '@life-weather/weather-core';

import type { KmaForecastRequest } from '../providers/kma/index.js';

import { createKmaDayAnchorHourlyFetcher } from './kma-day-anchor-hourly.js';
import type {
  KmaHourlyForecastService,
  KmaHourlyForecastServiceOptions,
  KmaHourlyForecastServiceResult,
} from './kma-hourly-forecast.js';

const SHORT = KmaForecastProduct.SHORT_FORECAST;

const SEOUL = { latitude: 37.5665, longitude: 126.978 };
const SEOUL_GRID = { nx: 60, ny: 127 };

/** KST wall-clock instant → epoch milliseconds. */
function kst(year: number, month: number, day: number, hour: number, minute = 0, second = 0): number {
  return Date.UTC(year, month - 1, day, hour - 9, minute, second);
}

function makeHourly(forecastAt: string): HourlyForecast {
  return {
    forecastAt,
    condition: 'CLEAR',
    temperatureCelsius: 20,
    feelsLikeCelsius: null,
    precipitationProbabilityPercent: 0,
    precipitationAmountMillimeters: 0,
    snowfallAmountCentimeters: 0,
    humidityPercent: 50,
    windSpeedMetersPerSecond: 1,
    windDirectionDegrees: 0,
  };
}

function createHourlyServiceStub(
  respond: () => Promise<KmaHourlyForecastServiceResult> = () =>
    Promise.resolve({ ok: true, hourly: [] }),
) {
  const calls: Array<{
    readonly request: KmaForecastRequest;
    readonly options: KmaHourlyForecastServiceOptions | undefined;
  }> = [];
  const fetchHourlyForecast = vi.fn(
    (request: KmaForecastRequest, options?: KmaHourlyForecastServiceOptions) => {
      calls.push({ request, options });
      return respond();
    },
  );
  const service: KmaHourlyForecastService = { fetchHourlyForecast };
  return { service, fetchHourlyForecast, calls };
}

function fetcherAt(nowEpochMilliseconds: number, hourly = createHourlyServiceStub()) {
  const fetch = createKmaDayAnchorHourlyFetcher(
    { nowEpochMilliseconds: () => nowEpochMilliseconds },
    convertKmaLatitudeLongitudeToGrid,
    hourly.service,
  );
  return { fetch, hourly };
}

describe('createKmaDayAnchorHourlyFetcher — which issuance is requested', () => {
  it('asks for the 23:00 KST issuance of the previous day, on the location grid', async () => {
    const { fetch, hourly } = fetcherAt(kst(2026, 7, 22, 5, 16));

    await fetch({ product: SHORT, ...SEOUL });

    expect(hourly.calls).toHaveLength(1);
    expect(hourly.calls[0]!.request).toEqual({
      product: SHORT,
      baseDate: '20260721',
      baseTime: '2300',
      ...SEOUL_GRID,
    });
  });

  it.each([
    ['the first instant of the day', kst(2026, 7, 22, 0, 0, 0), '20260721'],
    ['midday', kst(2026, 7, 22, 12, 0), '20260721'],
    ['the last second of the day', kst(2026, 7, 22, 23, 59, 59), '20260721'],
    ['the first instant of the next day', kst(2026, 7, 23, 0, 0, 0), '20260722'],
  ])('uses the KST calendar day at %s', async (_name, now, expectedBaseDate) => {
    const { fetch, hourly } = fetcherAt(now);

    await fetch({ product: SHORT, ...SEOUL });

    expect(hourly.calls[0]!.request.baseDate).toBe(expectedBaseDate);
    expect(hourly.calls[0]!.request.baseTime).toBe('2300');
  });

  it('crosses a month and year boundary correctly', async () => {
    const { fetch, hourly } = fetcherAt(kst(2027, 1, 1, 9, 0));

    await fetch({ product: SHORT, ...SEOUL });

    expect(hourly.calls[0]!.request.baseDate).toBe('20261231');
  });
});

describe('createKmaDayAnchorHourlyFetcher — results', () => {
  it('resolves the service hourly list by exact reference on success', async () => {
    const list = [makeHourly('2026-07-22T00:00:00+09:00')];
    const { fetch } = fetcherAt(
      kst(2026, 7, 22, 5, 16),
      createHourlyServiceStub(() => Promise.resolve({ ok: true, hourly: list })),
    );

    expect(await fetch({ product: SHORT, ...SEOUL })).toBe(list);
  });

  it('resolves null on a resolved provider failure', async () => {
    const { fetch } = fetcherAt(
      kst(2026, 7, 22, 5, 16),
      createHourlyServiceStub(() =>
        Promise.resolve({ ok: false, stage: 'PROVIDER', error: { kind: 'TIMEOUT' } }),
      ),
    );

    expect(await fetch({ product: SHORT, ...SEOUL })).toBeNull();
  });

  it('resolves null on a resolved normalization failure', async () => {
    const { fetch } = fetcherAt(
      kst(2026, 7, 22, 5, 16),
      createHourlyServiceStub(() =>
        Promise.resolve({ ok: false, stage: 'NORMALIZATION', issues: [] }),
      ),
    );

    expect(await fetch({ product: SHORT, ...SEOUL })).toBeNull();
  });

  it('resolves null without calling the service for a product other than the short forecast', async () => {
    const { fetch, hourly } = fetcherAt(kst(2026, 7, 22, 5, 16));

    expect(
      await fetch({ product: KmaForecastProduct.ULTRA_SHORT_FORECAST, ...SEOUL }),
    ).toBeNull();
    expect(hourly.fetchHourlyForecast).not.toHaveBeenCalled();
  });

  it('resolves null without calling the service for a location outside the forecast grid', async () => {
    const { fetch, hourly } = fetcherAt(kst(2026, 7, 22, 5, 16));

    expect(await fetch({ product: SHORT, latitude: 0, longitude: 0 })).toBeNull();
    expect(hourly.fetchHourlyForecast).not.toHaveBeenCalled();
  });

  it('forwards the caller options by exact reference', async () => {
    const { fetch, hourly } = fetcherAt(kst(2026, 7, 22, 5, 16));
    const options = { signal: new AbortController().signal };

    await fetch({ product: SHORT, ...SEOUL }, options);

    expect(hourly.calls[0]!.options).toBe(options);
  });

  it('does not catch a service rejection', async () => {
    const boom = new Error('service rejected');
    const { fetch } = fetcherAt(
      kst(2026, 7, 22, 5, 16),
      createHourlyServiceStub(() => Promise.reject(boom)),
    );

    await expect(fetch({ product: SHORT, ...SEOUL })).rejects.toBe(boom);
  });
});
