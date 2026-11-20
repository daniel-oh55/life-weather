# Life Weather

대한민국 사용자를 위한 생활밀착형 날씨 앱입니다. 기상청과 에어코리아 데이터를 우산, 옷차림,
마스크, 빨래 같은 생활 속 결정에 바로 쓸 수 있는 정보로 바꿔 보여줍니다. Android와 Google
Play를 우선합니다.

## 현재 단계

1.0 범위의 기능 코드는 끝났고 스토어 출시 준비 단계입니다. 남은 일과 확인이 필요한 것은
[`docs/PROJECT_STATE.md`](docs/PROJECT_STATE.md)에 있습니다.

1.0에 들어 있는 것:

- 지역 검색과 여러 저장 지역
- 기상청 현재 날씨, 시간별·단기 예보, 일별 예보
- 에어코리아 현재 PM10/PM2.5
- 오늘 / 시간별 / 생활날씨 / 상세기상 / 설정 화면
- 생활 정책 4개(우산, 옷차림, 마스크, 빨래)
- AdMob 배너 1개와 광고 동의 처리

위젯, GPS 현재 위치, 중기예보, 기상특보, 푸시 알림 등은 1.1 이후입니다.

## 기술 스택

- **런타임/패키지 매니저**: Node.js 22.x, pnpm 11.x (pnpm workspace)
- **모바일**: Expo SDK 57, React Native 0.86, Expo Router, `expo-dev-client`(개발용 빌드),
  TypeScript strict
- **API**: Hono, Vercel 배포, TypeScript strict
- **테스트**: Vitest

## 디렉터리 구조

```
apps/
  mobile/    # Expo 모바일 앱
  api/       # Hono API (Vercel 배포 대상)
packages/
  contracts/         # 모바일-API 공유 요청/응답 계약
  weather-core/      # 날씨 코드 정규화와 기상 도메인 계산
  lifestyle-engine/  # 생활 날씨 정책(우산/옷차림/마스크/빨래)
  config/            # 비밀이 아닌 공유 설정
docs/        # 영역별 설계·계약 문서
```

## 설치

```bash
pnpm install
```

설치 직후 `postinstall`이 공유 패키지(`contracts`, `weather-core`)를 컴파일해 `dist/`를 만듭니다.
`dist/`는 Git에 commit하지 않습니다.

## 개발 명령

```bash
pnpm dev:mobile   # Expo 개발 서버 (--dev-client)
pnpm dev:api      # 공유 패키지 빌드 후 API 로컬 서버 (vercel dev)
```

## 검사 명령

```bash
pnpm check        # 공유 패키지 빌드 → verify → lint → typecheck → test
pnpm lint
pnpm typecheck    # 공유 패키지를 먼저 빌드한 뒤 타입 검사
pnpm test         # 공유 패키지를 먼저 빌드한 뒤 테스트
```

모바일 코드를 바꿨다면 CI와 같은 Android JS export 검증도 실행합니다.

```bash
pnpm --filter @life-weather/mobile run export:android:check
```

## API 키 보안 원칙

- 기상청·에어코리아 키는 `apps/api`에서만 씁니다. 모바일 앱과 공유 패키지에는 넣지 않습니다.
- 실제 키 값은 commit하지 않습니다. `apps/api/.env.example`에는 변수명만 있습니다.
- `.env`, `.env.local`, `.env.*.local`은 Git에서 제외됩니다.

## 문서

- [작업 규칙](AGENTS.md)
- [현재 상태와 남은 일](docs/PROJECT_STATE.md)
- [제품 범위](docs/product-scope.md)
- [아키텍처](docs/architecture.md)
- [개발 가이드](docs/development.md)
- [Android 1.0 출시와 AdMob](docs/android-1.0-release-admob.md)
