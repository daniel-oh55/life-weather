import Ionicons from '@expo/vector-icons/Ionicons';
import { Tabs } from 'expo-router';
import { StyleSheet, type ColorValue } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useMobileSavedLocations } from '../../locations/use-mobile-saved-locations';
import { useMobileWeatherQueryLifecycle } from '../../weather-query/use-mobile-weather-query-lifecycle';

// Same application blue family used by the other tab screens' ACCENT_COLOR / TEXT_SECONDARY, kept
// as local constants here rather than a shared file.
const TAB_ACTIVE_TINT = '#2F6FED';
const TAB_INACTIVE_TINT = '#5B6472';
const TAB_BAR_BACKGROUND = '#FFFFFF';
const TAB_BAR_BORDER = '#E1E7EF';
/** The page background every tab screen paints; also shown behind the status bar. */
const SCENE_BACKGROUND = '#EEF2F7';

type IoniconName = keyof typeof Ionicons.glyphMap;

/** One icon per tab: an outline while inactive, the filled variant of the same shape when active. */
const TAB_ICONS = {
  index: { active: 'partly-sunny', inactive: 'partly-sunny-outline' },
  hourly: { active: 'calendar', inactive: 'calendar-outline' },
  lifestyle: { active: 'umbrella', inactive: 'umbrella-outline' },
  details: { active: 'speedometer', inactive: 'speedometer-outline' },
  settings: { active: 'settings', inactive: 'settings-outline' },
} as const satisfies Record<string, { readonly active: IoniconName; readonly inactive: IoniconName }>;

interface TabBarIconProps {
  readonly color: ColorValue;
  readonly focused: boolean;
  readonly size: number;
}

/** The `tabBarIcon` renderer for one tab route. The navigator supplies the tint and size. */
function tabBarIconFor(route: keyof typeof TAB_ICONS) {
  return function TabBarIcon({ color, focused, size }: TabBarIconProps) {
    return (
      <Ionicons
        name={focused ? TAB_ICONS[route].active : TAB_ICONS[route].inactive}
        size={size}
        color={color}
      />
    );
  };
}

/**
 * Sole production owner of the weather-query request/reset lifecycle
 * ({@link useMobileWeatherQueryLifecycle}, see `../../weather-query/use-mobile-weather-query.ts` for
 * why that ownership lives here and not in individual tab screens). Every tab screen may still read
 * the query independently via the read-only `useMobileWeatherQuery` hook.
 *
 * It also keeps every tab screen clear of the status bar. The app draws edge to edge and the tab
 * screens hide the navigator header, so without this their own titles would sit under the clock and
 * battery icons. The top inset is applied once here, to the scene container, instead of in each
 * screen.
 */
export default function TabsLayout() {
  const savedLocations = useMobileSavedLocations();
  useMobileWeatherQueryLifecycle(savedLocations);
  const insets = useSafeAreaInsets();

  return (
    <Tabs
      screenOptions={{
        tabBarActiveTintColor: TAB_ACTIVE_TINT,
        tabBarInactiveTintColor: TAB_INACTIVE_TINT,
        tabBarLabelStyle: styles.tabBarLabel,
        tabBarStyle: styles.tabBar,
        sceneStyle: { backgroundColor: SCENE_BACKGROUND, paddingTop: insets.top },
      }}
    >
      <Tabs.Screen
        name="index"
        options={{ title: '오늘', headerShown: false, tabBarIcon: tabBarIconFor('index') }}
      />
      <Tabs.Screen
        name="hourly"
        options={{ title: '예보', headerShown: false, tabBarIcon: tabBarIconFor('hourly') }}
      />
      <Tabs.Screen
        name="lifestyle"
        options={{ title: '생활날씨', headerShown: false, tabBarIcon: tabBarIconFor('lifestyle') }}
      />
      <Tabs.Screen
        name="details"
        options={{ title: '상세기상', headerShown: false, tabBarIcon: tabBarIconFor('details') }}
      />
      <Tabs.Screen
        name="settings"
        options={{ title: '설정', headerShown: false, tabBarIcon: tabBarIconFor('settings') }}
      />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  tabBar: {
    backgroundColor: TAB_BAR_BACKGROUND,
    borderTopColor: TAB_BAR_BORDER,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  tabBarLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
});
