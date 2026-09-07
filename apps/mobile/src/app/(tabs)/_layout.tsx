import { Tabs } from 'expo-router';
import { StyleSheet, Text } from 'react-native';

import { useMobileSavedLocations } from '../../locations/use-mobile-saved-locations';
import { useMobileWeatherQueryLifecycle } from '../../weather-query/use-mobile-weather-query-lifecycle';

// Same application blue family used by the other tab screens' ACCENT_COLOR / TEXT_SECONDARY, kept
// as local constants here rather than a shared file (see AGENTS.md on not adding abstractions this
// PR doesn't need).
const TAB_ACTIVE_TINT = '#2F6FED';
const TAB_INACTIVE_TINT = '#5B6472';
const TAB_BAR_BACKGROUND = '#FFFFFF';
const TAB_BAR_BORDER = '#E1E7EF';

/**
 * Sole production owner of the weather-query request/reset lifecycle
 * ({@link useMobileWeatherQueryLifecycle}, see `../../weather-query/use-mobile-weather-query.ts` for
 * why that ownership lives here and not in individual tab screens). Every tab screen may still read
 * the query independently via the read-only `useMobileWeatherQuery` hook.
 */
export default function TabsLayout() {
  const savedLocations = useMobileSavedLocations();
  useMobileWeatherQueryLifecycle(savedLocations);

  return (
    <Tabs
      screenOptions={{
        tabBarActiveTintColor: TAB_ACTIVE_TINT,
        tabBarInactiveTintColor: TAB_INACTIVE_TINT,
        tabBarLabelStyle: styles.tabBarLabel,
        tabBarStyle: styles.tabBar,
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: '오늘',
          headerShown: false,
          tabBarIcon: ({ color, focused }) => (
            <Text style={[styles.tabBarIcon, { color, fontWeight: focused ? '700' : '500' }]}>
              오
            </Text>
          ),
        }}
      />
      <Tabs.Screen
        name="hourly"
        options={{
          title: '예보',
          headerShown: false,
          tabBarIcon: ({ color, focused }) => (
            <Text style={[styles.tabBarIcon, { color, fontWeight: focused ? '700' : '500' }]}>
              예
            </Text>
          ),
        }}
      />
      <Tabs.Screen
        name="lifestyle"
        options={{
          title: '생활날씨',
          headerShown: false,
          tabBarIcon: ({ color, focused }) => (
            <Text style={[styles.tabBarIcon, { color, fontWeight: focused ? '700' : '500' }]}>
              생
            </Text>
          ),
        }}
      />
      <Tabs.Screen
        name="details"
        options={{
          title: '상세기상',
          headerShown: false,
          tabBarIcon: ({ color, focused }) => (
            <Text style={[styles.tabBarIcon, { color, fontWeight: focused ? '700' : '500' }]}>
              상
            </Text>
          ),
        }}
      />
      <Tabs.Screen
        name="settings"
        options={{
          title: '설정',
          headerShown: false,
          tabBarIcon: ({ color, focused }) => (
            <Text style={[styles.tabBarIcon, { color, fontWeight: focused ? '700' : '500' }]}>
              설
            </Text>
          ),
        }}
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
  tabBarIcon: {
    fontSize: 20,
  },
});
