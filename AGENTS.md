# Life Weather 작업 규칙

이 저장소는 Owner 한 명과 AI 작업자 한 명(기본: Claude Code)이 직접 대화하며 작업합니다.
별도의 기획 담당 모델, 지시문 전달 단계, 모델 간 교차 리뷰는 두지 않습니다.

## 시작할 때

- [`docs/PROJECT_STATE.md`](docs/PROJECT_STATE.md)를 읽습니다. 한 페이지입니다.
- 그다음에는 작업과 직접 관련된 코드와 `docs/` 문서만 읽습니다. `docs/`의 영역별 문서는 필요할
  때 찾아보는 참고 자료이며, 매번 읽는 문서가 아닙니다.
- 사실은 코드, git 기록, GitHub PR과 CI에서 확인합니다. 문서와 코드가 다르면 코드가 맞고,
  문서를 고칩니다.
- 저장소를 보면 알 수 있는 것은 Owner에게 묻지 않습니다.

## 작업 방식

- `main`을 직접 수정하지 않습니다. 브랜치에서 작업하고, PR을 열고, CI가 통과한 뒤 Owner가
  승인하면 병합합니다.
- PR 하나는 Owner가 결과를 확인할 수 있는 한 단위입니다(화면 하나, 기능 하나, 출시 준비 한
  단계). 계층마다 PR을 따로 만들지 않습니다.
- 요청받은 범위만 바꿉니다. 범위 밖 리팩터링, 새 dependency, "하는 김에" 작업을 넣지 않습니다.
  필요해 보이면 먼저 말합니다.
- 문제는 원인이 있는 계층에서 고칩니다. 증상을 가리기 위한 새 상태, wrapper, manager를 만들지
  않습니다. 기존 구조로 해결되면 새 추상화를 추가하지 않습니다.
- 이미 정해진 결정은 저장소 근거와 충돌하지 않는 한 다시 논의하지 않습니다.

## 문서

- 동작이 바뀌면 관련 문서 한 곳과 `docs/PROJECT_STATE.md`를 고칩니다.
- PR별 서술을 문서에 쌓지 않습니다. 이력은 git 기록과 GitHub PR에 남습니다.
- `docs/PROJECT_STATE.md`는 한 페이지를 유지합니다. 끝난 항목은 지우거나 한 줄로 줄입니다.

## 테스트와 검사

- 테스트는 구현 세부가 아니라 공개 동작을 검증하고, 변경 크기에 비례해서 씁니다.
- 테스트를 삭제하거나 완화해서 CI를 통과시키지 않습니다.
- mock이나 import 순서 때문에 대상 코드를 실행하지 않고도 통과하는 테스트를 쓰지 않습니다.
- 테스트를 위해 production 코드에 전용 export나 분기를 추가하지 않습니다.
- 실제 외부 API 호출로 테스트를 대신하지 않습니다.

PR을 올리기 전에 실행합니다.

```bash
pnpm check
```

모바일 코드를 바꿨다면 추가로 실행합니다.

```bash
pnpm --filter @life-weather/mobile run export:android:check
```

- 문서만 바꾼 경우에는 링크 확인과 CI 결과로 충분합니다.
- `contracts`와 `weather-core`는 컴파일된 `dist`를 진입점으로 씁니다. `dist`를 직접 고치거나
  commit하지 않고, 검사 명령이 먼저 빌드하는 구조(`postinstall`, `build:api-runtime-packages`)를
  우회하지 않습니다.

## 조심할 영역

아래를 바꿀 때는 먼저 무엇을 왜 바꾸는지 Owner에게 말하고, 해당 `docs/` 문서를 읽은 뒤
진행합니다. 여기서 실수하면 조용히 잘못된 날씨가 나가거나 빌드와 배포가 깨집니다.

- `packages/contracts/`와 `CONTRACT_VERSION` — 모바일과 API 사이의 요청·응답 계약
- `apps/api/src/providers/`, `services/`, `composition/` — 기상청·에어코리아 요청과 응답 처리,
  발표 시각 선택, 대체 예보 선택
- `apps/api/src/routes/`, `presenters/`, `index.ts`, `api-app.ts` — 운영 경로와 오류 응답
- `packages/weather-core/`의 기상청 예보 종류·발표 시각·지역 정책
- `packages/lifestyle-engine/`의 정책 기준값과 판정 의미
- `apps/mobile/src/locations/`의 저장 지역 저장소와 불러오기 경계
  (`docs/mobile-saved-location-*.md`)
- package `exports`, 빌드 스크립트, `apps/api/tsconfig.json`, Vercel 설정
- `apps/mobile/app.config.ts`, `eas.json`, `src/ads/`의 광고·동의 처리, `.env.example`의 변수명
- 위치 권한, 좌표의 저장·전송

## Owner 승인이 필요한 일

아래는 그때마다 대화에서 승인을 받고 실행합니다. 이전 승인을 다음 작업에 이어 쓰지 않습니다.

- PR 병합, force-push, 기록 재작성
- Vercel 배포와 환경변수·도메인 변경
- EAS 빌드와 제출
- 실제 기상청·에어코리아 호출
- 실제 사용자·기기 위치를 쓰는 테스트

아래는 Owner가 직접 합니다. 작업자는 입력할 내용과 순서를 준비합니다.

- 로그인, 비밀번호와 API 키 입력
- Play Console, AdMob 등 외부 콘솔에서의 등록과 설정

## 비밀과 운영 값

commit하거나 출력하지 않습니다.

- 기상청·에어코리아 서비스 키, 토큰, 서명 키, 실제 `.env` 값
- 실제 사용자 좌표, 저장 위치, 기기 식별자, 개인 연락처
- 키가 포함된 요청 URL, 불필요한 원본 응답

Android package 이름, AdMob ID, 운영 도메인, 문의 연락처 같은 운영 값은 비밀이 아닐 수 있지만
Owner가 정한 값만 Owner가 지정한 위치(EAS·Vercel 환경변수 등)에 넣습니다. 저장소에는 Owner가
그렇게 하라고 한 경우에만 commit합니다.

예시와 테스트에는 `example.test`, 비어 있는 `.env.example` 변수, 가짜 좌표를 씁니다. 외부 API
키는 `apps/api`에서만 쓰고 모바일 앱과 공유 패키지에는 넣지 않습니다.

## 완료 보고

짧게 씁니다.

- 무엇이 바뀌었는지
- 어떤 검사를 돌렸고 결과가 어땠는지
- 확인하지 못한 것
- Owner가 할 일
