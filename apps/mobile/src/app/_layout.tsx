import { useEffect } from 'react';
import { Stack } from 'expo-router';

import { mobileAdsRuntimeStore } from '../ads/mobile-ads-runtime-production';
import { startMobileLocationApplicationOnce } from '../locations/mobile-location-application-startup';

export default function RootLayout() {
  useEffect(() => {
    void startMobileLocationApplicationOnce();
    void mobileAdsRuntimeStore.start();
  }, []);

  return (
    // `statusBarStyle: 'dark'` is a declarative expo-router native-stack screen option (defaults to
    // `light` on Android), not a mount effect — it renders no additional startup side effect beyond
    // the single `useEffect` above.
    <Stack screenOptions={{ statusBarStyle: 'dark' }}>
      <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
    </Stack>
  );
}
