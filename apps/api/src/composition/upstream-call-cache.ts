/**
 * In-memory protection for one upstream provider call: a short-lived result cache, in-flight
 * de-duplication, and a failure log line.
 *
 * Why this exists: every `POST /weather` used to issue five upstream requests against per-day
 * public-data quotas, even when another user had asked for the same grid cell or station a second
 * earlier. Wrapping each provider method with {@link createCachedUpstreamCall} means identical
 * requests inside the TTL are answered from memory, and identical requests that overlap in time
 * share one upstream call.
 *
 * Scope and limits:
 *
 * - The cache lives in the function instance's memory. It is not shared between instances and is
 *   lost when an instance is recycled; it reduces upstream traffic, it does not bound it.
 * - Only `ok: true` results are stored. A failure is never cached, so the next request retries.
 * - A caller's abort signal is not handed to the shared upstream call, because other callers may be
 *   waiting on it. The upstream call is cancelled only once every caller waiting on it has aborted.
 *   A caller that aborts receives the provider's own `ABORTED` result shape.
 * - The log entry carries the provider label and the failure kind/code only — never the request,
 *   the URL, the service key, or a response body.
 * - Source metadata is still resolved per request by the services above this layer, so a response
 *   built from a cached result reports the time it was assembled as `fetchedAt`, not the time the
 *   upstream call was originally made.
 */

/** The `options` shape every provider method in this app accepts. */
export interface UpstreamCallOptions {
  readonly signal?: AbortSignal;
}

/** One provider method: `(request, options?) => Promise<result>`. */
export type UpstreamCall<Request, Result> = (
  request: Request,
  options?: UpstreamCallOptions,
) => Promise<Result>;

/** The minimal result shape shared by every provider in this app. */
export type UpstreamCallResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: { readonly kind: string } };

/** One structured failure line. Values are a fixed label, an error kind, and short codes only. */
export interface UpstreamFailureLogEntry {
  readonly event: 'upstream_failure';
  readonly upstream: string;
  readonly kind: string;
  readonly code?: string;
  readonly status?: number;
}

/** The impure collaborators, injected so the cache itself stays deterministic under test. */
export interface UpstreamCallRuntime {
  /** Current time in epoch milliseconds. */
  readonly now: () => number;
  readonly logFailure: (entry: UpstreamFailureLogEntry) => void;
}

export interface UpstreamCallSpec<Request, Result extends UpstreamCallResult> {
  /** Fixed label written to the failure log, e.g. `kma_forecast`. */
  readonly upstream: string;
  /** Cache/de-duplication key. Requests with the same key must be interchangeable. */
  readonly keyOf: (request: Request) => string;
  /** How long an `ok: true` result is served from memory. */
  readonly ttlMs: number;
  /** Upper bound on stored results; the oldest entry is evicted first. */
  readonly maxEntries: number;
  /** The provider's own result for a caller whose signal aborted. */
  readonly abortedResult: () => Result;
}

/** The error kind providers return for a caller-driven abort. Never logged as a failure. */
const ABORTED_KIND = 'ABORTED';

/** Upstream codes are short tokens; anything else is dropped rather than written to a log. */
const SAFE_CODE_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

interface CacheEntry<Result> {
  readonly result: Result;
  readonly expiresAt: number;
}

interface Flight<Result> {
  readonly key: string;
  readonly controller: AbortController;
  readonly promise: Promise<Result>;
  waiters: number;
}

function readSafeCode(error: object): string | undefined {
  for (const field of ['resultCode', 'reasonCode'] as const) {
    const value: unknown = (error as Record<string, unknown>)[field];
    if (typeof value === 'string' && SAFE_CODE_PATTERN.test(value)) {
      return value;
    }
  }
  return undefined;
}

function readStatus(error: object): number | undefined {
  const value: unknown = (error as Record<string, unknown>).status;
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

/** Build the log entry for a failed result. Reads only the kind and whitelisted code fields. */
export function describeUpstreamFailure(
  upstream: string,
  error: { readonly kind: string },
): UpstreamFailureLogEntry {
  const code = readSafeCode(error);
  const status = readStatus(error);
  return {
    event: 'upstream_failure',
    upstream,
    kind: error.kind,
    ...(code !== undefined ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
  };
}

/**
 * Wrap one provider method with the cache, in-flight de-duplication and failure logging described
 * in the module doc. Each wrapped method owns its own entries; nothing is shared between wrappers.
 */
export function createCachedUpstreamCall<Request, Result extends UpstreamCallResult>(
  call: UpstreamCall<Request, Result>,
  spec: UpstreamCallSpec<Request, Result>,
  runtime: UpstreamCallRuntime,
): UpstreamCall<Request, Result> {
  const entries = new Map<string, CacheEntry<Result>>();
  const flights = new Map<string, Flight<Result>>();

  function readFresh(key: string): Result | undefined {
    const entry = entries.get(key);
    if (entry === undefined) {
      return undefined;
    }
    if (entry.expiresAt <= runtime.now()) {
      entries.delete(key);
      return undefined;
    }
    return entry.result;
  }

  function store(key: string, result: Result): void {
    // Delete first so a refreshed key moves to the newest position in insertion order.
    entries.delete(key);
    entries.set(key, { result, expiresAt: runtime.now() + spec.ttlMs });
    while (entries.size > spec.maxEntries) {
      const oldest = entries.keys().next();
      if (oldest.done === true) {
        break;
      }
      entries.delete(oldest.value);
    }
  }

  function settle(key: string, result: Result): Result {
    if (result.ok) {
      store(key, result);
    } else if (result.error.kind !== ABORTED_KIND) {
      try {
        runtime.logFailure(describeUpstreamFailure(spec.upstream, result.error));
      } catch {
        // A logging failure must never turn an upstream failure into a thrown error.
      }
    }
    return result;
  }

  function startFlight(key: string, request: Request): Flight<Result> {
    const controller = new AbortController();
    // The executor runs synchronously, so the upstream call starts now and a synchronous throw
    // becomes a rejection shared by every waiter.
    const promise = new Promise<Result>((resolve) => {
      resolve(call(request, { signal: controller.signal }));
    }).then((result) => settle(key, result));

    const flight: Flight<Result> = { key, controller, promise, waiters: 0 };
    flights.set(key, flight);

    const release = (): void => {
      if (flights.get(key) === flight) {
        flights.delete(key);
      }
    };
    promise.then(release, release);

    return flight;
  }

  function join(flight: Flight<Result>, signal: AbortSignal | undefined): Promise<Result> {
    flight.waiters += 1;

    // A caller without a signal can never leave, so the flight can never be cancelled under it.
    if (signal === undefined) {
      return flight.promise;
    }

    return new Promise<Result>((resolve, reject) => {
      let done = false;

      const onAbort = (): void => {
        if (done) {
          return;
        }
        done = true;
        flight.waiters -= 1;
        if (flight.waiters === 0) {
          // Nobody is waiting any more: stop the upstream call, and detach the flight right away
          // so a caller arriving before it settles starts a fresh one instead of inheriting it.
          if (flights.get(flight.key) === flight) {
            flights.delete(flight.key);
          }
          flight.controller.abort();
        }
        resolve(spec.abortedResult());
      };

      signal.addEventListener('abort', onAbort, { once: true });

      flight.promise.then(
        (result) => {
          if (done) {
            return;
          }
          done = true;
          signal.removeEventListener('abort', onAbort);
          resolve(result);
        },
        (error: unknown) => {
          if (done) {
            return;
          }
          done = true;
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }

  return (request, options) => {
    const signal = options?.signal;
    if (signal?.aborted === true) {
      return Promise.resolve(spec.abortedResult());
    }

    const key = spec.keyOf(request);
    const cached = readFresh(key);
    if (cached !== undefined) {
      return Promise.resolve(cached);
    }

    const flight = flights.get(key) ?? startFlight(key, request);
    return join(flight, signal);
  };
}

/** The production runtime: the system clock and one JSON line per failure on stderr. */
export function createProductionUpstreamCallRuntime(): UpstreamCallRuntime {
  return {
    now: () => Date.now(),
    logFailure: (entry) => {
      console.warn(JSON.stringify(entry));
    },
  };
}
