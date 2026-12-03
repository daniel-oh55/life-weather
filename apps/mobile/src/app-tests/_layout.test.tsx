import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// The native AsyncStorage module is replaced with an in-memory, call-recording mock so the real
// persistence / hydration-manager / application-store / startup code can run unmodified against
// it, exactly as `mobile-saved-location-hydration-production.test.ts` does.
// ---------------------------------------------------------------------------

const asyncStorageMock = vi.hoisted(() => ({
  getItem: vi.fn(),
  setItem: vi.fn(),
  removeItem: vi.fn(),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: asyncStorageMock,
}));

// ---------------------------------------------------------------------------
// `react`'s `useEffect` is replaced with a capturing stub so the test can inspect how many mount
// effects `RootLayout` registers and invoke the captured callback on demand, without a renderer or
// DOM. Every other `react` export (used by the automatic JSX runtime) stays the real
// implementation.
// ---------------------------------------------------------------------------

interface CapturedEffect {
  readonly callback: () => void | (() => void);
  readonly deps: readonly unknown[] | undefined;
}

const capturedEffects = vi.hoisted(() => [] as CapturedEffect[]);
const useEffectMock = vi.hoisted(() => vi.fn());

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return { ...actual, useEffect: useEffectMock };
});

// ---------------------------------------------------------------------------
// `expo-router`'s `Stack` is replaced with a minimal marker component so the test can assert
// `RootLayout` still returns a `<Stack />` element without loading real navigation.
// ---------------------------------------------------------------------------

const MockStack = vi.hoisted(() => {
  function MockStack(): null {
    return null;
  }
  MockStack.Screen = function MockStackScreen(): null {
    return null;
  };
  return MockStack;
});

vi.mock('expo-router', () => ({
  Stack: MockStack,
}));

// ---------------------------------------------------------------------------
// The safe-area hook is native-backed, so it is replaced with a fixed top inset the test can
// recognise in the screen options.
// ---------------------------------------------------------------------------

const TOP_INSET = 31;

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 31, bottom: 0, left: 0, right: 0 }),
}));

// ---------------------------------------------------------------------------
// The production ads runtime store is replaced with a call-recording mock so this test can assert
// `RootLayout` starts it exactly once from the same single mount effect, without loading the real
// `react-native-google-mobile-ads` native module. The store's own consent/initialize contract is
// covered by `../ads/mobile-ads-runtime-store.test.ts`.
// ---------------------------------------------------------------------------

const mobileAdsRuntimeStoreMock = vi.hoisted(() => ({
  start: vi.fn(async () => {}),
}));

vi.mock('../ads/mobile-ads-runtime-production', () => ({
  mobileAdsRuntimeStore: mobileAdsRuntimeStoreMock,
}));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  capturedEffects.length = 0;
  useEffectMock.mockImplementation(
    (callback: () => void | (() => void), deps?: readonly unknown[]) => {
      capturedEffects.push({ callback, deps });
    },
  );
  asyncStorageMock.getItem.mockResolvedValue(null);
  asyncStorageMock.setItem.mockResolvedValue(undefined);
  asyncStorageMock.removeItem.mockResolvedValue(undefined);
  mobileAdsRuntimeStoreMock.start.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 1/2/3/4 — importing `_layout` and calling the component performs no storage I/O, still returns a
// `<Stack />` element, registers exactly one mount effect, and both boundaries report their initial
// not-yet-started state before that effect has run.
// ---------------------------------------------------------------------------

describe('RootLayout call', () => {
  it('returns Stack, registers exactly one mount effect, and performs no storage I/O before the effect runs', async () => {
    const { default: RootLayout } = await import('../app/_layout');
    const { Stack } = await import('expo-router');
    const { mobileSavedLocationHydrationManager } = await import(
      '../locations/mobile-saved-location-hydration-production'
    );
    const { mobileSavedLocationApplicationStore } = await import(
      '../locations/mobile-saved-location-application-production'
    );

    const element = RootLayout();

    expect(element.type).toBe(Stack);
    // Dark status-bar content is declared for the current light UI via the native-stack
    // `statusBarStyle` screen option (Android defaults to `light`), not via a new dependency or a
    // second mount effect.
    expect(element.props.screenOptions).toEqual({ statusBarStyle: 'dark' });
    // The root Stack declares two screens. "(tabs)" hides the header so the Tabs navigator owns its
    // own. "locations" hides it too — the screen draws its own "지역 추가" header, and the default
    // one would show the route name — and pads its container with the top inset so that header does
    // not start under the status bar.
    const stackChildren = (
      Array.isArray(element.props.children) ? element.props.children : [element.props.children]
    ).filter(
      (child: unknown): child is { type: unknown; props: Record<string, unknown> } =>
        typeof child === 'object' && child !== null && 'props' in child,
    );
    expect(stackChildren).toHaveLength(2);
    const [tabsScreenElement, locationsScreenElement] = stackChildren;
    expect(tabsScreenElement.type).toBe(Stack.Screen);
    expect(tabsScreenElement.props.name).toBe('(tabs)');
    expect(tabsScreenElement.props.options).toEqual({ headerShown: false });
    expect(locationsScreenElement.type).toBe(Stack.Screen);
    expect(locationsScreenElement.props.name).toBe('locations');
    const locationsOptions = locationsScreenElement.props.options as {
      headerShown: boolean;
      contentStyle: { paddingTop: number; backgroundColor: string };
    };
    expect(locationsOptions.headerShown).toBe(false);
    expect(locationsOptions.contentStyle.paddingTop).toBe(TOP_INSET);
    expect(typeof locationsOptions.contentStyle.backgroundColor).toBe('string');
    expect(useEffectMock).toHaveBeenCalledTimes(1);
    expect(capturedEffects).toHaveLength(1);
    expect(capturedEffects[0]?.deps).toEqual([]);
    expect(mobileSavedLocationHydrationManager.getState()).toEqual({ status: 'NOT_STARTED' });
    expect(mobileSavedLocationApplicationStore.getSnapshot()).toEqual({
      status: 'NOT_STARTED',
      writeStatus: 'IDLE',
    });
    expect(asyncStorageMock.getItem).toHaveBeenCalledTimes(0);
    expect(asyncStorageMock.setItem).toHaveBeenCalledTimes(0);
    expect(asyncStorageMock.removeItem).toHaveBeenCalledTimes(0);
  });
});

// ---------------------------------------------------------------------------
// 5/6/7/8/9/10 — running the captured mount effect hydrates saved locations, then initializes the
// selected-location preference, via the two stable keys, exactly once each across repeated effect
// execution; no write/remove call is ever made; the callback never returns a cleanup function; and
// nothing is logged to the console.
// ---------------------------------------------------------------------------

describe('mount effect execution', () => {
  it('runs saved-location hydration then selected-location initialization exactly once and logs nothing', async () => {
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {});

    const { default: RootLayout } = await import('../app/_layout');
    const { SAVED_LOCATION_PERSISTENCE_KEY, SELECTED_LOCATION_PERSISTENCE_KEY } = await import(
      '../locations'
    );
    const { mobileSavedLocationHydrationManager } = await import(
      '../locations/mobile-saved-location-hydration-production'
    );
    const { mobileSavedLocationApplicationStore } = await import(
      '../locations/mobile-saved-location-application-production'
    );
    const { startMobileLocationApplicationOnce } = await import(
      '../locations/mobile-location-application-startup'
    );

    RootLayout();
    const effect = capturedEffects[0];
    if (effect === undefined) {
      throw new Error('expected RootLayout to have registered exactly one mount effect');
    }

    const cleanupFromFirstRun = effect.callback();
    expect(cleanupFromFirstRun).toBeUndefined();

    // Join the same startup promise the effect kicked off, rather than starting a new one.
    await startMobileLocationApplicationOnce();

    expect(mobileAdsRuntimeStoreMock.start).toHaveBeenCalledTimes(1);
    expect(asyncStorageMock.getItem).toHaveBeenCalledTimes(2);
    expect(asyncStorageMock.getItem).toHaveBeenCalledWith(SAVED_LOCATION_PERSISTENCE_KEY);
    expect(asyncStorageMock.getItem).toHaveBeenCalledWith(SELECTED_LOCATION_PERSISTENCE_KEY);
    expect(mobileSavedLocationHydrationManager.getState()).toEqual({ status: 'EMPTY' });
    expect(mobileSavedLocationApplicationStore.getSnapshot()).toEqual({
      status: 'EMPTY',
      selectedLocationId: null,
      writeStatus: 'IDLE',
    });

    const cleanupFromSecondRun = effect.callback();
    expect(cleanupFromSecondRun).toBeUndefined();
    await startMobileLocationApplicationOnce();

    expect(mobileAdsRuntimeStoreMock.start).toHaveBeenCalledTimes(2);
    expect(asyncStorageMock.getItem).toHaveBeenCalledTimes(2);
    expect(asyncStorageMock.setItem).toHaveBeenCalledTimes(0);
    expect(asyncStorageMock.removeItem).toHaveBeenCalledTimes(0);

    expect(consoleLog).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleInfo).not.toHaveBeenCalled();
  });

  it('does not start selected-location initialization when saved-location hydration fails', async () => {
    asyncStorageMock.getItem.mockRejectedValueOnce(new Error('synthetic storage failure'));

    const { default: RootLayout } = await import('../app/_layout');
    const { mobileSavedLocationApplicationStore } = await import(
      '../locations/mobile-saved-location-application-production'
    );
    const { startMobileLocationApplicationOnce } = await import(
      '../locations/mobile-location-application-startup'
    );

    RootLayout();
    const effect = capturedEffects[0];
    if (effect === undefined) {
      throw new Error('expected RootLayout to have registered exactly one mount effect');
    }
    effect.callback();
    await startMobileLocationApplicationOnce();

    expect(mobileSavedLocationApplicationStore.getSnapshot()).toEqual({
      status: 'ERROR',
      error: { scope: 'SAVED_LOCATIONS', kind: 'STORAGE_READ_FAILED' },
      writeStatus: 'IDLE',
    });
    // Only the one saved-location read was attempted — no selected-location read followed the
    // saved-location failure.
    expect(asyncStorageMock.getItem).toHaveBeenCalledTimes(1);
  });
});
