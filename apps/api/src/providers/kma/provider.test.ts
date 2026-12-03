import { KmaForecastProduct } from '@life-weather/weather-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { KmaAlertEventRequest } from './alert-request.js';
import type { KmaCurrentObservationRequest } from './current-request.js';
import { getKmaCurrentObservationField } from './group-current-observation-items.js';
import { getKmaForecastField } from './group-forecast-items.js';
import type { KmaMidtermForecastRequest } from './midterm-request.js';
import {
  createKmaAlertEventProvider,
  createKmaCurrentObservationProvider,
  createKmaForecastProvider,
  createKmaMidtermForecastProvider,
  createKmaMidtermForecastProviderFromEnv,
  type KmaAlertEventProvider,
  type KmaCurrentObservationProvider,
  type KmaForecastProvider,
  type KmaMidtermForecastProvider,
} from './provider.js';
import type { KmaForecastRequest, KmaRequestIssue } from './request.js';

/** An obviously fake decoded service key. Never a real/production-shaped string. */
const FAKE_KEY = 'test-key+with/slash==';

const REQUEST: KmaForecastRequest = {
  product: KmaForecastProduct.SHORT_FORECAST,
  baseDate: '20260716',
  baseTime: '0500',
  nx: 60,
  ny: 127,
};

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

/** A raw forecast item that matches {@link REQUEST}'s identity unless overridden. */
function item(overrides: Partial<RawItem> = {}): RawItem {
  return {
    baseDate: '20260716',
    baseTime: '0500',
    category: 'TMP',
    fcstDate: '20260716',
    fcstTime: '0600',
    fcstValue: '25',
    nx: 60,
    ny: 127,
    ...overrides,
  };
}

interface BodyOptions {
  pageNo?: number;
  numOfRows?: number;
  totalCount?: number;
  items?: readonly RawItem[];
  resultCode?: string;
  resultMsg?: string;
}

/** Serialize a KMA success/error envelope to a JSON string. */
function body(options: BodyOptions = {}): string {
  const items = options.items ?? [item()];
  return JSON.stringify({
    response: {
      header: {
        resultCode: options.resultCode ?? '00',
        resultMsg: options.resultMsg ?? 'NORMAL_SERVICE',
      },
      body: {
        dataType: 'JSON',
        pageNo: options.pageNo ?? 1,
        numOfRows: options.numOfRows ?? 2000,
        totalCount: options.totalCount ?? items.length,
        items: { item: items },
      },
    },
  });
}

function jsonOk(bodyString: string): Response {
  return new Response(bodyString, { status: 200 });
}

function fetchReturning(response: Response): typeof fetch {
  return (async () => response) as unknown as typeof fetch;
}

function fetchRejecting(error: unknown): typeof fetch {
  return (async () => {
    throw error;
  }) as unknown as typeof fetch;
}

/** A fetch that never settles until its signal aborts, then rejects like the platform does. */
function fetchHangingUntilAbort(): typeof fetch {
  return ((_input: unknown, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('The operation was aborted.', 'AbortError'));
      });
    })) as unknown as typeof fetch;
}

/**
 * A fetch that resolves a 200 Response immediately but whose body stream stalls (never enqueues)
 * until the fetch's own abort signal fires — at which point the body errors, exactly as the
 * platform's `fetch` body does when a request is aborted mid-stream. This exercises the case where
 * the response *header* arrives fine but the *body* hangs, so the timeout/caller-abort lifecycle
 * must still cover the body read. `bodyObservedAbort()` reports whether the body saw the abort.
 */
function fetchHeaderThenBodyTiedToSignal(): {
  fetchImpl: typeof fetch;
  bodyObservedAbort: () => boolean;
} {
  let observed = false;
  const fetchImpl = ((_input: unknown, init?: RequestInit) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        init?.signal?.addEventListener('abort', () => {
          observed = true;
          controller.error(new DOMException('The operation was aborted.', 'AbortError'));
        });
      },
    });
    return Promise.resolve(new Response(stream, { status: 200 }));
  }) as unknown as typeof fetch;
  return { fetchImpl, bodyObservedAbort: () => observed };
}

/** A fetch that resolves a 200 Response whose body stream fails (errors), never carrying data. */
function fetchBodyStreamErrors(error: unknown, afterChunks = 0): typeof fetch {
  const encoder = new TextEncoder();
  return (() => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (afterChunks === 0) {
          controller.error(error);
        }
      },
      pull(controller) {
        if (pulls < afterChunks) {
          pulls += 1;
          controller.enqueue(encoder.encode('{'));
          return;
        }
        controller.error(error);
      },
    });
    return Promise.resolve(new Response(stream, { status: 200 }));
  }) as unknown as typeof fetch;
}

/** A tiny delay to let the fetch resolve and the body read begin before the test acts. */
function tick(ms = 10): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Non-cooperative fetch/body mocks (P2 remediation — transport termination guarantee).
//
// Unlike `fetchHangingUntilAbort` and `fetchHeaderThenBodyTiedToSignal` above (which *cooperate*
// by rejecting/erroring once the abort signal fires), everything below ignores the abort signal
// completely: no listener is ever attached to it. These exist to prove the provider still
// terminates within the timeout/caller-abort — and never leaks an unhandled rejection from a late
// settlement — even when the injected fetch/body genuinely never reacts to being aborted.
// ---------------------------------------------------------------------------

/** A fetch that never settles and never even looks at `init`/the signal. */
function fetchIgnoringAbortForever(): typeof fetch {
  return (() =>
    new Promise<Response>(() => {
      // Intentionally never resolves/rejects and never inspects the signal.
    })) as unknown as typeof fetch;
}

/**
 * A fetch whose settlement is driven manually via `resolveWith`/`rejectWith`, and which never looks
 * at the signal. Lets a test simulate a fetch that settles *late* — after the provider has already
 * returned a TIMEOUT/ABORTED result — without a real hang.
 */
function controllableFetch(): {
  fetchImpl: typeof fetch;
  resolveWith: (response: Response) => void;
  rejectWith: (reason: unknown) => void;
} {
  let resolveFn!: (response: Response) => void;
  let rejectFn!: (reason: unknown) => void;
  const fetchImpl = (() =>
    new Promise<Response>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    })) as unknown as typeof fetch;
  return {
    fetchImpl,
    resolveWith: (response) => resolveFn(response),
    rejectWith: (reason) => rejectFn(reason),
  };
}

/** A 200 Response whose body stream never enqueues/closes/errors, so `reader.read()` hangs forever. */
function fetchWithHangingBody(): typeof fetch {
  const stream = new ReadableStream<Uint8Array>({
    pull() {
      // Intentionally never enqueue/close/error, and never inspects any signal.
    },
  });
  return (async () => new Response(stream, { status: 200 })) as unknown as typeof fetch;
}

/**
 * A 200 Response whose body is controlled manually via `push`/`close`, and which never inspects any
 * signal. Starts pending (nothing enqueued) so a test can drive a real timeout/abort first, then
 * complete the body *late* to exercise a late body success without a real hang. `wasCancelled()`
 * reports whether anything called `cancel()` on the underlying stream.
 */
function controllableHangingBodyResponse(): {
  response: Response;
  push: (chunk: string) => void;
  close: () => void;
  wasCancelled: () => boolean;
} {
  let cancelled = false;
  let controllerRef!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, { status: 200 }),
    push: (chunk) => controllerRef.enqueue(encoder.encode(chunk)),
    close: () => controllerRef.close(),
    wasCancelled: () => cancelled,
  };
}

/**
 * Run `run`, then give any late microtask/timer-driven settlement a moment to surface before
 * asserting it never became a process-level `unhandledRejection` — the concrete way to verify that
 * a fetch/body promise settling *after* the provider has already returned cannot leak one.
 */
async function assertNoUnhandledRejection(run: () => Promise<void>): Promise<void> {
  const captured: unknown[] = [];
  const onUnhandledRejection = (reason: unknown): void => {
    captured.push(reason);
  };
  process.on('unhandledRejection', onUnhandledRejection);
  try {
    await run();
    await tick(20);
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
  }
  expect(captured).toEqual([]);
}

function providerWith(
  fetchImpl: typeof fetch,
  options: { timeoutMs?: number; maxResponseBytes?: number } = {},
): KmaForecastProvider {
  const created = createKmaForecastProvider({ serviceKey: FAKE_KEY, fetchImpl, ...options });
  if (!created.ok) {
    throw new Error('unexpected config error in test setup');
  }
  return created.provider;
}

/** A minimal deferred promise for controlling exact settlement timing in a test. */
function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (reason: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

/**
 * A response whose body stream never enqueues/closes on its own (so a pending `read()` stays
 * pending forever unless cancelled), with a fully controllable `cancel()` outcome. `status`
 * defaults to 200 so the body is actually read; pass a non-2xx status to exercise the HTTP-error
 * cancellation path instead (which never reads the body).
 */
function hangingReadResponse(
  status = 200,
  onCancel?: () => Promise<void> | void,
): { response: Response; cancelCalls: () => number } {
  let cancelCalls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull() {
      // Intentionally never enqueue/close/error.
    },
    cancel() {
      cancelCalls += 1;
      return onCancel?.();
    },
  });
  return { response: new Response(stream, { status }), cancelCalls: () => cancelCalls };
}

/**
 * A 200 response whose body always has another chunk available on `pull` (so the streaming size
 * limit trips on the first chunk under a small `maxResponseBytes`), with a fully controllable
 * `cancel()` outcome — same shape as {@link hangingReadResponse}.
 */
function overflowingBodyResponse(
  onCancel?: () => Promise<void> | void,
): { response: Response; cancelCalls: () => number } {
  const encoder = new TextEncoder();
  let cancelCalls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(encoder.encode('x'.repeat(64)));
    },
    cancel() {
      cancelCalls += 1;
      return onCancel?.();
    },
  });
  return { response: new Response(stream, { status: 200 }), cancelCalls: () => cancelCalls };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

describe('fetchForecast — request validation', () => {
  it('returns INVALID_REQUEST without calling fetch for a bad request', async () => {
    const spy = vi.fn(fetchReturning(jsonOk(body())));
    const result = await providerWith(spy as unknown as typeof fetch).fetchForecast({
      ...REQUEST,
      baseTime: '2400',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('INVALID_REQUEST');
    }
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('fetchForecast — fetch options', () => {
  it('issues a GET with Accept: application/json, redirect: error, and an AbortSignal', async () => {
    const calls: { input: unknown; init: RequestInit | undefined }[] = [];
    const fetchImpl = ((input: unknown, init?: RequestInit) => {
      calls.push({ input, init });
      return Promise.resolve(jsonOk(body()));
    }) as unknown as typeof fetch;

    await providerWith(fetchImpl).fetchForecast(REQUEST);

    expect(calls).toHaveLength(1);
    const { input, init } = calls[0];
    expect(input).toBeInstanceOf(URL);
    expect(init?.method).toBe('GET');
    expect(init?.headers).toEqual({ Accept: 'application/json' });
    expect(init?.redirect).toBe('error');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('does not use the global fetch when an implementation is injected', async () => {
    const globalSpy = vi.spyOn(globalThis, 'fetch');
    await providerWith(fetchReturning(jsonOk(body()))).fetchForecast(REQUEST);
    expect(globalSpy).not.toHaveBeenCalled();
    globalSpy.mockRestore();
  });

  it('does not log the URL or service key', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await providerWith(fetchReturning(jsonOk(body()))).fetchForecast(REQUEST);

    for (const spy of [logSpy, errorSpy, warnSpy]) {
      expect(spy).not.toHaveBeenCalled();
    }
    logSpy.mockRestore();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });
});

describe('fetchForecast — timeout & caller abort', () => {
  it('maps a provider timeout to TIMEOUT', async () => {
    const result = await providerWith(fetchHangingUntilAbort(), { timeoutMs: 10 }).fetchForecast(
      REQUEST,
    );
    expect(result).toEqual({ ok: false, error: { kind: 'TIMEOUT' } });
  });

  it('returns ABORTED without calling fetch when the caller signal is already aborted', async () => {
    const spy = vi.fn(fetchReturning(jsonOk(body())));
    const controller = new AbortController();
    controller.abort();
    const result = await providerWith(spy as unknown as typeof fetch).fetchForecast(REQUEST, {
      signal: controller.signal,
    });
    expect(result).toEqual({ ok: false, error: { kind: 'ABORTED' } });
    expect(spy).not.toHaveBeenCalled();
  });

  it('maps a mid-flight caller abort to ABORTED', async () => {
    const controller = new AbortController();
    const promise = providerWith(fetchHangingUntilAbort(), { timeoutMs: 10_000 }).fetchForecast(
      REQUEST,
      { signal: controller.signal },
    );
    controller.abort();
    expect(await promise).toEqual({ ok: false, error: { kind: 'ABORTED' } });
  });

  it('maps a generic fetch rejection to NETWORK_ERROR', async () => {
    const result = await providerWith(fetchRejecting(new Error('boom'))).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'NETWORK_ERROR' } });
  });

  it('never exposes a fetch exception message', async () => {
    const secret = 'SECRET_FETCH_EXCEPTION_MARKER';
    const result = await providerWith(fetchRejecting(new Error(secret))).fetchForecast(REQUEST);
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('clears the timeout timer and removes the caller-abort listener on success', async () => {
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');

    await providerWith(fetchReturning(jsonOk(body())), { timeoutMs: 54_321 }).fetchForecast(
      REQUEST,
      { signal: controller.signal },
    );

    const callIndex = setSpy.mock.calls.findIndex((call) => call[1] === 54_321);
    expect(callIndex).toBeGreaterThanOrEqual(0);
    expect(clearSpy).toHaveBeenCalledWith(setSpy.mock.results[callIndex]?.value);
    expect(removeSpy).toHaveBeenCalled();

    setSpy.mockRestore();
    clearSpy.mockRestore();
  });

  it('resolves the timeout-vs-abort race deterministically (mid-flight abort → ABORTED)', async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const controller = new AbortController();
      const promise = providerWith(fetchHangingUntilAbort(), { timeoutMs: 10_000 }).fetchForecast(
        REQUEST,
        { signal: controller.signal },
      );
      controller.abort();
      expect(await promise).toEqual({ ok: false, error: { kind: 'ABORTED' } });
    }
  });
});

describe('fetchForecast — timeout & caller abort cover the body read', () => {
  it('enforces the timeout while the body stalls after the header arrives (→ TIMEOUT)', async () => {
    const { fetchImpl, bodyObservedAbort } = fetchHeaderThenBodyTiedToSignal();
    const result = await providerWith(fetchImpl, { timeoutMs: 10 }).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'TIMEOUT' } });
    // The abort reached the body (not just the header): the timer was still armed during the read.
    expect(bodyObservedAbort()).toBe(true);
  });

  it('does not reject its promise on a body timeout', async () => {
    const { fetchImpl } = fetchHeaderThenBodyTiedToSignal();
    await expect(
      providerWith(fetchImpl, { timeoutMs: 10 }).fetchForecast(REQUEST),
    ).resolves.toEqual({ ok: false, error: { kind: 'TIMEOUT' } });
  });

  it('clears the timeout timer and removes the caller-abort listener after a body timeout', async () => {
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const { fetchImpl } = fetchHeaderThenBodyTiedToSignal();
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');

    await providerWith(fetchImpl, { timeoutMs: 10 }).fetchForecast(REQUEST, {
      signal: controller.signal,
    });

    expect(clearSpy).toHaveBeenCalled();
    expect(removeSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });

  it('applies a caller abort while the body is being read after the header arrives (→ ABORTED)', async () => {
    const { fetchImpl, bodyObservedAbort } = fetchHeaderThenBodyTiedToSignal();
    const controller = new AbortController();
    const promise = providerWith(fetchImpl, { timeoutMs: 10_000 }).fetchForecast(REQUEST, {
      signal: controller.signal,
    });
    // Let the fetch resolve and the body read begin, then abort mid-read.
    await tick();
    controller.abort();
    expect(await promise).toEqual({ ok: false, error: { kind: 'ABORTED' } });
    expect(bodyObservedAbort()).toBe(true);
  });
});

describe('fetchForecast — transport terminates even when fetchImpl/body ignores the abort signal', () => {
  it('a pending fetch that ignores the signal still resolves TIMEOUT within the timeout', async () => {
    const result = await providerWith(fetchIgnoringAbortForever(), {
      timeoutMs: 10,
    }).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'TIMEOUT' } });
  });

  it('a pending fetch that ignores the signal still resolves ABORTED on caller abort', async () => {
    const controller = new AbortController();
    const promise = providerWith(fetchIgnoringAbortForever(), {
      timeoutMs: 10_000,
    }).fetchForecast(REQUEST, { signal: controller.signal });
    controller.abort();
    expect(await promise).toEqual({ ok: false, error: { kind: 'ABORTED' } });
  });

  it('resolves the timeout-vs-abort race deterministically with a non-cooperative pending fetch', async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const controller = new AbortController();
      const promise = providerWith(fetchIgnoringAbortForever(), {
        timeoutMs: 10_000,
      }).fetchForecast(REQUEST, { signal: controller.signal });
      controller.abort();
      expect(await promise).toEqual({ ok: false, error: { kind: 'ABORTED' } });
    }
  });

  it('a fetch that resolves late (after TIMEOUT) never changes the result and its body is cancelled', async () => {
    const { fetchImpl, resolveWith } = controllableFetch();
    const result = await providerWith(fetchImpl, { timeoutMs: 10 }).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'TIMEOUT' } });

    const late = controllableHangingBodyResponse();
    await assertNoUnhandledRejection(async () => {
      resolveWith(late.response);
      await tick(20);
    });
    expect(late.wasCancelled()).toBe(true);
  });

  it('a fetch that rejects late (after TIMEOUT) never becomes an unhandled rejection', async () => {
    const { fetchImpl, rejectWith } = controllableFetch();
    const result = await providerWith(fetchImpl, { timeoutMs: 10 }).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'TIMEOUT' } });

    await assertNoUnhandledRejection(async () => {
      rejectWith(new Error('SECRET_LATE_FETCH_REJECTION_MARKER'));
      await tick(20);
    });
  });

  it('a pending body read that ignores the signal still resolves TIMEOUT within the timeout', async () => {
    const result = await providerWith(fetchWithHangingBody(), { timeoutMs: 10 }).fetchForecast(
      REQUEST,
    );
    expect(result).toEqual({ ok: false, error: { kind: 'TIMEOUT' } });
  });

  it('a pending body read that ignores the signal still resolves ABORTED on caller abort', async () => {
    const controller = new AbortController();
    const promise = providerWith(fetchWithHangingBody(), { timeoutMs: 10_000 }).fetchForecast(
      REQUEST,
      { signal: controller.signal },
    );
    await tick();
    controller.abort();
    expect(await promise).toEqual({ ok: false, error: { kind: 'ABORTED' } });
  });

  it('cancels a hanging body reader on TIMEOUT without waiting for cancel() to settle', async () => {
    const cancel = deferred<void>();
    const { response, cancelCalls } = hangingReadResponse(200, () => cancel.promise);
    const result = await providerWith(fetchReturning(response), { timeoutMs: 10 }).fetchForecast(
      REQUEST,
    );
    expect(result).toEqual({ ok: false, error: { kind: 'TIMEOUT' } });

    // The provider already returned above even though cancel() has not settled yet.
    await assertNoUnhandledRejection(async () => {
      await tick(20);
    });
    expect(cancelCalls()).toBe(1);
    expect(response.body?.locked).toBe(false);

    // Settling cancel() late must not throw, leak, or change anything already decided.
    cancel.resolve();
    await tick(20);
  });

  it('cancels a hanging body reader on caller ABORT without waiting for cancel() to settle', async () => {
    const cancel = deferred<void>();
    const { response, cancelCalls } = hangingReadResponse(200, () => cancel.promise);
    const controller = new AbortController();
    const promise = providerWith(fetchReturning(response), { timeoutMs: 10_000 }).fetchForecast(
      REQUEST,
      { signal: controller.signal },
    );
    await tick();
    controller.abort();
    expect(await promise).toEqual({ ok: false, error: { kind: 'ABORTED' } });

    await assertNoUnhandledRejection(async () => {
      await tick(20);
    });
    expect(cancelCalls()).toBe(1);
    expect(response.body?.locked).toBe(false);

    cancel.resolve();
    await tick(20);
  });

  it('a hanging body reader whose cancel() rejects never becomes an unhandled rejection', async () => {
    const marker = 'SECRET_HANGING_READ_CANCEL_REJECTION_MARKER';
    const { response, cancelCalls } = hangingReadResponse(200, () => Promise.reject(new Error(marker)));
    const result = await providerWith(fetchReturning(response), { timeoutMs: 10 }).fetchForecast(
      REQUEST,
    );
    expect(result).toEqual({ ok: false, error: { kind: 'TIMEOUT' } });
    expect(JSON.stringify(result)).not.toContain(marker);

    await assertNoUnhandledRejection(async () => {
      await tick(20);
    });
    expect(cancelCalls()).toBe(1);
  });
});

describe('fetchForecast — non-blocking response-body cancellation on an already-decided result (P2-2)', () => {
  it('returns HTTP_ERROR without waiting for a non-2xx body cancel() that never settles', async () => {
    const cancel = deferred<void>();
    const { response, cancelCalls } = hangingReadResponse(500, () => cancel.promise);
    const result = await providerWith(fetchReturning(response)).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'HTTP_ERROR', status: 500 } });
    expect(cancelCalls()).toBe(1);

    await assertNoUnhandledRejection(async () => {
      cancel.resolve();
      await tick(20);
    });
  });

  it('returns HTTP_ERROR unchanged when the non-2xx body cancel() rejects, without an unhandled rejection', async () => {
    const marker = 'SECRET_HTTP_ERROR_CANCEL_REJECTION_MARKER';
    const { response, cancelCalls } = hangingReadResponse(503, () => Promise.reject(new Error(marker)));
    const result = await providerWith(fetchReturning(response)).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'HTTP_ERROR', status: 503 } });
    expect(JSON.stringify(result)).not.toContain(marker);

    await assertNoUnhandledRejection(async () => {
      await tick(20);
    });
    expect(cancelCalls()).toBe(1);
  });
});

describe('fetchForecast — RESPONSE_TOO_LARGE outranks a concurrent abort even when cancel() hangs (P2-3)', () => {
  it('keeps RESPONSE_TOO_LARGE over a concurrent caller abort', async () => {
    const cancel = deferred<void>();
    const { response, cancelCalls } = overflowingBodyResponse(() => cancel.promise);
    const controller = new AbortController();
    const promise = providerWith(fetchReturning(response), {
      timeoutMs: 10_000,
      maxResponseBytes: 16,
    }).fetchForecast(REQUEST, { signal: controller.signal });
    // Give the overflow a chance to be detected and latched before the caller aborts.
    await tick();
    controller.abort();
    expect(await promise).toEqual({ ok: false, error: { kind: 'RESPONSE_TOO_LARGE' } });
    expect(cancelCalls()).toBe(1);

    await assertNoUnhandledRejection(async () => {
      cancel.resolve();
      await tick(20);
    });
  });

  it('keeps RESPONSE_TOO_LARGE over a concurrent TIMEOUT', async () => {
    const cancel = deferred<void>();
    const { response, cancelCalls } = overflowingBodyResponse(() => cancel.promise);
    const promise = providerWith(fetchReturning(response), {
      timeoutMs: 15,
      maxResponseBytes: 16,
    }).fetchForecast(REQUEST);
    expect(await promise).toEqual({ ok: false, error: { kind: 'RESPONSE_TOO_LARGE' } });
    expect(cancelCalls()).toBe(1);

    await assertNoUnhandledRejection(async () => {
      cancel.resolve();
      await tick(20);
    });
  });

  it('keeps RESPONSE_TOO_LARGE when the overflow cancel() synchronously fires the caller abort (deterministic)', async () => {
    // No tick()/timer involved: the overflow's own cancel() cleanup synchronously calls
    // controller.abort() before readResponseTextWithLimit returns, so this exercises the exact
    // ordering from the spec — overflow detected, cancel() called, cancel() synchronously aborts
    // the caller signal, and the already-latched RESPONSE_TOO_LARGE must still win.
    const controller = new AbortController();
    const { response, cancelCalls } = overflowingBodyResponse(() => {
      controller.abort();
    });

    const result = await providerWith(fetchReturning(response), {
      timeoutMs: 10_000,
      maxResponseBytes: 16,
    }).fetchForecast(REQUEST, { signal: controller.signal });

    expect(result).toEqual({ ok: false, error: { kind: 'RESPONSE_TOO_LARGE' } });
    expect(cancelCalls()).toBe(1);
    expect(response.body?.locked).toBe(false);
    expect('forecast' in result).toBe(false);

    await assertNoUnhandledRejection(async () => {
      await tick(20);
    });
  });
});

describe('fetchForecast — body stream failures', () => {
  it('maps a body stream error to NETWORK_ERROR', async () => {
    const result = await providerWith(
      fetchBodyStreamErrors(new Error('body boom')),
    ).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'NETWORK_ERROR' } });
  });

  it('maps a mid-body stream error to NETWORK_ERROR', async () => {
    const result = await providerWith(
      fetchBodyStreamErrors(new Error('mid-body boom'), 2),
    ).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'NETWORK_ERROR' } });
  });

  it('never exposes a raw body stream error message', async () => {
    const secret = 'SECRET_BODY_STREAM_MARKER';
    const result = await providerWith(
      fetchBodyStreamErrors(new Error(secret)),
    ).fetchForecast(REQUEST);
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('does not reject its promise on a body stream error', async () => {
    await expect(
      providerWith(fetchBodyStreamErrors(new Error('boom'))).fetchForecast(REQUEST),
    ).resolves.toEqual({ ok: false, error: { kind: 'NETWORK_ERROR' } });
  });
});

describe('fetchForecast — runtime malformed request (validator totality)', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'not-a-request'],
    ['a number', 42],
    ['a boolean', true],
    ['an array', []],
  ])('returns INVALID_REQUEST without calling fetch for %s (never throws)', async (_label, malformed) => {
    const spy = vi.fn(fetchReturning(jsonOk(body())));
    let result: Awaited<ReturnType<KmaForecastProvider['fetchForecast']>>;
    await expect(
      (async () => {
        result = await providerWith(spy as unknown as typeof fetch).fetchForecast(
          malformed as unknown as KmaForecastRequest,
        );
      })(),
    ).resolves.toBeUndefined();
    expect(result!.ok).toBe(false);
    if (!result!.ok) {
      expect(result!.error.kind).toBe('INVALID_REQUEST');
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('does not expose the raw malformed input', async () => {
    const secret = 'SECRET_MALFORMED_REQUEST_INPUT';
    const result = await providerWith(fetchReturning(jsonOk(body()))).fetchForecast(
      secret as unknown as KmaForecastRequest,
    );
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('does not let mutating a first INVALID_REQUEST result corrupt a later call', async () => {
    const spy = vi.fn(fetchReturning(jsonOk(body())));
    const provider = providerWith(spy as unknown as typeof fetch);

    const first = await provider.fetchForecast(null as unknown as KmaForecastRequest);
    if (first.ok || first.error.kind !== 'INVALID_REQUEST') {
      throw new Error(`expected INVALID_REQUEST, got ${JSON.stringify(first)}`);
    }
    const firstArray = first.error.issues;
    const firstObjects = [...first.error.issues];
    // Tamper with the first result through runtime casts (readonly is compile-time only).
    (first.error.issues as KmaRequestIssue[]).pop();
    (firstObjects[0] as { field: string }).field = 'MUTATED';
    (firstObjects[0] as { reason: string }).reason = 'TAMPERED';

    const second = await provider.fetchForecast(undefined as unknown as KmaForecastRequest);
    if (second.ok || second.error.kind !== 'INVALID_REQUEST') {
      throw new Error(`expected INVALID_REQUEST, got ${JSON.stringify(second)}`);
    }

    // The second result carries the exact, uncorrupted five issues in fixed order.
    expect(second.error.issues.map((issue) => issue.field)).toEqual([
      'product',
      'baseDate',
      'baseTime',
      'nx',
      'ny',
    ]);
    for (const issue of second.error.issues) {
      expect(issue.reason).toBe('INVALID');
    }
    // No shared array or issue-object reference between the two calls.
    expect(second.error.issues).not.toBe(firstArray);
    for (const issue of second.error.issues) {
      expect(firstObjects).not.toContain(issue);
    }
    // Neither call touched fetch, and the tampered marker never leaked into the second result.
    expect(spy).not.toHaveBeenCalled();
    expect(JSON.stringify(second)).not.toContain('MUTATED');
    expect(JSON.stringify(second)).not.toContain('TAMPERED');
  });
});

describe('fetchForecast — HTTP status', () => {
  it.each([400, 401, 403, 404, 408, 429, 500, 503])(
    'maps HTTP %i to HTTP_ERROR with only the status',
    async (status) => {
      const result = await providerWith(
        fetchReturning(new Response('secret error page body', { status })),
      ).fetchForecast(REQUEST);
      expect(result).toEqual({ ok: false, error: { kind: 'HTTP_ERROR', status } });
    },
  );

  it('does not expose an HTTP error body', async () => {
    const result = await providerWith(
      fetchReturning(new Response('SECRET_ERROR_PAGE', { status: 500 })),
    ).fetchForecast(REQUEST);
    expect(JSON.stringify(result)).not.toContain('SECRET_ERROR_PAGE');
  });
});

describe('fetchForecast — response size', () => {
  it('rejects an over-large body with RESPONSE_TOO_LARGE', async () => {
    const huge = 'x'.repeat(10_000);
    const result = await providerWith(fetchReturning(jsonOk(huge)), {
      maxResponseBytes: 128,
    }).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'RESPONSE_TOO_LARGE' } });
  });
});

describe('fetchForecast — body format', () => {
  it('classifies an empty body as EMPTY_RESPONSE', async () => {
    const result = await providerWith(fetchReturning(new Response('', { status: 200 }))).fetchForecast(
      REQUEST,
    );
    expect(result).toEqual({ ok: false, error: { kind: 'EMPTY_RESPONSE' } });
  });

  it('classifies a whitespace-only body as EMPTY_RESPONSE', async () => {
    const result = await providerWith(fetchReturning(jsonOk('   \n\t '))).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'EMPTY_RESPONSE' } });
  });

  it('classifies malformed JSON as INVALID_JSON', async () => {
    const result = await providerWith(fetchReturning(jsonOk('{ not json'))).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'INVALID_JSON' } });
  });

  it('classifies arbitrary XML as NON_JSON_RESPONSE', async () => {
    const result = await providerWith(fetchReturning(jsonOk('<foo><bar>x</bar></foo>'))).fetchForecast(
      REQUEST,
    );
    expect(result).toEqual({ ok: false, error: { kind: 'NON_JSON_RESPONSE' } });
  });

  it('classifies HTML as NON_JSON_RESPONSE', async () => {
    const html = '<!DOCTYPE html><html><body>502</body></html>';
    const result = await providerWith(fetchReturning(jsonOk(html))).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'NON_JSON_RESPONSE' } });
  });

  it('maps a gateway XML body (with reason code) to GATEWAY_ERROR', async () => {
    const xml =
      '<OpenAPI_ServiceResponse><cmmMsgHeader><returnReasonCode>30</returnReasonCode>' +
      '<returnAuthMsg>SERVICE_KEY_IS_NOT_REGISTERED_ERROR</returnAuthMsg></cmmMsgHeader></OpenAPI_ServiceResponse>';
    const result = await providerWith(fetchReturning(jsonOk(xml))).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'GATEWAY_ERROR', reasonCode: '30' } });
  });

  it('maps a gateway XML body (without reason code) to GATEWAY_ERROR with reasonCode null', async () => {
    const xml = '<OpenAPI_ServiceResponse><cmmMsgHeader><errMsg>x</errMsg></cmmMsgHeader></OpenAPI_ServiceResponse>';
    const result = await providerWith(fetchReturning(jsonOk(xml))).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'GATEWAY_ERROR', reasonCode: null } });
  });

  it('never exposes a secret-shaped returnAuthMsg from a gateway body', async () => {
    const secret = 'SECRET_AUTH_MSG_zZ99==';
    const xml = `<OpenAPI_ServiceResponse><returnReasonCode>30</returnReasonCode><returnAuthMsg>${secret}</returnAuthMsg></OpenAPI_ServiceResponse>`;
    const result = await providerWith(fetchReturning(jsonOk(xml))).fetchForecast(REQUEST);
    expect(JSON.stringify(result)).not.toContain(secret);
  });
});

describe('fetchForecast — PR #4 parser connection', () => {
  it('returns a success for a normal KMA success body', async () => {
    const result = await providerWith(fetchReturning(jsonOk(body()))).fetchForecast(REQUEST);
    expect(result.ok).toBe(true);
  });

  it.each(['03', '30'])('maps upstream resultCode %s to KMA_UPSTREAM_ERROR', async (resultCode) => {
    const result = await providerWith(
      fetchReturning(jsonOk(body({ resultCode, resultMsg: 'anything' }))),
    ).fetchForecast(REQUEST);
    expect(result).toEqual({
      ok: false,
      error: { kind: 'KMA_UPSTREAM_ERROR', resultCode },
    });
  });

  it('never exposes a raw upstream resultMsg', async () => {
    const secret = 'SECRET_RESULT_MSG_marker';
    const result = await providerWith(
      fetchReturning(jsonOk(body({ resultCode: '03', resultMsg: secret }))),
    ).fetchForecast(REQUEST);
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('maps a malformed success body to KMA_INVALID_RESPONSE with sanitized issues', async () => {
    const malformed = JSON.stringify({
      response: {
        header: { resultCode: '00', resultMsg: 'NORMAL_SERVICE' },
        body: {
          dataType: 'JSON',
          pageNo: 1,
          numOfRows: 2000,
          totalCount: 1,
          items: { item: [{ baseDate: '20260716' }] }, // missing required fields
        },
      },
    });
    const result = await providerWith(fetchReturning(jsonOk(malformed))).fetchForecast(REQUEST);
    expect(result.ok).toBe(false);
    if (!result.ok && result.error.kind === 'KMA_INVALID_RESPONSE') {
      expect(result.error.issues.length).toBeGreaterThan(0);
      for (const issue of result.error.issues) {
        expect(Array.isArray(issue.path)).toBe(true);
        expect(typeof issue.message).toBe('string');
      }
    } else {
      throw new Error(`expected KMA_INVALID_RESPONSE, got ${JSON.stringify(result)}`);
    }
  });

  it('maps a malformed resultCode to KMA_INVALID_RESPONSE (not upstream error)', async () => {
    const result = await providerWith(
      fetchReturning(jsonOk(body({ resultCode: '0' }))),
    ).fetchForecast(REQUEST);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('KMA_INVALID_RESPONSE');
    }
  });
});

describe('fetchForecast — request/response correlation', () => {
  it('flags a pageNo mismatch', async () => {
    const result = await providerWith(
      fetchReturning(jsonOk(body({ pageNo: 2 }))),
    ).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'RESPONSE_MISMATCH', field: 'pageNo' } });
  });

  it('flags a numOfRows mismatch', async () => {
    const result = await providerWith(
      fetchReturning(jsonOk(body({ numOfRows: 500, totalCount: 1 }))),
    ).fetchForecast(REQUEST);
    expect(result).toEqual({
      ok: false,
      error: { kind: 'RESPONSE_MISMATCH', field: 'numOfRows' },
    });
  });

  it.each([
    ['baseDate', { baseDate: '20260717' }],
    ['baseTime', { baseTime: '0600' }],
    ['nx', { nx: 61 }],
    ['ny', { ny: 128 }],
  ])('flags a %s mismatch on an item', async (field, overrides) => {
    const result = await providerWith(
      fetchReturning(jsonOk(body({ items: [item(overrides)] }))),
    ).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'RESPONSE_MISMATCH', field } });
  });

  it('reports the highest-priority field when several mismatch', async () => {
    // baseDate is earlier in the fixed order than nx, so baseDate wins.
    const result = await providerWith(
      fetchReturning(jsonOk(body({ items: [item({ baseDate: '20260717', nx: 61 })] }))),
    ).fetchForecast(REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'RESPONSE_MISMATCH', field: 'baseDate' } });
  });

  it('is independent of item order', async () => {
    const good = item();
    const bad = item({ baseTime: '0600' });
    const forward = await providerWith(
      fetchReturning(jsonOk(body({ items: [good, bad], totalCount: 2 }))),
    ).fetchForecast(REQUEST);
    const reverse = await providerWith(
      fetchReturning(jsonOk(body({ items: [bad, good], totalCount: 2 }))),
    ).fetchForecast(REQUEST);
    expect(forward).toEqual(reverse);
    expect(forward).toEqual({ ok: false, error: { kind: 'RESPONSE_MISMATCH', field: 'baseTime' } });
  });

  it('flags an incomplete page when totalCount exceeds the received count', async () => {
    const items = [item({ category: 'TMP' }), item({ category: 'SKY', fcstValue: '1' })];
    const result = await providerWith(
      fetchReturning(jsonOk(body({ items, totalCount: 5 }))),
    ).fetchForecast(REQUEST);
    expect(result).toEqual({
      ok: false,
      error: { kind: 'INCOMPLETE_PAGE', totalCount: 5, receivedCount: 2 },
    });
  });

  it('asks for enough rows to hold the largest 단기예보 issuance and accepts it as one complete page', async () => {
    // Live check 2026-12-03: the 17:00 issuance held 1052 rows — 87 hourly slots × 12 categories
    // plus eight TMN/TMX rows. While the provider asked for 1000 rows that page arrived cut short
    // and was rejected as INCOMPLETE_PAGE, leaving no forecast every evening.
    const LARGEST_ISSUANCE_ROWS = 1052;
    const categories = [
      'TMP',
      'UUU',
      'VVV',
      'VEC',
      'WSD',
      'SKY',
      'PTY',
      'POP',
      'WAV',
      'PCP',
      'REH',
      'SNO',
    ];
    const pad = (value: number): string => String(value).padStart(2, '0');
    const firstSlot = Date.UTC(2026, 6, 16, 6);
    const items: RawItem[] = [];
    for (let hour = 0; hour < 87; hour += 1) {
      const at = new Date(firstSlot + hour * 3_600_000);
      const fcstDate = `${at.getUTCFullYear()}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}`;
      const fcstTime = `${pad(at.getUTCHours())}00`;
      for (const category of categories) {
        items.push(item({ category, fcstDate, fcstTime, fcstValue: '1' }));
      }
    }
    for (const fcstDate of ['20260716', '20260717', '20260718', '20260719']) {
      items.push(item({ category: 'TMN', fcstDate, fcstTime: '0600', fcstValue: '20' }));
      items.push(item({ category: 'TMX', fcstDate, fcstTime: '1500', fcstValue: '30' }));
    }
    expect(items).toHaveLength(LARGEST_ISSUANCE_ROWS);

    const fetchSpy = vi.fn(fetchReturning(jsonOk(body({ items }))));
    const result = await providerWith(fetchSpy).fetchForecast(REQUEST);

    expect(
      Number(requestedUrl(fetchSpy).searchParams.get('numOfRows')),
    ).toBeGreaterThanOrEqual(LARGEST_ISSUANCE_ROWS);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.forecast.totalCount).toBe(LARGEST_ISSUANCE_ROWS);
      expect(result.forecast.slots).toHaveLength(87);
    }
  });

  it('accepts an empty page with totalCount 0', async () => {
    const result = await providerWith(
      fetchReturning(jsonOk(body({ items: [], totalCount: 0 }))),
    ).fetchForecast(REQUEST);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.forecast.totalCount).toBe(0);
      expect(result.forecast.slots).toEqual([]);
    }
  });

  it('accepts a complete page', async () => {
    const items = [item({ category: 'TMP' }), item({ category: 'SKY', fcstValue: '1' })];
    const result = await providerWith(
      fetchReturning(jsonOk(body({ items, totalCount: 2 }))),
    ).fetchForecast(REQUEST);
    expect(result.ok).toBe(true);
  });
});

describe('fetchForecast — slot grouping connection', () => {
  it('groups items into slots and preserves the SHORT_FORECAST product', async () => {
    const result = await providerWith(fetchReturning(jsonOk(body()))).fetchForecast(REQUEST);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.forecast.product).toBe(KmaForecastProduct.SHORT_FORECAST);
      expect(result.forecast.slots.length).toBeGreaterThan(0);
      expect(result.forecast.slots[0].product).toBe(KmaForecastProduct.SHORT_FORECAST);
    }
  });

  it('preserves the ULTRA_SHORT_FORECAST product', async () => {
    const result = await providerWith(fetchReturning(jsonOk(body()))).fetchForecast({
      ...REQUEST,
      product: KmaForecastProduct.ULTRA_SHORT_FORECAST,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.forecast.product).toBe(KmaForecastProduct.ULTRA_SHORT_FORECAST);
      expect(result.forecast.slots[0].product).toBe(KmaForecastProduct.ULTRA_SHORT_FORECAST);
    }
  });

  it('preserves the ABSENT / NULL / VALUE field-presence distinction', async () => {
    const items = [
      item({ category: 'TMP', fcstValue: '25' }),
      item({ category: 'REH', fcstValue: null }),
    ];
    const result = await providerWith(
      fetchReturning(jsonOk(body({ items, totalCount: 2 }))),
    ).fetchForecast(REQUEST);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const slot = result.forecast.slots[0];
      expect(getKmaForecastField(slot, 'TMP')).toEqual({ state: 'VALUE', value: '25' });
      expect(getKmaForecastField(slot, 'REH')).toEqual({ state: 'NULL' });
      expect(getKmaForecastField(slot, 'PTY')).toEqual({ state: 'ABSENT' });
    }
  });

  it('preserves an unknown but structurally valid category', async () => {
    const result = await providerWith(
      fetchReturning(jsonOk(body({ items: [item({ category: 'ABCD' })] }))),
    ).fetchForecast(REQUEST);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(getKmaForecastField(result.forecast.slots[0], 'ABCD')).toEqual({
        state: 'VALUE',
        value: '25',
      });
    }
  });

  it('maps a duplicate category to DUPLICATE_CATEGORY', async () => {
    const items = [item({ category: 'TMP' }), item({ category: 'TMP' })];
    const result = await providerWith(
      fetchReturning(jsonOk(body({ items, totalCount: 2 }))),
    ).fetchForecast(REQUEST);
    expect(result.ok).toBe(false);
    if (!result.ok && result.error.kind === 'DUPLICATE_CATEGORY') {
      expect(result.error.category).toBe('TMP');
      expect(typeof result.error.slotKey).toBe('string');
    } else {
      throw new Error(`expected DUPLICATE_CATEGORY, got ${JSON.stringify(result)}`);
    }
  });

  it('sorts slots deterministically by forecast time', async () => {
    const items = [
      item({ fcstTime: '0700', category: 'TMP' }),
      item({ fcstTime: '0600', category: 'TMP' }),
    ];
    const result = await providerWith(
      fetchReturning(jsonOk(body({ items, totalCount: 2 }))),
    ).fetchForecast(REQUEST);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.forecast.slots.map((slot) => slot.forecastTime)).toEqual(['0600', '0700']);
    }
  });

  it('does not mutate the request object', async () => {
    const request = deepFreeze({ ...REQUEST });
    const result = await providerWith(fetchReturning(jsonOk(body()))).fetchForecast(request);
    expect(result.ok).toBe(true);
    expect(request).toEqual(REQUEST);
  });

  it('is deterministic for the same mocked response', async () => {
    const first = await providerWith(fetchReturning(jsonOk(body()))).fetchForecast(REQUEST);
    const second = await providerWith(fetchReturning(jsonOk(body()))).fetchForecast(REQUEST);
    expect(first).toEqual(second);
  });
});

describe('fetchForecast — success result shape', () => {
  it('returns request identity, totalCount, and slots without any raw upstream data', async () => {
    const result = await providerWith(fetchReturning(jsonOk(body()))).fetchForecast(REQUEST);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.forecast).toMatchObject({
        product: KmaForecastProduct.SHORT_FORECAST,
        baseDate: '20260716',
        baseTime: '0500',
        nx: 60,
        ny: 127,
        totalCount: 1,
      });
      const serialized = JSON.stringify(result.forecast);
      expect(serialized).not.toContain(FAKE_KEY);
      expect(serialized).not.toContain('apis.data.go.kr');
      expect(serialized).not.toContain('ServiceKey');
      expect(serialized).not.toContain('resultMsg');
      expect(serialized).not.toContain('NORMAL_SERVICE');
    }
  });
});

describe('fetchForecast — secret non-exposure across error variants', () => {
  const gatewaySecret = 'GATEWAY_SECRET_AUTH==';
  const gatewayXml = `<OpenAPI_ServiceResponse><returnReasonCode>30</returnReasonCode><returnAuthMsg>${gatewaySecret}</returnAuthMsg></OpenAPI_ServiceResponse>`;

  const scenarios: { name: string; fetchImpl: typeof fetch; forbidden: string[] }[] = [
    {
      name: 'HTTP_ERROR',
      fetchImpl: fetchReturning(new Response('SECRET_HTTP_BODY', { status: 500 })),
      forbidden: ['SECRET_HTTP_BODY'],
    },
    {
      name: 'NETWORK_ERROR',
      fetchImpl: fetchRejecting(new Error('SECRET_NETWORK_EXCEPTION')),
      forbidden: ['SECRET_NETWORK_EXCEPTION'],
    },
    {
      name: 'GATEWAY_ERROR',
      fetchImpl: fetchReturning(jsonOk(gatewayXml)),
      forbidden: [gatewaySecret],
    },
    {
      name: 'KMA_UPSTREAM_ERROR',
      fetchImpl: fetchReturning(jsonOk(body({ resultCode: '03', resultMsg: 'SECRET_UPSTREAM_MSG' }))),
      forbidden: ['SECRET_UPSTREAM_MSG'],
    },
    {
      name: 'INVALID_JSON',
      fetchImpl: fetchReturning(jsonOk('{ "SECRET_JSON_FRAGMENT": ')),
      forbidden: ['SECRET_JSON_FRAGMENT'],
    },
  ];

  it.each(scenarios)('$name never leaks secrets or the URL/key', async ({ fetchImpl, forbidden }) => {
    const result = await providerWith(fetchImpl).fetchForecast(REQUEST);
    const serialized = JSON.stringify(result);
    for (const secret of [...forbidden, FAKE_KEY, 'apis.data.go.kr', 'ServiceKey']) {
      expect(serialized).not.toContain(secret);
    }
  });
});

// ---------------------------------------------------------------------------
// fetchCurrentObservation (PR #63 — 초단기실황, getUltraSrtNcst)
// ---------------------------------------------------------------------------

const CURRENT_REQUEST: KmaCurrentObservationRequest = {
  baseDate: '20260716',
  baseTime: '0600',
  nx: 60,
  ny: 127,
};

interface RawCurrentItem {
  baseDate: string;
  baseTime: string;
  category: string;
  obsrValue: string | null;
  nx: number;
  ny: number;
}

/** A raw current-observation item that matches {@link CURRENT_REQUEST}'s identity unless overridden. */
function currentItem(overrides: Partial<RawCurrentItem> = {}): RawCurrentItem {
  return {
    baseDate: '20260716',
    baseTime: '0600',
    category: 'T1H',
    obsrValue: '23.5',
    nx: 60,
    ny: 127,
    ...overrides,
  };
}

interface CurrentBodyOptions {
  pageNo?: number;
  numOfRows?: number;
  totalCount?: number;
  items?: readonly RawCurrentItem[];
  resultCode?: string;
  resultMsg?: string;
}

/** Serialize a KMA current-observation success/error envelope to a JSON string. */
function currentBody(options: CurrentBodyOptions = {}): string {
  const items = options.items ?? [currentItem()];
  return JSON.stringify({
    response: {
      header: {
        resultCode: options.resultCode ?? '00',
        resultMsg: options.resultMsg ?? 'NORMAL_SERVICE',
      },
      body: {
        dataType: 'JSON',
        pageNo: options.pageNo ?? 1,
        numOfRows: options.numOfRows ?? 2000,
        totalCount: options.totalCount ?? items.length,
        items: { item: items },
      },
    },
  });
}

function currentProviderWith(
  fetchImpl: typeof fetch,
  options: { timeoutMs?: number; maxResponseBytes?: number } = {},
): KmaCurrentObservationProvider {
  const created = createKmaCurrentObservationProvider({
    serviceKey: FAKE_KEY,
    fetchImpl,
    ...options,
  });
  if (!created.ok) {
    throw new Error('unexpected config error in test setup');
  }
  return created.provider;
}

describe('fetchCurrentObservation — request validation', () => {
  it('returns INVALID_REQUEST without calling fetch for a bad request', async () => {
    const spy = vi.fn(fetchReturning(jsonOk(currentBody())));
    const result = await currentProviderWith(
      spy as unknown as typeof fetch,
    ).fetchCurrentObservation({ ...CURRENT_REQUEST, baseTime: '2400' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('INVALID_REQUEST');
    }
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('fetchCurrentObservation — fetch options', () => {
  it('issues a GET with Accept: application/json, redirect: error, and an AbortSignal', async () => {
    const calls: { input: unknown; init: RequestInit | undefined }[] = [];
    const fetchImpl = ((input: unknown, init?: RequestInit) => {
      calls.push({ input, init });
      return Promise.resolve(jsonOk(currentBody()));
    }) as unknown as typeof fetch;

    await currentProviderWith(fetchImpl).fetchCurrentObservation(CURRENT_REQUEST);

    expect(calls).toHaveLength(1);
    const { input, init } = calls[0]!;
    expect(input).toBeInstanceOf(URL);
    expect((input as URL).pathname.endsWith('/getUltraSrtNcst')).toBe(true);
    expect(init?.method).toBe('GET');
    expect(init?.headers).toEqual({ Accept: 'application/json' });
    expect(init?.redirect).toBe('error');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('does not log the URL or service key', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await currentProviderWith(fetchReturning(jsonOk(currentBody()))).fetchCurrentObservation(
      CURRENT_REQUEST,
    );

    for (const spy of [logSpy, errorSpy, warnSpy]) {
      expect(spy).not.toHaveBeenCalled();
    }
    logSpy.mockRestore();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });
});

describe('fetchCurrentObservation — timeout & caller abort (shared transport)', () => {
  it('maps a provider timeout to TIMEOUT', async () => {
    const result = await currentProviderWith(fetchHangingUntilAbort(), {
      timeoutMs: 10,
    }).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'TIMEOUT' } });
  });

  it('returns ABORTED without calling fetch when the caller signal is already aborted', async () => {
    const spy = vi.fn(fetchReturning(jsonOk(currentBody())));
    const controller = new AbortController();
    controller.abort();
    const result = await currentProviderWith(
      spy as unknown as typeof fetch,
    ).fetchCurrentObservation(CURRENT_REQUEST, { signal: controller.signal });
    expect(result).toEqual({ ok: false, error: { kind: 'ABORTED' } });
    expect(spy).not.toHaveBeenCalled();
  });

  it('maps a mid-flight caller abort to ABORTED', async () => {
    const controller = new AbortController();
    const promise = currentProviderWith(fetchHangingUntilAbort(), {
      timeoutMs: 10_000,
    }).fetchCurrentObservation(CURRENT_REQUEST, { signal: controller.signal });
    controller.abort();
    expect(await promise).toEqual({ ok: false, error: { kind: 'ABORTED' } });
  });

  it('maps a generic fetch rejection to NETWORK_ERROR', async () => {
    const result = await currentProviderWith(
      fetchRejecting(new Error('boom')),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'NETWORK_ERROR' } });
  });

  it('never exposes a fetch exception message', async () => {
    const secret = 'SECRET_CURRENT_FETCH_EXCEPTION_MARKER';
    const result = await currentProviderWith(
      fetchRejecting(new Error(secret)),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('enforces the timeout while the body stalls after the header arrives (→ TIMEOUT)', async () => {
    const { fetchImpl, bodyObservedAbort } = fetchHeaderThenBodyTiedToSignal();
    const result = await currentProviderWith(fetchImpl, {
      timeoutMs: 10,
    }).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'TIMEOUT' } });
    expect(bodyObservedAbort()).toBe(true);
  });

  it('applies a caller abort while the body is being read after the header arrives (→ ABORTED)', async () => {
    const { fetchImpl, bodyObservedAbort } = fetchHeaderThenBodyTiedToSignal();
    const controller = new AbortController();
    const promise = currentProviderWith(fetchImpl, {
      timeoutMs: 10_000,
    }).fetchCurrentObservation(CURRENT_REQUEST, { signal: controller.signal });
    await tick();
    controller.abort();
    expect(await promise).toEqual({ ok: false, error: { kind: 'ABORTED' } });
    expect(bodyObservedAbort()).toBe(true);
  });
});

describe('fetchCurrentObservation — transport terminates even when fetchImpl/body ignores the abort signal (shared transport)', () => {
  it('a pending fetch that ignores the signal still resolves TIMEOUT within the timeout', async () => {
    const result = await currentProviderWith(fetchIgnoringAbortForever(), {
      timeoutMs: 10,
    }).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'TIMEOUT' } });
  });

  it('a pending body read that ignores the signal still resolves TIMEOUT within the timeout', async () => {
    const result = await currentProviderWith(fetchWithHangingBody(), {
      timeoutMs: 10,
    }).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'TIMEOUT' } });
  });

  it('a fetch that resolves late (after TIMEOUT) never changes the result and its body is cancelled', async () => {
    const { fetchImpl, resolveWith } = controllableFetch();
    const result = await currentProviderWith(fetchImpl, {
      timeoutMs: 10,
    }).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'TIMEOUT' } });

    const late = controllableHangingBodyResponse();
    await assertNoUnhandledRejection(async () => {
      resolveWith(late.response);
      await tick(20);
    });
    expect(late.wasCancelled()).toBe(true);
  });

  it('cancels a hanging body reader on TIMEOUT without waiting for cancel() to settle (P2-1)', async () => {
    const cancel = deferred<void>();
    const { response, cancelCalls } = hangingReadResponse(200, () => cancel.promise);
    const result = await currentProviderWith(fetchReturning(response), {
      timeoutMs: 10,
    }).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'TIMEOUT' } });

    await assertNoUnhandledRejection(async () => {
      await tick(20);
    });
    expect(cancelCalls()).toBe(1);
    expect(response.body?.locked).toBe(false);

    cancel.resolve();
    await tick(20);
  });

  it('returns HTTP_ERROR without waiting for a non-2xx body cancel() that never settles (P2-2)', async () => {
    const cancel = deferred<void>();
    const { response, cancelCalls } = hangingReadResponse(500, () => cancel.promise);
    const result = await currentProviderWith(fetchReturning(response)).fetchCurrentObservation(
      CURRENT_REQUEST,
    );
    expect(result).toEqual({ ok: false, error: { kind: 'HTTP_ERROR', status: 500 } });
    expect(cancelCalls()).toBe(1);

    await assertNoUnhandledRejection(async () => {
      cancel.resolve();
      await tick(20);
    });
  });

  it('keeps RESPONSE_TOO_LARGE over a concurrent TIMEOUT even when cancel() hangs (P2-3)', async () => {
    const cancel = deferred<void>();
    const { response, cancelCalls } = overflowingBodyResponse(() => cancel.promise);
    const promise = currentProviderWith(fetchReturning(response), {
      timeoutMs: 15,
      maxResponseBytes: 16,
    }).fetchCurrentObservation(CURRENT_REQUEST);
    expect(await promise).toEqual({ ok: false, error: { kind: 'RESPONSE_TOO_LARGE' } });
    expect(cancelCalls()).toBe(1);

    await assertNoUnhandledRejection(async () => {
      cancel.resolve();
      await tick(20);
    });
  });

  it('keeps RESPONSE_TOO_LARGE when the overflow cancel() synchronously fires the caller abort (deterministic, mirrored)', async () => {
    const controller = new AbortController();
    const { response, cancelCalls } = overflowingBodyResponse(() => {
      controller.abort();
    });

    const result = await currentProviderWith(fetchReturning(response), {
      timeoutMs: 10_000,
      maxResponseBytes: 16,
    }).fetchCurrentObservation(CURRENT_REQUEST, { signal: controller.signal });

    expect(result).toEqual({ ok: false, error: { kind: 'RESPONSE_TOO_LARGE' } });
    expect(cancelCalls()).toBe(1);

    await assertNoUnhandledRejection(async () => {
      await tick(20);
    });
  });
});

describe('fetchCurrentObservation — body stream failures (shared transport)', () => {
  it('maps a body stream error to NETWORK_ERROR', async () => {
    const result = await currentProviderWith(
      fetchBodyStreamErrors(new Error('body boom')),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'NETWORK_ERROR' } });
  });

  it('never exposes a raw body stream error message', async () => {
    const secret = 'SECRET_CURRENT_BODY_STREAM_MARKER';
    const result = await currentProviderWith(
      fetchBodyStreamErrors(new Error(secret)),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(JSON.stringify(result)).not.toContain(secret);
  });
});

describe('fetchCurrentObservation — runtime malformed request (validator totality)', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'not-a-request'],
    ['a number', 42],
    ['an array', []],
  ])('returns INVALID_REQUEST without calling fetch for %s', async (_label, input) => {
    const spy = vi.fn(fetchReturning(jsonOk(currentBody())));
    const result = await currentProviderWith(
      spy as unknown as typeof fetch,
    ).fetchCurrentObservation(input as unknown as KmaCurrentObservationRequest);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('INVALID_REQUEST');
    }
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('fetchCurrentObservation — HTTP status', () => {
  it.each([400, 401, 403, 404, 500, 503])(
    'maps HTTP %i to HTTP_ERROR with only the status',
    async (status) => {
      const result = await currentProviderWith(
        fetchReturning(new Response('secret error page body', { status })),
      ).fetchCurrentObservation(CURRENT_REQUEST);
      expect(result).toEqual({ ok: false, error: { kind: 'HTTP_ERROR', status } });
    },
  );

  it('does not expose an HTTP error body', async () => {
    const result = await currentProviderWith(
      fetchReturning(new Response('SECRET_ERROR_PAGE', { status: 500 })),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(JSON.stringify(result)).not.toContain('SECRET_ERROR_PAGE');
  });
});

describe('fetchCurrentObservation — response size', () => {
  it('rejects an over-large body with RESPONSE_TOO_LARGE', async () => {
    const huge = 'x'.repeat(10_000);
    const result = await currentProviderWith(fetchReturning(jsonOk(huge)), {
      maxResponseBytes: 128,
    }).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'RESPONSE_TOO_LARGE' } });
  });
});

describe('fetchCurrentObservation — body format (shared classification)', () => {
  it('classifies an empty body as EMPTY_RESPONSE', async () => {
    const result = await currentProviderWith(
      fetchReturning(new Response('', { status: 200 })),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'EMPTY_RESPONSE' } });
  });

  it('classifies malformed JSON as INVALID_JSON', async () => {
    const result = await currentProviderWith(
      fetchReturning(jsonOk('{ not json')),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'INVALID_JSON' } });
  });

  it('classifies arbitrary XML as NON_JSON_RESPONSE', async () => {
    const result = await currentProviderWith(
      fetchReturning(jsonOk('<foo><bar>x</bar></foo>')),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'NON_JSON_RESPONSE' } });
  });

  it('maps a gateway XML body (with reason code) to GATEWAY_ERROR', async () => {
    const xml =
      '<OpenAPI_ServiceResponse><cmmMsgHeader><returnReasonCode>30</returnReasonCode>' +
      '<returnAuthMsg>SERVICE_KEY_IS_NOT_REGISTERED_ERROR</returnAuthMsg></cmmMsgHeader></OpenAPI_ServiceResponse>';
    const result = await currentProviderWith(
      fetchReturning(jsonOk(xml)),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'GATEWAY_ERROR', reasonCode: '30' } });
  });

  it('never exposes a secret-shaped returnAuthMsg from a gateway body', async () => {
    const secret = 'CURRENT_GATEWAY_SECRET_AUTH==';
    const xml = `<OpenAPI_ServiceResponse><returnReasonCode>30</returnReasonCode><returnAuthMsg>${secret}</returnAuthMsg></OpenAPI_ServiceResponse>`;
    const result = await currentProviderWith(
      fetchReturning(jsonOk(xml)),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(JSON.stringify(result)).not.toContain(secret);
  });
});

describe('fetchCurrentObservation — response parser connection', () => {
  it('returns a success for a normal KMA success body', async () => {
    const result = await currentProviderWith(
      fetchReturning(jsonOk(currentBody())),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result.ok).toBe(true);
  });

  it.each(['03', '30'])('maps upstream resultCode %s to KMA_UPSTREAM_ERROR', async (resultCode) => {
    const result = await currentProviderWith(
      fetchReturning(jsonOk(currentBody({ resultCode, resultMsg: 'anything' }))),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'KMA_UPSTREAM_ERROR', resultCode } });
  });

  it('never exposes a raw upstream resultMsg', async () => {
    const secret = 'SECRET_CURRENT_RESULT_MSG_marker';
    const result = await currentProviderWith(
      fetchReturning(jsonOk(currentBody({ resultCode: '03', resultMsg: secret }))),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('maps a malformed success body to KMA_INVALID_RESPONSE with sanitized issues', async () => {
    const malformed = JSON.stringify({
      response: {
        header: { resultCode: '00', resultMsg: 'NORMAL_SERVICE' },
        body: {
          dataType: 'JSON',
          pageNo: 1,
          numOfRows: 2000,
          totalCount: 1,
          items: { item: [{ baseDate: '20260716' }] }, // missing required fields
        },
      },
    });
    const result = await currentProviderWith(
      fetchReturning(jsonOk(malformed)),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result.ok).toBe(false);
    if (!result.ok && result.error.kind === 'KMA_INVALID_RESPONSE') {
      expect(result.error.issues.length).toBeGreaterThan(0);
      for (const issue of result.error.issues) {
        expect(Array.isArray(issue.path)).toBe(true);
        expect(typeof issue.message).toBe('string');
      }
    } else {
      throw new Error(`expected KMA_INVALID_RESPONSE, got ${JSON.stringify(result)}`);
    }
  });
});

describe('fetchCurrentObservation — request/response correlation', () => {
  it('flags a pageNo mismatch', async () => {
    const result = await currentProviderWith(
      fetchReturning(jsonOk(currentBody({ pageNo: 2 }))),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'RESPONSE_MISMATCH', field: 'pageNo' } });
  });

  it.each([
    ['baseDate', { baseDate: '20260717' }],
    ['baseTime', { baseTime: '0700' }],
    ['nx', { nx: 61 }],
    ['ny', { ny: 128 }],
  ])('flags a %s mismatch on an item', async (field, overrides) => {
    const result = await currentProviderWith(
      fetchReturning(jsonOk(currentBody({ items: [currentItem(overrides)] }))),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'RESPONSE_MISMATCH', field } });
  });

  it('never reveals the actual mismatched date/time/grid value', async () => {
    const result = await currentProviderWith(
      fetchReturning(jsonOk(currentBody({ items: [currentItem({ baseDate: '20260717' })] }))),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('20260717');
    expect(serialized).toEqual(
      JSON.stringify({ ok: false, error: { kind: 'RESPONSE_MISMATCH', field: 'baseDate' } }),
    );
  });

  it('flags an incomplete page when totalCount exceeds the received count', async () => {
    const items = [currentItem({ category: 'T1H' }), currentItem({ category: 'REH' })];
    const result = await currentProviderWith(
      fetchReturning(jsonOk(currentBody({ items, totalCount: 5 }))),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result).toEqual({
      ok: false,
      error: { kind: 'INCOMPLETE_PAGE', totalCount: 5, receivedCount: 2 },
    });
  });

  it('accepts an empty page with totalCount 0 (slot is null)', async () => {
    const result = await currentProviderWith(
      fetchReturning(jsonOk(currentBody({ items: [], totalCount: 0 }))),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.observation.totalCount).toBe(0);
      expect(result.observation.slot).toBeNull();
    }
  });
});

describe('fetchCurrentObservation — grouping connection', () => {
  it('groups items into a single slot at most (post-correlation identity is unique)', async () => {
    const items = [
      currentItem({ category: 'T1H', obsrValue: '23.5' }),
      currentItem({ category: 'REH', obsrValue: '55' }),
    ];
    const result = await currentProviderWith(
      fetchReturning(jsonOk(currentBody({ items, totalCount: 2 }))),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.observation.slot).not.toBeNull();
    }
  });

  it('preserves the ABSENT / NULL / VALUE field-presence distinction', async () => {
    const items = [
      currentItem({ category: 'T1H', obsrValue: '23.5' }),
      currentItem({ category: 'REH', obsrValue: null }),
    ];
    const result = await currentProviderWith(
      fetchReturning(jsonOk(currentBody({ items, totalCount: 2 }))),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const slot = result.observation.slot!;
      expect(getKmaCurrentObservationField(slot, 'T1H')).toEqual({
        state: 'VALUE',
        value: '23.5',
      });
      expect(getKmaCurrentObservationField(slot, 'REH')).toEqual({ state: 'NULL' });
      expect(getKmaCurrentObservationField(slot, 'VEC')).toEqual({ state: 'ABSENT' });
    }
  });

  it('maps a duplicate category to DUPLICATE_CATEGORY', async () => {
    const items = [currentItem({ category: 'T1H' }), currentItem({ category: 'T1H' })];
    const result = await currentProviderWith(
      fetchReturning(jsonOk(currentBody({ items, totalCount: 2 }))),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result.ok).toBe(false);
    if (!result.ok && result.error.kind === 'DUPLICATE_CATEGORY') {
      expect(result.error.category).toBe('T1H');
      expect(typeof result.error.slotKey).toBe('string');
    } else {
      throw new Error(`expected DUPLICATE_CATEGORY, got ${JSON.stringify(result)}`);
    }
  });

  it('does not mutate the request object', async () => {
    const request = deepFreeze({ ...CURRENT_REQUEST });
    const result = await currentProviderWith(
      fetchReturning(jsonOk(currentBody())),
    ).fetchCurrentObservation(request);
    expect(result.ok).toBe(true);
    expect(request).toEqual(CURRENT_REQUEST);
  });

  it('is deterministic for the same mocked response', async () => {
    const first = await currentProviderWith(
      fetchReturning(jsonOk(currentBody())),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    const second = await currentProviderWith(
      fetchReturning(jsonOk(currentBody())),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(first).toEqual(second);
  });
});

describe('fetchCurrentObservation — success result shape', () => {
  it('returns request identity, totalCount, and a slot without any raw upstream data', async () => {
    const result = await currentProviderWith(
      fetchReturning(jsonOk(currentBody())),
    ).fetchCurrentObservation(CURRENT_REQUEST);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.observation).toMatchObject({
        baseDate: '20260716',
        baseTime: '0600',
        nx: 60,
        ny: 127,
        totalCount: 1,
      });
      const serialized = JSON.stringify(result.observation);
      expect(serialized).not.toContain(FAKE_KEY);
      expect(serialized).not.toContain('apis.data.go.kr');
      expect(serialized).not.toContain('ServiceKey');
      expect(serialized).not.toContain('resultMsg');
      expect(serialized).not.toContain('NORMAL_SERVICE');
    }
  });
});

describe('fetchCurrentObservation — secret non-exposure across error variants', () => {
  const gatewaySecret = 'CURRENT_GATEWAY_SECRET_AUTH==';
  const gatewayXml = `<OpenAPI_ServiceResponse><returnReasonCode>30</returnReasonCode><returnAuthMsg>${gatewaySecret}</returnAuthMsg></OpenAPI_ServiceResponse>`;

  const scenarios: { name: string; fetchImpl: typeof fetch; forbidden: string[] }[] = [
    {
      name: 'HTTP_ERROR',
      fetchImpl: fetchReturning(new Response('SECRET_HTTP_BODY', { status: 500 })),
      forbidden: ['SECRET_HTTP_BODY'],
    },
    {
      name: 'NETWORK_ERROR',
      fetchImpl: fetchRejecting(new Error('SECRET_NETWORK_EXCEPTION')),
      forbidden: ['SECRET_NETWORK_EXCEPTION'],
    },
    {
      name: 'GATEWAY_ERROR',
      fetchImpl: fetchReturning(jsonOk(gatewayXml)),
      forbidden: [gatewaySecret],
    },
    {
      name: 'KMA_UPSTREAM_ERROR',
      fetchImpl: fetchReturning(
        jsonOk(currentBody({ resultCode: '03', resultMsg: 'SECRET_UPSTREAM_MSG' })),
      ),
      forbidden: ['SECRET_UPSTREAM_MSG'],
    },
  ];

  it.each(scenarios)('$name never leaks secrets or the URL/key', async ({ fetchImpl, forbidden }) => {
    const result = await currentProviderWith(fetchImpl).fetchCurrentObservation(CURRENT_REQUEST);
    const serialized = JSON.stringify(result);
    for (const secret of [...forbidden, FAKE_KEY, 'apis.data.go.kr', 'ServiceKey']) {
      expect(serialized).not.toContain(secret);
    }
  });
});

// ---------------------------------------------------------------------------
// fetchAlertEvents (PR #89 — getPwnCd). The shared transport (timeout/caller-abort/HTTP-status/
// response-size/gateway-XML detection) is exhaustively covered above by the forecast and
// current-observation suites against the same `performKmaGetRequest` helper this provider reuses
// unchanged — so only representative transport-passthrough coverage is repeated here. The
// alert-specific concerns (request validation, the confirmed NO_DATA outcome, pagination
// correlation, incomplete-page rejection, and secret non-exposure) are covered in full.
// ---------------------------------------------------------------------------

const ALERT_REQUEST: KmaAlertEventRequest = {
  fromTmFc: '20260825',
  toTmFc: '20260825',
};

interface RawAlertItem {
  stnId: string;
  tmFc: number;
  tmSeq: number;
  areaCode: string;
  areaName: string;
  warnVar: number;
  warnStress: number;
  command: string;
  startTime: number;
  endTime: number;
  allEndTime: number;
  cancel: string;
}

function alertItem(overrides: Partial<RawAlertItem> = {}): RawAlertItem {
  return {
    stnId: '108',
    tmFc: 202608251400,
    tmSeq: 1,
    areaCode: 'L1010100',
    areaName: '서울',
    warnVar: 3,
    warnStress: 2,
    command: '발표',
    startTime: 202608251400,
    endTime: 202608261400,
    allEndTime: 202608261400,
    cancel: '0',
    ...overrides,
  };
}

interface AlertBodyOptions {
  pageNo?: number;
  numOfRows?: number;
  totalCount?: number;
  items?: readonly RawAlertItem[];
  resultCode?: string;
  resultMsg?: string;
}

/** Serialize a KMA alert-event success/error envelope to a JSON string. */
function alertBody(options: AlertBodyOptions = {}): string {
  const items = options.items ?? [alertItem()];
  return JSON.stringify({
    response: {
      header: {
        resultCode: options.resultCode ?? '00',
        resultMsg: options.resultMsg ?? 'NORMAL_SERVICE',
      },
      body: {
        dataType: 'JSON',
        pageNo: options.pageNo ?? 1,
        numOfRows: options.numOfRows ?? 1000,
        totalCount: options.totalCount ?? items.length,
        items: { item: items },
      },
    },
  });
}

/** Serialize the confirmed `03` no-data envelope (no `body` key at all). */
function alertNoDataBody(resultMsg = 'NODATA_ERROR'): string {
  return JSON.stringify({ response: { header: { resultCode: '03', resultMsg } } });
}

function alertProviderWith(
  fetchImpl: typeof fetch,
  options: { timeoutMs?: number; maxResponseBytes?: number } = {},
): KmaAlertEventProvider {
  const created = createKmaAlertEventProvider({ serviceKey: FAKE_KEY, fetchImpl, ...options });
  if (!created.ok) {
    throw new Error('unexpected config error in test setup');
  }
  return created.provider;
}

describe('fetchAlertEvents — request validation', () => {
  it('returns INVALID_REQUEST without calling fetch for a bad request', async () => {
    const spy = vi.fn(fetchReturning(jsonOk(alertBody())));
    const result = await alertProviderWith(spy as unknown as typeof fetch).fetchAlertEvents({
      ...ALERT_REQUEST,
      fromTmFc: 'bad',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('INVALID_REQUEST');
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('returns INVALID_REQUEST without calling fetch for an over-limit areaCode', async () => {
    const spy = vi.fn(fetchReturning(jsonOk(alertBody())));
    const result = await alertProviderWith(spy as unknown as typeof fetch).fetchAlertEvents({
      ...ALERT_REQUEST,
      areaCode: '12345678901',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('INVALID_REQUEST');
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('returns INVALID_REQUEST without calling fetch for an over-limit stnId', async () => {
    const spy = vi.fn(fetchReturning(jsonOk(alertBody())));
    const result = await alertProviderWith(spy as unknown as typeof fetch).fetchAlertEvents({
      ...ALERT_REQUEST,
      stnId: '123456',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('INVALID_REQUEST');
    }
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('fetchAlertEvents — optional date request', () => {
  it('accepts a date-less request and performs exactly one fetch', async () => {
    const spy = vi.fn(fetchReturning(jsonOk(alertBody())));
    const result = await alertProviderWith(spy as unknown as typeof fetch).fetchAlertEvents({});
    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
  });

  it('reports omitted dates as null in the success identity, never synthesizing today', async () => {
    const result = await alertProviderWith(fetchReturning(jsonOk(alertBody()))).fetchAlertEvents(
      {},
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.alertEvents.fromTmFc).toBeNull();
      expect(result.alertEvents.toTmFc).toBeNull();
    }
  });
});

describe('fetchAlertEvents — transport passthrough (shared performKmaGetRequest)', () => {
  it('propagates HTTP_ERROR from the shared transport', async () => {
    const result = await alertProviderWith(
      fetchReturning(new Response('', { status: 500 })),
    ).fetchAlertEvents(ALERT_REQUEST);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toEqual({ kind: 'HTTP_ERROR', status: 500 });
    }
  });

  it('propagates NETWORK_ERROR from the shared transport', async () => {
    const result = await alertProviderWith(
      fetchRejecting(new Error('boom')),
    ).fetchAlertEvents(ALERT_REQUEST);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toEqual({ kind: 'NETWORK_ERROR' });
    }
  });

  it('issues exactly one fetch per fetchAlertEvents call', async () => {
    const spy = vi.fn(fetchReturning(jsonOk(alertBody())));
    await alertProviderWith(spy as unknown as typeof fetch).fetchAlertEvents(ALERT_REQUEST);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('reuses the same serviceKey/timeout/maxResponseBytes config validation as the forecast provider', () => {
    const created = createKmaAlertEventProvider({ serviceKey: '' });
    expect(created.ok).toBe(false);
    if (!created.ok) {
      expect(created.error).toEqual({ kind: 'CONFIG_ERROR', field: 'serviceKey', reason: 'MISSING' });
    }
  });
});

describe('fetchAlertEvents — body format', () => {
  it('returns EMPTY_RESPONSE for an empty body', async () => {
    const result = await alertProviderWith(fetchReturning(jsonOk('   '))).fetchAlertEvents(
      ALERT_REQUEST,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('EMPTY_RESPONSE');
    }
  });

  it('returns GATEWAY_ERROR for a data.go.kr gateway XML wrapper', async () => {
    const xml =
      '<OpenAPI_ServiceResponse><returnReasonCode>30</returnReasonCode><returnAuthMsg>SERVICE_KEY_IS_NOT_REGISTERED_ERROR</returnAuthMsg></OpenAPI_ServiceResponse>';
    const result = await alertProviderWith(fetchReturning(jsonOk(xml))).fetchAlertEvents(
      ALERT_REQUEST,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toEqual({ kind: 'GATEWAY_ERROR', reasonCode: '30' });
    }
  });

  it('returns NON_JSON_RESPONSE for arbitrary XML/HTML', async () => {
    const result = await alertProviderWith(
      fetchReturning(jsonOk('<html><body>not gateway xml</body></html>')),
    ).fetchAlertEvents(ALERT_REQUEST);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('NON_JSON_RESPONSE');
    }
  });

  it('returns INVALID_JSON for malformed JSON text', async () => {
    const result = await alertProviderWith(
      fetchReturning(jsonOk('{not-json')),
    ).fetchAlertEvents(ALERT_REQUEST);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('INVALID_JSON');
    }
  });
});

describe('fetchAlertEvents — response parser connection', () => {
  it('returns a successful result with events on a normal success page', async () => {
    const result = await alertProviderWith(
      fetchReturning(jsonOk(alertBody())),
    ).fetchAlertEvents(ALERT_REQUEST);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.alertEvents.events).toHaveLength(1);
      expect(result.alertEvents.events[0]).toMatchObject({ areaCode: 'L1010100', warnVar: 3 });
    }
  });

  it('accepts a release-like event with no startTime as success, not KMA_INVALID_RESPONSE', async () => {
    const item: Record<string, unknown> = { ...alertItem() };
    delete item.startTime;
    const result = await alertProviderWith(
      fetchReturning(jsonOk(alertBody({ items: [item as unknown as RawAlertItem] }))),
    ).fetchAlertEvents(ALERT_REQUEST);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.alertEvents.events).toHaveLength(1);
    }
  });

  it('accepts an issue-like event with no endTime as success, not KMA_INVALID_RESPONSE', async () => {
    const item: Record<string, unknown> = { ...alertItem() };
    delete item.endTime;
    const result = await alertProviderWith(
      fetchReturning(jsonOk(alertBody({ items: [item as unknown as RawAlertItem] }))),
    ).fetchAlertEvents(ALERT_REQUEST);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.alertEvents.events).toHaveLength(1);
    }
  });

  it('turns the confirmed 03 NO_DATA outcome into a successful empty result, not an error', async () => {
    const result = await alertProviderWith(
      fetchReturning(jsonOk(alertNoDataBody())),
    ).fetchAlertEvents(ALERT_REQUEST);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.alertEvents.totalCount).toBe(0);
      expect(result.alertEvents.events).toEqual([]);
    }
  });

  it('returns KMA_UPSTREAM_ERROR (preserving only resultCode) for any other non-success code', async () => {
    const result = await alertProviderWith(
      fetchReturning(jsonOk(alertBody({ resultCode: '30', resultMsg: 'SECRET_UPSTREAM_MSG' }))),
    ).fetchAlertEvents(ALERT_REQUEST);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toEqual({ kind: 'KMA_UPSTREAM_ERROR', resultCode: '30' });
    }
  });

  it('returns KMA_INVALID_RESPONSE for a malformed success body', async () => {
    const result = await alertProviderWith(
      fetchReturning(jsonOk(alertBody({ items: [{ ...alertItem(), tmFc: 'not-a-number' } as never] }))),
    ).fetchAlertEvents(ALERT_REQUEST);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('KMA_INVALID_RESPONSE');
    }
  });

  it('a 03 response that unexpectedly carries a body is reported as KMA_INVALID_RESPONSE, not silently accepted', async () => {
    const contradicting = JSON.stringify({
      response: {
        header: { resultCode: '03', resultMsg: 'NODATA_ERROR' },
        body: { dataType: 'JSON', pageNo: 1, numOfRows: 1000, totalCount: 0, items: { item: [] } },
      },
    });
    const result = await alertProviderWith(fetchReturning(jsonOk(contradicting))).fetchAlertEvents(
      ALERT_REQUEST,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('KMA_INVALID_RESPONSE');
    }
  });
});

describe('fetchAlertEvents — pagination correlation', () => {
  it('returns RESPONSE_MISMATCH(pageNo) when the response echoes a different pageNo', async () => {
    const result = await alertProviderWith(
      fetchReturning(jsonOk(alertBody({ pageNo: 2 }))),
    ).fetchAlertEvents(ALERT_REQUEST);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toEqual({ kind: 'RESPONSE_MISMATCH', field: 'pageNo' });
    }
  });

  it('returns RESPONSE_MISMATCH(numOfRows) when the response echoes a different numOfRows', async () => {
    const result = await alertProviderWith(
      fetchReturning(jsonOk(alertBody({ numOfRows: 500 }))),
    ).fetchAlertEvents(ALERT_REQUEST);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toEqual({ kind: 'RESPONSE_MISMATCH', field: 'numOfRows' });
    }
  });

  it('returns INCOMPLETE_PAGE when totalCount exceeds the received item count', async () => {
    const result = await alertProviderWith(
      fetchReturning(jsonOk(alertBody({ totalCount: 5 }))),
    ).fetchAlertEvents(ALERT_REQUEST);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toEqual({ kind: 'INCOMPLETE_PAGE', totalCount: 5, receivedCount: 1 });
    }
  });
});

describe('fetchAlertEvents — success result shape', () => {
  it('echoes the request identity (with null for omitted optional filters) without any raw upstream data', async () => {
    const result = await alertProviderWith(
      fetchReturning(jsonOk(alertBody())),
    ).fetchAlertEvents(ALERT_REQUEST);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.alertEvents).toMatchObject({
        fromTmFc: '20260825',
        toTmFc: '20260825',
        areaCode: null,
        warningType: null,
        stnId: null,
        totalCount: 1,
      });
      const serialized = JSON.stringify(result.alertEvents);
      expect(serialized).not.toContain(FAKE_KEY);
      expect(serialized).not.toContain('apis.data.go.kr');
      expect(serialized).not.toContain('serviceKey');
      expect(serialized).not.toContain('resultMsg');
      expect(serialized).not.toContain('NORMAL_SERVICE');
    }
  });

  it('echoes present optional filters back on the success result', async () => {
    const request: KmaAlertEventRequest = { ...ALERT_REQUEST, areaCode: 'L1010100', warningType: 3, stnId: '108' };
    const result = await alertProviderWith(fetchReturning(jsonOk(alertBody()))).fetchAlertEvents(
      request,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.alertEvents.areaCode).toBe('L1010100');
      expect(result.alertEvents.warningType).toBe(3);
      expect(result.alertEvents.stnId).toBe('108');
    }
  });

  it('does not group or dedupe events — every validated item becomes one record, in response order', async () => {
    const items = [alertItem({ tmSeq: 1 }), alertItem({ tmSeq: 2 }), alertItem({ tmSeq: 1 })];
    const result = await alertProviderWith(
      fetchReturning(jsonOk(alertBody({ items }))),
    ).fetchAlertEvents(ALERT_REQUEST);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.alertEvents.events.map((event) => event.tmSeq)).toEqual([1, 2, 1]);
    }
  });
});

describe('fetchAlertEvents — secret non-exposure across error variants', () => {
  const gatewaySecret = 'ALERT_GATEWAY_SECRET_AUTH==';
  const gatewayXml = `<OpenAPI_ServiceResponse><returnReasonCode>30</returnReasonCode><returnAuthMsg>${gatewaySecret}</returnAuthMsg></OpenAPI_ServiceResponse>`;

  const scenarios: { name: string; fetchImpl: typeof fetch; forbidden: string[] }[] = [
    {
      name: 'HTTP_ERROR',
      fetchImpl: fetchReturning(new Response('SECRET_HTTP_BODY', { status: 500 })),
      forbidden: ['SECRET_HTTP_BODY'],
    },
    {
      name: 'NETWORK_ERROR',
      fetchImpl: fetchRejecting(new Error('SECRET_NETWORK_EXCEPTION')),
      forbidden: ['SECRET_NETWORK_EXCEPTION'],
    },
    {
      name: 'GATEWAY_ERROR',
      fetchImpl: fetchReturning(jsonOk(gatewayXml)),
      forbidden: [gatewaySecret],
    },
    {
      name: 'KMA_UPSTREAM_ERROR',
      fetchImpl: fetchReturning(
        jsonOk(alertBody({ resultCode: '99', resultMsg: 'SECRET_UPSTREAM_MSG' })),
      ),
      forbidden: ['SECRET_UPSTREAM_MSG'],
    },
  ];

  it.each(scenarios)('$name never leaks secrets or the URL/key', async ({ fetchImpl, forbidden }) => {
    const result = await alertProviderWith(fetchImpl).fetchAlertEvents(ALERT_REQUEST);
    const serialized = JSON.stringify(result);
    for (const secret of [...forbidden, FAKE_KEY, 'apis.data.go.kr', 'serviceKey']) {
      expect(serialized).not.toContain(secret);
    }
  });
});

// ---------------------------------------------------------------------------
// fetchMidtermForecast (PR #98 — getMidTa / getMidLandFcst). The shared transport
// (timeout/caller-abort/HTTP-status/response-size/gateway-XML detection) is exhaustively covered
// above by the forecast and current-observation suites against the same `performKmaGetRequest`
// helper this provider reuses unchanged — representative passthrough coverage is repeated here so a
// regression that bypassed the shared transport for mid-term would fail. The mid-term-specific
// concerns (request validation, per-operation path selection, per-operation response validation,
// regId/pagination correlation, incomplete-page rejection, and secret non-exposure) are covered in
// full.
// ---------------------------------------------------------------------------

const MIDTERM_TEMPERATURE_REG_ID = '11B10101';
const MIDTERM_LAND_REG_ID = '11B00000';
const MIDTERM_TM_FC = '202608310600';

const MIDTERM_TEMPERATURE_REQUEST: KmaMidtermForecastRequest = {
  operation: 'TEMPERATURE',
  regId: MIDTERM_TEMPERATURE_REG_ID,
  tmFc: MIDTERM_TM_FC,
};

const MIDTERM_LAND_REQUEST: KmaMidtermForecastRequest = {
  operation: 'LAND',
  regId: MIDTERM_LAND_REG_ID,
  tmFc: MIDTERM_TM_FC,
};

function midtermTemperatureItem(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    regId: MIDTERM_TEMPERATURE_REG_ID,
    taMin4: 21,
    taMax4: 29,
    taMin5: 22,
    taMax5: 30,
    taMin6: 20,
    taMax6: 28,
    taMin7: 19,
    taMax7: 27,
    taMin8: 18,
    taMax8: 26,
    taMin9: 17,
    taMax9: 25,
    taMin10: 16,
    taMax10: 24,
    ...overrides,
  };
}

function midtermLandItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    regId: MIDTERM_LAND_REG_ID,
    rnSt4Am: 30,
    rnSt4Pm: 60,
    rnSt5Am: 20,
    rnSt5Pm: 20,
    rnSt6Am: 10,
    rnSt6Pm: 30,
    rnSt7Am: 40,
    rnSt7Pm: 50,
    rnSt8: 30,
    rnSt9: 20,
    rnSt10: 10,
    wf4Am: '구름많음',
    wf4Pm: '흐리고 비',
    wf5Am: '맑음',
    wf5Pm: '구름많음',
    wf6Am: '흐림',
    wf6Pm: '흐리고 비',
    wf7Am: '맑음',
    wf7Pm: '맑음',
    wf8: '구름많음',
    wf9: '맑음',
    wf10: '흐림',
    ...overrides,
  };
}

interface MidtermBodyOptions {
  pageNo?: number;
  numOfRows?: number;
  totalCount?: number;
  items?: readonly Record<string, unknown>[];
  resultCode?: string;
  resultMsg?: string;
}

/** Serialize a KMA mid-term success/error envelope to a JSON string. */
function midtermBody(
  item: Record<string, unknown>,
  options: MidtermBodyOptions = {},
): string {
  const items = options.items ?? [item];
  return JSON.stringify({
    response: {
      header: {
        resultCode: options.resultCode ?? '00',
        resultMsg: options.resultMsg ?? 'NORMAL_SERVICE',
      },
      body: {
        dataType: 'JSON',
        pageNo: options.pageNo ?? 1,
        numOfRows: options.numOfRows ?? 10,
        totalCount: options.totalCount ?? items.length,
        items: { item: items },
      },
    },
  });
}

function midtermTemperatureBody(options: MidtermBodyOptions = {}): string {
  return midtermBody(midtermTemperatureItem(), options);
}

function midtermLandBody(options: MidtermBodyOptions = {}): string {
  return midtermBody(midtermLandItem(), options);
}

function midtermProviderWith(
  fetchImpl: typeof fetch,
  options: { timeoutMs?: number; maxResponseBytes?: number } = {},
): KmaMidtermForecastProvider {
  const created = createKmaMidtermForecastProvider({ serviceKey: FAKE_KEY, fetchImpl, ...options });
  if (!created.ok) {
    throw new Error('unexpected config error in test setup');
  }
  return created.provider;
}

/** The URL the provider actually requested, captured from a spy. */
function requestedUrl(spy: ReturnType<typeof vi.fn>): URL {
  const [input] = spy.mock.calls[0] as [URL];
  return input;
}

describe('fetchMidtermForecast — request validation', () => {
  it.each([
    ['an unsupported operation', { operation: 'SEA', regId: MIDTERM_LAND_REG_ID, tmFc: MIDTERM_TM_FC }],
    ['a malformed regId', { ...MIDTERM_TEMPERATURE_REQUEST, regId: '11b10101' }],
    ['a malformed tmFc', { ...MIDTERM_TEMPERATURE_REQUEST, tmFc: '20260831' }],
    ['a non-object request', null],
  ])('returns INVALID_REQUEST without calling fetch for %s', async (_label, request) => {
    const spy = vi.fn(fetchReturning(jsonOk(midtermTemperatureBody())));
    const result = await midtermProviderWith(spy as unknown as typeof fetch).fetchMidtermForecast(
      request as unknown as KmaMidtermForecastRequest,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('unreachable');
    }
    expect(result.error.kind).toBe('INVALID_REQUEST');
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('fetchMidtermForecast — fixed operation path selection', () => {
  it('requests getMidTa for a TEMPERATURE request', async () => {
    const spy = vi.fn(fetchReturning(jsonOk(midtermTemperatureBody())));
    await midtermProviderWith(spy as unknown as typeof fetch).fetchMidtermForecast(
      MIDTERM_TEMPERATURE_REQUEST,
    );
    expect(requestedUrl(spy).pathname).toBe('/1360000/MidFcstInfoService/getMidTa');
  });

  it('requests getMidLandFcst for a LAND request', async () => {
    const spy = vi.fn(fetchReturning(jsonOk(midtermLandBody())));
    await midtermProviderWith(spy as unknown as typeof fetch).fetchMidtermForecast(
      MIDTERM_LAND_REQUEST,
    );
    expect(requestedUrl(spy).pathname).toBe('/1360000/MidFcstInfoService/getMidLandFcst');
  });

  it('sends the HTTPS MidFcstInfoService URL with the fixed pagination, JSON format, and once-encoded key', async () => {
    const spy = vi.fn(fetchReturning(jsonOk(midtermTemperatureBody())));
    await midtermProviderWith(spy as unknown as typeof fetch).fetchMidtermForecast(
      MIDTERM_TEMPERATURE_REQUEST,
    );
    const url = requestedUrl(spy);
    expect(url.protocol).toBe('https:');
    expect(url.host).toBe('apis.data.go.kr');
    expect(url.searchParams.get('ServiceKey')).toBe(FAKE_KEY);
    expect(url.searchParams.get('pageNo')).toBe('1');
    expect(url.searchParams.get('numOfRows')).toBe('10');
    expect(url.searchParams.get('dataType')).toBe('JSON');
    expect(url.searchParams.get('regId')).toBe(MIDTERM_TEMPERATURE_REG_ID);
    expect(url.searchParams.get('tmFc')).toBe(MIDTERM_TM_FC);
    expect(url.toString()).toContain('ServiceKey=test-key%2Bwith%2Fslash%3D%3D');
  });
});

describe('fetchMidtermForecast — transport passthrough (shared performKmaGetRequest)', () => {
  it('sends GET with Accept: application/json and redirect: error', async () => {
    const spy = vi.fn(fetchReturning(jsonOk(midtermTemperatureBody())));
    await midtermProviderWith(spy as unknown as typeof fetch).fetchMidtermForecast(
      MIDTERM_TEMPERATURE_REQUEST,
    );
    const [, init] = spy.mock.calls[0] as [URL, RequestInit];
    expect(init.method).toBe('GET');
    expect(init.redirect).toBe('error');
    expect(init.headers).toEqual({ Accept: 'application/json' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('issues exactly one fetch per fetchMidtermForecast call', async () => {
    const spy = vi.fn(fetchReturning(jsonOk(midtermLandBody())));
    await midtermProviderWith(spy as unknown as typeof fetch).fetchMidtermForecast(
      MIDTERM_LAND_REQUEST,
    );
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('maps a provider timeout to TIMEOUT', async () => {
    const result = await midtermProviderWith(fetchHangingUntilAbort(), {
      timeoutMs: 10,
    }).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'TIMEOUT' } });
  });

  it('terminates with TIMEOUT even when fetchImpl ignores the abort signal entirely', async () => {
    const result = await midtermProviderWith(fetchIgnoringAbortForever(), {
      timeoutMs: 10,
    }).fetchMidtermForecast(MIDTERM_LAND_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'TIMEOUT' } });
  });

  it('returns ABORTED without calling fetch when the caller signal is already aborted', async () => {
    const spy = vi.fn(fetchReturning(jsonOk(midtermTemperatureBody())));
    const controller = new AbortController();
    controller.abort();
    const result = await midtermProviderWith(spy as unknown as typeof fetch).fetchMidtermForecast(
      MIDTERM_TEMPERATURE_REQUEST,
      { signal: controller.signal },
    );
    expect(result).toEqual({ ok: false, error: { kind: 'ABORTED' } });
    expect(spy).not.toHaveBeenCalled();
  });

  it('maps a mid-flight caller abort to ABORTED', async () => {
    const controller = new AbortController();
    const promise = midtermProviderWith(fetchHangingUntilAbort(), {
      timeoutMs: 10_000,
    }).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST, { signal: controller.signal });
    controller.abort();
    expect(await promise).toEqual({ ok: false, error: { kind: 'ABORTED' } });
  });

  it('applies a caller abort while the body is being read after the header arrives', async () => {
    const { fetchImpl, bodyObservedAbort } = fetchHeaderThenBodyTiedToSignal();
    const controller = new AbortController();
    const promise = midtermProviderWith(fetchImpl, {
      timeoutMs: 10_000,
    }).fetchMidtermForecast(MIDTERM_LAND_REQUEST, { signal: controller.signal });
    await tick();
    controller.abort();
    expect(await promise).toEqual({ ok: false, error: { kind: 'ABORTED' } });
    expect(bodyObservedAbort()).toBe(true);
  });

  it('maps a generic fetch rejection to NETWORK_ERROR', async () => {
    const result = await midtermProviderWith(
      fetchRejecting(new Error('boom')),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'NETWORK_ERROR' } });
  });

  it('maps a non-2xx status to HTTP_ERROR carrying only the status', async () => {
    const result = await midtermProviderWith(
      fetchReturning(new Response('SECRET_HTTP_BODY', { status: 503 })),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'HTTP_ERROR', status: 503 } });
  });

  it('rejects an over-large body with RESPONSE_TOO_LARGE', async () => {
    const huge = 'x'.repeat(10_000);
    const result = await midtermProviderWith(fetchReturning(jsonOk(huge)), {
      maxResponseBytes: 128,
    }).fetchMidtermForecast(MIDTERM_LAND_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'RESPONSE_TOO_LARGE' } });
  });
});

describe('fetchMidtermForecast — body format', () => {
  it('classifies an empty body as EMPTY_RESPONSE', async () => {
    const result = await midtermProviderWith(
      fetchReturning(new Response('   ', { status: 200 })),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'EMPTY_RESPONSE' } });
  });

  it('classifies gateway XML as GATEWAY_ERROR with only the reason code', async () => {
    const xml =
      '<OpenAPI_ServiceResponse><returnReasonCode>30</returnReasonCode><returnAuthMsg>SERVICE_KEY_IS_NOT_REGISTERED_ERROR</returnAuthMsg></OpenAPI_ServiceResponse>';
    const result = await midtermProviderWith(fetchReturning(jsonOk(xml))).fetchMidtermForecast(
      MIDTERM_TEMPERATURE_REQUEST,
    );
    expect(result).toEqual({
      ok: false,
      error: { kind: 'GATEWAY_ERROR', reasonCode: '30' },
    });
  });

  it('classifies other XML/HTML as NON_JSON_RESPONSE', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk('<html><body>nope</body></html>')),
    ).fetchMidtermForecast(MIDTERM_LAND_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'NON_JSON_RESPONSE' } });
  });

  it('classifies malformed JSON as INVALID_JSON', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk('{ not json')),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    expect(result).toEqual({ ok: false, error: { kind: 'INVALID_JSON' } });
  });
});

describe('fetchMidtermForecast — response parser connection', () => {
  it('returns a TEMPERATURE success retaining D+4 through D+10', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermTemperatureBody())),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    if (!result.ok || result.midterm.operation !== 'TEMPERATURE') {
      throw new Error(`expected a TEMPERATURE success, got ${JSON.stringify(result)}`);
    }
    expect(result.midterm.regId).toBe(MIDTERM_TEMPERATURE_REG_ID);
    expect(result.midterm.tmFc).toBe(MIDTERM_TM_FC);
    expect(result.midterm.totalCount).toBe(1);
    expect(result.midterm.temperatures).toHaveLength(1);
    const record = result.midterm.temperatures[0];
    for (const day of [4, 5, 6, 7, 8, 9, 10]) {
      expect(record).toHaveProperty(`taMin${day}`);
      expect(record).toHaveProperty(`taMax${day}`);
    }
    expect(record.taMin4).toBe(21);
    expect(record.taMax10).toBe(24);
  });

  it('returns a LAND success retaining AM/PM D+4~D+7 and all-day D+8~D+10', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermLandBody())),
    ).fetchMidtermForecast(MIDTERM_LAND_REQUEST);
    if (!result.ok || result.midterm.operation !== 'LAND') {
      throw new Error(`expected a LAND success, got ${JSON.stringify(result)}`);
    }
    expect(result.midterm.landForecasts).toHaveLength(1);
    const record = result.midterm.landForecasts[0];
    for (const day of [4, 5, 6, 7]) {
      expect(record).toHaveProperty(`wf${day}Am`);
      expect(record).toHaveProperty(`wf${day}Pm`);
      expect(record).toHaveProperty(`rnSt${day}Am`);
      expect(record).toHaveProperty(`rnSt${day}Pm`);
    }
    for (const day of [8, 9, 10]) {
      expect(record).toHaveProperty(`wf${day}`);
      expect(record).toHaveProperty(`rnSt${day}`);
    }
    expect(record.wf4Pm).toBe('흐리고 비');
    expect(record.wf8).toBe('구름많음');
  });

  it('rejects a getMidLandFcst payload returned for a TEMPERATURE request', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermLandBody())),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    if (result.ok) {
      throw new Error('expected a failure');
    }
    expect(result.error.kind).toBe('KMA_INVALID_RESPONSE');
  });

  it('rejects a getMidTa payload returned for a LAND request', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermBody(midtermTemperatureItem({ regId: MIDTERM_LAND_REG_ID })))),
    ).fetchMidtermForecast(MIDTERM_LAND_REQUEST);
    if (result.ok) {
      throw new Error('expected a failure');
    }
    expect(result.error.kind).toBe('KMA_INVALID_RESPONSE');
  });

  it('maps a non-success resultCode to KMA_UPSTREAM_ERROR keeping only the code', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermTemperatureBody({ resultCode: '30' }))),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    expect(result).toEqual({
      ok: false,
      error: { kind: 'KMA_UPSTREAM_ERROR', resultCode: '30' },
    });
  });

  it('maps resultCode 03 to KMA_UPSTREAM_ERROR, never to a fabricated empty success', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermLandBody({ resultCode: '03' }))),
    ).fetchMidtermForecast(MIDTERM_LAND_REQUEST);
    expect(result).toEqual({
      ok: false,
      error: { kind: 'KMA_UPSTREAM_ERROR', resultCode: '03' },
    });
  });

  it('maps a malformed item to KMA_INVALID_RESPONSE with value-free issues', async () => {
    const malformed = midtermBody(midtermTemperatureItem({ taMin4: 'SECRET_VALUE' }));
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(malformed)),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    if (result.ok || result.error.kind !== 'KMA_INVALID_RESPONSE') {
      throw new Error(`expected KMA_INVALID_RESPONSE, got ${JSON.stringify(result)}`);
    }
    expect(result.error.issues.length).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toContain('SECRET_VALUE');
  });
});

describe('fetchMidtermForecast — 06:00 vs 18:00 D+4 completeness (PR #98 correction)', () => {
  const MIDTERM_TM_FC_1800 = '202608311800';

  const MIDTERM_TEMPERATURE_REQUEST_1800: KmaMidtermForecastRequest = {
    operation: 'TEMPERATURE',
    regId: MIDTERM_TEMPERATURE_REG_ID,
    tmFc: MIDTERM_TM_FC_1800,
  };

  const MIDTERM_LAND_REQUEST_1800: KmaMidtermForecastRequest = {
    operation: 'LAND',
    regId: MIDTERM_LAND_REG_ID,
    tmFc: MIDTERM_TM_FC_1800,
  };

  function temperatureItemWithoutD4(): Record<string, unknown> {
    const item = midtermTemperatureItem();
    delete item.taMin4;
    delete item.taMax4;
    return item;
  }

  function landItemWithoutD4(): Record<string, unknown> {
    const item = midtermLandItem();
    delete item.rnSt4Am;
    delete item.rnSt4Pm;
    delete item.wf4Am;
    delete item.wf4Pm;
    return item;
  }

  // ---------------------------------------------------------------------------
  // TEMPERATURE
  // ---------------------------------------------------------------------------

  it('A. 06:00 + D+4 present -> success', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermTemperatureBody())),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    expect(result.ok).toBe(true);
  });

  it('B. 18:00 + D+4 omitted -> success', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermBody(temperatureItemWithoutD4()))),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST_1800);
    if (!result.ok || result.midterm.operation !== 'TEMPERATURE') {
      throw new Error(`expected a TEMPERATURE success, got ${JSON.stringify(result)}`);
    }
    const record = result.midterm.temperatures[0] as Record<string, unknown>;
    expect('taMin4' in record).toBe(false);
    expect('taMax4' in record).toBe(false);
  });

  it('C. 18:00 + complete D+4 present -> success', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermTemperatureBody())),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST_1800);
    expect(result.ok).toBe(true);
  });

  it('D. 06:00 + D+4 omitted -> safe failure, no leaked values', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermBody(temperatureItemWithoutD4()))),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    if (result.ok) {
      throw new Error('expected a failure');
    }
    expect(result.error.kind).toBe('KMA_INVALID_RESPONSE');
    if (result.error.kind === 'KMA_INVALID_RESPONSE') {
      expect(result.error.issues.length).toBeGreaterThan(0);
    }
    const serialized = JSON.stringify(result);
    for (const secret of [FAKE_KEY, 'apis.data.go.kr', 'ServiceKey']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('E. a partial D+4 pair (taMin4 only) under a 06:00 request is rejected', async () => {
    const item = midtermTemperatureItem();
    delete item.taMax4;
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermBody(item))),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    if (result.ok) {
      throw new Error('expected a failure');
    }
    expect(result.error.kind).toBe('KMA_INVALID_RESPONSE');
  });

  it('E. a partial D+4 pair (taMax4 only) under an 18:00 request is still rejected', async () => {
    const item = midtermTemperatureItem();
    delete item.taMin4;
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermBody(item))),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST_1800);
    if (result.ok) {
      throw new Error('expected a failure');
    }
    expect(result.error.kind).toBe('KMA_INVALID_RESPONSE');
  });

  it('F. a missing D+5 field is still invalid even when D+4 is legitimately absent', async () => {
    const item = temperatureItemWithoutD4();
    delete item.taMin5;
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermBody(item))),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST_1800);
    if (result.ok) {
      throw new Error('expected a failure');
    }
    expect(result.error.kind).toBe('KMA_INVALID_RESPONSE');
  });

  // ---------------------------------------------------------------------------
  // LAND
  // ---------------------------------------------------------------------------

  it('G. 06:00 + complete D+4 group -> success', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermLandBody())),
    ).fetchMidtermForecast(MIDTERM_LAND_REQUEST);
    expect(result.ok).toBe(true);
  });

  it('H. 18:00 + all D+4 fields omitted -> success', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermBody(landItemWithoutD4()))),
    ).fetchMidtermForecast(MIDTERM_LAND_REQUEST_1800);
    if (!result.ok || result.midterm.operation !== 'LAND') {
      throw new Error(`expected a LAND success, got ${JSON.stringify(result)}`);
    }
    const record = result.midterm.landForecasts[0] as Record<string, unknown>;
    expect('rnSt4Am' in record).toBe(false);
    expect('rnSt4Pm' in record).toBe(false);
    expect('wf4Am' in record).toBe(false);
    expect('wf4Pm' in record).toBe(false);
  });

  it('I. 18:00 + complete D+4 group present -> success', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermLandBody())),
    ).fetchMidtermForecast(MIDTERM_LAND_REQUEST_1800);
    expect(result.ok).toBe(true);
  });

  it('J. 06:00 + all D+4 fields omitted -> safe failure', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermBody(landItemWithoutD4()))),
    ).fetchMidtermForecast(MIDTERM_LAND_REQUEST);
    if (result.ok) {
      throw new Error('expected a failure');
    }
    expect(result.error.kind).toBe('KMA_INVALID_RESPONSE');
  });

  it.each(['rnSt4Am', 'rnSt4Pm', 'wf4Am', 'wf4Pm'])(
    'K. a partial D+4 group missing only %s is rejected under a 06:00 request',
    async (missingField) => {
      const item = midtermLandItem();
      delete item[missingField];
      const result = await midtermProviderWith(
        fetchReturning(jsonOk(midtermBody(item))),
      ).fetchMidtermForecast(MIDTERM_LAND_REQUEST);
      if (result.ok) {
        throw new Error('expected a failure');
      }
      expect(result.error.kind).toBe('KMA_INVALID_RESPONSE');
    },
  );

  it('K. a partial D+4 group with two of the four fields present is rejected even at 18:00', async () => {
    const item = midtermLandItem();
    delete item.wf4Am;
    delete item.wf4Pm;
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermBody(item))),
    ).fetchMidtermForecast(MIDTERM_LAND_REQUEST_1800);
    if (result.ok) {
      throw new Error('expected a failure');
    }
    expect(result.error.kind).toBe('KMA_INVALID_RESPONSE');
  });

  it('L. a missing D+5 land field is still invalid even when D+4 is legitimately absent', async () => {
    const item = landItemWithoutD4();
    delete item.wf5Am;
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermBody(item))),
    ).fetchMidtermForecast(MIDTERM_LAND_REQUEST_1800);
    if (result.ok) {
      throw new Error('expected a failure');
    }
    expect(result.error.kind).toBe('KMA_INVALID_RESPONSE');
  });

  // ---------------------------------------------------------------------------
  // Cross-cutting: empty page, non-canonical tmFc, no fabricated D+4 values
  // ---------------------------------------------------------------------------

  it('accepts a genuine empty 06:00 success without requiring D+4', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermTemperatureBody({ totalCount: 0, items: [] }))),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    expect(result.ok).toBe(true);
  });

  it('does not force 06:00 completeness onto a structurally valid but non-canonical tmFc', async () => {
    const nonCanonicalRequest: KmaMidtermForecastRequest = {
      operation: 'TEMPERATURE',
      regId: MIDTERM_TEMPERATURE_REG_ID,
      tmFc: '202608310615',
    };
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermBody(temperatureItemWithoutD4()))),
    ).fetchMidtermForecast(nonCanonicalRequest);
    expect(result.ok).toBe(true);
  });

  it('never fabricates a D+4 value (null/0/empty-string/D+5) when the upstream 18:00 issuance omits it', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermBody(temperatureItemWithoutD4()))),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST_1800);
    if (!result.ok || result.midterm.operation !== 'TEMPERATURE') {
      throw new Error(`expected a TEMPERATURE success, got ${JSON.stringify(result)}`);
    }
    const record = result.midterm.temperatures[0] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(record, 'taMin4')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(record, 'taMax4')).toBe(false);
  });
});

describe('fetchMidtermForecast — request/response correlation', () => {
  it('rejects an item whose regId does not match the request', async () => {
    const mismatched = midtermBody(midtermTemperatureItem({ regId: '11H20201' }));
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(mismatched)),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    expect(result).toEqual({
      ok: false,
      error: { kind: 'RESPONSE_MISMATCH', field: 'regId' },
    });
  });

  it('rejects a land item whose regId does not match the request', async () => {
    const mismatched = midtermBody(midtermLandItem({ regId: '11D10000' }));
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(mismatched)),
    ).fetchMidtermForecast(MIDTERM_LAND_REQUEST);
    expect(result).toEqual({
      ok: false,
      error: { kind: 'RESPONSE_MISMATCH', field: 'regId' },
    });
  });

  it('detects a regId mismatch on any item, independent of item order', async () => {
    const items = [
      midtermTemperatureItem({ regId: '11H20201' }),
      midtermTemperatureItem(),
    ];
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermBody(midtermTemperatureItem(), { items, totalCount: 2 }))),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    expect(result).toEqual({
      ok: false,
      error: { kind: 'RESPONSE_MISMATCH', field: 'regId' },
    });
  });

  it('rejects an echoed pageNo that is not the fixed value', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermTemperatureBody({ pageNo: 2 }))),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    expect(result).toEqual({
      ok: false,
      error: { kind: 'RESPONSE_MISMATCH', field: 'pageNo' },
    });
  });

  it('rejects an echoed numOfRows that is not the fixed value', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermLandBody({ numOfRows: 1000 }))),
    ).fetchMidtermForecast(MIDTERM_LAND_REQUEST);
    expect(result).toEqual({
      ok: false,
      error: { kind: 'RESPONSE_MISMATCH', field: 'numOfRows' },
    });
  });

  it('reports a pagination mismatch ahead of a regId mismatch', async () => {
    const result = await midtermProviderWith(
      fetchReturning(
        jsonOk(
          midtermBody(midtermTemperatureItem({ regId: '11H20201' }), { pageNo: 3 }),
        ),
      ),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    expect(result).toEqual({
      ok: false,
      error: { kind: 'RESPONSE_MISMATCH', field: 'pageNo' },
    });
  });

  it('rejects a partial page rather than silently returning it', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermTemperatureBody({ totalCount: 4 }))),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    expect(result).toEqual({
      ok: false,
      error: { kind: 'INCOMPLETE_PAGE', totalCount: 4, receivedCount: 1 },
    });
  });

  it('accepts a genuine empty success without fabricating a record', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermTemperatureBody({ totalCount: 0, items: [] }))),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    if (!result.ok || result.midterm.operation !== 'TEMPERATURE') {
      throw new Error(`expected a TEMPERATURE success, got ${JSON.stringify(result)}`);
    }
    expect(result.midterm.totalCount).toBe(0);
    expect(result.midterm.temperatures).toEqual([]);
  });
});

describe('fetchMidtermForecast — configuration and construction', () => {
  it('returns CONFIG_ERROR and performs no fetch when the service key is missing', async () => {
    const spy = vi.fn(fetchReturning(jsonOk(midtermTemperatureBody())));
    const created = createKmaMidtermForecastProvider({
      serviceKey: '',
      fetchImpl: spy as unknown as typeof fetch,
    });
    expect(created).toEqual({
      ok: false,
      error: { kind: 'CONFIG_ERROR', field: 'serviceKey', reason: 'MISSING' },
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it('returns CONFIG_ERROR for an untrimmed key without leaking it', async () => {
    const created = createKmaMidtermForecastProvider({ serviceKey: ` ${FAKE_KEY} ` });
    expect(created).toEqual({
      ok: false,
      error: { kind: 'CONFIG_ERROR', field: 'serviceKey', reason: 'INVALID' },
    });
    expect(JSON.stringify(created)).not.toContain(FAKE_KEY);
  });

  it('reads only KMA_SERVICE_KEY from the environment, at call time, with no fetch', () => {
    const spy = vi.fn(fetchReturning(jsonOk(midtermTemperatureBody())));
    const missing = createKmaMidtermForecastProviderFromEnv({} as NodeJS.ProcessEnv, {
      fetchImpl: spy as unknown as typeof fetch,
    });
    expect(missing).toEqual({
      ok: false,
      error: { kind: 'CONFIG_ERROR', field: 'serviceKey', reason: 'MISSING' },
    });

    const created = createKmaMidtermForecastProviderFromEnv(
      { KMA_SERVICE_KEY: FAKE_KEY } as NodeJS.ProcessEnv,
      { fetchImpl: spy as unknown as typeof fetch },
    );
    expect(created.ok).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it('performs no fetch merely by constructing a provider', () => {
    const spy = vi.fn(fetchReturning(jsonOk(midtermTemperatureBody())));
    midtermProviderWith(spy as unknown as typeof fetch);
    createKmaMidtermForecastProvider({
      serviceKey: FAKE_KEY,
      fetchImpl: spy as unknown as typeof fetch,
    });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('fetchMidtermForecast — result identity and immutability', () => {
  it('never mutates the request object', async () => {
    const request: KmaMidtermForecastRequest = { ...MIDTERM_TEMPERATURE_REQUEST };
    const snapshot = { ...request };
    await midtermProviderWith(
      fetchReturning(jsonOk(midtermTemperatureBody())),
    ).fetchMidtermForecast(request);
    expect(request).toEqual(snapshot);
  });

  it('returns a fresh result object on every call', async () => {
    const provider = midtermProviderWith(
      (async () => jsonOk(midtermTemperatureBody())) as unknown as typeof fetch,
    );
    const first = await provider.fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    const second = await provider.fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    expect(first).not.toBe(second);
    expect(first).toEqual(second);
    if (!first.ok || !second.ok) {
      throw new Error('expected two successes');
    }
    expect(first.midterm).not.toBe(second.midterm);
  });
});

describe('fetchMidtermForecast — secret non-exposure across error variants', () => {
  const gatewaySecret = 'MIDTERM_GATEWAY_SECRET_AUTH==';
  const gatewayXml = `<OpenAPI_ServiceResponse><returnReasonCode>30</returnReasonCode><returnAuthMsg>${gatewaySecret}</returnAuthMsg></OpenAPI_ServiceResponse>`;

  const scenarios: { name: string; fetchImpl: typeof fetch; forbidden: string[] }[] = [
    {
      name: 'HTTP_ERROR',
      fetchImpl: fetchReturning(new Response('SECRET_HTTP_BODY', { status: 500 })),
      forbidden: ['SECRET_HTTP_BODY'],
    },
    {
      name: 'NETWORK_ERROR',
      fetchImpl: fetchRejecting(new Error('SECRET_NETWORK_EXCEPTION')),
      forbidden: ['SECRET_NETWORK_EXCEPTION'],
    },
    {
      name: 'GATEWAY_ERROR',
      fetchImpl: fetchReturning(jsonOk(gatewayXml)),
      forbidden: [gatewaySecret],
    },
    {
      name: 'KMA_UPSTREAM_ERROR',
      fetchImpl: fetchReturning(
        jsonOk(midtermTemperatureBody({ resultCode: '99', resultMsg: 'SECRET_UPSTREAM_MSG' })),
      ),
      forbidden: ['SECRET_UPSTREAM_MSG'],
    },
    {
      name: 'NON_JSON_RESPONSE',
      fetchImpl: fetchReturning(jsonOk('<html>SECRET_HTML_BODY</html>')),
      forbidden: ['SECRET_HTML_BODY'],
    },
  ];

  it.each(scenarios)('$name never leaks secrets or the URL/key', async ({ fetchImpl, forbidden }) => {
    const result = await midtermProviderWith(fetchImpl).fetchMidtermForecast(
      MIDTERM_TEMPERATURE_REQUEST,
    );
    const serialized = JSON.stringify(result);
    for (const secret of [...forbidden, FAKE_KEY, 'apis.data.go.kr', 'ServiceKey', 'getMidTa']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('a success result carries no key, URL, or raw body either', async () => {
    const result = await midtermProviderWith(
      fetchReturning(jsonOk(midtermTemperatureBody())),
    ).fetchMidtermForecast(MIDTERM_TEMPERATURE_REQUEST);
    const serialized = JSON.stringify(result);
    for (const secret of [FAKE_KEY, 'apis.data.go.kr', 'ServiceKey', 'NORMAL_SERVICE']) {
      expect(serialized).not.toContain(secret);
    }
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});
