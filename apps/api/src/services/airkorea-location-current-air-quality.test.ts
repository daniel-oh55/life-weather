import { afterEach, describe, expect, it, vi } from 'vitest';

import { currentAirQuality, weatherLocation, type WeatherLocation } from '@life-weather/contracts';

import type {
  AirKoreaCurrentAirQualityProvider,
  AirKoreaCurrentAirQualityProviderError,
  AirKoreaCurrentAirQualityProviderResult,
  AirKoreaCurrentAirQualityProviderSuccess,
  AirKoreaCurrentAirQualityRequest,
  AirKoreaNearbyStationCandidate,
  AirKoreaNearbyStationProvider,
  AirKoreaNearbyStationProviderError,
  AirKoreaNearbyStationProviderResult,
  AirKoreaNearbyStationRequest,
} from '../providers/airkorea/index.js';
import {
  createAirKoreaLocationCurrentAirQualityService,
  type AirKoreaLocationCurrentAirQualityInput,
  type AirKoreaLocationCurrentAirQualityOptions,
  type AirKoreaLocationCurrentAirQualityResult,
} from './airkorea-location-current-air-quality.js';
import {
  projectLatitudeLongitudeToAirKoreaTm,
  type AirKoreaTmCoordinate,
  type AirKoreaTmProjectionInput,
  type AirKoreaTmProjector,
} from './airkorea-tm-projection.js';

// ---------------------------------------------------------------------------
// Fixture builders — every mutable fixture is built fresh per call.
// ---------------------------------------------------------------------------

function makeLocation(overrides: Partial<WeatherLocation> = {}): WeatherLocation {
  return {
    id: 'loc_seoul_hyehwa',
    displayName: '서울특별시 종로구 혜화동',
    countryCode: 'KR',
    adminArea1: '서울특별시',
    adminArea2: '종로구',
    adminArea3: '혜화동',
    latitude: 37.5861,
    longitude: 127.0022,
    timezone: 'Asia/Seoul',
    ...overrides,
  };
}

function makeInput(
  overrides: { readonly location?: WeatherLocation } = {},
): AirKoreaLocationCurrentAirQualityInput {
  return { location: overrides.location ?? makeLocation() };
}

function makeStationCandidate(
  overrides: Partial<AirKoreaNearbyStationCandidate> = {},
): AirKoreaNearbyStationCandidate {
  return {
    stationName: '종로구',
    distanceKm: 1.2,
    ...overrides,
  };
}

const CURRENT_OBSERVATION: AirKoreaCurrentAirQualityProviderSuccess = {
  stationName: '종로구',
  dataTime: '2020-11-25 13:00',
  pm10Value: '73',
  pm25Value: '44',
  o3Value: '0.043',
  khaiValue: '75',
  khaiGrade: '2',
  pm10Grade: '2',
  pm25Grade: '3',
  o3Grade: '1',
};

function makeCurrentObservation(
  overrides: Partial<AirKoreaCurrentAirQualityProviderSuccess> = {},
): AirKoreaCurrentAirQualityProviderSuccess {
  return { ...CURRENT_OBSERVATION, ...overrides };
}

// ---------------------------------------------------------------------------
// Collaborator stubs.
// ---------------------------------------------------------------------------

interface RecordedCall<TRequest> {
  readonly request: TRequest;
  readonly options: AirKoreaLocationCurrentAirQualityOptions | undefined;
}

/** A projector stub that records each input and returns `output`. */
function createProjectorStub(output: AirKoreaTmCoordinate | null = { tmX: 199950.5, tmY: 454070.2 }) {
  const calls: AirKoreaTmProjectionInput[] = [];
  const projector = vi.fn((input: AirKoreaTmProjectionInput): AirKoreaTmCoordinate | null => {
    calls.push(input);
    return output;
  });
  return { projector: projector as AirKoreaTmProjector & typeof projector, calls };
}

function createNearbyProviderStub(
  respond: (
    request: AirKoreaNearbyStationRequest,
  ) => Promise<AirKoreaNearbyStationProviderResult> | AirKoreaNearbyStationProviderResult,
) {
  const calls: RecordedCall<AirKoreaNearbyStationRequest>[] = [];
  const fetchNearbyStations = vi.fn(
    (request: AirKoreaNearbyStationRequest, options?: AirKoreaLocationCurrentAirQualityOptions) => {
      calls.push({ request, options });
      return Promise.resolve(respond(request));
    },
  );
  const provider: AirKoreaNearbyStationProvider = { fetchNearbyStations };
  return { provider, fetchNearbyStations, calls };
}

function resolvingNearbyProvider(result: AirKoreaNearbyStationProviderResult) {
  return createNearbyProviderStub(() => result);
}

function neverNearbyProvider() {
  const fetchNearbyStations = vi.fn((): Promise<AirKoreaNearbyStationProviderResult> => {
    throw new Error('test setup: nearby-station provider must not be called');
  });
  const provider: AirKoreaNearbyStationProvider = { fetchNearbyStations };
  return { provider, fetchNearbyStations };
}

function createCurrentProviderStub(
  respond: (
    request: AirKoreaCurrentAirQualityRequest,
  ) => Promise<AirKoreaCurrentAirQualityProviderResult> | AirKoreaCurrentAirQualityProviderResult,
) {
  const calls: RecordedCall<AirKoreaCurrentAirQualityRequest>[] = [];
  const fetchCurrentAirQuality = vi.fn(
    (
      request: AirKoreaCurrentAirQualityRequest,
      options?: AirKoreaLocationCurrentAirQualityOptions,
    ) => {
      calls.push({ request, options });
      return Promise.resolve(respond(request));
    },
  );
  const provider: AirKoreaCurrentAirQualityProvider = { fetchCurrentAirQuality };
  return { provider, fetchCurrentAirQuality, calls };
}

function resolvingCurrentProvider(result: AirKoreaCurrentAirQualityProviderResult) {
  return createCurrentProviderStub(() => result);
}

function neverCurrentProvider() {
  const fetchCurrentAirQuality = vi.fn((): Promise<AirKoreaCurrentAirQualityProviderResult> => {
    throw new Error('test setup: current-air-quality provider must not be called');
  });
  const provider: AirKoreaCurrentAirQualityProvider = { fetchCurrentAirQuality };
  return { provider, fetchCurrentAirQuality };
}

/** A projector, a one-station nearby provider and a valid current provider. */
function makeHappyPath() {
  const tm = createProjectorStub();
  const nearby = resolvingNearbyProvider({ ok: true, stations: [makeStationCandidate()] });
  const current = resolvingCurrentProvider({ ok: true, observation: makeCurrentObservation() });
  const service = createAirKoreaLocationCurrentAirQualityService(
    tm.projector,
    nearby.provider,
    current.provider,
  );
  return { tm, nearby, current, service };
}

function captureSynchronousError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Fixture sanity.
// ---------------------------------------------------------------------------

describe('fixture sanity', () => {
  it('builds a contracts-valid WeatherLocation fixture', () => {
    expect(weatherLocation.safeParse(makeLocation()).success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// A. Construction is side-effect-free.
// ---------------------------------------------------------------------------

describe('createAirKoreaLocationCurrentAirQualityService — construction', () => {
  it('calls no collaborator on construction alone', () => {
    const { tm, nearby, current } = makeHappyPath();

    expect(tm.projector).not.toHaveBeenCalled();
    expect(nearby.fetchNearbyStations).not.toHaveBeenCalled();
    expect(current.fetchCurrentAirQuality).not.toHaveBeenCalled();
  });

  it('exposes exactly one public method key that is callable', () => {
    const { service } = makeHappyPath();

    expect(Object.keys(service)).toEqual(['fetchCurrentAirQualityForLocation']);
    expect(typeof service.fetchCurrentAirQualityForLocation).toBe('function');
  });
});

// ---------------------------------------------------------------------------
// B. Location validation and supported-location policy.
// ---------------------------------------------------------------------------

describe('fetchCurrentAirQualityForLocation — location policy', () => {
  it('throws a synchronous ZodError for an invalid contract location and calls nothing', () => {
    const tm = createProjectorStub();
    const nearby = neverNearbyProvider();
    const current = neverCurrentProvider();
    const service = createAirKoreaLocationCurrentAirQualityService(
      tm.projector,
      nearby.provider,
      current.provider,
    );

    const error = captureSynchronousError(() =>
      service.fetchCurrentAirQualityForLocation(
        makeInput({ location: makeLocation({ latitude: 999 }) }),
      ),
    );

    expect((error as { name?: string }).name).toBe('ZodError');
    expect(tm.projector).not.toHaveBeenCalled();
    expect(nearby.fetchNearbyStations).not.toHaveBeenCalled();
  });

  it('fails a non-KR location as LOCATION/UNSUPPORTED_COUNTRY without projecting or fetching', async () => {
    const tm = createProjectorStub();
    const nearby = neverNearbyProvider();
    const service = createAirKoreaLocationCurrentAirQualityService(
      tm.projector,
      nearby.provider,
      neverCurrentProvider().provider,
    );

    const result = await service.fetchCurrentAirQualityForLocation(
      makeInput({ location: makeLocation({ countryCode: 'JP' }) }),
    );

    expect(result).toEqual({ ok: false, stage: 'LOCATION', error: { kind: 'UNSUPPORTED_COUNTRY' } });
    expect(tm.projector).not.toHaveBeenCalled();
    expect(nearby.fetchNearbyStations).not.toHaveBeenCalled();
  });

  it('fails as LOCATION/UNSUPPORTED_LOCATION, with no fetch, when the projector rejects the position', async () => {
    const tm = createProjectorStub(null);
    const nearby = neverNearbyProvider();
    const service = createAirKoreaLocationCurrentAirQualityService(
      tm.projector,
      nearby.provider,
      neverCurrentProvider().provider,
    );

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(result).toEqual({ ok: false, stage: 'LOCATION', error: { kind: 'UNSUPPORTED_LOCATION' } });
    expect(tm.projector).toHaveBeenCalledTimes(1);
    expect(nearby.fetchNearbyStations).not.toHaveBeenCalled();
  });

  it('does not leak coordinates, names, or raw values in a LOCATION error', async () => {
    const service = createAirKoreaLocationCurrentAirQualityService(
      createProjectorStub(null).projector,
      neverNearbyProvider().provider,
      neverCurrentProvider().provider,
    );

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain('37.5861');
    expect(serialized).not.toContain('127.0022');
    expect(serialized).not.toContain('혜화동');
  });

  it.each([
    ['a dong-level location', makeLocation()],
    ['a district-level location with no dong', makeLocation({ adminArea3: null })],
    ['a city-level location with no district or dong', makeLocation({ adminArea2: null, adminArea3: null })],
    ['a location whose names AirKorea would not recognise', makeLocation({ adminArea1: '강원특별자치도', adminArea3: '방배4동' })],
  ])('serves %s — the administrative names play no part', async (_name, location) => {
    const { service, nearby } = makeHappyPath();

    const result = await service.fetchCurrentAirQualityForLocation(makeInput({ location }));

    expect(result.ok).toBe(true);
    expect(nearby.fetchNearbyStations).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// C. TM coordinates come from the location's own position.
// ---------------------------------------------------------------------------

describe('fetchCurrentAirQualityForLocation — TM coordinates', () => {
  it('projects exactly the parsed latitude/longitude, once, in a fresh input object', async () => {
    const { service, tm } = makeHappyPath();
    const input = makeInput();

    await service.fetchCurrentAirQualityForLocation(input);

    expect(tm.projector).toHaveBeenCalledTimes(1);
    expect(tm.calls[0]).toEqual({ latitude: 37.5861, longitude: 127.0022 });
    expect(tm.calls[0]).not.toBe(input.location);
  });

  it('sends the projected coordinates to the nearby-station provider, in a fresh request, once', async () => {
    const { service, nearby } = makeHappyPath();

    await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(nearby.fetchNearbyStations).toHaveBeenCalledTimes(1);
    expect(nearby.calls[0]!.request).toEqual({ tmX: 199950.5, tmY: 454070.2 });
  });

  it('with the real projector, sends the live-checked TM position for the 중구 station coordinates', async () => {
    const nearby = resolvingNearbyProvider({ ok: true, stations: [makeStationCandidate()] });
    const service = createAirKoreaLocationCurrentAirQualityService(
      projectLatitudeLongitudeToAirKoreaTm,
      nearby.provider,
      resolvingCurrentProvider({ ok: true, observation: makeCurrentObservation() }).provider,
    );

    await service.fetchCurrentAirQualityForLocation(
      makeInput({ location: makeLocation({ latitude: 37.564639, longitude: 126.975961 }) }),
    );

    expect(nearby.calls[0]!.request).toEqual({ tmX: 197621.1, tmY: 451683.8 });
  });

  it('with the real projector, a position outside Korea makes no request', async () => {
    const nearby = neverNearbyProvider();
    const service = createAirKoreaLocationCurrentAirQualityService(
      projectLatitudeLongitudeToAirKoreaTm,
      nearby.provider,
      neverCurrentProvider().provider,
    );

    const result = await service.fetchCurrentAirQualityForLocation(
      makeInput({ location: makeLocation({ latitude: 0, longitude: 0 }) }),
    );

    expect(result).toEqual({ ok: false, stage: 'LOCATION', error: { kind: 'UNSUPPORTED_LOCATION' } });
    expect(nearby.fetchNearbyStations).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// D. Short circuit — a failed stage stops the chain.
// ---------------------------------------------------------------------------

describe('fetchCurrentAirQualityForLocation — short circuit', () => {
  it('returns the nearby-station provider error by exact reference and never asks for a measurement', async () => {
    const error: AirKoreaNearbyStationProviderError = { kind: 'TIMEOUT' };
    const current = neverCurrentProvider();
    const service = createAirKoreaLocationCurrentAirQualityService(
      createProjectorStub().projector,
      resolvingNearbyProvider({ ok: false, error }).provider,
      current.provider,
    );

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(result).toEqual({ ok: false, stage: 'NEARBY_STATION_PROVIDER', error });
    expect((result as { error: unknown }).error).toBe(error);
    expect(current.fetchCurrentAirQuality).not.toHaveBeenCalled();
  });

  it('returns the current provider error by exact reference, without normalizing', async () => {
    const error: AirKoreaCurrentAirQualityProviderError = { kind: 'NETWORK_ERROR' };
    const service = createAirKoreaLocationCurrentAirQualityService(
      createProjectorStub().projector,
      resolvingNearbyProvider({ ok: true, stations: [makeStationCandidate()] }).provider,
      resolvingCurrentProvider({ ok: false, error }).provider,
    );

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(result).toEqual({ ok: false, stage: 'CURRENT_PROVIDER', error });
    expect((result as { error: unknown }).error).toBe(error);
  });

  it('makes exactly two provider calls on a successful invocation', async () => {
    const { service, nearby, current } = makeHappyPath();

    await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(nearby.fetchNearbyStations).toHaveBeenCalledTimes(1);
    expect(current.fetchCurrentAirQuality).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// E. Closest-station selection.
// ---------------------------------------------------------------------------

describe('fetchCurrentAirQualityForLocation — closest station', () => {
  async function selectedStationFor(stations: readonly AirKoreaNearbyStationCandidate[]) {
    const current = resolvingCurrentProvider({ ok: true, observation: makeCurrentObservation() });
    const service = createAirKoreaLocationCurrentAirQualityService(
      createProjectorStub().projector,
      resolvingNearbyProvider({ ok: true, stations }).provider,
      current.provider,
    );

    await service.fetchCurrentAirQualityForLocation(makeInput());

    return current.calls[0]!.request;
  }

  it('selects the nearest candidate even when it is not upstream index 0', async () => {
    const far = makeStationCandidate({ stationName: 'Far', distanceKm: 9.9 });
    const near = makeStationCandidate({ stationName: 'Near', distanceKm: 0.5 });

    expect(await selectedStationFor([far, near])).toEqual({ stationName: 'Near' });
  });

  it('breaks an equal-distance tie by stationName ascending, independent of upstream order', async () => {
    const a = makeStationCandidate({ stationName: 'A', distanceKm: 1 });
    const b = makeStationCandidate({ stationName: 'B', distanceKm: 1 });

    expect(await selectedStationFor([a, b])).toEqual({ stationName: 'A' });
    expect(await selectedStationFor([b, a])).toEqual({ stationName: 'A' });
  });

  it('fails closed with LOCATION/NEARBY_STATION_NOT_FOUND if the provider returns zero stations', async () => {
    const current = neverCurrentProvider();
    const service = createAirKoreaLocationCurrentAirQualityService(
      createProjectorStub().projector,
      resolvingNearbyProvider({ ok: true, stations: [] }).provider,
      current.provider,
    );

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(result).toEqual({
      ok: false,
      stage: 'LOCATION',
      error: { kind: 'NEARBY_STATION_NOT_FOUND' },
    });
    expect(current.fetchCurrentAirQuality).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// E2. Next-station fallback.
// ---------------------------------------------------------------------------

describe('fetchCurrentAirQualityForLocation — next-station fallback', () => {
  /** What a station in "통신장애" reports: a normal answer with every measurement missing. */
  function makeOutOfServiceObservation(
    overrides: Partial<AirKoreaCurrentAirQualityProviderSuccess> = {},
  ): AirKoreaCurrentAirQualityProviderSuccess {
    return makeCurrentObservation({
      pm10Value: '-',
      pm25Value: '-',
      o3Value: '-',
      khaiValue: '-',
      khaiGrade: null,
      pm10Grade: null,
      pm25Grade: null,
      o3Grade: null,
      ...overrides,
    });
  }

  const NEAREST = makeStationCandidate({ stationName: '중구', distanceKm: 0.8 });
  const SECOND = makeStationCandidate({ stationName: '종로', distanceKm: 1.3 });
  const THIRD = makeStationCandidate({ stationName: '청계천로', distanceKm: 1.5 });

  /** A service whose measurement answer is decided per station name. */
  function makeServiceWithStations(
    stations: readonly AirKoreaNearbyStationCandidate[],
    answers: Readonly<Record<string, AirKoreaCurrentAirQualityProviderResult>>,
  ) {
    const current = createCurrentProviderStub((request) => {
      const answer = answers[request.stationName];
      if (answer === undefined) {
        throw new Error(`test setup: no answer scripted for station ${request.stationName}`);
      }
      return answer;
    });
    const service = createAirKoreaLocationCurrentAirQualityService(
      createProjectorStub().projector,
      resolvingNearbyProvider({ ok: true, stations }).provider,
      current.provider,
    );
    return { service, current };
  }

  function askedStations(current: { readonly calls: readonly RecordedCall<AirKoreaCurrentAirQualityRequest>[] }) {
    return current.calls.map((call) => call.request.stationName);
  }

  it('fixture: an out-of-service answer normalizes to a success with no PM value', async () => {
    const { service } = makeServiceWithStations([NEAREST], {
      중구: { ok: true, observation: makeOutOfServiceObservation() },
    });

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.current.pm10MicrogramsPerCubicMeter).toBeNull();
      expect(result.current.pm25MicrogramsPerCubicMeter).toBeNull();
    }
  });

  it('uses the next station when the closest one reports no PM value', async () => {
    const { service, current } = makeServiceWithStations([NEAREST, SECOND, THIRD], {
      중구: { ok: true, observation: makeOutOfServiceObservation() },
      종로: { ok: true, observation: makeCurrentObservation({ pm10Value: '40', pm25Value: '23' }) },
    });

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(askedStations(current)).toEqual(['중구', '종로']);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.current.pm10MicrogramsPerCubicMeter).toBe(40);
      expect(result.current.pm25MicrogramsPerCubicMeter).toBe(23);
    }
  });

  it('goes on to the third station when the first two report no PM value', async () => {
    const { service, current } = makeServiceWithStations([NEAREST, SECOND, THIRD], {
      중구: { ok: true, observation: makeOutOfServiceObservation() },
      종로: { ok: true, observation: makeOutOfServiceObservation() },
      청계천로: { ok: true, observation: makeCurrentObservation({ pm10Value: '45', pm25Value: '27' }) },
    });

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(askedStations(current)).toEqual(['중구', '종로', '청계천로']);
    expect(result.ok && result.current.pm10MicrogramsPerCubicMeter).toBe(45);
  });

  it('walks the stations nearest first, whatever order upstream listed them in', async () => {
    const { service, current } = makeServiceWithStations([THIRD, NEAREST, SECOND], {
      중구: { ok: true, observation: makeOutOfServiceObservation() },
      종로: { ok: true, observation: makeOutOfServiceObservation() },
      청계천로: { ok: true, observation: makeCurrentObservation() },
    });

    await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(askedStations(current)).toEqual(['중구', '종로', '청계천로']);
  });

  it('keeps the closest station when it has a PM10 value but no PM2.5 value', async () => {
    const { service, current } = makeServiceWithStations([NEAREST, SECOND], {
      중구: {
        ok: true,
        observation: makeCurrentObservation({ pm10Value: '31', pm25Value: '-', pm25Grade: null }),
      },
    });

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(askedStations(current)).toEqual(['중구']);
    expect(result.ok && result.current.pm10MicrogramsPerCubicMeter).toBe(31);
    expect(result.ok && result.current.pm25MicrogramsPerCubicMeter).toBeNull();
  });

  it('keeps the closest station when it has a PM2.5 value but no PM10 value', async () => {
    const { service, current } = makeServiceWithStations([NEAREST, SECOND], {
      중구: {
        ok: true,
        observation: makeCurrentObservation({ pm10Value: '-', pm10Grade: null, pm25Value: '18' }),
      },
    });

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(askedStations(current)).toEqual(['중구']);
    expect(result.ok && result.current.pm25MicrogramsPerCubicMeter).toBe(18);
  });

  it('returns the closest station answer when no station has a PM value', async () => {
    const { service, current } = makeServiceWithStations([NEAREST, SECOND, THIRD], {
      중구: { ok: true, observation: makeOutOfServiceObservation({ dataTime: '2020-11-25 13:00' }) },
      종로: { ok: true, observation: makeOutOfServiceObservation({ dataTime: '2020-11-25 12:00' }) },
      청계천로: { ok: true, observation: makeOutOfServiceObservation({ dataTime: '2020-11-25 11:00' }) },
    });

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(askedStations(current)).toEqual(['중구', '종로', '청계천로']);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.current.measuredAt).toBe('2020-11-25T13:00:00+09:00');
      expect(result.current.pm10MicrogramsPerCubicMeter).toBeNull();
    }
  });

  it('asks at most three stations even if upstream lists more', async () => {
    const fourth = makeStationCandidate({ stationName: '네번째', distanceKm: 2.4 });
    const { service, current } = makeServiceWithStations([NEAREST, SECOND, THIRD, fourth], {
      중구: { ok: true, observation: makeOutOfServiceObservation() },
      종로: { ok: true, observation: makeOutOfServiceObservation() },
      청계천로: { ok: true, observation: makeOutOfServiceObservation() },
      네번째: { ok: true, observation: makeCurrentObservation() },
    });

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(askedStations(current)).toEqual(['중구', '종로', '청계천로']);
    expect(result.ok && result.current.pm10MicrogramsPerCubicMeter).toBeNull();
  });

  it('does not ask another station when the closest station request itself fails', async () => {
    const error: AirKoreaCurrentAirQualityProviderError = { kind: 'TIMEOUT' };
    const { service, current } = makeServiceWithStations([NEAREST, SECOND, THIRD], {
      중구: { ok: false, error },
    });

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(askedStations(current)).toEqual(['중구']);
    expect(result).toEqual({ ok: false, stage: 'CURRENT_PROVIDER', error });
    expect((result as { error: unknown }).error).toBe(error);
  });

  it('stops at a failed request to the next station and returns the closest station answer', async () => {
    const { service, current } = makeServiceWithStations([NEAREST, SECOND, THIRD], {
      중구: { ok: true, observation: makeOutOfServiceObservation() },
      종로: { ok: false, error: { kind: 'NETWORK_ERROR' } },
    });

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(askedStations(current)).toEqual(['중구', '종로']);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.current.measuredAt).toBe('2020-11-25T13:00:00+09:00');
      expect(result.current.pm10MicrogramsPerCubicMeter).toBeNull();
    }
  });

  it('uses the next station when the closest station answer cannot be normalized', async () => {
    const { service, current } = makeServiceWithStations([NEAREST, SECOND], {
      중구: { ok: true, observation: makeCurrentObservation({ dataTime: 'not-a-date' }) },
      종로: { ok: true, observation: makeCurrentObservation({ pm10Value: '40' }) },
    });

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(askedStations(current)).toEqual(['중구', '종로']);
    expect(result.ok && result.current.pm10MicrogramsPerCubicMeter).toBe(40);
  });

  it('returns the closest station normalization failure when no station has a PM value', async () => {
    const { service, current } = makeServiceWithStations([NEAREST, SECOND, THIRD], {
      중구: { ok: true, observation: makeCurrentObservation({ dataTime: 'not-a-date' }) },
      종로: { ok: true, observation: makeOutOfServiceObservation() },
      청계천로: { ok: true, observation: makeOutOfServiceObservation() },
    });

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(askedStations(current)).toEqual(['중구', '종로', '청계천로']);
    expect(result).toEqual({
      ok: false,
      stage: 'NORMALIZATION',
      issues: [{ field: 'measuredAt', reason: 'INVALID' }],
    });
  });

  it('forwards the same options reference to every station request', async () => {
    const options: AirKoreaLocationCurrentAirQualityOptions = {
      signal: new AbortController().signal,
    };
    const { service, current } = makeServiceWithStations([NEAREST, SECOND], {
      중구: { ok: true, observation: makeOutOfServiceObservation() },
      종로: { ok: true, observation: makeCurrentObservation() },
    });

    await service.fetchCurrentAirQualityForLocation(makeInput(), options);

    expect(current.calls).toHaveLength(2);
    for (const call of current.calls) {
      expect(call.options).toBe(options);
    }
  });

  it('propagates a rejection from a later station request as the same reason', async () => {
    const reason = new Error('second station exploded');
    const current = createCurrentProviderStub((request) => {
      if (request.stationName === '중구') {
        return { ok: true, observation: makeOutOfServiceObservation() };
      }
      return Promise.reject(reason);
    });
    const service = createAirKoreaLocationCurrentAirQualityService(
      createProjectorStub().projector,
      resolvingNearbyProvider({ ok: true, stations: [NEAREST, SECOND] }).provider,
      current.provider,
    );

    await expect(service.fetchCurrentAirQualityForLocation(makeInput())).rejects.toBe(reason);
  });
});

// ---------------------------------------------------------------------------
// F. Normalization.
// ---------------------------------------------------------------------------

describe('fetchCurrentAirQualityForLocation — normalization', () => {
  it('exercises the real normalizer: valid provider success → CurrentAirQuality success', async () => {
    const { service } = makeHappyPath();

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(currentAirQuality.safeParse(result.current).success).toBe(true);
      expect(result.current.measuredAt).toBe('2020-11-25T13:00:00+09:00');
      expect(result.current.pm10MicrogramsPerCubicMeter).toBe(73);
    }
  });

  it('malformed normalization input → NORMALIZATION failure with the real normalizer issues', async () => {
    const service = createAirKoreaLocationCurrentAirQualityService(
      createProjectorStub().projector,
      resolvingNearbyProvider({ ok: true, stations: [makeStationCandidate()] }).provider,
      resolvingCurrentProvider({
        ok: true,
        observation: makeCurrentObservation({ dataTime: 'not-a-date' }),
      }).provider,
    );

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(result).toEqual({
      ok: false,
      stage: 'NORMALIZATION',
      issues: [{ field: 'measuredAt', reason: 'INVALID' }],
    });
  });

  it('success result exposes only ok/current — no stationName/TM/distance/raw observation', async () => {
    const { service } = makeHappyPath();

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(Object.keys(result).sort()).toEqual(['current', 'ok']);
  });
});

// ---------------------------------------------------------------------------
// G. Signal/options forwarding.
// ---------------------------------------------------------------------------

describe('fetchCurrentAirQualityForLocation — signal/options', () => {
  it('forwards the exact same options reference (and AbortSignal) to both providers', async () => {
    const { service, nearby, current } = makeHappyPath();
    const options = { signal: new AbortController().signal };

    await service.fetchCurrentAirQualityForLocation(makeInput(), options);

    expect(nearby.calls[0]!.options).toBe(options);
    expect(current.calls[0]!.options).toBe(options);
    expect(current.calls[0]!.options?.signal).toBe(options.signal);
  });

  it('omitted options stays exactly undefined at every provider call', async () => {
    const { service, nearby, current } = makeHappyPath();

    await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(nearby.fetchNearbyStations.mock.calls[0]![1]).toBeUndefined();
    expect(current.fetchCurrentAirQuality.mock.calls[0]![1]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// H. Unexpected throws/rejections are not swallowed.
// ---------------------------------------------------------------------------

describe('fetchCurrentAirQualityForLocation — error propagation', () => {
  it('propagates a projector throw synchronously, running no provider', () => {
    const sentinel = new Error('projector threw');
    const nearby = neverNearbyProvider();
    const service = createAirKoreaLocationCurrentAirQualityService(
      () => {
        throw sentinel;
      },
      nearby.provider,
      neverCurrentProvider().provider,
    );

    expect(
      captureSynchronousError(() => service.fetchCurrentAirQualityForLocation(makeInput())),
    ).toBe(sentinel);
    expect(nearby.fetchNearbyStations).not.toHaveBeenCalled();
  });

  it('propagates a nearby-station provider synchronous throw synchronously', () => {
    const sentinel = new Error('nearby threw');
    const fetchNearbyStations = vi.fn((): Promise<AirKoreaNearbyStationProviderResult> => {
      throw sentinel;
    });
    const service = createAirKoreaLocationCurrentAirQualityService(
      createProjectorStub().projector,
      { fetchNearbyStations },
      neverCurrentProvider().provider,
    );

    expect(
      captureSynchronousError(() => service.fetchCurrentAirQualityForLocation(makeInput())),
    ).toBe(sentinel);
  });

  it('propagates a nearby-station provider rejection as the same reason, running no current provider', async () => {
    const sentinel = new Error('nearby rejected');
    const current = neverCurrentProvider();
    const service = createAirKoreaLocationCurrentAirQualityService(
      createProjectorStub().projector,
      { fetchNearbyStations: vi.fn(() => Promise.reject(sentinel)) },
      current.provider,
    );

    await expect(service.fetchCurrentAirQualityForLocation(makeInput())).rejects.toBe(sentinel);
    expect(current.fetchCurrentAirQuality).not.toHaveBeenCalled();
  });

  it('propagates a current-provider rejection as the same reason (not swallowed)', async () => {
    const sentinel = new Error('current rejected');
    const service = createAirKoreaLocationCurrentAirQualityService(
      createProjectorStub().projector,
      resolvingNearbyProvider({ ok: true, stations: [makeStationCandidate()] }).provider,
      { fetchCurrentAirQuality: vi.fn(() => Promise.reject(sentinel)) },
    );

    await expect(service.fetchCurrentAirQualityForLocation(makeInput())).rejects.toBe(sentinel);
  });
});

// ---------------------------------------------------------------------------
// I. Purity.
// ---------------------------------------------------------------------------

describe('fetchCurrentAirQualityForLocation — purity', () => {
  it('does not mutate the caller input location', async () => {
    const { service } = makeHappyPath();
    const location = Object.freeze(makeLocation());
    const snapshot = { ...location };

    const result: AirKoreaLocationCurrentAirQualityResult =
      await service.fetchCurrentAirQualityForLocation({ location });

    expect(result.ok).toBe(true);
    expect(location).toEqual(snapshot);
  });

  it('does not mutate the nearby-station candidate array or its elements', async () => {
    const stations = Object.freeze([
      Object.freeze(makeStationCandidate({ stationName: 'Far', distanceKm: 9.9 })),
      Object.freeze(makeStationCandidate({ stationName: 'Near', distanceKm: 0.5 })),
    ]);
    const service = createAirKoreaLocationCurrentAirQualityService(
      createProjectorStub().projector,
      resolvingNearbyProvider({ ok: true, stations }).provider,
      resolvingCurrentProvider({ ok: true, observation: makeCurrentObservation() }).provider,
    );

    const result = await service.fetchCurrentAirQualityForLocation(makeInput());

    expect(result.ok).toBe(true);
    expect(stations.map((station) => station.stationName)).toEqual(['Far', 'Near']);
  });
});
