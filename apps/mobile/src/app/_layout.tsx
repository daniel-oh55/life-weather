import { useEffect } from 'react';
import { Stack } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { mobileAdsRuntimeStore } from '../ads/mobile-ads-runtime-production';
import { startMobileLocationApplicationOnce } from '../locations/mobile-location-application-startup';

/** The page background the location-search screen paints; also shown behind the status bar. */
const PAGE_BACKGROUND = '#EEF2F7';

export default function RootLayout() {
  useEffect(() => {
    void startMobileLocationApplicationOnce();
    void mobileAdsRuntimeStore.start();
  }, []);
  const insets = useSafeAreaInsets();

  return (
    // `statusBarStyle: 'dark'` is a declarative expo-router native-stack screen option (defaults to
    // `light` on Android), not a mount effect — it renders no additional startup side effect beyond
    // the single `useEffect` above.
    <Stack screenOptions={{ statusBarStyle: 'dark' }}>
      <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
      {/*
        The location-search screen draws its own "지역 추가" header and back control, so the
        navigator's header (which would show the route name, "locations") is hidden. With no header
        the screen would start under the status bar, so the top inset is applied to its container.
      */}
      <Stack.Screen
        name="locations"
        options={{
          headerShown: false,
          contentStyle: { backgroundColor: PAGE_BACKGROUND, paddingTop: insets.top },
        }}
      />
    </Stack>
  );
}
