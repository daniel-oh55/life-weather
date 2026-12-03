import { useState } from 'react';
import { useRouter } from 'expo-router';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import type { KmaKoreanLocationCatalogEntry } from '../locations/catalog/kma-korean-location-catalog';
import { createSavedLocationCandidateFromKmaCatalogEntry } from '../locations/kma-korean-location-candidate';
import { searchKmaKoreanLocations } from '../locations/kma-korean-location-search';
import { mobileSavedLocationApplicationStore } from '../locations/mobile-saved-location-application-production';
import { useMobileSavedLocations } from '../locations/use-mobile-saved-locations';

/** Fixed, non-revealing add-failure copy — never the raw error kind, id, coordinate, or grid. */
const ADD_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  DUPLICATE_LOCATION_ID: '이미 저장된 지역입니다.',
  WRITE_IN_PROGRESS: '저장 중입니다.',
};
const GENERIC_ADD_ERROR_MESSAGE = '지역을 저장하지 못했습니다.';

/** The search only runs from two characters; shorter input gets the hint instead of "no results". */
const MINIMUM_QUERY_LENGTH = 2;

const SEARCH_HINT_MESSAGE = '시·군·구나 동 이름을 두 글자 이상 입력하세요.';
const SEARCH_HINT_EXAMPLE = '예: 종로구, 해운대, 서귀포';
const NO_RESULTS_MESSAGE = '검색 결과가 없습니다. 다른 이름으로 검색해 보세요.';

function describeAddError(kind: string): string {
  return ADD_ERROR_MESSAGES[kind] ?? GENERIC_ADD_ERROR_MESSAGE;
}

/** Whether the typed text is long enough for the catalog search to run (whitespace ignored). */
function isSearchableQuery(query: string): boolean {
  return query.replace(/\s+/g, '').length >= MINIMUM_QUERY_LENGTH;
}

/**
 * KMA Korean location search screen ("지역 추가").
 *
 * Searches only the static local catalog (`searchKmaKoreanLocations`) — no network or storage read
 * happens while typing. Adding a result maps it to a saved-location candidate
 * (`createSavedLocationCandidateFromKmaCatalogEntry`) and persists it through the existing
 * application store's `add()`, which alone owns duplicate detection, the `SAVING` write dimension,
 * and the actual write to device storage.
 *
 * This is the first screen a new user works with, so it carries its own header (the navigator's
 * header is hidden for this route), a hint before a search can run, and an explicit message when a
 * search finds nothing. Every colour is set explicitly — nothing depends on the system theme.
 */
export default function LocationSearchScreen() {
  const router = useRouter();
  const savedLocations = useMobileSavedLocations();
  const isSaving = savedLocations.writeStatus === 'SAVING';

  const [query, setQuery] = useState('');
  const [addErrorMessage, setAddErrorMessage] = useState<string | null>(null);

  // Recomputed on every render rather than memoized: the catalog search is a synchronous, cheap
  // in-memory scan (no I/O), so there is no expensive work here to cache.
  const searchResult = searchKmaKoreanLocations(query);
  const results: readonly KmaKoreanLocationCatalogEntry[] = searchResult.ok
    ? searchResult.locations
    : [];
  const searchable = isSearchableQuery(query);

  function handleQueryChange(next: string): void {
    setQuery(next);
    // Clear a prior add failure once the user starts a new search — not a shared error framework,
    // just this screen's own local presentation state.
    setAddErrorMessage(null);
  }

  async function handleAdd(entry: KmaKoreanLocationCatalogEntry): Promise<void> {
    setAddErrorMessage(null);

    const candidateResult = createSavedLocationCandidateFromKmaCatalogEntry(entry);
    if (!candidateResult.ok) {
      setAddErrorMessage(GENERIC_ADD_ERROR_MESSAGE);
      return;
    }

    const addResult = await mobileSavedLocationApplicationStore.add(candidateResult.candidate);
    if (!addResult.ok) {
      setAddErrorMessage(describeAddError(addResult.error.kind));
      return;
    }

    router.back();
  }

  return (
    <View style={styles.screen}>
      <View style={styles.page}>
        <View style={styles.header}>
          <Text accessibilityRole="header" style={styles.title}>
            지역 추가
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="뒤로 가기"
            onPress={() => router.back()}
            style={styles.backButton}
          >
            <Text style={styles.backButtonLabel}>뒤로</Text>
          </Pressable>
        </View>

        <TextInput
          accessibilityLabel="지역 검색어 입력"
          placeholder="지역명을 입력하세요"
          placeholderTextColor={TEXT_PLACEHOLDER}
          value={query}
          onChangeText={handleQueryChange}
          autoCorrect={false}
          autoFocus
          returnKeyType="search"
          style={styles.input}
        />

        {addErrorMessage !== null ? (
          <View style={styles.errorNotice}>
            <Text style={styles.errorNoticeText}>{addErrorMessage}</Text>
          </View>
        ) : null}

        {!searchable ? (
          <View style={styles.messageCard}>
            <Text style={styles.messageText}>{SEARCH_HINT_MESSAGE}</Text>
            <Text style={styles.messageExample}>{SEARCH_HINT_EXAMPLE}</Text>
          </View>
        ) : null}

        {searchable && results.length === 0 ? (
          <View style={styles.messageCard}>
            <Text style={styles.messageText}>{NO_RESULTS_MESSAGE}</Text>
          </View>
        ) : null}

        {/*
          The result list is scrollable: a query can return up to the search default of 30 rows, which
          overflows the viewport. `keyboardShouldPersistTaps="handled"` keeps the first tap on an
          "추가" control working while the keyboard is still open, instead of being swallowed by the
          keyboard dismissal. A plain ScrollView is enough at this size — no virtualization needed.
        */}
        <ScrollView
          style={styles.results}
          contentContainerStyle={styles.list}
          keyboardShouldPersistTaps="handled"
        >
          {results.map((entry) => (
            <View key={entry.id} style={styles.row}>
              <Text style={styles.rowLabel}>{entry.fullName}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${entry.fullName} 추가`}
                disabled={isSaving}
                onPress={() => {
                  void handleAdd(entry);
                }}
                style={isSaving ? styles.addButtonDisabled : styles.addButton}
              >
                <Text style={styles.addButtonLabel}>추가</Text>
              </Pressable>
            </View>
          ))}
        </ScrollView>
      </View>
    </View>
  );
}

// The same application palette the tab screens use, kept as local constants like theirs.
const PAGE_BACKGROUND = '#EEF2F7';
const CARD_BACKGROUND = '#FFFFFF';
const TEXT_PRIMARY = '#16202B';
const TEXT_SECONDARY = '#5B6472';
const TEXT_PLACEHOLDER = '#8A93A0';
const BORDER_COLOR = '#E1E7EF';
const ACCENT_COLOR = '#2F6FED';
const ERROR_BACKGROUND = '#FDECEC';
const ERROR_BORDER = '#F3B9B9';
const ERROR_TEXT = '#8F1D1D';

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: PAGE_BACKGROUND,
    alignItems: 'center',
  },
  page: {
    flex: 1,
    width: '100%',
    maxWidth: 480,
    paddingHorizontal: 18,
    paddingTop: 20,
    gap: 14,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  title: {
    fontSize: 26,
    fontWeight: '700',
    color: TEXT_PRIMARY,
  },
  backButton: {
    minHeight: 48,
    minWidth: 48,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  backButtonLabel: {
    fontSize: 15,
    fontWeight: '600',
    color: ACCENT_COLOR,
  },
  input: {
    minHeight: 52,
    backgroundColor: CARD_BACKGROUND,
    borderWidth: 1,
    borderColor: BORDER_COLOR,
    borderRadius: 12,
    paddingHorizontal: 14,
    fontSize: 16,
    color: TEXT_PRIMARY,
  },
  messageCard: {
    backgroundColor: CARD_BACKGROUND,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: BORDER_COLOR,
    padding: 16,
    gap: 6,
  },
  messageText: {
    fontSize: 15,
    color: TEXT_PRIMARY,
  },
  messageExample: {
    fontSize: 14,
    color: TEXT_SECONDARY,
  },
  errorNotice: {
    backgroundColor: ERROR_BACKGROUND,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: ERROR_BORDER,
    paddingVertical: 12,
    paddingHorizontal: 14,
  },
  errorNoticeText: {
    fontSize: 14,
    color: ERROR_TEXT,
  },
  results: {
    flex: 1,
  },
  list: {
    gap: 8,
    paddingBottom: 24,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    backgroundColor: CARD_BACKGROUND,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: BORDER_COLOR,
    paddingLeft: 16,
    paddingRight: 8,
    paddingVertical: 4,
  },
  rowLabel: {
    flexShrink: 1,
    fontSize: 16,
    color: TEXT_PRIMARY,
  },
  addButton: {
    minHeight: 48,
    minWidth: 64,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  // The same touch target, dimmed while a save is in flight.
  addButtonDisabled: {
    minHeight: 48,
    minWidth: 64,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    opacity: 0.4,
  },
  addButtonLabel: {
    fontSize: 15,
    fontWeight: '700',
    color: ACCENT_COLOR,
  },
});
