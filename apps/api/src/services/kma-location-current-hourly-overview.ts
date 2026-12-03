/**
 * The KMA (기상청) **location current + hourly `WeatherOverview` application
 * service**: the orchestration layer that actually invokes the PR #24 location hourly overview
 * service and the PR #74 location current overview service, side by side, and combines their
 * results through the PR #76 pure aggregate assembler.
 *
 * Pipeline it connects:
 *
 * ```text
 * { product, location }
 *   → hourlyOverviewService.fetchHourlyWeatherOverviewForLocation(input, options)  // PR #24
 *   ∥ currentOverviewService.fetchCurrentWeatherOverviewForLocation(               // PR #74
 *          { location: input.location }, options)      (started at the same time)
 *   → hourly LOCATION failure → returned verbatim (the current outcome is dropped)
 *   → hourly success   → await the current call that is already running
 *        → ok:true  → assembler({ hourly: hourlyResult, current: currentResult })  // PR #76
 *        → ok:false → assembler({ hourly: hourlyResult, current: null })           // degraded
 *   → { ok: true, selection: hourlyResult.selection, overview }
 * ```
 *
 * ### Hourly is the required baseline
 *
 * Execution always begins with the hourly service, called with the caller's exact `input` and
 * `options` references (never cloned or reconstructed). Hourly defines whether the overall
 * application request has a usable location baseline at all.
 *
 * A hourly-service top-level `LOCATION` failure is returned **verbatim** — the exact result
 * reference, with no field added or removed — and the assembler does not run. The current call
 * that was started alongside it is simply not consumed: its result, failure, or rejection is
 * dropped. Current is an additive section and never changes the outcome when the required
 * location baseline has failed.
 *
 * Every hourly `{ ok: true }` result is combined with current, **including** a no-selection
 * success (`selection.selected === false`, `overview.hourly: []`, `HOURLY` in `missingSections`).
 * Hourly "no usable data" does not prevent current from being used.
 *
 * ### Current input — the caller's location
 *
 * The current service is called with a **fresh** input object containing exactly
 * `{ location: input.location }`, the caller's location by exact reference, because the call starts
 * before hourly has produced anything. Both services validate the location themselves, and both
 * reject an unsupported location before issuing any upstream request. The caller's exact `options`
 * reference (or `undefined` when omitted) is forwarded to the current service unchanged — no
 * clone, no new `AbortController`, no combined signal.
 *
 * ### Current explicit failure degradation policy
 *
 * If the current service **resolves** with `ok: false` for any of its existing stages —
 * `LOCATION`, `PROVIDER`, or `NORMALIZATION` — that failure is **not** returned and its stage is
 * never inspected to choose different behavior. Instead the PR #76 assembler is called with
 * `current: null`, so the resulting overview expresses current unavailability through
 * `current: null` and `CURRENT` in `missingSections` — section-level degradation, not a
 * service/HTTP error. Once hourly has already produced a valid location baseline, an explicit
 * current-section failure must not discard already-usable hourly data, and this service treats
 * all three stages uniformly (no stage/error field leaks into the combined result).
 *
 * A current `{ ok: true }` result is passed to the assembler by exact reference, unmodified,
 * alongside the exact hourly success reference.
 *
 * ### Unexpected throws/rejections are not degraded
 *
 * Only a **resolved** current result with `ok: false` is degraded to `current: null`. A hourly
 * synchronous throw, a hourly Promise rejection, or an assembler throw is never caught or
 * degraded — each propagates as the exact same error/rejection reference. After a hourly success,
 * a current synchronous throw or a current Promise rejection likewise rejects the returned Promise
 * with the exact same reference.
 *
 * ### Execution order — both calls start together, hourly decides
 *
 * The method is intentionally **not** `async`. It calls the hourly service synchronously first, so
 * a hourly synchronous throw propagates before current is started at all. It then starts the
 * current service straight away through {@link startInParallel}, so the two upstream round trips
 * overlap instead of adding up. The hourly outcome is still awaited first and stays authoritative:
 *
 * - a hourly rejection or `LOCATION` failure wins, and whatever current did is dropped (a current
 *   synchronous throw or rejection in that case is neither surfaced nor left unhandled);
 * - only on a hourly success is the already-running current call awaited and combined.
 *
 * ### Result contract — exactly `KmaLocationHourlyOverviewResult`-compatible
 *
 * The combined result's public shape is **intentionally** identical to
 * {@link KmaLocationHourlyOverviewResult} — either the hourly `LOCATION` failure verbatim, or
 * `{ ok: true, selection: hourlyResult.selection, overview }` (the exact hourly `selection`
 * reference and a fresh wrapper around the assembler's exact return reference). No
 * `currentResult`, `currentFailure`, `degraded`, `partial`, `warnings`, failure stage, provider
 * error, source trace, request trace, or coordinates are added. This exact compatibility is
 * deliberate so a later production-wiring PR can reuse the existing hourly presenter boundary
 * without redesigning the public HTTP contract; this PR does not modify the presenter.
 *
 * ### Purity and no policy reimplementation
 *
 * Construction is side-effect-free: it calls no collaborator, reads no clock/environment/network,
 * registers no listener, and owns no mutable state, cache, counter, or singleton — it merely
 * closes over the three injected references. It mutates neither `input`, `options`, the hourly
 * result, the hourly `selection`/`overview`, nor the current result/overview, and every call
 * builds a fresh success wrapper. This service does not implement `WeatherOverview` merging
 * itself (that is the PR #76 assembler's job), does not re-run hourly fallback/selection policy,
 * and does not inspect current provider/normalization details — it only reads `currentResult.ok`
 * to decide between the current success object and `null`.
 *
 * ### What it is not
 *
 * It does not build a production composition root, wire `apps/api/src/index.ts`, register the
 * `/weather` route, map HTTP status/envelopes, implement a current availability-delay selector,
 * or add cache/stale-data/retry/timeout policy.
 * See `docs/kma-location-current-hourly-overview.md`.
 */

import {
  assembleKmaCurrentHourlyWeatherOverview,
  type KmaCurrentHourlyWeatherOverviewInput,
} from './kma-current-hourly-weather-overview.js';
import type { KmaLocationCurrentOverviewService } from './kma-location-current-overview.js';
import type {
  KmaLocationHourlyOverviewInput,
  KmaLocationHourlyOverviewOptions,
  KmaLocationHourlyOverviewResult,
  KmaLocationHourlyOverviewService,
} from './kma-location-hourly-overview.js';
import { startInParallel } from './start-in-parallel.js';

/** A deliberate alias of the PR #24 {@link KmaLocationHourlyOverviewInput} — no new input shape. */
export type KmaLocationCurrentHourlyOverviewInput = KmaLocationHourlyOverviewInput;

/** A deliberate alias of the PR #24 {@link KmaLocationHourlyOverviewOptions} (`{ signal? }`). */
export type KmaLocationCurrentHourlyOverviewOptions = KmaLocationHourlyOverviewOptions;

/**
 * A deliberate alias of the PR #24 {@link KmaLocationHourlyOverviewResult} — either the hourly
 * `LOCATION`-stage failure verbatim, or `{ ok: true, selection, overview }`. The combined
 * service's result stays exactly compatible with the existing hourly result shape; see the module
 * doc's "Result contract" section.
 */
export type KmaLocationCurrentHourlyOverviewResult = KmaLocationHourlyOverviewResult;

/** The service's single public method. */
export interface KmaLocationCurrentHourlyOverviewService {
  /**
   * Start the PR #24 hourly overview service and the PR #74 current overview service together;
   * return the hourly `LOCATION` failure verbatim, or otherwise combine both through the PR #76
   * assembler (degrading any resolved current `ok: false` to `current: null`). Not `async`: a
   * hourly synchronous throw propagates synchronously; a hourly rejection, or — after a hourly
   * success — a current synchronous throw/rejection or an assembler throw rejects the returned
   * Promise with the same reference. `options` is forwarded to both services by reference (or
   * `undefined` when omitted).
   */
  readonly fetchCurrentHourlyWeatherOverviewForLocation: (
    input: KmaLocationCurrentHourlyOverviewInput,
    options?: KmaLocationCurrentHourlyOverviewOptions,
  ) => Promise<KmaLocationCurrentHourlyOverviewResult>;
}

/**
 * Create a location current+hourly overview application service bound to an injected PR #24
 * hourly overview service and PR #74 current overview service, plus an optional PR #76 assembler
 * collaborator that defaults to the real `assembleKmaCurrentHourlyWeatherOverview`.
 *
 * Pure construction: it calls no collaborator, reads no clock/environment/network, registers no
 * listener, and starts no timer — the returned object merely closes over the three references.
 * The same instance is safe to call many times; it holds no mutable state, cache, or counter, and
 * each call is independent of any previous one and returns a fresh wrapper object.
 */
export function createKmaLocationCurrentHourlyOverviewService(
  hourlyOverviewService: KmaLocationHourlyOverviewService,
  currentOverviewService: KmaLocationCurrentOverviewService,
  overviewAssembler: typeof assembleKmaCurrentHourlyWeatherOverview = assembleKmaCurrentHourlyWeatherOverview,
): KmaLocationCurrentHourlyOverviewService {
  return {
    fetchCurrentHourlyWeatherOverviewForLocation(input, options) {
      // Step 1: hourly is the required baseline, called synchronously with the caller's exact
      // input/options references. A synchronous throw here propagates verbatim, before any
      // `.then` runs.
      const hourlyPromise = hourlyOverviewService.fetchHourlyWeatherOverviewForLocation(
        input,
        options,
      );

      // Step 2: current starts right away so its upstream round trip overlaps with hourly's. It
      // gets the caller's location and exact options reference. Its outcome is consumed only if
      // hourly succeeds; a synchronous throw or rejection stays parked until then.
      const currentPromise = startInParallel(() =>
        currentOverviewService.fetchCurrentWeatherOverviewForLocation(
          { location: input.location },
          options,
        ),
      );

      return hourlyPromise.then((hourlyResult) => {
        // Step 3: a top-level LOCATION failure is returned exactly as the hourly service
        // produced it. Whatever current did is dropped.
        if (!hourlyResult.ok) {
          return hourlyResult;
        }

        // Step 4: every hourly success — including a no-selection success — is combined with the
        // current call that is already running.
        return currentPromise.then((currentResult) => {
          // Step 5: a resolved current failure (LOCATION/PROVIDER/NORMALIZATION) degrades to
          // `current: null` uniformly, without inspecting or exposing its stage. A current
          // success reaches the assembler by exact reference.
          const overview = overviewAssembler({
            hourly: hourlyResult,
            current: currentResult.ok ? currentResult : null,
          } satisfies KmaCurrentHourlyWeatherOverviewInput);

          return {
            ok: true,
            selection: hourlyResult.selection,
            overview,
          };
        });
      });
    },
  };
}
