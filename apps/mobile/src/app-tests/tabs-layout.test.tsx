import { beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// `react-native` ships Flow syntax this Vitest/Rolldown setup cannot parse, so it is replaced with
// a minimal marker `Text` component and a `StyleSheet.create` passthrough, matching the other
// app-tests files (e.g. `index.test.tsx`).
// ---------------------------------------------------------------------------

const MockText = vi.hoisted(() => function MockText(): null {
  return null;
});

vi.mock('react-native', () => ({
  Text: MockText,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));

// ---------------------------------------------------------------------------
// `expo-router`'s `Tabs` is replaced with a minimal marker component (plus a `.Screen`
// sub-component) so the test can assert the declared tab routes and their options without loading
// real navigation.
// ---------------------------------------------------------------------------

const MockTabs = vi.hoisted(() => {
  function MockTabs(): null {
    return null;
  }
  MockTabs.Screen = function MockTabsScreen(): null {
    return null;
  };
  return MockTabs;
});

vi.mock('expo-router', () => ({
  Tabs: MockTabs,
}));

// ---------------------------------------------------------------------------
// The saved-location subscription hook and the weather-query lifecycle hook are replaced with
// call-recording mocks: this layout test verifies only *that* the layout reads the saved-location
// snapshot exactly once and hands that exact reference to the lifecycle hook exactly once — never
// the hooks' own subscription/lifecycle behavior (covered by their own dedicated test files), and
// never real storage/native I/O.
// ---------------------------------------------------------------------------

const savedLocationsSnapshot = { status: 'NOT_STARTED', writeStatus: 'IDLE' } as const;

const useMobileSavedLocationsMock = vi.hoisted(() => vi.fn());
const useMobileWeatherQueryLifecycleMock = vi.hoisted(() => vi.fn());

vi.mock('../locations/use-mobile-saved-locations', () => ({
  useMobileSavedLocations: useMobileSavedLocationsMock,
}));

vi.mock('../weather-query/use-mobile-weather-query-lifecycle', () => ({
  useMobileWeatherQueryLifecycle: useMobileWeatherQueryLifecycleMock,
}));

interface ElementLike {
  readonly type: unknown;
  readonly props: Record<string, unknown>;
}

function isElement(node: unknown): node is ElementLike {
  return typeof node === 'object' && node !== null && 'type' in node && 'props' in node;
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  useMobileSavedLocationsMock.mockReturnValue(savedLocationsSnapshot);
  useMobileWeatherQueryLifecycleMock.mockReturnValue(undefined);
});

describe('(tabs) layout', () => {
  it('returns Tabs with exactly the 5 documented routes and their Korean titles, no side effects', async () => {
    const { default: TabsLayout } = await import('../app/(tabs)/_layout');
    const { Tabs } = await import('expo-router');

    const element = TabsLayout();

    expect(element.type).toBe(Tabs);

    const rawChildren = element.props.children;
    const children: unknown[] = Array.isArray(rawChildren) ? rawChildren : [rawChildren];
    const screens = children.filter(isElement);

    expect(screens).toHaveLength(5);
    expect(screens.every((screen) => screen.type === Tabs.Screen)).toBe(true);

    const optionsByName = new Map(
      screens.map((screen) => [screen.props.name as string, screen.props.options]),
    );
    expect([...optionsByName.keys()]).toEqual(['index', 'hourly', 'lifestyle', 'details', 'settings']);
    expect(optionsByName.get('index')).toMatchObject({ title: '오늘', headerShown: false });
    expect(optionsByName.get('hourly')).toMatchObject({ title: '예보', headerShown: false });
    expect(optionsByName.get('lifestyle')).toMatchObject({ title: '생활날씨', headerShown: false });
    expect(optionsByName.get('details')).toMatchObject({ title: '상세기상', headerShown: false });
    // Settings now hides its own navigator header too, so the screen's own "설정" heading is the
    // only visible title (no more duplicate header).
    expect(optionsByName.get('settings')).toMatchObject({ title: '설정', headerShown: false });
  });

  it('gives every one of the 5 tabs a distinct icon presentation and a shared active/inactive tint', async () => {
    const { default: TabsLayout } = await import('../app/(tabs)/_layout');
    const { Tabs } = await import('expo-router');

    const element = TabsLayout();

    // Active/inactive tint is configured once, shared by every tab (icon + label).
    const screenOptions = element.props.screenOptions as Record<string, unknown>;
    expect(typeof screenOptions.tabBarActiveTintColor).toBe('string');
    expect(typeof screenOptions.tabBarInactiveTintColor).toBe('string');
    expect(screenOptions.tabBarActiveTintColor).not.toBe(screenOptions.tabBarInactiveTintColor);

    const rawChildren = element.props.children;
    const children: unknown[] = Array.isArray(rawChildren) ? rawChildren : [rawChildren];
    const screens = children.filter(isElement).filter((screen) => screen.type === Tabs.Screen);

    expect(screens).toHaveLength(5);
    // Every route supplies its own tabBarIcon function (no shared/default icon, no missing icon).
    for (const screen of screens) {
      expect(typeof (screen.props.options as Record<string, unknown>).tabBarIcon).toBe('function');
    }

    // Each route's icon renders a visibly distinct glyph — no two tabs share the same icon.
    const glyphs = screens.map((screen) => {
      const tabBarIcon = (screen.props.options as Record<string, unknown>).tabBarIcon as (
        props: { color: string; focused: boolean },
      ) => { props: { children: unknown } };
      const iconElement = tabBarIcon({ color: '#000000', focused: false });
      return iconElement.props.children;
    });
    expect(new Set(glyphs).size).toBe(5);
  });

  it('reads useMobileSavedLocations() exactly once and hands the exact snapshot to the lifecycle hook exactly once', async () => {
    const { default: TabsLayout } = await import('../app/(tabs)/_layout');

    TabsLayout();

    expect(useMobileSavedLocationsMock).toHaveBeenCalledTimes(1);
    expect(useMobileWeatherQueryLifecycleMock).toHaveBeenCalledTimes(1);
    expect(useMobileWeatherQueryLifecycleMock).toHaveBeenCalledWith(savedLocationsSnapshot);
  });

  it('performs no I/O merely by being imported', async () => {
    await import('../app/(tabs)/_layout');

    expect(useMobileSavedLocationsMock).toHaveBeenCalledTimes(0);
    expect(useMobileWeatherQueryLifecycleMock).toHaveBeenCalledTimes(0);
  });
});
