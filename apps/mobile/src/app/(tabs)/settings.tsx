import Constants from 'expo-constants';
import { useRouter } from 'expo-router';
import { Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { isValidHttpsUrl } from '../../ads/android-release-config';
import { mobileAdsRuntimeStore } from '../../ads/mobile-ads-runtime-production';
import { useMobileAdsRuntime } from '../../ads/use-mobile-ads-runtime';

const APP_NAME_FALLBACK = 'Life Weather';
const APP_VERSION_FALLBACK = '확인 불가';

// Same application palette used by the other tab screens' local PAGE_BACKGROUND / CARD_BACKGROUND /
// ACCENT_COLOR constants, kept local here rather than a shared file (see AGENTS.md on not adding
// abstractions this PR doesn't need).
const PAGE_BACKGROUND = '#EEF2F7';
const CARD_BACKGROUND = '#FFFFFF';
const TEXT_PRIMARY = '#16202B';
const TEXT_SECONDARY = '#5B6472';
const BORDER_COLOR = '#E1E7EF';
const ACCENT_COLOR = '#2F6FED';

function resolveAppName(): string {
  return Constants.expoConfig?.name ?? APP_NAME_FALLBACK;
}

function resolveAppVersion(): string {
  const version = Constants.expoConfig?.version;
  return version ? version : APP_VERSION_FALLBACK;
}

function openPrivacyPolicy(url: string): void {
  // Never let a raw URL-opening exception (e.g. no handler for the scheme) surface to the user.
  void Linking.openURL(url).catch(() => {});
}

export default function SettingsScreen() {
  const router = useRouter();
  const adsRuntime = useMobileAdsRuntime();
  const configuredPrivacyPolicyUrl = process.env.EXPO_PUBLIC_PRIVACY_POLICY_URL;
  const privacyPolicyUrl = isValidHttpsUrl(configuredPrivacyPolicyUrl)
    ? configuredPrivacyPolicyUrl
    : null;
  const privacyPolicyDisabled = privacyPolicyUrl === null;

  function handleAddLocation(): void {
    router.push('/locations');
  }

  function handlePrivacyPolicyPress(): void {
    if (privacyPolicyUrl !== null) {
      openPrivacyPolicy(privacyPolicyUrl);
    }
  }

  function handlePrivacyOptionsPress(): void {
    void mobileAdsRuntimeStore.openPrivacyOptions();
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.scrollContent}>
      <View style={styles.page}>
        <Text accessibilityRole="header" style={styles.title}>
          설정
        </Text>

        <View style={styles.card}>
          <Text accessibilityRole="header" style={styles.cardTitle}>
            지역
          </Text>
          <Text style={styles.cardBody}>새 지역은 지역 검색 화면에서 추가할 수 있습니다.</Text>
          <Text style={styles.cardBody}>
            저장한 지역의 선택과 삭제는 오늘, 시간별, 생활날씨, 상세기상 화면 상단의 지역 버튼에서 할
            수 있습니다.
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="지역 추가"
            onPress={handleAddLocation}
            style={styles.primaryButton}
          >
            <Text style={styles.primaryButtonLabel}>지역 추가</Text>
          </Pressable>
        </View>

        <View style={styles.card}>
          <Text accessibilityRole="header" style={styles.cardTitle}>
            단위
          </Text>
          <Text style={styles.cardBody}>현재 다음 단위를 사용합니다.</Text>
          <Text style={styles.cardBody}>기온: 섭씨(°C)</Text>
          <Text style={styles.cardBody}>강수량: 밀리미터(mm)</Text>
          <Text style={styles.cardBody}>적설: 센티미터(cm)</Text>
          <Text style={styles.cardBody}>풍속: 미터/초(m/s)</Text>
        </View>

        <View style={styles.card}>
          <Text accessibilityRole="header" style={styles.cardTitle}>
            데이터 출처
          </Text>
          <Text style={styles.cardBody}>날씨 정보: 기상청</Text>
          <Text style={styles.cardBody}>지역 검색 자료: 기상청_단기예보 조회서비스</Text>
          <Text style={styles.cardBody}>지역 검색 자료 이용조건: 공공저작물 출처표시 제1유형</Text>
          <Text style={styles.cardBody}>대기질: 에어코리아</Text>
        </View>

        <View style={styles.card}>
          <Text accessibilityRole="header" style={styles.cardTitle}>
            개인정보 및 광고
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="개인정보 처리방침"
            disabled={privacyPolicyDisabled}
            onPress={handlePrivacyPolicyPress}
            style={[styles.secondaryButton, privacyPolicyDisabled && styles.secondaryButtonDisabled]}
          >
            <Text
              style={[
                styles.secondaryButtonLabel,
                privacyPolicyDisabled && styles.secondaryButtonLabelDisabled,
              ]}
            >
              개인정보 처리방침
            </Text>
          </Pressable>
          {privacyPolicyDisabled ? (
            <Text style={styles.cardBody}>개인정보 처리방침 주소가 아직 설정되지 않았습니다.</Text>
          ) : null}
          {adsRuntime.privacyOptionsRequired ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="광고 개인정보 선택 관리"
              onPress={handlePrivacyOptionsPress}
              style={styles.secondaryButton}
            >
              <Text style={styles.secondaryButtonLabel}>광고 개인정보 선택 관리</Text>
            </Pressable>
          ) : null}
        </View>

        <View style={styles.card}>
          <Text accessibilityRole="header" style={styles.cardTitle}>
            앱 정보
          </Text>
          <Text style={styles.cardBody}>{`앱 이름: ${resolveAppName()}`}</Text>
          <Text style={styles.cardBody}>{`버전: ${resolveAppVersion()}`}</Text>
        </View>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: PAGE_BACKGROUND,
  },
  scrollContent: {
    flexGrow: 1,
    alignItems: 'center',
    paddingTop: 20,
    paddingBottom: 32,
  },
  page: {
    width: '100%',
    maxWidth: 480,
    paddingHorizontal: 18,
    gap: 16,
  },
  title: {
    fontSize: 26,
    fontWeight: '700',
    color: TEXT_PRIMARY,
  },
  card: {
    backgroundColor: CARD_BACKGROUND,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: BORDER_COLOR,
    padding: 16,
    gap: 10,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: TEXT_PRIMARY,
  },
  cardBody: {
    fontSize: 14,
    color: TEXT_SECONDARY,
    flexShrink: 1,
    flexWrap: 'wrap',
  },
  primaryButton: {
    minHeight: 48,
    minWidth: 48,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: ACCENT_COLOR,
    borderRadius: 10,
    paddingHorizontal: 20,
    alignSelf: 'flex-start',
  },
  primaryButtonLabel: {
    fontSize: 15,
    color: '#FFFFFF',
    fontWeight: '600',
  },
  secondaryButton: {
    minHeight: 48,
    minWidth: 48,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: ACCENT_COLOR,
    borderRadius: 10,
    paddingHorizontal: 16,
    alignSelf: 'flex-start',
  },
  secondaryButtonLabel: {
    fontSize: 15,
    color: ACCENT_COLOR,
    fontWeight: '600',
  },
  secondaryButtonDisabled: {
    borderColor: BORDER_COLOR,
    opacity: 0.6,
  },
  secondaryButtonLabelDisabled: {
    color: TEXT_SECONDARY,
  },
});
