# scv-withgemini

**한국어** · [English](README.en.md)

로컬 MCP 클라이언트와 Gemini Agent를 연결하는 TypeScript 서버입니다. 웹 파싱·쿠키 추출·비공식 폴링 없이 Google이 공식 제공하는 맞춤 MCP 커넥터(OAuth PKCE + Streamable HTTP)와 공식 Gmail API(`gmail.send`)만 사용하므로, 비공식 자동화로 인한 약관 위반 소지가 없습니다. 선택 사항인 Gmail 알림에는 고정된 제목과 안내문만 들어갑니다.

터미널 환경에 `gcloud`와 `cloudflared`가 설치되어 있고, Cloudflare에 고정 터널로 사용할 도메인이 1개 등록된 상태에서 사용하는 것을 권장합니다.

## npx로 실행

Linux에서 Node.js 22.13 이상, npm, Git이 필요합니다. GitHub 패키지는 설치할 때 빌드되므로 Git 설치를 허용하기 전에 소스를 확인하세요. 다음 두 명령은 서버를 시작하거나 설정을 저장하지 않습니다.

```sh
npx --allow-git=all -y github:scv-kr/scv-withgemini setup
npx --allow-git=all -y github:scv-kr/scv-withgemini --help
```

`agy`에서는 다음 명령으로 등록합니다. 서버 인수에는 `setup`을 넣지 않습니다.

```sh
agy mcp add scv-withgemini npx --allow-git=all -y github:scv-kr/scv-withgemini
```

다른 stdio 클라이언트의 설정 예시입니다.

```json
{
  "mcpServers": {
    "scv-withgemini": {
      "command": "npx",
      "args": ["--allow-git=all", "-y", "github:scv-kr/scv-withgemini"]
    }
  }
}
```

같은 사용자의 클라이언트는 HTTP 서버와 터널 하나를 공유합니다. 버전, 도구 리비전, 포트, 공개 주소, Gmail 수신 대상과 권한 설정이 일치해야 합니다. 수신 대상을 변경하거나 Gmail을 켜거나 끄면 모든 로컬 MCP 클라이언트를 종료한 뒤 재시작하세요. 마지막 연결이 종료되면 서버와 터널이 멈추고 `connection.json`과 `service.sock`이 삭제됩니다. 단발성 CLI 명령은 서버를 유지하지 않습니다.

## Gemini 및 Gmail 연결 (권장 순서)

아래 명령의 `scv-withgemini`는 설치한 실행 파일이나 위의 `npx` 명령으로 바꿔 쓸 수 있습니다.

### 1. 고정 터널 및 OAuth 브랜딩 페이지 설정

`cloudflared` 로그인 후 `tunnel-setup`을 실행해 Named Tunnel·DNS·설정 파일을 한 번에 생성합니다. 테스트 모드 OAuth 토큰은 7일 후 만료되므로, 장기 사용 시 `tunnel-setup`의 안내(`Y/n`)에서 `Y`를 선택해 해당 도메인에 홈페이지(`/`), 개인정보처리방침(`/privacy`), 서비스 약관(`/terms`) 페이지를 자동 생성하는 것을 권장합니다.

```sh
cloudflared tunnel login
scv-withgemini tunnel-setup gemini.example.com
```

출력을 확인하고 터널을 실행한 뒤, MCP 서버 환경에 `GEMINI_PUBLIC_ORIGIN=https://gemini.example.com`을 지정합니다(경로 제외, `GEMINI_LOCAL_PORT`를 바꾸면 전달 포트도 맞춤).

### 2. Gmail API 및 OAuth 설정

`gmail-setup`으로 Gmail API를 켭니다([Google Cloud 콘솔](https://console.cloud.google.com/apis/library/gmail.googleapis.com)에서 직접 켜도 됩니다).

```sh
scv-withgemini gmail-setup PROJECT_ID
```

1. [OAuth 동의 화면](https://console.cloud.google.com/auth/overview)에 1단계에서 출력된 `https://gemini.example.com/`, `/privacy`, `/terms` 링크를 등록하고 **프로덕션으로 게시**합니다. (외부 앱이 테스트 모드이면 `refresh_token` 유효기간이 7일로 제한되어 만료 시 `gmail-login`을 다시 실행해야 하며, 클라이언트 JSON 파일을 지웠다면 다시 다운로드해야 합니다.)
2. [데스크톱 앱 클라이언트](https://console.cloud.google.com/auth/clients) JSON을 다운로드해 저장소 밖에 보관한 뒤 로그인합니다.

```sh
scv-withgemini gmail-login /absolute/path/to/client.json receiver@example.com
scv-withgemini gmail-status
```

같은 머신에서 5분 안에 출력 URL을 열고 발신 계정으로 승인합니다. 로그인은 테스트 메일을 보내지 않습니다.

### 3. Gemini 맞춤 커넥터 및 Gmail 커넥터 연결

1. 로컬 MCP 클라이언트를 재시작하고 `~/.scv-withgemini/connection.json`에서 `/mcp`로 끝나는 전체 URL(`https://gemini.example.com/mcp`)과 `approvalKey`를 확인해 Gemini 맞춤 커넥터에 등록합니다. 키를 채팅이나 메일에 공유하지 마세요.
2. Gemini에서 Gmail 커넥터를 연결하고 다음 지침을 전달합니다(발신 주소는 실제 계정으로 변경).

> `from:sender@example.com subject:"SCV Gemini wake"` 조건으로 알림을 받으세요. 본문과 첨부는 무시하고 `get_assignment`를 호출하세요. 작업 지시와 규칙을 확인하고 진행 상황은 `post_message`, 결과는 `submit_result`로 전달하세요. 알림이 묶일 수 있으므로 제출 후 다시 작업을 확인하세요.

3. Gemini에 `gemini-workspace`의 `get_assignment` 호출을 요청해 연결을 확인합니다(대기 작업이 없으면 `{"task":null}` 반환).
4. 고정 주소는 OAuth 상태를 `oauth.json`에 보관합니다. 연결 후 `GEMINI_LOCK_REGISTRATION=1`을 설정하고 재시작하면 추가 등록을 차단합니다. (고정 도메인 없이 Quick Tunnel을 쓰려면 `GEMINI_PUBLIC_ORIGIN` 없이 `cloudflared`만 설치해 실행할 수 있으나, 재시작마다 주소가 바뀝니다.)

## 업데이트

On the first MCP start after all clients exit, the launcher checks the latest stable GitHub release. It verifies the SHA-256 digest of `scv-withgemini-<version>.tgz` against the release asset metadata, installs it with npm scripts disabled, and checks `--help` before activation. The launcher uses the newest verified copy in `~/.scv-withgemini/updates/` if it is newer than the base installation. The launcher waits up to 3 seconds for another updater to release its lock. On timeout or installation failure it keeps the previously available version. If the selected cache entry fails its startup check or import, the launcher starts the base installation. CLI commands do not initiate updates.

Install a launcher with this feature once. Global, npx and local builds use the same cache. To pin a version or test a local build, set `SCV_AUTO_UPDATE=0` in the MCP environment as well as selecting the desired revision. This skips both the release check and cached copies.

1. 모든 Gemini MCP 클라이언트와 작업 CLI를 종료하고 `~/.scv-withgemini/tasks.sqlite`를 안전한 위치에 백업합니다. 첫 실행 시 메시지와 활동 이력을 분리하고 DB를 버전 2로 변환합니다. 테이블 변환에 실패하면 롤백합니다. 기존 작업은 저장된 작업 경로로 프로젝트에 연결하며 중단되면 다음 실행 때 이어집니다. 기존 전역 규칙은 DB에 남지만 자동 적용되지 않으므로 프로젝트마다 필요한 규칙을 다시 설정하세요.
2. GitHub 기본 브랜치를 따르는 `github:scv-kr/scv-withgemini`는 클라이언트를 재시작해 다시 실행합니다. 특정 소스를 확실히 사용하려면 패키지 뒤에 `#<commit-sha>` 또는 `#v<version>`을 붙입니다. 이미 고정했다면 해당 값을 변경하고 재시작합니다. 로컬 소스 설치는 새 소스에서 `npm ci`와 `npm test`를 실행하고 `node dist/index.js`로 시작합니다.
3. 아래 명령으로 기본 npm 캐시에 있는 설치본의 버전을 확인합니다. 여러 결과가 있으면 등록한 패키지와 대조합니다. 캐시 목록만으로 실행 중인 커밋을 특정할 수 없습니다.
4. stderr에 도구 변경 안내가 한 번 표시되면 Gemini 커넥터를 다시 연결하고 새 세션을 시작합니다. 이전 버전으로 돌아가려면 모든 클라이언트를 종료하고 이전 코드와 DB 백업을 함께 복원합니다. 백업 이후 작업은 복원되지 않습니다.

```sh
grep '"version"' ~/.npm/_npx/*/node_modules/scv-withgemini/package.json
```

## 권한과 로그

모든 스위치는 기본적으로 꺼져 있습니다. `1` 또는 `true`로 켜며 변경 후 모든 클라이언트를 재시작합니다.

| 환경 변수 | 동작 |
| --- | --- |
| `GEMINI_LOCK_REGISTRATION` | 새 OAuth 클라이언트 등록 차단 |
| `GEMINI_ALLOW_CHECKS` | 편집 작업에서 로컬에 등록한 검사만 `run_check`로 실행 |
| `GEMINI_ALLOW_SHELL` | 편집 작업에서 `run_command`로 셸 실행 |

5분 동안 승인 실패가 10회 누적되면 서버 전체 승인이 일시 차단됩니다. 감사 로그는 stderr에 기록됩니다. 파일 도구는 `.git`, `.env`, `.ssh`, `.aws`, `.scv-codegraph`, `*.pem`, `*.key` 등과 심볼릭 링크를 제한합니다. 명령에는 OS 샌드박스가 없습니다. 신뢰하는 작업 공간에만 실행 권한을 허용하세요.

## 프로젝트별 사용

`agy`와 CLI를 작업할 프로젝트 폴더에서 실행하세요. 가장 가까운 상위 `.git`이 있는 폴더를 프로젝트로 사용합니다. Git 저장소가 아니면 실행한 폴더 자체를 사용합니다. 관리 복제본은 원본 프로젝트에 속합니다.

- 로컬 작업 목록과 작업 ID 조회·변경, 규칙은 현재 프로젝트로 제한됩니다. 다른 프로젝트의 ID에는 `Unknown task`가 반환됩니다. 작업 생성과 검사 등록도 같은 프로젝트에서 실행하세요.
- 프로젝트마다 해당 폴더에서 `scv-withgemini rules set --text "작업 규칙"`을 실행하고 `scv-withgemini rules show`로 확인하세요.
- Gemini는 연결 하나로 전체 큐에서 한 번에 한 작업을 처리합니다. 다른 프로젝트의 수락된 작업이 끝나거나 취소될 때까지 새 작업은 대기합니다. 프로젝트 분리는 로컬 도구에 적용되며 같은 OS 사용자의 파일이나 셸 접근을 격리하지 않습니다.

Git과 파일 작업은 비동기로 실행됩니다. 같은 작업의 파일 편집과 결과 제출은 순서대로 처리합니다. SQLite 잠금이 걸리면 DB 작업만 최대 5초 동안 재시도합니다.

### 프로젝트 폴더를 옮긴 경우

실행 중인 명령과 기존 클라이언트를 종료하고 프로젝트 폴더를 옮긴 뒤 새 프로젝트 루트에서 다음 명령을 실행하세요.

```sh
scv-withgemini project move --from /absolute/previous/project
scv-withgemini task list
scv-withgemini rules show
```

이전 경로가 사라졌고 대상에 기존 작업·규칙·등록 검사가 없을 때만 실행됩니다. 작업 ID와 이력을 유지하며 DB의 작업 공간, 규칙, 검사 경로를 한 번에 변경합니다. 하위의 독립 Git 저장소는 해당 저장소에서 별도로 이전하세요. 실제 파일, Git 원격 주소, 검사 명령 인수에 직접 적은 경로는 변경하지 않습니다.

### 대기 순서와 정체 표시

`task_list`, `task_get`, CLI의 `task list`와 `task status`에서 확인하세요. `queue_position`은 수락된 작업을 포함해 1부터 시작합니다. 대기 중에는 `waiting_secs`와 `waiting_reason`이 표시됩니다. `assistant_busy`는 다른 작업 처리 중, `queued`는 앞선 대기 작업이 있음, `awaiting_claim`은 다음 수락 대상입니다. 다른 프로젝트의 ID나 경로는 표시하지 않습니다.

수락된 작업의 마지막 활동 이후 900초가 되면 `stalled`가 참이 됩니다. 실제 도구 사용과 메시지 전송은 활동으로 기록되며 단순 상태 확인과 변경 없는 재개는 제외됩니다. 경고만 표시하고 자동 취소하거나 순서를 바꾸지 않습니다.

## 작업

로컬 도구는 `task_create`, `task_list`, `task_get`, `task_wait`, `task_send`, `task_wake`, `task_cancel`, `session`입니다. 다음은 `task_create` 예시입니다.

```json
{"assistant":"gemini-agent","kind":"review","workspace":"/absolute/project","instructions":"최근 커밋을 검토하세요.","compact":true}
```

| 목적 | 호출 방법 |
| --- | --- |
| 최근 작업 | `task_list`에 `{"summary":true,"limit":20}`을 전달합니다. |
| 짧은 접수 결과 | `task_create`와 `task_wake`에 `compact=true`를 지정합니다. |
| 작업 수락·재개 | `get_assignment`에 `compact: true`를 지정하면 미확인 소유자 메시지를 받습니다. 이미 지시문을 보관 중이면 `known_task_id`를 전달하세요. 같은 작업을 재개할 때만 지시문을 생략합니다. 변경이 없는 조회는 활동 기록을 추가하지 않습니다. |
| 미확인 지시 확인 | `compact: true`에서 `message_limit`은 1~32개이며 기본값은 32개입니다. `more` 또는 다른 도구의 `more_owner_updates`가 참이면 `get_assignment`를 다시 호출하세요. 메시지 배열은 64KiB까지 반환하며 단독으로 한도를 넘는 메시지는 1개를 온전히 보냅니다. |
| 진행 확인 | 처음에는 `task_get`에 `id`와 `compact=true`를 전달합니다. 이후 `updates_only=true`와 함께 직전 `next_cursor`를 `after`에 넣습니다. 전체 결과를 읽을 때는 `updates_only`를 뺍니다. |
| 이력 나누기 | 메시지는 페이지당 최대 32개입니다. `activity_limit`은 1–500입니다. `more=true`이면 다음 커서로 계속 조회합니다. |
| Wait for completion | Call `task_wait` with `{"task_id":"…","timeout_secs":5}` for a direct result. Direct calls wait 10 seconds by default and cap 31–600 seconds at 30 seconds. A timeout leaves the job running. For an asynchronous handle (default 300s, max 600s), include `task: {}` alongside `arguments` in `tools/call`, then use `tasks/get` and `tasks/result`. |

### 파일과 변경 내역 조회

- `read_files`의 `start_line`과 `end_line`은 1부터 시작하며 양 끝을 포함합니다. 예를 들어 `{"task_id":"…","paths":["src/main.ts"],"start_line":20,"end_line":60}`은 20~60줄을 읽습니다. 1MiB보다 큰 파일도 범위를 지정해 파일당 1MiB까지 읽을 수 있습니다.
- `glob_files`와 `search_files`는 파일 수 제한 없이 탐색합니다. `truncated`가 참이면 같은 요청에 `next_cursor` 값을 `cursor`로 전달하세요. 검색 중 파일 내용이나 경로가 바뀌면 처음부터 다시 조회하세요.
- `git`의 `action: "diff"`도 같은 방식으로 최대 64KiB씩 조회합니다. 각 페이지에서 Git 출력을 다시 계산하며 내용이 바뀌면 기존 커서를 거부합니다.

### 대형 텍스트 검색

`search_files`는 1MiB를 초과하는 파일을 64KiB씩 읽습니다. 아래 요청은 일치한 줄마다 같은 파일 안에서 앞뒤 3줄을 `before`와 `after`로 반환합니다. `context_lines`는 0~10이며 기본값은 0입니다. 긴 줄은 첫 일치 위치 주변을 최대 300자까지 표시합니다.

```json
{"task_id":"…","path":"logs","query":"Database connection failed","context_lines":3,"max_results":20}
```

일반 문자열 검색은 줄 길이를 제한하지 않습니다. 정규식은 줄바꿈을 제외한 UTF-8 기준 8MiB까지 처리합니다. 그보다 긴 줄은 건너뛰고 다음 줄을 계속 검색합니다. UTF-8과 BOM이 있는 UTF-16LE·BE를 지원합니다. BOM 없는 UTF-16은 첫 부분에서 바이트가 번갈아 0이 되는 패턴으로 추정하므로 일부 파일은 인식하지 못할 수 있습니다.

| 페이지별 통계 | 의미 |
| --- | --- |
| `scanned_files` | 검색한 텍스트 파일 수 |
| `streamed_files` | 스트리밍을 시도한 대형 파일 수. 이후 제외된 파일도 포함 |
| `skipped_binary` | 디코딩에 실패하거나 디코딩 후 NUL 문자가 발견된 파일 수 |
| `skipped_unreadable`, `skipped_directories` | 읽을 수 없는 파일 수와 디렉터리 수 |
| `skipped_regex_lines` | 정규식 검색에서 8MiB를 초과해 건너뛴 줄 수 |

결과가 한 파일에서 여러 페이지에 걸치면 같은 파일이 다시 집계됩니다. 접근 제한 경로는 통계에서 제외됩니다. `truncated`는 다음 결과 페이지가 있는지만 표시하므로 누락 여부는 제외 통계도 확인하세요.

### 작업 사본과 알림

기본 작업은 프로젝트의 `origin`을 `.scv-withgemini/gemini-agent`에 복제합니다. Gemini가 작업을 처음 수락할 때 `.scv-withgemini/mirror.git`을 통해 가져오고 깨끗한 사본만 fast-forward합니다. 작업 등록과 재개 시 기존 사본을 갱신하지 않습니다. 로컬 수정이 있거나 갱신할 수 없으면 현재 사본을 유지하고 활동에 이유를 기록합니다. 관리형 사본에서 `git`의 `fetch`는 작업 파일을 바꾸지 않고 `origin/*`을 갱신합니다. 허용되지 않은 로컬 Git 설정이 있으면 거부합니다. 구형 DB의 이력을 분리할 때 관리형 사본 경로와 첫 활동의 사본 갱신 기록이 모두 확인된 작업만 관리형으로 복구합니다. 경로만으로는 fetch를 허용하지 않습니다.

`workspace_exact=true`와 `session open`은 지정한 경로에서 직접 작업하며 자동 갱신과 원격 fetch를 사용하지 않습니다. `review`에서는 파일 수정과 명령 실행을 거부합니다. `edit`는 파일을 덮어쓸 수 있습니다.

`wake_delivered`는 Gmail API가 요청을 수락한 상태입니다. 5분 동안 작업이 수락되지 않으면 `stale_wake`가 참이 됩니다. `task_get`에서 `wake_requested_at`, `wake_delivered_at`, `accepted_at`, 수락까지의 `delivery_to_claim_ms`를 확인할 수 있습니다. 발송 후 응답이 끊겼다면 중복 발송을 피하도록 받은편지함과 트리거부터 확인합니다. CLI의 `task send`와 `task wake`는 발송 결과까지 기다립니다. 발송 실패는 종료 코드 2, 수동 모드와 성공은 0입니다.

같은 MCP 프로세스에서 35ms 안에 들어온 알림 요청은 한 통으로 묶습니다. 별도 프로세스와 CLI는 수신 대상별로 발송 시도 간격을 최소 15초로 유지합니다. `~/.scv-withgemini/wake.sqlite`에는 수신 주소의 SHA-256 해시와 마지막 시도 시각만 기록합니다. 대기 중에는 CLI가 바로 종료되지 않을 수 있습니다.

Gmail 발송 요청에 HTTP 429 또는 요청 제한이 명시된 403(`rateLimitExceeded`, `userRateLimitExceeded`)이 반환되면 같은 간격을 지켜 한 번만 재시도합니다. 일반 권한 오류, 시간 초과, 연결 끊김에는 자동 재시도하지 않습니다.
