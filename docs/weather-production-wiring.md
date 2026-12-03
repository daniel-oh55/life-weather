# Weather route production wiring (PR #31; KMA current+hourly graph as of PR #81; AirKorea current air quality as of PR #86)

PR #31 connects the PR #30 mountable `POST /weather` route factory to the real production Hono app, so
`POST /weather` is now a **live production endpoint** alongside the unchanged `GET /health`. Before this PR
the route existed only as a factory exercised by tests; it was **not** mounted into `apps/api/src/index.ts`
and the only callable production endpoint was `GET /health`.

PR #31 added **production startup wiring only**. It did not change the PR #30 route runtime, the KMA
service/provider/presenter runtimes, the request/response contracts, or the mobile app; it added no new
dependency; and it implemented no cache, rate-limit, auth, CORS, logging, or telemetry.

**As of PR #81**, the production KMA graph this wiring builds changed from the PR #27 hourly-only root to
the PR #78 combined current+hourly root — see [Current production state (PR #81)](#current-production-state-pr-81)
below. **As of PR #86**, that graph was further extended with AirKorea current air quality — see
[Current production state (PR #86)](#current-production-state-pr-86) below for the present state. The rest
of this document (through "Vercel Hono deployment build configuration") is the historical PR #31 record and
is preserved as originally written; where it says "hourly-overview graph" or "hourly-only", read that as the
PR #81 and PR #86 updates describe.

## The three pieces

| File | Responsibility |
| --- | --- |
| `apps/api/src/api-app.ts` | **App factory** `createApiApp({ weatherRoute })` — registers `GET /health` and mounts the injected `/weather` sub-app. Pure DI; no env/KMA/clock/network. |
| `apps/api/src/composition/weather-route.ts` | **Production route composition** `createProductionWeatherRouteDependencies(options)` — builds the KMA production graph, the service→route adapter, the server product, and the response `meta` provider. |
| `apps/api/src/index.ts` | **Composition root + entrypoint** — reads `KMA_SERVICE_KEY`, builds the dependencies, creates the route, mounts it via the app factory, and `export default`s the Hono app. |

## Startup composition flow

```text
process.env.KMA_SERVICE_KEY (server-only)
  → createProductionWeatherRouteDependencies({ serviceKey })          // composition/weather-route.ts
       → createKmaLocationHourlyOverviewCompositionFromEnv(...)        // PR #27 KMA production graph
       → executeOverview adapter: (input, signal) => service.fetch…(input, { signal })
       → product: PRODUCTION_WEATHER_PRODUCT (SHORT_FORECAST)
       → createMeta(request): { generatedAt: now().toISOString(), requestId: crypto.randomUUID() }
  → createWeatherRoute(dependencies)                                   // PR #30 mountable sub-app
  → createApiApp({ weatherRoute })                                     // api-app.ts
       → app.get('/health', …)
       → app.route('/weather', weatherRoute)
  → export default app                                                 // index.ts (Hono default export)
```

The app is a **default-export Hono app**, which is how the app already deploys to Vercel's zero-config
function detection. PR #31 adds **no** `hono/vercel` adapter, `@hono/node-server`, Vercel wrapper, server
bootstrap, or separate HTTP listener — the deployment contract is unchanged.

## Endpoints after PR #31

- `GET /health` — the deterministic `200` JSON `{ status: 'ok', service: 'life-weather-api' }`, byte-for-byte
  unchanged. The `/weather` mount is purely additive and cannot regress it.
- `POST /weather` — the PR #30 route, wired to the production KMA location hourly-overview graph. Its
  request pipeline (Content-Type / body-size / JSON / `WeatherRequestV1` validation / status mapping) is
  entirely PR #30's and is documented in [weather-route.md](./weather-route.md).

`app.route('/weather', weatherRoute)` maps the sub-app's own `POST /` to the public `POST /weather` — it is
mounted **exactly once**, never as `POST /weather/weather`, and the factory invents no hidden default
weather route.

## `KMA_SERVICE_KEY` — server-only, fail-fast, network-free startup

- **Server-only.** `KMA_SERVICE_KEY` is read from `process.env` in `index.ts` only. It is never exposed to
  the mobile bundle and never uses a public prefix.
- **Validation reused, not re-implemented.** The key is validated by the existing provider policy
  (`validateKmaProviderOptions`): empty, whitespace-only, and whitespace-padded keys are rejected; the key
  is never trimmed, decoded, or re-encoded here.
- **Fail-fast.** A missing/invalid key makes `createProductionWeatherRouteDependencies` **throw** at app
  build time (a fixed safe message, `KMA_SERVICE_KEY is required.`), so an incomplete `/weather` is never
  silently enabled. Because the module builds the app at import, the deployment fails to boot on a
  misconfigured key rather than serving a half-wired route.
- **No startup network.** Building the app validates config and wires collaborators only — it issues **no**
  external `fetch`, reads no clock, and generates no `requestId`. The KMA graph is lazy: the first upstream
  request happens only when a real `POST /weather` arrives.
- The key value, `process.env` contents, and the provider URL/query never appear in the thrown error or any
  response.

## Production service adapter

The route depends on a narrow `WeatherRouteExecuteOverview` port — `(input, signal) => Promise<result>` —
rather than the whole service. The production composition binds the real service to it:

```ts
const executeOverview: WeatherRouteExecuteOverview = (input, signal) =>
  service.fetchHourlyWeatherOverviewForLocation(input, { signal });
```

The adapter forwards the caller's `input` unchanged and the raw request `AbortSignal` **by the same
reference** inside `{ signal }`. It creates **no** new `AbortController`, adds **no** timeout, transforms
**no** result, catches/re-wraps **no** error, and never puts the service key on the adapter input or the
response. (The KMA provider has its own internal timeout/abort controller — that is pre-existing and
untouched; the adapter itself adds none.)

## Server-owned forecast product policy

The production product is fixed to **`SHORT_FORECAST` (단기예보)**, owned in one place as the
`PRODUCTION_WEATHER_PRODUCT` constant imported from the `@life-weather/weather-core` `KmaForecastProduct`
value (never re-typed as a bare string):

```ts
export const PRODUCTION_WEATHER_PRODUCT = KmaForecastProduct.SHORT_FORECAST;
```

- **Why `SHORT_FORECAST`.** `/weather` serves the current and later hourly overview, and 단기예보 is the
  initial production source. This is the first explicit production product decision — no prior doc had
  fixed one — and it is recorded here.
- **Server-decided, not client-controlled.** The product is **not** selected by an environment variable,
  the request body/query/headers, or a route-internal re-decision. The public `WeatherRequestV1` carries no
  `product`, and its strict schema rejects a client-supplied `product` with `400`, so a mobile client can
  neither select nor override it.

## Response `meta` (server clock + server `requestId`)

The production `createMeta(request)` produces a fresh `meta` per request:

```ts
const createMeta = (_request: Request) => ({
  generatedAt: now().toISOString(),               // default now = () => new Date()
  requestId: createRequestId(),                   // default = () => globalThis.crypto.randomUUID()
});
```

- **`generatedAt`** is the current UTC instant via `Date.prototype.toISOString()` — the `Z` millisecond
  form the contracts `isoDateTime` schema accepts (never a timezone offset).
- **`requestId`** is **server-generated** with `globalThis.crypto.randomUUID()`. It is never read from an
  inbound `x-request-id` / `x-vercel-id` header or a request-body value, and there is **no** `Math.random`
  fallback and no new Node-only UUID dependency.
- `createMeta` is called **once per request** (the clock and UUID factory are read per request, never at
  module load). The route owns `contractVersion` (always `CONTRACT_VERSION`); the `meta` provider owns only
  `generatedAt`/`requestId`.
- `now` and `createRequestId` are injectable **only** so tests can make the response `meta` deterministic;
  production omits them and gets the real clock and UUID generator.

## Responsibility split: route factory vs production composition

- The **PR #30 route factory** (`createWeatherRoute`) owns the HTTP boundary policy (Content-Type,
  body-size, JSON parse, strict validation, status mapping, leak-free error bodies). It is unchanged.
- The **PR #31 production composition** owns the concrete production dependencies (the KMA graph, the
  service adapter, the server product, the `meta` provider) and the `KMA_SERVICE_KEY` fail-fast. It reaches
  into no route internals.

## External-detail non-exposure

No response or error surfaces the `KMA_SERVICE_KEY`, `process.env`, the provider URL/query, the KMA raw
upstream body/`resultMsg`, the service composition object, a stack/cause, the generated UUID's source, the
inbound headers, or the internal `selection`/execution trace. The presenter (PR #29) already strips the
`selection`/trace to `overview`-only; the route (PR #30) collapses internal errors to a fixed
`INTERNAL_ERROR` `500`.

## Testing (no external network)

- `api-app.test.ts` drives `createApiApp` with a **fake** `/weather` sub-app — health regression, the exact
  `/weather` mount, factory isolation, and the absence of any new global `onError`/`notFound`.
- `composition/weather-route.test.ts` builds the **real** production composition with an **injected
  in-memory `fetch`** and a fixed KMA clock — the product policy, the service adapter (input + exact
  `AbortSignal` + verbatim result), the `meta` provider (server clock/`requestId`, inbound headers
  ignored), the `KMA_SERVICE_KEY` fail-fast, construction side effects, the full app integration
  (`POST /weather` success / 400 / 413 / 415 / 422 / pre-aborted signal, `GET /health`), and the
  secret-leak boundary.
- `index.test.ts` exercises the real entrypoint via `vi.resetModules()` + a controlled `process.env` +
  dynamic import — the default-export Hono app, `/health`, the `/weather` mount (via a pre-network `400`),
  the missing-key fail-fast, and no fetch at startup — restoring the environment and module cache each
  test.

No test calls the real 기상청 / 공공데이터포털 / 에어코리아 / Vercel / any external URL: every KMA response
is served by an injected in-memory `fetch` over the existing fixtures.

## Vercel Hono deployment build configuration

Several deployment blockers surfaced only in the Vercel Hono build (the repo-local
`pnpm --filter @life-weather/api typecheck` never reproduced them), and all were resolved without changing
any runtime behaviour. The first two are TypeScript build-configuration fixes:

1. **Zero-config entrypoint collision** — Vercel's Hono preset scans the package root and `src/` for an
   `app`/`index`/`server` basename and warned `Multiple entrypoints found` while silently picking the first,
   which let the pure DI factory shadow the real composition root. The factory was moved from `src/app.ts` to
   the non-recognized `src/api-app.ts`, leaving `src/index.ts` as the sole recognized entrypoint. Locked by
   `apps/api/src/deployment-entrypoint.test.ts`.
2. **Effective TypeScript compiler options resolving differently in the build** — the Vercel build reported
   two error groups the local typecheck did not:
   - **Web `Request`/`Response` types missing** — `Request.headers`/`body`/`signal` and
     `Response.headers`/`body`/`ok`/`status` were unresolved (no DOM lib), across `routes/weather.ts`,
     `services/kma-hourly-forecast.ts`, `services/kma-hourly-fallback-eligibility.ts`,
     `services/kma-location-hourly-overview.ts`, `providers/kma/provider.ts`, `providers/kma/read-response.ts`,
     and `providers/kma/request.ts`.
   - **`boolean` literal discriminated unions failing to narrow** — `result.error`/`issues`/`stage`, the
     selected `true`/`false` arm, and the success/failure union arm in the same files.

   These are not individual runtime bugs; they are the symptom of `apps/api`'s effective compiler options
   being resolved differently in the deployment sandbox than by the repo-local typecheck (the `extends` chain
   or a preset override not landing the same way). Rather than narrowing each source file, the
   deployment-critical options are **pinned directly** on `apps/api/tsconfig.json` so they hold regardless of
   how the build resolves `extends`:

   ```jsonc
   "target": "ES2022",
   "lib": ["ES2022", "DOM", "DOM.Iterable"],   // provides Web Request/Response types
   "module": "ESNext",
   "moduleResolution": "Bundler",
   "strict": true,
   "strictNullChecks": true,                    // enables boolean-literal union narrowing
   "types": ["node"],
   "rootDir": "./src"
   ```

   `noEmit`/`isolatedModules`/`skipLibCheck`/`esModuleInterop` continue to be inherited from
   `tsconfig.base.json` (the base is **not** duplicated). Locked by `apps/api/src/deployment-tsconfig.test.ts`,
   which parses the tsconfig as JSON and asserts each pinned value.

The default-export Hono app, the KMA runtime, the request/response contracts, and the f88bf27 result
narrowing are all unchanged by this configuration fix.

## Node ESM relative-specifier and shared-package resolution

The Vercel build then runs the **emitted ES modules** under Node's native ESM resolver, which is stricter
than the repo-local type-checker in two further ways that surfaced only in the deployment sandbox. Both were
resolved without changing any runtime behaviour:

3. **Extensionless relative imports fail under emitted Node ESM.** A TypeScript-source relative import
   written without a file extension type-checks fine but throws `ERR_MODULE_NOT_FOUND` once emitted and run
   as Node ESM. Every `apps/api` local relative specifier was made explicit — an `./name.js` file specifier
   or a `./dir/index.js` directory-barrel specifier — so the emitted module graph resolves natively. An AST
   regression test asserts that local relative specifiers stay extension-explicit, so this class of failure
   cannot silently return.
4. **Shared runtime packages must expose a compiled ESM entrypoint.** `@life-weather/contracts` and
   `@life-weather/weather-core` previously pointed their package entrypoints at raw TypeScript, which the
   Node ESM runtime cannot import. Each package now builds a NodeNext ESM `dist/index.js` plus a
   `dist/index.d.ts`, and its `main`/`types`/`exports` point at `dist`, so a consumer resolves and imports
   the compiled artifact rather than the source. Node-native resolve/import of the built entrypoints is
   verified.

## Bootstrap and stale-`dist` protection

5. **Clean-checkout bootstrap and build-first checks.** Because the shared packages now resolve to `dist`
   (which stays gitignored/untracked), a clean checkout or the deployment sandbox could otherwise run against
   a missing or stale `dist`. A root `postinstall` bootstraps the shared `dist` on a clean checkout; the
   Vercel build runs an explicit shared build → verify step; the standalone `typecheck`/`test` scripts are
   build-first; and `pnpm check` builds the shared `dist` **exactly once** before verify/lint/typecheck/test,
   so no run reuses a stale `dist`.

## Current deployment status

As of the current branch HEAD the deployment is green and behaviourally verified on Vercel's Node 22 runtime,
using an already-registered server-only `KMA_SERVICE_KEY` (never printed anywhere):

- **CI** — the GitHub Actions pipeline completes successfully (the full workspace test suite passes).
- **Vercel Preview READY** — the Node 22 Preview build (install → build → verify) reaches `READY`.
- **`GET /health` → 200** — the deterministic health payload is unchanged.
- **Invalid `POST /weather` → 400** — a malformed/invalid body is a leak-free `INVALID_REQUEST`.
- **Valid `POST /weather` → 200** — a valid body returns a `WeatherResponseV1` that parses against the
  contracts producer schema, carrying a live 기상청 hourly overview.
- **Secret/internal non-exposure** — no response or error surfaces the service key, `process.env`, the
  provider URL/query, the raw KMA payload, or the internal `selection`/execution trace.

## Current production state (PR #81)

**PR #81** changed exactly one thing about the wiring this document describes: which production KMA graph
`apps/api/src/composition/weather-route.ts` builds and which service method the adapter calls. Everything
else in this document (the route factory, the presenter, `index.ts`/`api-app.ts` runtime, the deployment
configuration sections above) is unchanged.

- **Combined root, not hourly-only.** `createProductionWeatherRouteDependencies` now builds the PR #78
  `createKmaLocationCurrentHourlyOverviewCompositionFromEnv` root (hourly **and** current-observation)
  instead of the PR #27 `createKmaLocationHourlyOverviewCompositionFromEnv` hourly-only root it built
  through PR #80.
- **Adapter method changed accordingly:**
  ```ts
  const executeOverview: WeatherRouteExecuteOverview = (input, signal) =>
    service.fetchCurrentHourlyWeatherOverviewForLocation(input, { signal });
  ```
  The PR #77 combined service's result/input/options types are deliberate aliases of the PR #24 hourly
  types (see `docs/kma-location-current-hourly-overview.md`), so this stays assignable to the route's
  existing `WeatherRouteExecuteOverview` port with **no cast**.
- **Presenter reused, unchanged.** The route still calls `presentKmaLocationHourlyOverviewResponseV1`,
  which reads only `result.overview` — since the combined result is exactly
  `KmaLocationHourlyOverviewResult`-compatible, no new presenter was needed.
- **Server-owned product unchanged.** `PRODUCTION_WEATHER_PRODUCT` (`SHORT_FORECAST`) still selects only
  the hourly forecast source; the current-observation branch has no client-selectable product and is not
  affected by it.
- **Current-failure degradation is inherited, not reimplemented here.** A resolved current
  `LOCATION`/`PROVIDER`/`NORMALIZATION` failure becomes `current: null` (and `CURRENT` in
  `missingSections`) through the existing PR #77 policy — the route composition does not inspect or
  duplicate it.
- **Provider-attempt ceiling raised.** A representative supported request now makes **at most 3** provider
  attempts (hourly's existing PR #19 fallback: at most 2, plus current: at most 1) — up from the
  hourly-only maximum of 2.
- **Public response shape.** `POST /weather` now returns `data.current` populated (or `null` on a
  degraded/unavailable current), and `data.sources` carries the current source first, then the hourly
  source (the PR #76 assembler's fixed ordering), when both are present.

See `docs/kma-location-current-hourly-overview-composition.md` for the combined root's own wiring and
`docs/kma-location-current-hourly-overview.md` for the PR #77 orchestration/degradation policy this route
now serves.

## Current production state (PR #86)

**PR #86** wires the PR #85 AirKorea location current air-quality application service into the same
`POST /weather` production graph this document describes, so the response now carries KMA hourly +
current **and** AirKorea current air quality. The route factory, the presenter, `api-app.ts`, and the
deployment configuration sections above are unchanged. `index.ts`'s startup composition **is** changed —
it now also reads and fail-fasts on `AIRKOREA_SERVICE_KEY` (see below) — while remaining network-free.

- **New cross-provider production graph.** `apps/api/src/composition/weather-route.ts` now builds
  `createKmaAirKoreaWeatherOverviewCompositionFromEnv`
  (`apps/api/src/composition/kma-airkorea-weather-overview.ts`) instead of the PR #78
  `createKmaLocationCurrentHourlyOverviewCompositionFromEnv` root it built through PR #81. That combined
  root itself composes two existing production graphs, unchanged: the PR #78 KMA root (built first,
  deterministically) and a new AirKorea production composition
  (`apps/api/src/composition/airkorea-location-current-air-quality.ts`,
  `createAirKoreaLocationCurrentAirQualityCompositionFromEnv`) that assembles the PR #82/#83/#84
  provider-from-env factories, the PR #85 application service, and a new live AirKorea source metadata
  resolver (`apps/api/src/services/airkorea-current-source-metadata.ts`).
- **New overlay assembler.** `apps/api/src/services/weather-overview-air-quality-overlay.ts`
  (`overlayAirKoreaCurrentAirQualityOnWeatherOverview`) is a pure, synchronous function that overlays an
  optional `CurrentAirQuality` (plus its `AIR_KOREA` source provenance) onto the existing KMA
  current+hourly overview: on a resolved AirKorea failure it returns the baseline unchanged
  (`airQuality.current: null`, `AIR_QUALITY_CURRENT` stays in `missingSections`); on success it sets
  `airQuality.current`, removes `AIR_QUALITY_CURRENT` from `missingSections`, and appends exactly one
  `AIR_KOREA` `SourceMetadata` entry (`sections: ['AIR_QUALITY_CURRENT']`, `issuedAt: null`,
  `observedAt: CurrentAirQuality.measuredAt`) built from explicit named fields — never a spread of
  provider-native data.
- **New cross-provider application service.** `apps/api/src/services/kma-airkorea-weather-overview.ts`
  (`createKmaAirKoreaWeatherOverviewService`) calls the existing KMA combined service first and starts
  the PR #85 AirKorea service alongside it with `{ location: input.location }` (the caller's location;
  see "외부 호출 보호" below). A KMA top-level `LOCATION` failure is returned verbatim and the AirKorea
  outcome is dropped. Every resolved AirKorea failure — any stage —
  degrades uniformly to `airQuality.current: null` via the overlay; only a resolved AirKorea success
  resolves live source metadata and overlays it.
  Unexpected KMA throws or rejections are never caught or degraded, and after a KMA success neither are
  AirKorea ones. The service's public method
  name and result shape are the same `fetchCurrentHourlyWeatherOverviewForLocation` /
  `{ ok: true, selection, overview }` the PR #77 KMA combined service already exposed, so the route's
  existing execute port and the existing presenter needed **no new contract**.
- **District/province locations still degrade gracefully.** A location with `adminArea3: null` (which
  the mobile catalog legitimately contains) still gets KMA hourly/current; AirKorea's own
  `UNSUPPORTED_ADMINISTRATIVE_LEVEL` LOCATION failure degrades only the air-quality section — the
  request as a whole never fails because of it.
- **Provider-attempt ceiling raised again.** A representative supported request now makes **at most 6**
  provider attempts (KMA hourly at most 2 + KMA current at most 1 + AirKorea TM lookup 1 + AirKorea
  nearby-station lookup 1 + AirKorea current-AQ lookup 1) — up from the PR #81 KMA-only maximum of 3. No
  retry, alternative TM probing, station fallback, or cache was added.
- **Startup fail-fast for both keys.** `apps/api/src/index.ts` now reads both `KMA_SERVICE_KEY` and
  `AIRKOREA_SERVICE_KEY` (both server-only) and passes them to
  `createProductionWeatherRouteDependencies({ serviceKey, airKoreaServiceKey })`. A missing/invalid
  `AIRKOREA_SERVICE_KEY` fails app construction with the fixed message `AIRKOREA_SERVICE_KEY is
  required.` (mirroring the existing `KMA_SERVICE_KEY is required.` fail-fast); which key is at fault is
  reported via the combined composition's `stage: 'KMA' | 'AIRKOREA'` discriminator, and neither message
  ever contains a key value, `process.env` contents, or a provider URL/query. Construction still issues
  **no** external `fetch` — both provider graphs stay lazy until a real request arrives.
- **Public response shape.** `POST /weather` now also returns `data.airQuality.current` populated (or
  `null` on a degraded/unsupported AirKorea outcome), with a `AIR_KOREA` entry appended to `data.sources`
  when air quality is present — after the existing current/hourly sources.
- **Route factory and presenter unchanged.** `apps/api/src/routes/**` and `apps/api/src/presenters/**`
  were not modified; the combined result stays exactly `KmaLocationHourlyOverviewResult`-compatible.

See `apps/api/src/services/airkorea-location-current-air-quality.ts` (PR #85,
`docs/airkorea-location-current-air-quality-service.md`) for the AirKorea application-service pipeline
this wiring consumes, and `docs/kma-location-current-hourly-overview-composition.md` /
`docs/kma-location-current-hourly-overview.md` for the KMA graph it composes alongside.

## Current deployment status

As of the current branch HEAD the deployment is green and behaviourally verified on Vercel's Node 22 runtime,
using an already-registered server-only `KMA_SERVICE_KEY` (never printed anywhere):

- **CI** — the GitHub Actions pipeline completes successfully (the full workspace test suite passes).
- **Vercel Preview READY** — the Node 22 Preview build (install → build → verify) reaches `READY`.
- **`GET /health` → 200** — the deterministic health payload is unchanged.
- **Invalid `POST /weather` → 400** — a malformed/invalid body is a leak-free `INVALID_REQUEST`.
- **Valid `POST /weather` → 200** — a valid body returns a `WeatherResponseV1` that parses against the
  contracts producer schema, carrying a live 기상청 hourly overview. (This status record predates PR #81's
  current-observation wiring; it has not been re-verified against a live 기상청 current-observation call.)
- **Secret/internal non-exposure** — no response or error surfaces the service key, `process.env`, the
  provider URL/query, the raw KMA payload, or the internal `selection`/execution trace.

## 외부 호출 보호: 메모리 캐시, 중복 요청 합치기, 실패 로그, 서울 지역

운영 `POST /weather` 경로의 외부 호출 5개는 메모리 캐시를 거칩니다. 구현은
`apps/api/src/composition/upstream-call-cache.ts`, 호출별 정책은
`apps/api/src/composition/upstream-call-policies.ts`에 있습니다.

| 외부 호출 | 캐시 키 | 유지 시간 |
|---|---|---|
| 기상청 단기예보 | 예보 종류, 발표 일시, 격자(nx, ny) | 3시간 |
| 기상청 단기예보(전날 23시 발표분) | 예보 종류, 발표 일시, 격자(nx, ny) | 24시간 |
| 기상청 초단기실황 | 발표 일시, 격자(nx, ny) | 1시간 |
| 에어코리아 근접 측정소 | TM 좌표 | 24시간 |
| 에어코리아 실시간 측정값 | 측정소 이름 | 10분 |

동작:

- 유지 시간 안에 같은 요청이 오면 외부 호출 없이 메모리의 결과를 돌려줍니다.
- 같은 요청이 동시에 여러 개 오면 외부 호출 하나를 함께 기다립니다.
- 성공한 결과만 저장합니다. 실패는 저장하지 않으므로 다음 요청에서 다시 시도합니다.
- 외부 호출이 실패하면 `console.warn`으로 JSON 한 줄을 남깁니다. 내용은 호출 이름, 오류 종류,
  짧은 결과 코드나 HTTP 상태뿐이며 요청 주소, 서비스 키, 응답 본문은 남기지 않습니다. Vercel 로그에서
  `upstream_failure`로 검색할 수 있습니다.
- 요청을 보낸 쪽이 중간에 끊어도, 같은 결과를 기다리는 다른 요청이 있으면 외부 호출을 취소하지
  않습니다. 기다리는 요청이 모두 끊겼을 때만 취소합니다.

한계:

- 캐시는 함수 인스턴스의 메모리에 있습니다. 인스턴스끼리 공유되지 않고 인스턴스가 재시작되면
  사라집니다. 외부 호출 수를 줄여 주지만 상한을 보장하지는 않습니다.
- 인증과 호출 제한은 아직 없습니다. 주소를 아는 제3자의 반복 호출은 Vercel 방화벽의 호출 제한
  규칙으로 막아야 합니다(대시보드 설정).
- 캐시된 결과로 만든 응답의 `sources[].fetchedAt`은 실제 외부 호출 시각이 아니라 응답을 조립한
  시각입니다.

`apps/api/vercel.json`의 `regions`는 `["icn1"]`(서울)로 고정합니다. 기상청과 에어코리아가 국내에
있어서, 기본 지역(미국)에서 실행하면 호출마다 태평양을 왕복하게 됩니다.

### 동시 호출과 전면 실패 응답

외부 호출은 네 갈래가 동시에 시작됩니다.

- 기상청 단기예보(필요하면 직전 발표 회차로 한 번 더)
- 기상청 단기예보의 전날 23시 발표분(아래 "일별 예보의 오늘")
- 기상청 초단기실황
- 에어코리아 근접 측정소 → 측정값(이 갈래 안에서는 순서대로). 근접 측정소 조회에 쓰는 좌표는
  위도·경도에서 직접 계산하므로 요청이 없습니다(`apps/api/src/services/airkorea-tm-projection.ts`).
  동·구·시 어느 단위의 지역이든 대기질을 조회합니다. 가장 가까운 측정소가 응답은 했지만
  미세먼지·초미세먼지 값이 둘 다 비어 있으면(점검·통신장애) 다음으로 가까운 측정소를 순서대로
  최대 3곳까지 묻습니다. 측정값 요청 자체가 실패하면 더 묻지 않습니다
  (`apps/api/src/services/airkorea-location-current-air-quality.ts`).

응답 시간은 갈래들의 합이 아니라 가장 느린 갈래에 맞춰집니다. 결과를 합치는 규칙은 그대로입니다.
단기예보 쪽의 지역 판정(지원하지 않는 지역)이 우선이고, 초단기실황이나 에어코리아가 실패하면 해당
부분만 비워서 응답합니다.

현재 관측과 시간별 예보가 **둘 다** 없으면 `200`이 아니라 `503 PROVIDER_UNAVAILABLE`
(`retryable: true`)로 응답합니다. 자세한 기준은 [`weather-route.md`](weather-route.md)의
상태 코드 표를 참고하세요.

### 일별 예보의 오늘

일별 예보(`daily`)는 한국 시간으로 하루 24시간이 모두 있는 날만 만듭니다. 그런데 요청 시점의 최신
발표분은 발표 시각 이후만 예보하므로, 그것만으로는 오늘이 항상 빠집니다.

운영 경로는 그래서 **전날 23시 발표분**을 한 번 더 조회합니다. 이 발표분은 오늘 0시부터 예보하므로
오늘 24시간을 모두 담고 있습니다. 구현은 `apps/api/src/services/kma-day-anchor-hourly.ts`입니다.

- 두 발표분의 시간별 값을 시각 기준으로 합치고, 같은 시각이면 최신 발표분 값을 씁니다. 실제로는
  이미 지난 시간만 전날 발표분에서 옵니다.
- 합친 목록은 일별 예보 계산에만 씁니다. 응답의 `hourly`는 최신 발표분 그대로이고 출처도 늘지
  않습니다.
- 오늘의 최고·최저는 이렇게 채운 24시간 예보 기온의 최댓값·최솟값입니다. 지난 시간은 관측값이
  아니라 전날 밤의 예보값입니다.
- 전날 발표분 조회가 실패하면 오늘 항목만 빠지고 나머지 응답은 그대로입니다. 실패는
  `kma_forecast_day_anchor`라는 이름으로 로그에 남습니다.
- "오늘"이 어느 날인지는 응답 시각(`meta.generatedAt`과 같은 시계)의 한국 날짜로 정합니다.

실제 호출로 확인한 것(2026-12-02 11시, 서울 격자): 기상청은 전날, 2일 전, 3일 전의 23시 발표분을
모두 제공하고(각각 오늘 24시간 포함, 항목 980개), 4일 전 발표분은 "최근 3일 간의 자료만 제공합니다"로
거부합니다. 따라서 전날 23시 발표분은 당일 하루 종일 조회할 수 있습니다.

같은 날 운영 코드에 실제 키를 넣어 세 지역(구 단위, 행정동, 이름이 바뀐 도의 읍)을 요청한 결과:
모두 200 응답, 현재 날씨의 하늘 상태가 채워지고, 일별 예보에 오늘이 포함되고, 세 지역 모두 대기질이
나왔습니다. 첫 요청은 1.1~2.4초, 같은 지역의 반복 요청은 0.04초였습니다(국내 PC에서 측정).

참고: 발표분의 행 수는 발표 시각마다 다릅니다. 23시 발표분은 980행, 20시 1,016행(계산값), 17시 1,052행
입니다(17시는 2026-12-03 실제 호출로 확인). 요청이 한 번에 1,000행까지만 받던 동안에는 17시와
20시 발표분이 거부되어 매일 17:10~23:10에 예보가 비었고, 2026-12-03에 2,000행으로 올렸습니다.

## Not in this PR (later work)

- A **server-side response cache** / stale fallback — `retrievalMode` stays `LIVE`.
- The **mobile API client** and screen wiring.
- **Current-observation retry/previous-issuance fallback, cache, or stale-data policy** — still absent as
  of PR #81; a resolved current failure degrades to `current: null` rather than retrying.
- **Daily forecast, AirKorea forecast/alerts, and 기상특보 alerts** — still not implemented; `POST
  /weather` still reports them as missing in `missingSections`. AirKorea **current** air quality is
  implemented as of PR #86 (see above).
- Product selection by environment/request, additional products, rate-limiting, auth/authorization, CORS
  changes, logging/telemetry, retry/timeout policy changes, the lifestyle engine, and OpenAPI.
- A **production (non-Preview) deployment and a linked production domain** — the current verification is on
  the Vercel Node 22 Preview with a registered server-only `KMA_SERVICE_KEY`.
