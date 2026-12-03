import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CONTRACT_VERSION,
  isoDateTime,
  weatherErrorResponseV1,
  weatherResponseV1,
  weatherSuccessResponseV1,
  type WeatherLocation,
  type WeatherResponseV1,
} from '@life-weather/contracts';
import { KmaForecastProduct } from '@life-weather/weather-core';

import { createApiApp } from '../api-app.js';
import { createWeatherRoute } from '../routes/index.js';
import {
  projectLatitudeLongitudeToAirKoreaTm,
  type KmaForecastRequestClock,
} from '../services/index.js';
import {
  createProductionWeatherRouteDependencies,
  KMA_SERVICE_KEY_REQUIRED_MESSAGE,
  PRODUCTION_WEATHER_PRODUCT,
  type ProductionWeatherRouteOptions,
} from './weather-route.js';
import type { UpstreamFailureLogEntry } from './upstream-call-cache.js';

/**
 * These tests assemble the **real** PR #31 production `/weather` route composition
 * (`createProductionWeatherRouteDependencies`) over the real PR #27 KMA production graph, the real PR #30
 * route factory, and the real PR #31 app factory. Nothing is mocked except the network (an injected
 * in-memory `fetchImpl`) and, where a deterministic instant is needed, the KMA request-plan clock and the
 * response `meta` clock/`requestId` factory. No real service key, no external network, and no fake timers.
 *
 * They cover: the server-owned product policy, the service→route adapter (input + exact AbortSignal +
 * verbatim result), the response `meta` provider (server clock + server `requestId`, inbound headers
 * ignored), the `KMA_SERVICE_KEY` fail-fast, construction side effects, the full app integration
 * (`POST /weather` success / 400 / 413 / 415 / 422 / abort, `GET /health`), and the secret-leak boundary.
 */

const SHORT = KmaForecastProduct.SHORT_FORECAST;
const ULTRA = KmaForecastProduct.ULTRA_SHORT_FORECAST;

/** Seoul: a supported KMA location. The real PR #12 converter projects it to grid `60/127`. */
const SEOUL_LATITUDE = 37.5665;
const SEOUL_LONGITUDE = 126.978;

/** Null Island: physically valid but outside the KMA coverage box → converter returns null. */
const NULL_ISLAND_LATITUDE = 0;
const NULL_ISLAND_LONGITUDE = 0;

/** An obviously fake, decoded-shaped service key. Never a real/production key. */
const FAKE_KMA_SERVICE_KEY = 'test-only-decoded-key+slash==';

/** An obviously fake, decoded-shaped AirKorea service key. Never a real/production key. */
const FAKE_AIRKOREA_SERVICE_KEY = 'test-only-airkorea-decoded-key+slash==';

/** The task's secret marker: it must never appear in any response body (success or error). */
const SECRET_KEY_MARKER = 'test-kma-secret-marker';

/**
 * `2026-07-22T05:10:00.000+09:00` as absolute epoch ms, computed with `Date.UTC` (pure, deterministic).
 * Under the production candidate selector this SHORT instant yields primary `20260722/0500`. First clock
 * read (request-plan reference).
 */
const CLOCK_AT_0510_KST_20260722 = Date.UTC(2026, 6, 21, 20, 10, 0, 0);

/** A distinct, later instant used as the second clock read (the resolver's `fetchedAt`). */
const FETCHED_AT_EPOCH_MS = Date.UTC(2026, 6, 21, 20, 11, 22, 333);

/** The UTC `Z` ms ISO string the resolver derives from {@link FETCHED_AT_EPOCH_MS}. */
const FETCHED_AT_ISO = '2026-07-21T20:11:22.333Z';

/**
 * `2026-07-22T05:12:10.000+09:00` as absolute epoch ms — the **third** clock read (the current PR #66
 * request factory's reference instant), used once the combined graph (PR #78, wired by PR #81) attempts
 * current after a hourly success. It is past the PR #79 availability-delay selector's 10-minute threshold
 * for the `0500` issuance (`05:00 + 10min = 05:10 <= 05:12:10`) and not yet past the threshold for `0600`,
 * so the selector still picks the same `0500` issuance the hourly fixtures above use.
 */
const CURRENT_REQUEST_EPOCH_MS = Date.UTC(2026, 6, 21, 20, 12, 10, 0);

/** The **fourth** clock read — the current PR #73 metadata resolver's `fetchedAt` materialization. */
const CURRENT_FETCHED_AT_EPOCH_MS = Date.UTC(2026, 6, 21, 20, 13, 45, 678);
const CURRENT_FETCHED_AT_ISO = '2026-07-21T20:13:45.678Z';

/**
 * The **fifth** clock read — the PR #86 AirKorea current source metadata resolver's `fetchedAt`
 * materialization, read only after all three AirKorea provider calls (TM coordinate, nearby station,
 * current air quality) resolve successfully.
 */
const AIRKOREA_FETCHED_AT_EPOCH_MS = Date.UTC(2026, 6, 21, 20, 15, 30, 0);
const AIRKOREA_FETCHED_AT_ISO = '2026-07-21T20:15:30.000Z';

/** The fixed app-internal `sourceId` for a KMA 단기예보 hourly source. */
const SHORT_SOURCE_ID = 'kma-short-forecast-hourly';

/** The fixed app-internal `sourceId` for the KMA 초단기실황 (`getUltraSrtNcst`) current source. */
const CURRENT_SOURCE_ID = 'kma-ultra-short-current-observation';

/** The fixed app-internal `sourceId` for the AirKorea 측정소별 실시간 측정정보 current air-quality source. */
const AIRKOREA_SOURCE_ID = 'airkorea-current-air-quality';

/** The injected response-`meta` clock instant (distinct from the KMA data clock) and its ISO string. */
const META_GENERATED_AT_ISO = '2026-07-21T20:16:00.000Z';

/** Internal keys that must never appear at any depth of a serialized `/weather` response. */
const FORBIDDEN_KEYS = [
  'selection',
  'execution',
  'primary',
  'previous',
  'trace',
  'product',
  'fallbackUsed',
  'selected',
  'primaryIssuance',
  'previousIssuance',
  'baseDate',
  'baseTime',
  'nx',
  'ny',
  'grid',
  'serviceKey',
  'ServiceKey',
] as const;

/** Transport secrets / raw-KMA values that must never leak into a response body. */
const FORBIDDEN_LEAKAGE_STRINGS = [
  FAKE_KMA_SERVICE_KEY,
  'apis.data.go.kr',
  'fcstValue',
  'obsrValue',
  'NORMAL_SERVICE',
  '적설없음',
  '1.0mm',
];

const encoder = new TextEncoder();
const byteLen = (value: string): number => encoder.encode(value).length;

// ---------------------------------------------------------------------------
// Fixtures (fresh per call).
// ---------------------------------------------------------------------------

function makeLocation(overrides: Partial<WeatherLocation> = {}): WeatherLocation {
  return {
    id: 'loc_seoul_jung',
    displayName: '서울특별시 중구',
    countryCode: 'KR',
    adminArea1: '서울특별시',
    adminArea2: '중구',
    adminArea3: null,
    latitude: SEOUL_LATITUDE,
    longitude: SEOUL_LONGITUDE,
    timezone: 'Asia/Seoul',
    ...overrides,
  };
}

function requestBody(overrides: Partial<WeatherLocation> = {}): string {
  return JSON.stringify({ location: makeLocation(overrides) });
}

/**
 * A synthetic, contract-valid Korean **leaf** location (non-null `adminArea1`/`adminArea2`/
 * `adminArea3`) — the administrative granularity the PR #85 AirKorea location service requires to
 * resolve a TM coordinate. Distinct from {@link makeLocation} (whose `adminArea3` is `null`, exercising
 * the AirKorea degradation path). `adminArea1`/`adminArea2`/`adminArea3` match the synthetic AirKorea
 * TM-coordinate/nearby-station fixtures below exactly; latitude/longitude stay at the real Seoul grid
 * `60/127` (the KMA pipeline never reads administrative names).
 */
function makeLeafLocation(overrides: Partial<WeatherLocation> = {}): WeatherLocation {
  return {
    id: 'loc_seoul_hyehwa',
    displayName: '서울특별시 종로구 혜화동',
    countryCode: 'KR',
    adminArea1: '서울특별시',
    adminArea2: '종로구',
    adminArea3: '혜화동',
    latitude: SEOUL_LATITUDE,
    longitude: SEOUL_LONGITUDE,
    timezone: 'Asia/Seoul',
    ...overrides,
  };
}

function leafRequestBody(overrides: Partial<WeatherLocation> = {}): string {
  return JSON.stringify({ location: makeLeafLocation(overrides) });
}

/** A fixed fake KMA request-plan clock with a `vi.fn` so its read count is directly assertable. */
function fixedClock(epochMilliseconds: number) {
  const nowEpochMilliseconds = vi.fn(() => epochMilliseconds);
  const clock: KmaForecastRequestClock = { nowEpochMilliseconds };
  return { clock, nowEpochMilliseconds };
}

/** A fake clock returning `values[i]` on its i-th call (last value repeats). */
function scriptedClock(values: readonly number[]) {
  const nowEpochMilliseconds = vi.fn((): number => {
    const callIndex = nowEpochMilliseconds.mock.calls.length - 1;
    return values[Math.min(callIndex, values.length - 1)];
  });
  const clock: KmaForecastRequestClock = { nowEpochMilliseconds };
  return { clock, nowEpochMilliseconds };
}

/** A fake clock that works for the request plan (first call) but throws on the resolver read. */
function throwingSecondClock(firstValue: number, error: unknown) {
  const nowEpochMilliseconds = vi.fn((): number => {
    const callIndex = nowEpochMilliseconds.mock.calls.length - 1;
    if (callIndex === 0) {
      return firstValue;
    }
    throw error;
  });
  const clock: KmaForecastRequestClock = { nowEpochMilliseconds };
  return { clock, nowEpochMilliseconds };
}

interface FetchRecord {
  readonly url: unknown;
  readonly init: RequestInit | undefined;
}

/** An in-memory `fetch` that records calls and returns a fresh `Response` from `makeResponse(index)`. */
function recordingFetch(makeResponse: (callIndex: number) => Response) {
  const calls: FetchRecord[] = [];
  const fetchImpl = ((url: unknown, init?: RequestInit) => {
    const index = calls.length;
    calls.push({ url, init });
    return Promise.resolve(makeResponse(index));
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

/** A `fetch` that must never run — throws loudly if the provider ever calls it. */
function neverCalledFetch() {
  const calls: FetchRecord[] = [];
  const fetchImpl = ((url: unknown, init?: RequestInit) => {
    calls.push({ url, init });
    throw new Error('test setup: fetch was called but should not have been');
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

/**
 * The day-anchor request the production route issues so `daily` can include today: the short forecast
 * published at 23:00 KST on the previous day (see `../services/kma-day-anchor-hourly.ts`). No
 * scenario in this file has a primary or fallback issuance at 23:00, so the base time identifies it.
 */
/** Any AirKorea request (측정소정보 or 대기오염정보). */
function isAirKoreaRequest(url: URL): boolean {
  return url.pathname.includes('/B552584/');
}

/**
 * The default AirKorea answer of the KMA-only dispatcher: unavailable. Every Korean location now
 * reaches AirKorea (its TM coordinates are projected locally), so tests that are about the KMA
 * sections keep exactly the "air quality missing" overview they were written for.
 */
function airKoreaUnavailableResponse(): Response {
  return new Response('upstream unavailable', { status: 503 });
}

function isDayAnchorRequest(url: URL): boolean {
  return url.pathname.endsWith('/getVilageFcst') && url.searchParams.get('base_time') === '2300';
}

/** `YYYYMMDD` of the day after `baseDate`. */
function nextCompactDate(baseDate: string): string {
  const next = new Date(
    Date.UTC(
      Number(baseDate.slice(0, 4)),
      Number(baseDate.slice(4, 6)) - 1,
      Number(baseDate.slice(6, 8)) + 1,
    ),
  );
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${next.getUTCFullYear()}${pad(next.getUTCMonth() + 1)}${pad(next.getUTCDate())}`;
}

/**
 * Complete SHORT slots for the given clock hours of the day a day-anchor issuance covers, echoing
 * the request's own issuance date and grid so the provider accepts them. `temperatureOf` sets
 * `TMP` per hour; every other category is the shared constant.
 */
function dayAnchorItems(
  url: URL,
  hours: readonly number[],
  temperatureOf: (hour: number) => string = () => '20.0',
): RawItem[] {
  const baseDate = url.searchParams.get('base_date') ?? '';
  const fcstDate = nextCompactDate(baseDate);
  const items: RawItem[] = [];
  for (const hour of hours) {
    for (const { category, fcstValue } of SHORT_SLOT_CATEGORY_VALUES) {
      items.push({
        baseDate,
        baseTime: '2300',
        category,
        fcstDate,
        fcstTime: `${hour < 10 ? `0${hour}` : hour}00`,
        fcstValue: category === 'TMP' ? temperatureOf(hour) : fcstValue,
        nx: Number(url.searchParams.get('nx')),
        ny: Number(url.searchParams.get('ny')),
      });
    }
  }
  return items;
}

/**
 * The default day-anchor answer: a single valid 00:00 slot. One extra hour can never complete a
 * calendar day, so tests that are not about "today" behave exactly as they did before the request
 * existed.
 */
function defaultDayAnchorResponse(url: URL): Response {
  return jsonOk(successBody(dayAnchorItems(url, [0])));
}

/**
 * A fresh in-memory `fetch` that dispatches between the hourly `getVilageFcst` endpoint and the current
 * `getUltraSrtNcst` endpoint by inspecting the request URL path, recording every call (in invocation
 * order, across both endpoints) and returning a fresh `Response` per call from the matching handler. Each
 * handler receives its own **per-endpoint** call index. Mirrors the pattern established in
 * `kma-location-current-hourly-overview.test.ts`.
 */
function dispatchFetch(handlers: {
  readonly vilageFcst: (callIndex: number) => Response;
  readonly ultraSrtNcst: (callIndex: number) => Response;
  readonly dayAnchor?: (url: URL) => Response;
  readonly airKorea?: (url: URL) => Response;
}) {
  const calls: FetchRecord[] = [];
  const dayAnchorCalls: FetchRecord[] = [];
  const airKoreaCalls: FetchRecord[] = [];
  let vilageFcstCallCount = 0;
  let ultraSrtNcstCallCount = 0;
  const fetchImpl = ((url: unknown, init?: RequestInit) => {
    const requestUrl = url as URL;
    // The day-anchor request is answered on its own channel: it is neither recorded in `calls` nor
    // counted as a `vilageFcst` call, so those keep describing the primary/fallback requests.
    if (isDayAnchorRequest(requestUrl)) {
      dayAnchorCalls.push({ url: requestUrl, init });
      return Promise.resolve((handlers.dayAnchor ?? defaultDayAnchorResponse)(requestUrl));
    }
    // AirKorea likewise: this dispatcher is for the KMA sections, so AirKorea requests are recorded
    // separately and answered as unavailable by default.
    if (isAirKoreaRequest(requestUrl)) {
      airKoreaCalls.push({ url: requestUrl, init });
      return Promise.resolve((handlers.airKorea ?? airKoreaUnavailableResponse)(requestUrl));
    }
    calls.push({ url: requestUrl, init });
    if (requestUrl.pathname.endsWith('/getVilageFcst')) {
      const index = vilageFcstCallCount;
      vilageFcstCallCount += 1;
      return Promise.resolve(handlers.vilageFcst(index));
    }
    if (requestUrl.pathname.endsWith('/getUltraSrtNcst')) {
      const index = ultraSrtNcstCallCount;
      ultraSrtNcstCallCount += 1;
      // Answer one macrotask later than the hourly endpoint: hourly and current now run in
      // parallel, and this keeps the order of their source-metadata clock reads deterministic.
      return new Promise<Response>((resolve) => {
        setTimeout(() => {
          resolve(handlers.ultraSrtNcst(index));
        }, 0);
      });
    }
    throw new Error(`test setup: unexpected fetch path ${requestUrl.pathname}`);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, dayAnchorCalls, airKoreaCalls };
}

// ---------------------------------------------------------------------------
// AirKorea raw fixtures (mirrors kma-airkorea-weather-overview.test.ts's already-verified fixtures).
// ---------------------------------------------------------------------------

function nearbyStationSuccessBody(items: readonly Record<string, unknown>[]): string {
  return JSON.stringify({
    response: {
      header: { resultCode: '00', resultMsg: 'NORMAL_CODE' },
      body: { numOfRows: 10, pageNo: 1, totalCount: items.length, items },
    },
  });
}

function nearbyStationItem(overrides: Record<string, unknown> = {}) {
  return { tm: 1.2, stationName: '종로구', addr: '서울특별시 종로구', ...overrides };
}

function currentAirQualitySuccessBody(items: readonly Record<string, unknown>[]): string {
  return JSON.stringify({
    response: {
      header: { resultCode: '00', resultMsg: 'NORMAL_SERVICE' },
      body: { numOfRows: 100, pageNo: 1, totalCount: items.length, items },
    },
  });
}

/** A complete current-air-quality item; every normalized field below is derived from these values. */
function currentAirQualityItem(overrides: Record<string, unknown> = {}) {
  return {
    dataTime: '2026-08-11 14:00',
    stationName: '종로구',
    pm10Value: '73',
    pm25Value: '44',
    o3Value: '0.043',
    khaiValue: '75',
    khaiGrade: '2',
    pm10Grade: '2',
    pm25Grade: '3',
    o3Grade: '1',
    ...overrides,
  };
}

/**
 * Dispatch across all five upstream endpoints (KMA `getVilageFcst`/`getUltraSrtNcst`, AirKorea
 * `getTMStdrCrdnt`/`getNearbyMsrstnList`/`getMsrstnAcctoRltmMesureDnsty`) by URL path — the PR #86
 * combined-graph counterpart of {@link dispatchFetch} above, used only by the leaf-location AirKorea
 * success test so the existing two-endpoint KMA-only tests stay untouched.
 */
function dispatchFetchWithAirKorea(handlers: {
  readonly vilageFcst: (callIndex: number) => Response;
  readonly ultraSrtNcst: (callIndex: number) => Response;
  readonly nearbyStation: () => Response;
  readonly currentAirQuality: (url: URL) => Response;
  readonly dayAnchor?: (url: URL) => Response;
}) {
  const calls: FetchRecord[] = [];
  const dayAnchorCalls: FetchRecord[] = [];
  let vilageFcstCallCount = 0;
  let ultraSrtNcstCallCount = 0;
  const fetchImpl = ((url: unknown, init?: RequestInit) => {
    const requestUrl = url as URL;
    // Same separate day-anchor channel as dispatchFetch above.
    if (isDayAnchorRequest(requestUrl)) {
      dayAnchorCalls.push({ url: requestUrl, init });
      return Promise.resolve((handlers.dayAnchor ?? defaultDayAnchorResponse)(requestUrl));
    }
    calls.push({ url: requestUrl, init });
    if (requestUrl.pathname.endsWith('/getVilageFcst')) {
      const index = vilageFcstCallCount;
      vilageFcstCallCount += 1;
      return Promise.resolve(handlers.vilageFcst(index));
    }
    if (requestUrl.pathname.endsWith('/getUltraSrtNcst')) {
      const index = ultraSrtNcstCallCount;
      ultraSrtNcstCallCount += 1;
      // Answer one macrotask later than the hourly endpoint: hourly and current now run in
      // parallel, and this keeps the order of their source-metadata clock reads deterministic.
      return new Promise<Response>((resolve) => {
        setTimeout(() => {
          resolve(handlers.ultraSrtNcst(index));
        }, 0);
      });
    }
    if (requestUrl.pathname.endsWith('/getTMStdrCrdnt')) {
      throw new Error('test setup: getTMStdrCrdnt must not be requested — TM coordinates are projected locally');
    }
    if (requestUrl.pathname.endsWith('/getNearbyMsrstnList')) {
      return Promise.resolve(handlers.nearbyStation());
    }
    if (requestUrl.pathname.endsWith('/getMsrstnAcctoRltmMesureDnsty')) {
      return Promise.resolve(handlers.currentAirQuality(requestUrl));
    }
    throw new Error(`test setup: unexpected fetch path ${requestUrl.pathname}`);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, dayAnchorCalls };
}

interface RawItem {
  baseDate: string;
  baseTime: string;
  category: string;
  fcstDate: string;
  fcstTime: string;
  fcstValue: string | null;
  nx: number;
  ny: number;
}

const SHORT_SLOT_CATEGORY_VALUES: ReadonlyArray<{ category: string; fcstValue: string }> = [
  { category: 'TMP', fcstValue: '25.5' },
  { category: 'SKY', fcstValue: '1' },
  { category: 'PTY', fcstValue: '0' },
  { category: 'POP', fcstValue: '20' },
  { category: 'PCP', fcstValue: '1.0mm' },
  { category: 'SNO', fcstValue: '적설없음' },
  { category: 'REH', fcstValue: '55' },
  { category: 'WSD', fcstValue: '3.4' },
  { category: 'VEC', fcstValue: '270' },
];

/** A complete SHORT slot (all nine categories) dated to `baseTime`, at the Seoul grid `60/127`. */
function completeShortSlotItems(baseTime: string): RawItem[] {
  return SHORT_SLOT_CATEGORY_VALUES.map(({ category, fcstValue }) => ({
    baseDate: '20260722',
    baseTime,
    category,
    fcstDate: '20260722',
    fcstTime: '0600',
    fcstValue,
    nx: 60,
    ny: 127,
  }));
}

/**
 * A **complete** SHORT day: all nine categories for every clock hour `0000`-`2300` of forecast date
 * `20260722`, at the Seoul grid `60/127`. This is the minimum a real 단기예보 issuance must contain
 * before the PR #96 daily derivation will publish a day, so it is what the production-path daily
 * regression below feeds through the real graph.
 *
 * `TMP` rises `18.0` -> `29.5` in `0.5` steps so the derived min/max are provably the 24-hour
 * extremes (never the 09:00/15:00 values), and `POP` is deliberately distinct at 09:00 (`60`) and
 * 15:00 (`10`) so morning/afternoon can be told apart from the constant `20` of every other hour.
 */
function completeShortDayItems(baseTime: string): RawItem[] {
  const items: RawItem[] = [];
  for (let hour = 0; hour < 24; hour += 1) {
    const fcstTime = `${hour < 10 ? `0${hour}` : hour}00`;
    const temperature = (18 + hour * 0.5).toFixed(1);
    const probability = hour === 9 ? '60' : hour === 15 ? '10' : '20';
    for (const { category, fcstValue } of SHORT_SLOT_CATEGORY_VALUES) {
      items.push({
        baseDate: '20260722',
        baseTime,
        category,
        fcstDate: '20260722',
        fcstTime,
        fcstValue:
          category === 'TMP'
            ? temperature
            : category === 'POP'
              ? probability
              : fcstValue,
        nx: 60,
        ny: 127,
      });
    }
  }
  return items;
}

interface CurrentRawItem {
  baseDate: string;
  baseTime: string;
  category: string;
  obsrValue: string | null;
  nx: number;
  ny: number;
}

/** A raw current-observation item at the `20260722`/`0500` issuance, Seoul grid `{ nx: 60, ny: 127 }`. */
function currentItem(overrides: Partial<CurrentRawItem> = {}): CurrentRawItem {
  return {
    baseDate: '20260722',
    baseTime: '0500',
    category: 'T1H',
    obsrValue: '23.5',
    nx: 60,
    ny: 127,
    ...overrides,
  };
}

/** The full set of categories 초단기실황 provides — the same PR #78 fixture values. */
function fullCurrentSlotItems(): CurrentRawItem[] {
  return [
    currentItem({ category: 'T1H', obsrValue: '23.5' }),
    currentItem({ category: 'PTY', obsrValue: '0' }),
    currentItem({ category: 'REH', obsrValue: '55' }),
    currentItem({ category: 'WSD', obsrValue: '3.4' }),
    currentItem({ category: 'VEC', obsrValue: '270' }),
    currentItem({ category: 'RN1', obsrValue: '0' }),
  ];
}

function successBody(items: readonly (RawItem | CurrentRawItem)[], options: { totalCount?: number } = {}): string {
  return JSON.stringify({
    response: {
      header: { resultCode: '00', resultMsg: 'NORMAL_SERVICE' },
      body: {
        dataType: 'JSON',
        pageNo: 1,
        numOfRows: 2000,
        totalCount: options.totalCount ?? items.length,
        items: { item: items },
      },
    },
  });
}

function emptySuccessBody(): string {
  return successBody([], { totalCount: 0 });
}

function jsonOk(bodyString: string): Response {
  return new Response(bodyString, { status: 200 });
}

/** The nine-category slot normalizes to exactly this `HourlyForecast` at forecast time `0600`. */
const EXPECTED_SHORT_FORECAST_AT_0600 = {
  forecastAt: '2026-07-22T06:00:00+09:00',
  condition: 'CLEAR',
  temperatureCelsius: 25.5,
  feelsLikeCelsius: null,
  precipitationProbabilityPercent: 20,
  precipitationAmountMillimeters: 1,
  snowfallAmountCentimeters: 0,
  humidityPercent: 55,
  windSpeedMetersPerSecond: 3.4,
  windDirectionDegrees: 270,
};

// ---------------------------------------------------------------------------
// Assertion helpers.
// ---------------------------------------------------------------------------

function collectKeys(value: unknown, keys: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const element of value) {
      collectKeys(element, keys);
    }
  } else if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      keys.add(key);
      collectKeys((value as Record<string, unknown>)[key], keys);
    }
  }
  return keys;
}

function expectNoForbiddenKeys(response: unknown): void {
  const present = collectKeys(response);
  for (const forbidden of FORBIDDEN_KEYS) {
    expect(present.has(forbidden)).toBe(false);
  }
}

function expectNoLeakage(value: unknown, ...extra: readonly string[]): void {
  const serialized = JSON.stringify(value);
  for (const forbidden of [...FORBIDDEN_LEAKAGE_STRINGS, ...extra]) {
    expect(serialized).not.toContain(forbidden);
  }
}

/**
 * An upstream runtime that keeps the real cache clock but discards failure lines, so tests whose
 * fake upstream is deliberately unavailable do not print a warning each.
 */
const QUIET_UPSTREAM_RUNTIME = {
  now: (): number => Date.now(),
  logFailure: (): void => {},
};

/** Build the full production app for a given set of options. */
function buildApp(options: ProductionWeatherRouteOptions) {
  return createApiApp({
    weatherRoute: createWeatherRoute(
      createProductionWeatherRouteDependencies({
        // Silent unless a test injects its own runtime (or passes `undefined` for the real default).
        upstreamRuntime: QUIET_UPSTREAM_RUNTIME,
        ...options,
      }),
    ),
  });
}

function postWeather(
  app: ReturnType<typeof buildApp>,
  init: { body?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  const requestInit: RequestInit = {
    method: 'POST',
    headers: init.headers ?? { 'content-type': 'application/json' },
  };
  if (init.body !== undefined) {
    requestInit.body = init.body;
  }
  return Promise.resolve(app.request('/weather', requestInit));
}

function spyOnConsole() {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  return {
    expectSilent(): void {
      expect(log).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 13.A — server-owned product policy.
// ---------------------------------------------------------------------------

describe('createProductionWeatherRouteDependencies — product policy', () => {
  it('fixes the product to SHORT_FORECAST, independent of any client/request input', () => {
    expect(PRODUCTION_WEATHER_PRODUCT).toBe(KmaForecastProduct.SHORT_FORECAST);

    const deps = createProductionWeatherRouteDependencies({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl: neverCalledFetch().fetchImpl,
    });

    // The dependency product equals the named constant (which equals the enum value), never ULTRA.
    expect(deps.product).toBe(PRODUCTION_WEATHER_PRODUCT);
    expect(deps.product).toBe(SHORT);
    expect(deps.product).not.toBe(ULTRA);
  });
});

// ---------------------------------------------------------------------------
// 13.B — service→route adapter (input + exact AbortSignal + verbatim result).
// ---------------------------------------------------------------------------

describe('createProductionWeatherRouteDependencies — service adapter', () => {
  it('binds the PR #78 combined service, running hourly then current, and returns the internal result verbatim', async () => {
    const { fetchImpl, calls } = dispatchFetch({
      vilageFcst: () => jsonOk(successBody(completeShortSlotItems('0500'))),
      ultraSrtNcst: () => jsonOk(successBody(fullCurrentSlotItems())),
    });
    const { clock } = scriptedClock([
      CLOCK_AT_0510_KST_20260722,
      CURRENT_REQUEST_EPOCH_MS,
      FETCHED_AT_EPOCH_MS,
      CURRENT_FETCHED_AT_EPOCH_MS,
    ]);
    const deps = createProductionWeatherRouteDependencies({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl,
      clock,
    });

    const controller = new AbortController();
    const result = await deps.executeOverview(
      { product: PRODUCTION_WEATHER_PRODUCT, location: makeLocation() },
      controller.signal,
    );

    // Exactly two provider calls, hourly first (this is the mutation-sensitive check: reverting the
    // adapter to the PR #27 hourly-only composition/method would leave this at one call, never reach
    // getUltraSrtNcst, and fail here).
    expect(calls).toHaveLength(2);
    const hourlyUrl = calls[0].url as URL;
    const currentUrl = calls[1].url as URL;
    expect(hourlyUrl.pathname.endsWith('/getVilageFcst')).toBe(true);
    expect(currentUrl.pathname.endsWith('/getUltraSrtNcst')).toBe(true);

    // The input reached the KMA graph unchanged: both requests are dated to the availability-aware 0500
    // issuance at the real Seoul grid.
    expect(hourlyUrl.searchParams.get('base_time')).toBe('0500');
    expect(hourlyUrl.searchParams.get('nx')).toBe('60');
    expect(hourlyUrl.searchParams.get('ny')).toBe('127');
    expect(currentUrl.searchParams.get('base_time')).toBe('0500');
    expect(currentUrl.searchParams.get('nx')).toBe('60');
    expect(currentUrl.searchParams.get('ny')).toBe('127');

    // The adapter returns the PR #77 INTERNAL result verbatim (selection + overview), not a presenter
    // body — proving it applies no transformation. The result stays exactly
    // KmaLocationHourlyOverviewResult-compatible.
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect('selection' in result).toBe(true);
      expect('overview' in result).toBe(true);
      expect(result.overview.hourly).toEqual([EXPECTED_SHORT_FORECAST_AT_0600]);
      expect(result.overview.current).not.toBeNull();
    }
  });

  it('forwards the exact caller AbortSignal to the service — a pre-aborted signal short-circuits both hourly and current before any fetch (no new controller)', async () => {
    const { fetchImpl, calls } = neverCalledFetch();
    const { clock, nowEpochMilliseconds } = scriptedClock([
      CLOCK_AT_0510_KST_20260722,
      CURRENT_REQUEST_EPOCH_MS,
    ]);
    const deps = createProductionWeatherRouteDependencies({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl,
      clock,
    });

    const controller = new AbortController();
    controller.abort();

    const result = await deps.executeOverview(
      { product: PRODUCTION_WEATHER_PRODUCT, location: makeLocation() },
      controller.signal,
    );

    // The provider saw the aborted caller signal and short-circuited before fetch → no hourly selection,
    // and the combined graph still attempts current (a hourly no-selection success is still a hourly
    // success), which also sees the aborted signal and degrades to current: null. If the adapter had
    // wrapped the signal in a new controller, the providers would have proceeded to fetch.
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.selection.selected).toBe(false);
      expect(result.overview.current).toBeNull();
    }
    expect(calls).toHaveLength(0);
    // The hourly request plan reads the clock once, then the current request factory reads it once —
    // neither the hourly nor the current metadata resolver ever runs (no selected source, no live
    // current result).
    expect(nowEpochMilliseconds).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// 13.C — response meta: clock / generatedAt.
// ---------------------------------------------------------------------------

describe('createProductionWeatherRouteDependencies — meta clock', () => {
  it('uses an injected clock for generatedAt in exact ISO millisecond Z format, calling it exactly once per meta', () => {
    const now = vi.fn(() => new Date(META_GENERATED_AT_ISO));
    const deps = createProductionWeatherRouteDependencies({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl: neverCalledFetch().fetchImpl,
      now,
    });

    // Not called at construction.
    expect(now).not.toHaveBeenCalled();

    const meta = deps.createMeta(
      new Request('http://localhost/weather', { method: 'POST' }),
    );

    expect(meta.generatedAt).toBe(META_GENERATED_AT_ISO);
    expect(meta.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(isoDateTime.safeParse(meta.generatedAt).success).toBe(true);
    expect(now).toHaveBeenCalledTimes(1);
  });

  it('defaults generatedAt to the real UTC clock (Z form) with no injected clock', () => {
    const deps = createProductionWeatherRouteDependencies({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl: neverCalledFetch().fetchImpl,
    });

    const meta = deps.createMeta(
      new Request('http://localhost/weather', { method: 'POST' }),
    );

    expect(isoDateTime.safeParse(meta.generatedAt).success).toBe(true);
    expect(meta.generatedAt.endsWith('Z')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 13.D — response meta: server-generated requestId, inbound headers ignored.
// ---------------------------------------------------------------------------

describe('createProductionWeatherRouteDependencies — meta requestId', () => {
  it('uses an injected requestId factory (called once) and ignores inbound x-request-id / x-vercel-id', () => {
    const createRequestId = vi.fn(() => 'req-server-generated-777');
    const deps = createProductionWeatherRouteDependencies({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl: neverCalledFetch().fetchImpl,
      createRequestId,
    });

    expect(createRequestId).not.toHaveBeenCalled();

    const meta = deps.createMeta(
      new Request('http://localhost/weather', {
        method: 'POST',
        headers: {
          'x-request-id': 'inbound-x-request-id-MUST-BE-IGNORED',
          'x-vercel-id': 'inbound-x-vercel-id-MUST-BE-IGNORED',
        },
      }),
    );

    expect(meta.requestId).toBe('req-server-generated-777');
    expect(meta.requestId).not.toBe('inbound-x-request-id-MUST-BE-IGNORED');
    expect(meta.requestId).not.toBe('inbound-x-vercel-id-MUST-BE-IGNORED');
    expect(createRequestId).toHaveBeenCalledTimes(1);
  });

  it('defaults requestId to a fresh non-empty UUID string per meta', () => {
    const deps = createProductionWeatherRouteDependencies({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl: neverCalledFetch().fetchImpl,
    });

    const first = deps.createMeta(new Request('http://localhost/weather', { method: 'POST' }));
    const second = deps.createMeta(new Request('http://localhost/weather', { method: 'POST' }));

    expect(typeof first.requestId).toBe('string');
    expect((first.requestId ?? '').length).toBeGreaterThan(0);
    // A UUID is generated freshly per meta, so two metas differ.
    expect(first.requestId).not.toBe(second.requestId);
  });
});

// ---------------------------------------------------------------------------
// 13.E — KMA_SERVICE_KEY validation and fail-fast.
// ---------------------------------------------------------------------------

describe('createProductionWeatherRouteDependencies — service key fail-fast', () => {
  it.each([
    { name: 'empty', key: '' },
    { name: 'whitespace-only (spaces)', key: '   ' },
    { name: 'whitespace-only (tab/newline)', key: '\t\n' },
  ])('throws the fixed safe message for a $name key, with no fetch', ({ key }) => {
    const { fetchImpl, calls } = neverCalledFetch();

    expect(() =>
      createProductionWeatherRouteDependencies({ serviceKey: key, airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY, fetchImpl }),
    ).toThrow(KMA_SERVICE_KEY_REQUIRED_MESSAGE);
    expect(calls).toHaveLength(0);
  });

  it('throws for a whitespace-padded secret-shaped key without leaking the key value', () => {
    const { fetchImpl, calls } = neverCalledFetch();
    const paddedSecret = `  ${SECRET_KEY_MARKER}-padded==  `;

    let caught: unknown;
    try {
      createProductionWeatherRouteDependencies({ serviceKey: paddedSecret, airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY, fetchImpl });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(KMA_SERVICE_KEY_REQUIRED_MESSAGE);
    expect((caught as Error).message).not.toContain(SECRET_KEY_MARKER);
    expect(calls).toHaveLength(0);
  });

  it('accepts a non-empty key and keeps it off the response body (used only in transport)', async () => {
    const { fetchImpl } = dispatchFetch({
      vilageFcst: () => jsonOk(successBody(completeShortSlotItems('0500'))),
      ultraSrtNcst: () => jsonOk(successBody(fullCurrentSlotItems())),
    });
    const { clock } = scriptedClock([
      CLOCK_AT_0510_KST_20260722,
      CURRENT_REQUEST_EPOCH_MS,
      FETCHED_AT_EPOCH_MS,
      CURRENT_FETCHED_AT_EPOCH_MS,
    ]);
    const app = buildApp({ serviceKey: FAKE_KMA_SERVICE_KEY, airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY, fetchImpl, clock });

    const res = await postWeather(app, { body: requestBody() });
    const body = (await res.json()) as WeatherResponseV1;

    expect(res.status).toBe(200);
    // The key round-trips through the transport URL but never onto the response surface.
    expectNoLeakage(body);
  });
});

// ---------------------------------------------------------------------------
// 13.F — construction side effects (none).
// ---------------------------------------------------------------------------

describe('createProductionWeatherRouteDependencies — construction is side-effect free', () => {
  it('reads no clock, generates no requestId, calls no fetch, and logs nothing at construction', () => {
    const consoleSpy = spyOnConsole();
    const { fetchImpl, calls } = neverCalledFetch();
    const { clock, nowEpochMilliseconds } = fixedClock(CLOCK_AT_0510_KST_20260722);
    const now = vi.fn(() => new Date(META_GENERATED_AT_ISO));
    const createRequestId = vi.fn(() => 'unused-at-construction');

    createProductionWeatherRouteDependencies({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl,
      clock,
      now,
      createRequestId,
    });

    expect(calls).toHaveLength(0);
    expect(nowEpochMilliseconds).not.toHaveBeenCalled();
    expect(now).not.toHaveBeenCalled();
    expect(createRequestId).not.toHaveBeenCalled();
    consoleSpy.expectSilent();
  });
});

// ---------------------------------------------------------------------------
// 14 — full production app integration through POST /weather and GET /health.
// ---------------------------------------------------------------------------

describe('production app integration — POST /weather', () => {
  it('A. valid request → 200 WeatherSuccessResponseV1 with server-owned SHORT_FORECAST hourly, current, and server meta', async () => {
    const { fetchImpl, calls } = dispatchFetch({
      vilageFcst: () => jsonOk(successBody(completeShortSlotItems('0500'))),
      ultraSrtNcst: () => jsonOk(successBody(fullCurrentSlotItems())),
    });
    const { clock } = scriptedClock([
      CLOCK_AT_0510_KST_20260722,
      CURRENT_REQUEST_EPOCH_MS,
      FETCHED_AT_EPOCH_MS,
      CURRENT_FETCHED_AT_EPOCH_MS,
    ]);
    const app = buildApp({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl,
      clock,
      now: () => new Date(META_GENERATED_AT_ISO),
      createRequestId: () => 'req-integration-success',
    });

    const res = await postWeather(app, { body: requestBody() });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as WeatherResponseV1;
    expect(weatherSuccessResponseV1.safeParse(body).success).toBe(true);
    if (!body.ok) {
      throw new Error('expected a success response');
    }

    // Exactly two upstream calls, hourly first then current, both dated to the 0500 issuance.
    expect(calls).toHaveLength(2);
    const hourlyUrl = calls[0].url as URL;
    const currentUrl = calls[1].url as URL;
    expect(hourlyUrl.pathname.endsWith('/getVilageFcst')).toBe(true);
    expect(currentUrl.pathname.endsWith('/getUltraSrtNcst')).toBe(true);

    // The public overview carries the SHORT hourly source and the current-observation source, both with
    // their own provenance; missingSections carries neither HOURLY nor CURRENT.
    expect(body.data.hourly).toEqual([EXPECTED_SHORT_FORECAST_AT_0600]);
    expect(body.data.current).not.toBeNull();
    // The synthetic observation is dry (PTY 0), which on its own normalizes to UNKNOWN. The 06:00
    // forecast slot, an hour after the 05:00 observation, lends it its sky state.
    expect(body.data.current?.observedAt).toBe('2026-07-22T05:00:00+09:00');
    expect(body.data.current?.condition).toBe('CLEAR');
    expect(body.data.missingSections).not.toContain('HOURLY');
    expect(body.data.missingSections).not.toContain('CURRENT');

    // Source order: CURRENT precedes HOURLY (the PR #76 assembler's fixed ordering).
    expect(body.data.sources).toHaveLength(2);
    expect(body.data.sources[0].sourceId).toBe(CURRENT_SOURCE_ID);
    expect(body.data.sources[0].fetchedAt).toBe(CURRENT_FETCHED_AT_ISO);
    expect(body.data.sources[1].sourceId).toBe(SHORT_SOURCE_ID);
    expect(body.data.sources[1].fetchedAt).toBe(FETCHED_AT_ISO);

    // Server-owned meta: contractVersion from the route, generatedAt from the meta clock, requestId
    // server-generated (distinct from the KMA data clock's fetchedAt).
    expect(body.meta.contractVersion).toBe(CONTRACT_VERSION);
    expect(body.meta.generatedAt).toBe(META_GENERATED_AT_ISO);
    expect(body.meta.requestId).toBe('req-integration-success');

    // No selection/trace/service-key leak.
    expectNoForbiddenKeys(body);
    expectNoLeakage(body);
    expect(Object.keys(body).sort()).toEqual(['data', 'meta', 'ok']);
  });

  it('A2. hourly success + resolved current provider failure → 200 with current:null, hourly still populated, CURRENT missing, HOURLY not', async () => {
    const upstreamErrorMarker = 'secret upstream current error page';
    const { fetchImpl, calls } = dispatchFetch({
      vilageFcst: () => jsonOk(successBody(completeShortSlotItems('0500'))),
      ultraSrtNcst: () => new Response(upstreamErrorMarker, { status: 503 }),
    });
    const { clock } = scriptedClock([
      CLOCK_AT_0510_KST_20260722,
      CURRENT_REQUEST_EPOCH_MS,
      FETCHED_AT_EPOCH_MS,
      CURRENT_FETCHED_AT_EPOCH_MS,
    ]);
    const app = buildApp({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl,
      clock,
      now: () => new Date(META_GENERATED_AT_ISO),
      createRequestId: () => 'req-integration-current-degraded',
    });

    const res = await postWeather(app, { body: requestBody() });

    // This is not new route degradation logic — PR #77's existing runtime policy is what produces
    // current: null here; this test only proves the route preserves it. Still 200, not 500.
    expect(res.status).toBe(200);
    const body = (await res.json()) as WeatherResponseV1;
    expect(weatherSuccessResponseV1.safeParse(body).success).toBe(true);
    if (!body.ok) {
      throw new Error('expected a success response');
    }

    expect(calls).toHaveLength(2);
    expect(body.data.hourly).toEqual([EXPECTED_SHORT_FORECAST_AT_0600]);
    expect(body.data.current).toBeNull();
    expect(body.data.missingSections).toContain('CURRENT');
    expect(body.data.missingSections).not.toContain('HOURLY');

    // Current failed with no usable source → only the hourly source is present, never fabricated.
    expect(body.data.sources).toHaveLength(1);
    expect(body.data.sources[0].sourceId).toBe(SHORT_SOURCE_ID);

    // No current failure stage/provider detail/raw upstream body leaks into the public response.
    expectNoForbiddenKeys(body);
    expectNoLeakage(body, upstreamErrorMarker, '503');
  });

  it('A3. leaf location (non-null adminArea1/2/3) → 200 with AirKorea AQ success overlaid on the KMA baseline, real production combined graph end to end', async () => {
    const { fetchImpl, calls } = dispatchFetchWithAirKorea({
      vilageFcst: () => jsonOk(successBody(completeShortSlotItems('0500'))),
      ultraSrtNcst: () => jsonOk(successBody(fullCurrentSlotItems())),
      nearbyStation: () => jsonOk(nearbyStationSuccessBody([nearbyStationItem()])),
      currentAirQuality: () => jsonOk(currentAirQualitySuccessBody([currentAirQualityItem()])),
    });
    const { clock } = scriptedClock([
      CLOCK_AT_0510_KST_20260722,
      CURRENT_REQUEST_EPOCH_MS,
      FETCHED_AT_EPOCH_MS,
      CURRENT_FETCHED_AT_EPOCH_MS,
      AIRKOREA_FETCHED_AT_EPOCH_MS,
    ]);
    const app = buildApp({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl,
      clock,
      now: () => new Date(META_GENERATED_AT_ISO),
      createRequestId: () => 'req-integration-airkorea-success',
    });

    const res = await postWeather(app, { body: leafRequestBody() });

    expect(res.status).toBe(200);
    const body = (await res.json()) as WeatherResponseV1;
    expect(weatherSuccessResponseV1.safeParse(body).success).toBe(true);
    if (!body.ok) {
      throw new Error('expected a success response');
    }

    // Exactly four upstream calls: hourly, current, and the two AirKorea operations (nearby
    // station, then measurement). No TM-coordinate request: the position is projected locally.
    expect(calls).toHaveLength(4);
    const paths = calls.map((call) => (call.url as URL).pathname.split('/').pop());
    expect(paths).toContain('getNearbyMsrstnList');
    expect(paths).toContain('getMsrstnAcctoRltmMesureDnsty');
    expect(paths.indexOf('getNearbyMsrstnList')).toBeLessThan(
      paths.indexOf('getMsrstnAcctoRltmMesureDnsty'),
    );

    // The KMA baseline is unchanged by the AirKorea overlay — the AQ overlay did not replace it.
    expect(body.data.hourly).toEqual([EXPECTED_SHORT_FORECAST_AT_0600]);
    expect(body.data.current).not.toBeNull();
    expect(body.data.missingSections).not.toContain('HOURLY');
    expect(body.data.missingSections).not.toContain('CURRENT');

    // The real production AirKorea pipeline produced a non-null current air-quality observation.
    expect(body.data.airQuality.current).not.toBeNull();
    expect(body.data.missingSections).not.toContain('AIR_QUALITY_CURRENT');
    const airQuality = body.data.airQuality.current!;

    // Representative normalized values, proving real synthetic AirKorea data reached the presenter —
    // not merely a non-null placeholder. Derived directly from currentAirQualityItem()'s raw fields.
    expect(airQuality.measuredAt).toBe('2026-08-11T14:00:00+09:00');
    expect(airQuality.pm10MicrogramsPerCubicMeter).toBe(73);
    expect(airQuality.pm25MicrogramsPerCubicMeter).toBe(44);
    expect(airQuality.ozonePartsPerMillion).toBe(0.043);
    expect(airQuality.comprehensiveAirQualityIndex).toBe(75);
    expect(airQuality.overallGrade).toBe('MODERATE');
    expect(airQuality.pm10Grade).toBe('MODERATE');
    expect(airQuality.pm25Grade).toBe('BAD');
    expect(airQuality.ozoneGrade).toBe('GOOD');

    // Exactly one AIR_KOREA source, alongside the two pre-existing KMA sources.
    const airKoreaSources = body.data.sources.filter((source) => source.provider === 'AIR_KOREA');
    expect(airKoreaSources).toHaveLength(1);
    const airKoreaSource = airKoreaSources[0]!;
    expect(airKoreaSource.sourceId).toBe(AIRKOREA_SOURCE_ID);
    expect(airKoreaSource.sections).toEqual(['AIR_QUALITY_CURRENT']);
    expect(airKoreaSource.observedAt).toBe(airQuality.measuredAt);
    expect(airKoreaSource.retrievalMode).toBe('LIVE');
    expect(airKoreaSource.fetchedAt).toBe(AIRKOREA_FETCHED_AT_ISO);
    expect(body.data.sources).toHaveLength(3);
    expect(body.data.sources.some((source) => source.sourceId === CURRENT_SOURCE_ID)).toBe(true);
    expect(body.data.sources.some((source) => source.sourceId === SHORT_SOURCE_ID)).toBe(true);

    // Public-boundary check: no internal AirKorea stage/trace/service-key/raw-payload leak, and the
    // response shape stays the public WeatherResponseV1 envelope.
    expectNoForbiddenKeys(body);
    expectNoLeakage(body, FAKE_AIRKOREA_SERVICE_KEY);
    expect(Object.keys(body).sort()).toEqual(['data', 'meta', 'ok']);
  });

  it('A3b. the closest AirKorea station is out of service → 200 with the next station values, real production combined graph end to end', async () => {
    // What AirKorea returned on 2026-12-03 around 서울 종로구: the closest station answers normally
    // but with every measurement missing ("통신장애"), while the next one has values.
    const outOfService = {
      pm10Value: '-',
      pm25Value: '-',
      o3Value: '-',
      khaiValue: '-',
      khaiGrade: null,
      pm10Grade: null,
      pm25Grade: null,
      o3Grade: null,
    };
    const requestedStations: string[] = [];
    const { fetchImpl, calls } = dispatchFetchWithAirKorea({
      vilageFcst: () => jsonOk(successBody(completeShortSlotItems('0500'))),
      ultraSrtNcst: () => jsonOk(successBody(fullCurrentSlotItems())),
      // Listed farthest first: the order used must come from the distances, not from this array.
      nearbyStation: () =>
        jsonOk(
          nearbyStationSuccessBody([
            nearbyStationItem({ tm: 1.5, stationName: '청계천로' }),
            nearbyStationItem({ tm: 1.3, stationName: '종로' }),
            nearbyStationItem({ tm: 0.8, stationName: '중구' }),
          ]),
        ),
      currentAirQuality: (url) => {
        const stationName = url.searchParams.get('stationName') ?? '';
        requestedStations.push(stationName);
        return jsonOk(
          currentAirQualitySuccessBody([
            stationName === '중구'
              ? currentAirQualityItem({ stationName, ...outOfService })
              : currentAirQualityItem({ stationName, pm10Value: '40', pm25Value: '23' }),
          ]),
        );
      },
    });
    const { clock } = scriptedClock([
      CLOCK_AT_0510_KST_20260722,
      CURRENT_REQUEST_EPOCH_MS,
      FETCHED_AT_EPOCH_MS,
      CURRENT_FETCHED_AT_EPOCH_MS,
      AIRKOREA_FETCHED_AT_EPOCH_MS,
    ]);
    const app = buildApp({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl,
      clock,
      now: () => new Date(META_GENERATED_AT_ISO),
      createRequestId: () => 'req-integration-airkorea-next-station',
    });

    const res = await postWeather(app, { body: leafRequestBody() });

    expect(res.status).toBe(200);
    const body = (await res.json()) as WeatherResponseV1;
    expect(weatherSuccessResponseV1.safeParse(body).success).toBe(true);
    if (!body.ok) {
      throw new Error('expected a success response');
    }

    // The closest station was asked first, then the next one; the third was never needed.
    expect(requestedStations).toEqual(['중구', '종로']);
    expect(calls).toHaveLength(5);

    const airQuality = body.data.airQuality.current;
    expect(airQuality).not.toBeNull();
    expect(airQuality!.pm10MicrogramsPerCubicMeter).toBe(40);
    expect(airQuality!.pm25MicrogramsPerCubicMeter).toBe(23);
    expect(body.data.missingSections).not.toContain('AIR_QUALITY_CURRENT');
    expect(body.data.sources.filter((source) => source.provider === 'AIR_KOREA')).toHaveLength(1);

    // No station name or internal detail reaches the public response.
    expectNoForbiddenKeys(body);
    expectNoLeakage(body, FAKE_AIRKOREA_SERVICE_KEY, '중구', '청계천로');
  });

  it('A4. a selected KMA short forecast containing a complete calendar day → 200 with a populated data.daily and DAILY no longer missing', async () => {
    // Same real production graph as test A - only the synthetic 단기예보 payload is wider (a full
    // 24-hour calendar day instead of a single 0600 slot). No new route, composition, or provider
    // call: the daily section is derived from this very hourly dataset.
    const { fetchImpl, calls } = dispatchFetch({
      vilageFcst: () => jsonOk(successBody(completeShortDayItems('0500'))),
      ultraSrtNcst: () => jsonOk(successBody(fullCurrentSlotItems())),
    });
    const { clock } = scriptedClock([
      CLOCK_AT_0510_KST_20260722,
      CURRENT_REQUEST_EPOCH_MS,
      FETCHED_AT_EPOCH_MS,
      CURRENT_FETCHED_AT_EPOCH_MS,
    ]);
    const app = buildApp({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl,
      clock,
      now: () => new Date(META_GENERATED_AT_ISO),
      createRequestId: () => 'req-integration-daily',
    });

    const res = await postWeather(app, { body: requestBody() });

    expect(res.status).toBe(200);
    const body = (await res.json()) as WeatherResponseV1;
    expect(weatherSuccessResponseV1.safeParse(body).success).toBe(true);
    if (!body.ok) {
      throw new Error('expected a success response');
    }

    // Still exactly the two pre-existing upstream calls - deriving daily adds no provider request.
    expect(calls).toHaveLength(2);

    // The public WeatherResponseV1 now carries the derived daily section.
    expect(body.data.daily.length).toBeGreaterThan(0);
    expect(body.data.missingSections).not.toContain('DAILY');

    // Real derived values, not a placeholder: 24-hour min/max and the 09:00 / 15:00 periods.
    expect(body.data.daily).toHaveLength(1);
    const day = body.data.daily[0];
    expect(day.date).toBe('2026-07-22');
    expect(day.minimumTemperatureCelsius).toBe(18);
    expect(day.maximumTemperatureCelsius).toBe(29.5);
    expect(day.morning).toEqual({ condition: 'CLEAR', precipitationProbabilityPercent: 60 });
    expect(day.afternoon).toEqual({ condition: 'CLEAR', precipitationProbabilityPercent: 10 });
    expect(day.overall).toBeNull();
    expect(day.sunriseAt).toBeNull();
    expect(day.sunsetAt).toBeNull();

    // The response is generated at 05:16 KST, so the 00:00–04:00 slots have elapsed and are dropped
    // from the public hourly list: it starts with the hour in progress (05:00) and keeps ascending
    // forecast order. The daily section above is still derived from all 24 hours.
    expect(body.data.hourly).toHaveLength(19);
    expect(body.data.hourly[0].forecastAt).toBe('2026-07-22T05:00:00+09:00');
    expect(body.data.hourly[18].forecastAt).toBe('2026-07-22T23:00:00+09:00');
    expect(body.data.missingSections).not.toContain('HOURLY');

    // Both sections come from the one selected KMA forecast issuance - no fabricated DERIVED source.
    const kmaHourlySource = body.data.sources.find(
      (source) => source.sourceId === SHORT_SOURCE_ID,
    );
    expect(kmaHourlySource).toBeDefined();
    expect(kmaHourlySource!.sections).toEqual(['HOURLY', 'DAILY']);
    expect(kmaHourlySource!.provider).toBe('KMA');
    expect(kmaHourlySource!.fetchedAt).toBe(FETCHED_AT_ISO);
    expect(body.data.sources.some((source) => source.provider === 'DERIVED')).toBe(false);

    expectNoForbiddenKeys(body);
    expectNoLeakage(body);
  });

  it('B. unsupported location (Null Island) → 422 UNSUPPORTED_LOCATION, no fetch (current is never attempted, since the hourly LOCATION failure short-circuits before PR #77 calls current)', async () => {
    const { fetchImpl, calls } = neverCalledFetch();
    const { clock } = scriptedClock([CLOCK_AT_0510_KST_20260722, FETCHED_AT_EPOCH_MS]);
    const app = buildApp({ serviceKey: FAKE_KMA_SERVICE_KEY, airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY, fetchImpl, clock });

    const res = await postWeather(app, {
      body: requestBody({ latitude: NULL_ISLAND_LATITUDE, longitude: NULL_ISLAND_LONGITUDE }),
    });

    expect(res.status).toBe(422);
    const body = (await res.json()) as WeatherResponseV1;
    expect(weatherErrorResponseV1.safeParse(body).success).toBe(true);
    if (body.ok) {
      throw new Error('expected an error response');
    }
    expect(body.error.code).toBe('UNSUPPORTED_LOCATION');
    expect(calls).toHaveLength(0);
    expectNoForbiddenKeys(body);
  });

  it('C. invalid request body → 400 INVALID_REQUEST, no fetch', async () => {
    const { fetchImpl, calls } = neverCalledFetch();
    const { clock } = scriptedClock([CLOCK_AT_0510_KST_20260722, FETCHED_AT_EPOCH_MS]);
    const app = buildApp({ serviceKey: FAKE_KMA_SERVICE_KEY, airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY, fetchImpl, clock });

    const res = await postWeather(app, { body: JSON.stringify({}) });

    expect(res.status).toBe(400);
    const body = (await res.json()) as WeatherResponseV1;
    if (body.ok) {
      throw new Error('expected an error response');
    }
    expect(body.error.code).toBe('INVALID_REQUEST');
    expect(calls).toHaveLength(0);
  });

  it('D. unsupported media type → 415, no fetch', async () => {
    const { fetchImpl, calls } = neverCalledFetch();
    const { clock } = scriptedClock([CLOCK_AT_0510_KST_20260722, FETCHED_AT_EPOCH_MS]);
    const app = buildApp({ serviceKey: FAKE_KMA_SERVICE_KEY, airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY, fetchImpl, clock });

    const res = await postWeather(app, {
      headers: { 'content-type': 'text/plain' },
      body: requestBody(),
    });

    expect(res.status).toBe(415);
    const body = (await res.json()) as WeatherResponseV1;
    if (body.ok) {
      throw new Error('expected an error response');
    }
    expect(body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    expect(calls).toHaveLength(0);
  });

  it('E. payload too large → 413, no fetch', async () => {
    const { fetchImpl, calls } = neverCalledFetch();
    const { clock } = scriptedClock([CLOCK_AT_0510_KST_20260722, FETCHED_AT_EPOCH_MS]);
    const app = buildApp({ serviceKey: FAKE_KMA_SERVICE_KEY, airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY, fetchImpl, clock });

    const base = requestBody();
    const oversized = base + ' '.repeat(16 * 1024 + 1 - byteLen(base));
    expect(byteLen(oversized)).toBe(16 * 1024 + 1);

    const res = await postWeather(app, { body: oversized });

    expect(res.status).toBe(413);
    const body = (await res.json()) as WeatherResponseV1;
    if (body.ok) {
      throw new Error('expected an error response');
    }
    expect(body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(calls).toHaveLength(0);
  });

  it('F. a pre-aborted request signal reaches both the hourly and current providers through the adapter (no fetch, no new controller)', async () => {
    const { fetchImpl, calls } = neverCalledFetch();
    const { clock, nowEpochMilliseconds } = scriptedClock([
      CLOCK_AT_0510_KST_20260722,
      CURRENT_REQUEST_EPOCH_MS,
    ]);
    const app = buildApp({ serviceKey: FAKE_KMA_SERVICE_KEY, airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY, fetchImpl, clock });

    const request = new Request('http://localhost/weather', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: requestBody(),
      signal: AbortSignal.abort(),
    });
    const res = await app.request(request);

    // The hourly primary attempt saw the aborted signal and never fetched → a no-selection hourly
    // result. The current request factory reads the same injected clock, and the current provider
    // also sees the pre-aborted signal and makes no fetch — its resolved failure degrades to
    // current: null. With neither weather section available the route answers a retryable 503
    // (nobody is listening on an aborted request, but the status must not claim success).
    expect(res.status).toBe(503);
    const body = (await res.json()) as WeatherResponseV1;
    if (body.ok) {
      throw new Error('expected an error response');
    }
    expect(body.error.code).toBe('PROVIDER_UNAVAILABLE');
    expect(body.error.retryable).toBe(true);
    expect(calls).toHaveLength(0);
    // Hourly request plan built once, then the current request built once; neither source was selected,
    // so neither metadata resolver ever read the clock.
    expect(nowEpochMilliseconds).toHaveBeenCalledTimes(2);
  });
});

describe('production app integration — GET /health', () => {
  it('G. still serves the unchanged deterministic health payload', async () => {
    const app = buildApp({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl: neverCalledFetch().fetchImpl,
    });

    const res = await app.request('/health');

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({ status: 'ok', service: 'life-weather-api' });
  });
});

// ---------------------------------------------------------------------------
// 16 — secret-leak boundary: the marker key never appears in any response body.
// ---------------------------------------------------------------------------

describe('production /weather — secret marker never leaks into a response', () => {
  const markerKey = `${SECRET_KEY_MARKER}-live==`;

  it('success path: the service key does not appear in the body', async () => {
    const { fetchImpl } = dispatchFetch({
      vilageFcst: () => jsonOk(successBody(completeShortSlotItems('0500'))),
      ultraSrtNcst: () => jsonOk(successBody(fullCurrentSlotItems())),
    });
    const { clock } = scriptedClock([
      CLOCK_AT_0510_KST_20260722,
      CURRENT_REQUEST_EPOCH_MS,
      FETCHED_AT_EPOCH_MS,
      CURRENT_FETCHED_AT_EPOCH_MS,
    ]);
    const app = buildApp({ serviceKey: markerKey, airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY, fetchImpl, clock });

    const res = await postWeather(app, { body: requestBody() });
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(text).not.toContain(SECRET_KEY_MARKER);
  });

  it('unsupported-location (422) path: no marker', async () => {
    const { fetchImpl } = neverCalledFetch();
    const { clock } = scriptedClock([CLOCK_AT_0510_KST_20260722, FETCHED_AT_EPOCH_MS]);
    const app = buildApp({ serviceKey: markerKey, airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY, fetchImpl, clock });

    const res = await postWeather(app, {
      body: requestBody({ latitude: NULL_ISLAND_LATITUDE, longitude: NULL_ISLAND_LONGITUDE }),
    });
    const text = await res.text();

    expect(res.status).toBe(422);
    expect(text).not.toContain(SECRET_KEY_MARKER);
  });

  it('validation-failure (400) path: no marker', async () => {
    const { fetchImpl } = neverCalledFetch();
    const { clock } = scriptedClock([CLOCK_AT_0510_KST_20260722, FETCHED_AT_EPOCH_MS]);
    const app = buildApp({ serviceKey: markerKey, airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY, fetchImpl, clock });

    const res = await postWeather(app, { body: JSON.stringify({}) });
    const text = await res.text();

    expect(res.status).toBe(400);
    expect(text).not.toContain(SECRET_KEY_MARKER);
  });

  it('internal-error (500) path: neither the marker nor the internal error leaks', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const internalSentinel = 'INTERNAL_SENTINEL_MUST_NOT_LEAK';
    const { fetchImpl } = recordingFetch(() =>
      jsonOk(successBody(completeShortSlotItems('0500'))),
    );
    // The primary fetch succeeds, then the resolver's clock read throws → the service rejects → the route
    // collapses it to a fixed INTERNAL_ERROR 500.
    const { clock } = throwingSecondClock(
      CLOCK_AT_0510_KST_20260722,
      new Error(internalSentinel),
    );
    const app = buildApp({ serviceKey: markerKey, airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY, fetchImpl, clock });

    const res = await postWeather(app, { body: requestBody() });
    const text = await res.text();

    expect(res.status).toBe(500);
    const body = JSON.parse(text) as WeatherResponseV1;
    expect(weatherResponseV1.safeParse(body).success).toBe(true);
    if (body.ok) {
      throw new Error('expected an error response');
    }
    expect(body.error.code).toBe('INTERNAL_ERROR');
    expect(text).not.toContain(SECRET_KEY_MARKER);
    expect(text).not.toContain(internalSentinel);
    consoleErrorSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Upstream protection — the production route caches its five upstream calls in memory and logs
// upstream failures (see ./upstream-call-cache.ts and ./upstream-call-policies.ts).
// ---------------------------------------------------------------------------

describe('production /weather — in-memory upstream cache', () => {
  /** A controllable cache clock plus a captured failure log, injected as the upstream runtime. */
  function upstreamRuntimeHarness() {
    let nowMs = 0;
    const logs: UpstreamFailureLogEntry[] = [];
    return {
      upstreamRuntime: {
        now: () => nowMs,
        logFailure: (entry: UpstreamFailureLogEntry) => {
          logs.push(entry);
        },
      },
      logs,
      advance: (ms: number) => {
        nowMs += ms;
      },
    };
  }

  function countByPath(calls: readonly FetchRecord[]): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const call of calls) {
      const name = (call.url as URL).pathname.split('/').pop() ?? '';
      counts[name] = (counts[name] ?? 0) + 1;
    }
    return counts;
  }

  function allSuccessHandlers() {
    return {
      vilageFcst: () => jsonOk(successBody(completeShortSlotItems('0500'))),
      ultraSrtNcst: () => jsonOk(successBody(fullCurrentSlotItems())),
      nearbyStation: () => jsonOk(nearbyStationSuccessBody([nearbyStationItem()])),
      currentAirQuality: () => jsonOk(currentAirQualitySuccessBody([currentAirQualityItem()])),
    };
  }

  it('answers a repeated identical request without any further upstream call', async () => {
    const { fetchImpl, calls } = dispatchFetchWithAirKorea(allSuccessHandlers());
    const { upstreamRuntime, logs } = upstreamRuntimeHarness();
    const app = buildApp({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl,
      clock: fixedClock(CLOCK_AT_0510_KST_20260722).clock,
      now: () => new Date(META_GENERATED_AT_ISO),
      upstreamRuntime,
    });

    const first = await postWeather(app, { body: leafRequestBody() });
    expect(first.status).toBe(200);
    expect(calls).toHaveLength(4);

    const second = await postWeather(app, { body: leafRequestBody() });
    expect(second.status).toBe(200);
    expect(calls).toHaveLength(4);

    const firstBody = (await first.json()) as WeatherResponseV1;
    const secondBody = (await second.json()) as WeatherResponseV1;
    if (!firstBody.ok || !secondBody.ok) {
      throw new Error('expected success responses');
    }
    expect(secondBody.data.hourly).toEqual(firstBody.data.hourly);
    expect(secondBody.data.current).toEqual(firstBody.data.current);
    expect(secondBody.data.airQuality.current).toEqual(firstBody.data.airQuality.current);
    expect(secondBody.data.airQuality.current).not.toBeNull();
    expect(logs).toHaveLength(0);
  });

  it('re-fetches only the air-quality measurement once its short TTL has passed', async () => {
    const { fetchImpl, calls } = dispatchFetchWithAirKorea(allSuccessHandlers());
    const { upstreamRuntime, advance } = upstreamRuntimeHarness();
    const app = buildApp({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl,
      clock: fixedClock(CLOCK_AT_0510_KST_20260722).clock,
      now: () => new Date(META_GENERATED_AT_ISO),
      upstreamRuntime,
    });

    await postWeather(app, { body: leafRequestBody() });
    advance(10 * 60 * 1000);
    const res = await postWeather(app, { body: leafRequestBody() });

    expect(res.status).toBe(200);
    expect(countByPath(calls)).toEqual({
      getVilageFcst: 1,
      getUltraSrtNcst: 1,
      getNearbyMsrstnList: 1,
      getMsrstnAcctoRltmMesureDnsty: 2,
    });
  });

  it('shares one set of upstream calls between two overlapping identical requests', async () => {
    const { fetchImpl, calls } = dispatchFetchWithAirKorea(allSuccessHandlers());
    const { upstreamRuntime } = upstreamRuntimeHarness();
    const app = buildApp({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl,
      clock: fixedClock(CLOCK_AT_0510_KST_20260722).clock,
      now: () => new Date(META_GENERATED_AT_ISO),
      upstreamRuntime,
    });

    const [first, second] = await Promise.all([
      postWeather(app, { body: leafRequestBody() }),
      postWeather(app, { body: leafRequestBody() }),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(calls).toHaveLength(4);
  });

  it('logs an upstream failure without the key or URL, and retries it on the next request', async () => {
    const { fetchImpl, calls } = dispatchFetchWithAirKorea({
      ...allSuccessHandlers(),
      ultraSrtNcst: () => new Response('upstream unavailable', { status: 503 }),
    });
    const { upstreamRuntime, logs } = upstreamRuntimeHarness();
    const app = buildApp({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl,
      clock: fixedClock(CLOCK_AT_0510_KST_20260722).clock,
      now: () => new Date(META_GENERATED_AT_ISO),
      upstreamRuntime,
    });

    const first = await postWeather(app, { body: leafRequestBody() });
    expect(first.status).toBe(200);
    expect(logs).toEqual([
      {
        event: 'upstream_failure',
        upstream: 'kma_current_observation',
        kind: 'HTTP_ERROR',
        status: 503,
      },
    ]);
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain(FAKE_KMA_SERVICE_KEY);
    expect(serializedLogs).not.toContain(FAKE_AIRKOREA_SERVICE_KEY);
    expect(serializedLogs).not.toContain('http');

    // The failed current observation is not cached: the second request asks upstream again, while
    // every successful call is served from memory.
    await postWeather(app, { body: leafRequestBody() });
    expect(countByPath(calls)).toEqual({
      getVilageFcst: 1,
      getUltraSrtNcst: 2,
      getNearbyMsrstnList: 1,
      getMsrstnAcctoRltmMesureDnsty: 1,
    });
    expect(logs).toHaveLength(2);
  });

  it('issues the forecast, current-observation and AirKorea requests before any of them has answered', async () => {
    const { fetchImpl } = dispatchFetchWithAirKorea(allSuccessHandlers());
    const started: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Every upstream response is held back until the gate opens.
    const gatedFetch = ((url: unknown, init?: RequestInit) => {
      started.push((url as URL).pathname.split('/').pop() ?? '');
      return gate.then(() => fetchImpl(url as URL, init));
    }) as unknown as typeof fetch;
    const { upstreamRuntime } = upstreamRuntimeHarness();
    const app = buildApp({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl: gatedFetch,
      clock: fixedClock(CLOCK_AT_0510_KST_20260722).clock,
      now: () => new Date(META_GENERATED_AT_ISO),
      upstreamRuntime,
    });

    const pending = postWeather(app, { body: leafRequestBody() });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    // With nothing answered yet, every independent upstream chain is already in flight: the selected
    // forecast issuance, the day-anchor issuance (also getVilageFcst), the current observation, and
    // the first AirKorea step (the nearby-station lookup).
    expect([...started].sort()).toEqual([
      'getNearbyMsrstnList',
      'getUltraSrtNcst',
      'getVilageFcst',
      'getVilageFcst',
    ]);

    release();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(started).toHaveLength(5);
  });

  it('answers a retryable 503 and logs both KMA failures when every weather upstream is down', async () => {
    const { fetchImpl } = dispatchFetchWithAirKorea({
      ...allSuccessHandlers(),
      vilageFcst: () => new Response('upstream unavailable', { status: 503 }),
      ultraSrtNcst: () => new Response('upstream unavailable', { status: 503 }),
    });
    const { upstreamRuntime, logs } = upstreamRuntimeHarness();
    const app = buildApp({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl,
      clock: fixedClock(CLOCK_AT_0510_KST_20260722).clock,
      now: () => new Date(META_GENERATED_AT_ISO),
      upstreamRuntime,
    });

    const res = await postWeather(app, { body: leafRequestBody() });

    // Air quality alone is not a usable weather answer: the client gets an error it can retry.
    expect(res.status).toBe(503);
    const body = (await res.json()) as WeatherResponseV1;
    expect(weatherErrorResponseV1.safeParse(body).success).toBe(true);
    if (body.ok) {
      throw new Error('expected an error response');
    }
    expect(body.error.code).toBe('PROVIDER_UNAVAILABLE');
    expect(body.error.retryable).toBe(true);
    expectNoForbiddenKeys(body);
    expectNoLeakage(body, 'upstream unavailable');

    const loggedUpstreams = new Set(logs.map((entry) => entry.upstream));
    expect(loggedUpstreams.has('kma_forecast')).toBe(true);
    expect(loggedUpstreams.has('kma_current_observation')).toBe(true);
    expect(logs.every((entry) => entry.kind === 'HTTP_ERROR' && entry.status === 503)).toBe(true);
  });

  it('writes one JSON line per upstream failure to console.warn by default', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { fetchImpl } = dispatchFetchWithAirKorea({
      ...allSuccessHandlers(),
      ultraSrtNcst: () => new Response('upstream unavailable', { status: 503 }),
    });
    const app = buildApp({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl,
      clock: fixedClock(CLOCK_AT_0510_KST_20260722).clock,
      now: () => new Date(META_GENERATED_AT_ISO),
      // Explicitly no injected runtime: this test is about the production default.
      upstreamRuntime: undefined,
    });

    await postWeather(app, { body: leafRequestBody() });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warn.mock.calls[0]![0] as string)).toEqual({
      event: 'upstream_failure',
      upstream: 'kma_current_observation',
      kind: 'HTTP_ERROR',
      status: 503,
    });
  });
});

// ---------------------------------------------------------------------------
// Today in `daily` — the production route also fetches the day-anchor issuance (23:00 KST the
// previous day) and merges its hours underneath the selected issuance for the daily derivation.
// ---------------------------------------------------------------------------

describe('production /weather — today in daily via the day-anchor issuance', () => {
  const ALL_DAY = Array.from({ length: 24 }, (_unused, hour) => hour);

  /**
   * What the 05:00 issuance really holds for 2026-07-22: the hours still ahead (06:00–23:00), at 22°
   * except a 30° peak at 14:00.
   */
  function selectedIssuanceItems(): RawItem[] {
    const items: RawItem[] = [];
    for (let hour = 6; hour < 24; hour += 1) {
      for (const { category, fcstValue } of SHORT_SLOT_CATEGORY_VALUES) {
        items.push({
          baseDate: '20260722',
          baseTime: '0500',
          category,
          fcstDate: '20260722',
          fcstTime: `${hour < 10 ? `0${hour}` : hour}00`,
          fcstValue: category === 'TMP' ? (hour === 14 ? '30.0' : '22.0') : fcstValue,
          nx: 60,
          ny: 127,
        });
      }
    }
    return items;
  }

  /** The previous night's forecast for the whole day: 20°, a 11° dip at 03:00, a 35° peak at 14:00. */
  function wholeDayAnchor(url: URL): Response {
    return jsonOk(
      successBody(
        dayAnchorItems(url, ALL_DAY, (hour) =>
          hour === 3 ? '11.0' : hour === 14 ? '35.0' : '20.0',
        ),
      ),
    );
  }

  function buildDailyApp(
    fetchImpl: typeof fetch,
    extra: Partial<ProductionWeatherRouteOptions> = {},
  ) {
    return buildApp({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl,
      clock: fixedClock(CLOCK_AT_0510_KST_20260722).clock,
      now: () => new Date(META_GENERATED_AT_ISO),
      ...extra,
    });
  }

  it('requests the previous day 23:00 issuance on the same grid and publishes today in daily', async () => {
    const { fetchImpl, calls, dayAnchorCalls } = dispatchFetch({
      vilageFcst: () => jsonOk(successBody(selectedIssuanceItems())),
      ultraSrtNcst: () => jsonOk(successBody(fullCurrentSlotItems())),
      dayAnchor: wholeDayAnchor,
    });

    const res = await postWeather(buildDailyApp(fetchImpl), { body: requestBody() });

    expect(res.status).toBe(200);
    const body = (await res.json()) as WeatherResponseV1;
    expect(weatherSuccessResponseV1.safeParse(body).success).toBe(true);
    if (!body.ok) {
      throw new Error('expected a success response');
    }

    // One day-anchor request, besides the unchanged primary forecast and current-observation calls.
    expect(calls).toHaveLength(2);
    expect(dayAnchorCalls).toHaveLength(1);
    const anchorUrl = dayAnchorCalls[0]!.url as URL;
    expect(anchorUrl.searchParams.get('base_date')).toBe('20260721');
    expect(anchorUrl.searchParams.get('base_time')).toBe('2300');
    expect(anchorUrl.searchParams.get('nx')).toBe('60');
    expect(anchorUrl.searchParams.get('ny')).toBe('127');

    // Today is published. Its minimum is an hour only the earlier issuance still has (03:00 → 11°);
    // its maximum is the newer issuance's 14:00 value (30°), not the 35° the earlier one forecast.
    expect(body.data.daily).toHaveLength(1);
    expect(body.data.daily[0]!.date).toBe('2026-07-22');
    expect(body.data.daily[0]!.minimumTemperatureCelsius).toBe(11);
    expect(body.data.daily[0]!.maximumTemperatureCelsius).toBe(30);
    expect(body.data.missingSections).not.toContain('DAILY');

    // The hourly list is only the selected issuance's hours — no elapsed hour was added to it.
    expect(body.data.hourly).toHaveLength(18);
    expect(body.data.hourly[0]!.forecastAt).toBe('2026-07-22T06:00:00+09:00');

    // Still exactly the two KMA sources; the day-anchor issuance adds none.
    expect(body.data.sources.map((source) => source.sourceId).sort()).toEqual(
      [CURRENT_SOURCE_ID, SHORT_SOURCE_ID].sort(),
    );
    expectNoForbiddenKeys(body);
  });

  it('answers a repeated request without asking for the day-anchor issuance again', async () => {
    const { fetchImpl, dayAnchorCalls } = dispatchFetch({
      vilageFcst: () => jsonOk(successBody(selectedIssuanceItems())),
      ultraSrtNcst: () => jsonOk(successBody(fullCurrentSlotItems())),
      dayAnchor: wholeDayAnchor,
    });
    const app = buildDailyApp(fetchImpl, {
      upstreamRuntime: { now: () => 0, logFailure: () => {} },
    });

    await postWeather(app, { body: requestBody() });
    const second = await postWeather(app, { body: requestBody() });

    expect(second.status).toBe(200);
    expect(dayAnchorCalls).toHaveLength(1);
  });

  it('leaves only today out, and logs it, when the day-anchor request fails', async () => {
    const { fetchImpl, dayAnchorCalls } = dispatchFetch({
      vilageFcst: () => jsonOk(successBody(selectedIssuanceItems())),
      ultraSrtNcst: () => jsonOk(successBody(fullCurrentSlotItems())),
      dayAnchor: () => new Response('upstream unavailable', { status: 503 }),
    });
    const logs: UpstreamFailureLogEntry[] = [];
    const app = buildDailyApp(fetchImpl, {
      upstreamRuntime: { now: () => 0, logFailure: (entry) => logs.push(entry) },
    });

    const res = await postWeather(app, { body: requestBody() });

    expect(res.status).toBe(200);
    const body = (await res.json()) as WeatherResponseV1;
    if (!body.ok) {
      throw new Error('expected a success response');
    }
    expect(dayAnchorCalls).toHaveLength(1);
    expect(body.data.hourly).toHaveLength(18);
    expect(body.data.current).not.toBeNull();
    expect(body.data.daily).toEqual([]);
    expect(body.data.missingSections).toContain('DAILY');
    expect(logs.filter((entry) => entry.upstream === 'kma_forecast_day_anchor')).toEqual([
      {
        event: 'upstream_failure',
        upstream: 'kma_forecast_day_anchor',
        kind: 'HTTP_ERROR',
        status: 503,
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Air quality for every level of location — TM coordinates are projected from the position, so a
// district-level location (no dong) is served like any other.
// ---------------------------------------------------------------------------

describe('production /weather — air quality for a district-level location', () => {
  it('requests the nearest station at the projected position and returns its measurement', async () => {
    const districtLocation = makeLocation();
    // The default request location has no dong: it used to be rejected before any AirKorea request.
    expect(districtLocation.adminArea3).toBeNull();

    const { fetchImpl, calls, airKoreaCalls } = dispatchFetch({
      vilageFcst: () => jsonOk(successBody(completeShortSlotItems('0500'))),
      ultraSrtNcst: () => jsonOk(successBody(fullCurrentSlotItems())),
      airKorea: (url) =>
        url.pathname.endsWith('/getNearbyMsrstnList')
          ? jsonOk(nearbyStationSuccessBody([nearbyStationItem()]))
          : jsonOk(currentAirQualitySuccessBody([currentAirQualityItem()])),
    });
    const app = buildApp({
      serviceKey: FAKE_KMA_SERVICE_KEY,
      airKoreaServiceKey: FAKE_AIRKOREA_SERVICE_KEY,
      fetchImpl,
      clock: fixedClock(CLOCK_AT_0510_KST_20260722).clock,
      now: () => new Date(META_GENERATED_AT_ISO),
    });

    const res = await postWeather(app, { body: requestBody() });

    expect(res.status).toBe(200);
    const body = (await res.json()) as WeatherResponseV1;
    expect(weatherSuccessResponseV1.safeParse(body).success).toBe(true);
    if (!body.ok) {
      throw new Error('expected a success response');
    }

    // The two KMA requests are unchanged; AirKorea is asked exactly twice, never for TM coordinates.
    expect(calls).toHaveLength(2);
    expect(airKoreaCalls.map((call) => (call.url as URL).pathname.split('/').pop())).toEqual([
      'getNearbyMsrstnList',
      'getMsrstnAcctoRltmMesureDnsty',
    ]);

    // The nearby-station request carries the location's own position on AirKorea's TM plane.
    const nearbyUrl = airKoreaCalls[0]!.url as URL;
    const expectedTm = projectLatitudeLongitudeToAirKoreaTm({
      latitude: districtLocation.latitude,
      longitude: districtLocation.longitude,
    })!;
    expect(nearbyUrl.searchParams.get('tmX')).toBe(String(expectedTm.tmX));
    expect(nearbyUrl.searchParams.get('tmY')).toBe(String(expectedTm.tmY));

    expect(body.data.airQuality.current).not.toBeNull();
    expect(body.data.airQuality.current!.pm10MicrogramsPerCubicMeter).toBe(73);
    expect(body.data.missingSections).not.toContain('AIR_QUALITY_CURRENT');
    expectNoForbiddenKeys(body);
  });
});
