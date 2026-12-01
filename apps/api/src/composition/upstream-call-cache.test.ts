import { describe, expect, it } from 'vitest';

import {
  createCachedUpstreamCall,
  describeUpstreamFailure,
  type UpstreamCallOptions,
  type UpstreamCallRuntime,
  type UpstreamFailureLogEntry,
} from './upstream-call-cache.js';

interface TestRequest {
  readonly id: string;
}

type TestResult =
  | { readonly ok: true; readonly value: string }
  | {
      readonly ok: false;
      readonly error: {
        readonly kind: string;
        readonly resultCode?: string;
        readonly status?: number;
      };
    };

interface Deferred {
  readonly request: TestRequest;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (result: TestResult) => void;
  readonly reject: (error: unknown) => void;
}

const TTL_MS = 1_000;

/** A fake upstream whose every call stays pending until the test settles it. */
function createHarness(overrides?: { readonly maxEntries?: number; readonly throwOnLog?: boolean }) {
  const calls: Deferred[] = [];
  const logs: UpstreamFailureLogEntry[] = [];
  let nowMs = 0;

  const runtime: UpstreamCallRuntime = {
    now: () => nowMs,
    logFailure: (entry) => {
      logs.push(entry);
      if (overrides?.throwOnLog === true) {
        throw new Error('log sink failed');
      }
    },
  };

  const upstream = (request: TestRequest, options?: UpstreamCallOptions): Promise<TestResult> =>
    new Promise<TestResult>((resolve, reject) => {
      calls.push({ request, signal: options?.signal, resolve, reject });
    });

  const cached = createCachedUpstreamCall<TestRequest, TestResult>(
    upstream,
    {
      upstream: 'test_upstream',
      keyOf: (request) => request.id,
      ttlMs: TTL_MS,
      maxEntries: overrides?.maxEntries ?? 10,
      abortedResult: () => ({ ok: false, error: { kind: 'ABORTED' } }),
    },
    runtime,
  );

  return {
    cached,
    calls,
    logs,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

const success = (value: string): TestResult => ({ ok: true, value });

describe('createCachedUpstreamCall — result cache', () => {
  it('serves a repeated request from memory inside the TTL, by the same result reference', async () => {
    const { cached, calls } = createHarness();

    const first = cached({ id: 'a' });
    const result = success('A');
    calls[0]!.resolve(result);
    expect(await first).toBe(result);

    expect(await cached({ id: 'a' })).toBe(result);
    expect(calls).toHaveLength(1);
  });

  it('calls upstream again once the TTL has elapsed', async () => {
    const { cached, calls, advance } = createHarness();

    const first = cached({ id: 'a' });
    calls[0]!.resolve(success('A1'));
    await first;

    advance(TTL_MS - 1);
    await cached({ id: 'a' });
    expect(calls).toHaveLength(1);

    advance(1);
    const second = cached({ id: 'a' });
    expect(calls).toHaveLength(2);
    calls[1]!.resolve(success('A2'));
    expect(await second).toEqual(success('A2'));
  });

  it('keeps separate entries per key', async () => {
    const { cached, calls } = createHarness();

    const a = cached({ id: 'a' });
    const b = cached({ id: 'b' });
    expect(calls.map((call) => call.request.id)).toEqual(['a', 'b']);

    calls[0]!.resolve(success('A'));
    calls[1]!.resolve(success('B'));
    expect(await a).toEqual(success('A'));
    expect(await b).toEqual(success('B'));
  });

  it('evicts the oldest entry once maxEntries is exceeded', async () => {
    const { cached, calls } = createHarness({ maxEntries: 2 });

    for (const id of ['a', 'b', 'c']) {
      const pending = cached({ id });
      calls[calls.length - 1]!.resolve(success(id));
      await pending;
    }
    expect(calls).toHaveLength(3);

    // `b` and `c` are still stored; `a` was evicted and needs a new upstream call.
    await cached({ id: 'b' });
    await cached({ id: 'c' });
    expect(calls).toHaveLength(3);

    void cached({ id: 'a' });
    expect(calls).toHaveLength(4);
  });
});

describe('createCachedUpstreamCall — failures', () => {
  it('does not cache a failure and logs one line per upstream failure', async () => {
    const { cached, calls, logs } = createHarness();

    const first = cached({ id: 'a' });
    calls[0]!.resolve({ ok: false, error: { kind: 'KMA_UPSTREAM_ERROR', resultCode: '22' } });
    expect(await first).toEqual({
      ok: false,
      error: { kind: 'KMA_UPSTREAM_ERROR', resultCode: '22' },
    });

    const second = cached({ id: 'a' });
    expect(calls).toHaveLength(2);
    calls[1]!.resolve({ ok: false, error: { kind: 'HTTP_ERROR', status: 503 } });
    await second;

    expect(logs).toEqual([
      { event: 'upstream_failure', upstream: 'test_upstream', kind: 'KMA_UPSTREAM_ERROR', code: '22' },
      { event: 'upstream_failure', upstream: 'test_upstream', kind: 'HTTP_ERROR', status: 503 },
    ]);
  });

  it('still returns the failure when the log sink throws', async () => {
    const { cached, calls, logs } = createHarness({ throwOnLog: true });

    const pending = cached({ id: 'a' });
    calls[0]!.resolve({ ok: false, error: { kind: 'TIMEOUT' } });

    expect(await pending).toEqual({ ok: false, error: { kind: 'TIMEOUT' } });
    expect(logs).toHaveLength(1);
  });

  it('shares an upstream rejection with every waiter and caches nothing', async () => {
    const { cached, calls } = createHarness();
    const boom = new Error('boom');

    const first = cached({ id: 'a' });
    const second = cached({ id: 'a' });
    calls[0]!.reject(boom);

    await expect(first).rejects.toBe(boom);
    await expect(second).rejects.toBe(boom);

    void cached({ id: 'a' });
    expect(calls).toHaveLength(2);
  });

  it('turns a synchronous upstream throw into a rejection', async () => {
    const boom = new Error('sync boom');
    const cached = createCachedUpstreamCall<TestRequest, TestResult>(
      () => {
        throw boom;
      },
      {
        upstream: 'test_upstream',
        keyOf: (request) => request.id,
        ttlMs: TTL_MS,
        maxEntries: 10,
        abortedResult: () => ({ ok: false, error: { kind: 'ABORTED' } }),
      },
      { now: () => 0, logFailure: () => {} },
    );

    await expect(cached({ id: 'a' })).rejects.toBe(boom);
  });
});

describe('createCachedUpstreamCall — in-flight de-duplication', () => {
  it('shares one upstream call between overlapping identical requests', async () => {
    const { cached, calls } = createHarness();

    const first = cached({ id: 'a' });
    const second = cached({ id: 'a' });
    expect(calls).toHaveLength(1);

    const result = success('A');
    calls[0]!.resolve(result);
    expect(await first).toBe(result);
    expect(await second).toBe(result);
  });
});

describe('createCachedUpstreamCall — abort handling', () => {
  it('makes no upstream call for a signal that is already aborted', async () => {
    const { cached, calls, logs } = createHarness();
    const controller = new AbortController();
    controller.abort();

    expect(await cached({ id: 'a' }, { signal: controller.signal })).toEqual({
      ok: false,
      error: { kind: 'ABORTED' },
    });
    expect(calls).toHaveLength(0);
    expect(logs).toHaveLength(0);
  });

  it('gives upstream its own signal and aborts it when the only caller aborts', async () => {
    const { cached, calls, logs } = createHarness();
    const controller = new AbortController();

    const pending = cached({ id: 'a' }, { signal: controller.signal });
    const upstreamSignal = calls[0]!.signal;
    expect(upstreamSignal).toBeDefined();
    expect(upstreamSignal).not.toBe(controller.signal);
    expect(upstreamSignal!.aborted).toBe(false);

    controller.abort();
    expect(upstreamSignal!.aborted).toBe(true);
    expect(await pending).toEqual({ ok: false, error: { kind: 'ABORTED' } });

    // The provider reports the abort it was asked for; that is not an upstream failure.
    // A macrotask turn lets the shared call's whole promise chain settle before asserting.
    calls[0]!.resolve({ ok: false, error: { kind: 'ABORTED' } });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(logs).toHaveLength(0);
  });

  it('keeps the upstream call alive for the remaining caller when one of two aborts', async () => {
    const { cached, calls } = createHarness();
    const leaving = new AbortController();
    const staying = new AbortController();

    const first = cached({ id: 'a' }, { signal: leaving.signal });
    const second = cached({ id: 'a' }, { signal: staying.signal });
    expect(calls).toHaveLength(1);

    leaving.abort();
    expect(calls[0]!.signal!.aborted).toBe(false);
    expect(await first).toEqual({ ok: false, error: { kind: 'ABORTED' } });

    const result = success('A');
    calls[0]!.resolve(result);
    expect(await second).toBe(result);

    // The surviving call's result was cached for later callers.
    expect(await cached({ id: 'a' })).toBe(result);
    expect(calls).toHaveLength(1);
  });

  it('never cancels a call that a caller without a signal is waiting on', async () => {
    const { cached, calls } = createHarness();
    const leaving = new AbortController();

    const withSignal = cached({ id: 'a' }, { signal: leaving.signal });
    const withoutSignal = cached({ id: 'a' });

    leaving.abort();
    expect(calls[0]!.signal!.aborted).toBe(false);
    await withSignal;

    const result = success('A');
    calls[0]!.resolve(result);
    expect(await withoutSignal).toBe(result);
  });

  it('starts a fresh upstream call for a caller that arrives after every waiter aborted', async () => {
    const { cached, calls } = createHarness();
    const controller = new AbortController();

    const abandoned = cached({ id: 'a' }, { signal: controller.signal });
    controller.abort();
    await abandoned;

    // The abandoned call has not settled yet, but a new caller must not inherit it.
    const fresh = cached({ id: 'a' });
    expect(calls).toHaveLength(2);

    calls[0]!.resolve({ ok: false, error: { kind: 'ABORTED' } });
    const result = success('A');
    calls[1]!.resolve(result);
    expect(await fresh).toBe(result);
  });
});

describe('describeUpstreamFailure', () => {
  it('copies only the kind, a short code and an integer status', () => {
    expect(
      describeUpstreamFailure('kma_forecast', {
        kind: 'GATEWAY_ERROR',
        reasonCode: 'SERVICE_KEY_IS_NOT_REGISTERED_ERROR',
        url: 'https://example.test/?serviceKey=secret',
      } as { kind: string }),
    ).toEqual({
      event: 'upstream_failure',
      upstream: 'kma_forecast',
      kind: 'GATEWAY_ERROR',
      code: 'SERVICE_KEY_IS_NOT_REGISTERED_ERROR',
    });
  });

  it('drops a code that is not a short token', () => {
    expect(
      describeUpstreamFailure('kma_forecast', {
        kind: 'KMA_UPSTREAM_ERROR',
        resultCode: 'free text with spaces and = signs',
      } as { kind: string }),
    ).toEqual({ event: 'upstream_failure', upstream: 'kma_forecast', kind: 'KMA_UPSTREAM_ERROR' });
  });
});
