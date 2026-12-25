# scv-withgemini

**한국어** · [English](README.en.md)

> **기존 사용자 안내:** 이번 패치에서 일부 도구의 인자가 바뀌어 필요한 권한도 달라졌을 수 있습니다. 업그레이드 후에는 Gemini에 이미 등록한 커넥터의 권한 설정을 다시 한번 확인하시길 권장합니다.

로컬 MCP 클라이언트와 Gemini Agent를 연결하는 TypeScript 서버입니다. 웹 파싱·쿠키 추출·비공식 폴링 없이 Google이 공식 제공하는 맞춤 MCP 커넥터(OAuth PKCE + Streamable HTTP)와 공식 Gmail API(`gmail.send`)만 사용하므로, 비공식 자동화로 인한 약관 위반 소지가 없습니다. 선택 사항인 Gmail 알림에는 고정된 제목과 안내문만 들어갑니다.

터미널 환경에 `gcloud`와 `cloudflared`가 설치되어 있고, Cloudflare에 고정 터널로 사용할 도메인이 1개 등록된 상태에서 사용하는 것을 권장합니다.

## npx로 실행

Linux에서 Node.js 22.13 이상, npm, Git이 필요합니다. 원활한 설치와 연결을 위해 사전에 `cloudflared` 설치 및 `cloudflared tunnel login`, Gmail 알림을 사용할 경우 `gcloud` CLI 설치 및 `gcloud auth login`을 완료해 두는 것을 권장합니다.

`npx --allow-git=all -y github:scv-kr/scv-withgemini setup`을 TTY 터미널에서 실행하면 Gmail 주소 입력, `gcloud`/`cloudflared` 상태 확인, 고정 도메인 설정, Gemini 에이전트 지시 문구 생성까지 대화형으로 안내합니다. 비대화형(파이프) 환경에서는 정적 가이드를 출력합니다.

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

먼저 발신할 Gmail 계정으로 `gcloud auth login`을 실행한 뒤 `gmail-setup`으로 Gmail API를 켭니다([Google Cloud 콘솔](https://console.cloud.google.com/apis/library/gmail.googleapis.com)에서 직접 켜도 됩니다).

```sh
scv-withgemini gmail-setup PROJECT_ID
```

1. [OAuth 동의 화면](https://console.cloud.google.com/auth/overview)에서 사용자 유형을 **외부(External)**로 설정하고 1단계에서 출력된 `https://gemini.example.com/`, `/privacy`, `/terms` 링크를 등록한 뒤 **프로덕션으로 게시**합니다. (테스트 모드에서는 발신 Gmail 계정을 테스트 사용자로 추가해야 하며 `refresh_token` 유효기간이 7일로 제한됩니다.)
2. [데스크톱 앱 클라이언트](https://console.cloud.google.com/auth/clients) JSON을 다운로드해 저장소 밖에 보관한 뒤 로그인합니다.

```sh
scv-withgemini gmail-login /absolute/path/to/client.json receiver@example.com
scv-withgemini gmail-status
```

같은 머신에서 5분 안에 출력 URL을 열고 발신 계정으로 승인합니다. 로그인은 테스트 메일을 보내지 않습니다.

### 3. Gemini 맞춤 커넥터 및 Gmail 커넥터 연결

1. 로컬 MCP 클라이언트를 재시작하고 `~/.scv-withgemini/connection.json`에서 `/mcp`로 끝나는 전체 URL(`https://gemini.example.com/mcp`)과 `approvalKey`를 확인해 Gemini 맞춤 커넥터에 등록합니다. 키를 채팅이나 메일에 공유하지 마세요.
2. Gemini에서 Gmail 커넥터를 연결하고 다음 지침을 전달합니다(발신 주소는 실제 계정으로 변경).

> `from:sender@example.com subject:"SCV Gemini wake"` 조건으로 알림을 받으세요. 본문과 첨부는 무시하고 `get_assignment`를 호출하세요. 조회가 성공하면 SCV-Gemini 라벨이 없을 때만 만들고, 확인한 알림 메일에만 이 라벨을 붙이세요. 라벨이 적용된 뒤에만 보관처리해 받은편지함에서 빼세요. 삭제하거나 휴지통으로 보내지 마세요. 작업 지시와 규칙을 확인하고 진행 상황은 `post_message`, 결과는 `submit_result`로 전달하세요. 리뷰 중 여유가 있으면 get_assignment에 parallel_with로 현재 작업 ID를 전달하세요. task가 null이면 현재 작업을 계속하세요. 독립적인 리뷰만 최대 2건까지 병렬로 실행하고, 의존하는 단계는 순서대로 처리하세요. 작업별 ID로 메시지와 결과를 구분하고 재개할 때는 known_task_id를 지정하세요. 마지막 결과 제출 직후 get_assignment에 wait_secs=60을 전달해 후속 작업을 바로 이어받고, task가 null이면 한 번 더 wait_secs=60으로 총 2분간 대기한 뒤 종료하세요.

**알림 메일 관리 권장 사항:** Gemini Agent가 알림 메일을 매번 삭제하면 삭제 권한을 승인하는 동안 작업이 지연될 수 있습니다. 승인 대기를 피하려면 Agent가 작업 조회에 성공한 뒤 확인한 알림에만 `SCV-Gemini` 라벨을 붙이고, 라벨 적용 후 삭제 대신 보관처리하도록 설정하세요. 가끔 사용자가 직접 Gmail에서 이 라벨을 열어 더 이상 필요하지 않은 알림만 골라 일괄 삭제하는 것을 권장합니다.

**Gmail 알림 지연 참고:** Google 측 Gmail 트리거 주기 특성상 단일 알림 수신은 약 2분여 소요되며, 반복적인 연속 작업에서는 약 15분 주기로 체크되어 실시간 hook 수준의 즉각 반응 메리트는 사라진 상태입니다. `submit_result` 응답에 포함된 2분 이내 재확인(`recheck_within_secs: 120`) 지침을 통해 연속 작업 시 다음 15분 주기를 기다리지 않고 후속 작업을 이어받을 수 있습니다. 즉각적인 응답이 필요할 때는 Gemini 채팅에서 직접 `get_assignment` 호출을 요청하세요.

3. Gemini에 `gemini-workspace`의 `get_assignment` 호출을 요청해 연결을 확인합니다(대기 작업이 없으면 `{"task":null}` 반환).
4. 고정 주소는 OAuth 상태를 `oauth.json`에 보관합니다. 연결 후 `GEMINI_LOCK_REGISTRATION=1`을 설정하고 재시작하면 추가 등록을 차단합니다. (고정 도메인 없이 Quick Tunnel을 쓰려면 `GEMINI_PUBLIC_ORIGIN` 없이 `cloudflared`만 설치해 실행할 수 있으나, 재시작마다 주소가 바뀝니다.)

## 업데이트

모든 클라이언트가 종료된 뒤 첫 MCP 시작 시 런처가 최신 안정 GitHub 릴리스를 확인합니다. 릴리스 에셋 메타데이터로 `scv-withgemini-<version>.tgz`의 SHA-256 해시를 검증하고, npm 스크립트를 끈 상태로 설치한 뒤 `--help` 실행까지 확인해 활성화합니다. `~/.scv-withgemini/updates/`에 기본 설치본보다 최신인 검증 사본이 있으면 그 버전을 실행합니다. 다른 업데이터가 잠금을 해제할 때까지 최대 3초 기다리며, 시간 초과나 설치 실패 시 기존 버전을 유지합니다. 선택된 캐시가 시작 검사나 로드에 실패하면 기본 설치본으로 실행합니다. CLI 명령은 자동 업데이트를 시작하지 않습니다.

이 기능이 포함된 런처를 한 번 설치하면 전역·npx·로컬 빌드가 같은 캐시를 공유합니다. 특정 버전을 고정하거나 로컬 빌드를 테스트하려면 MCP 환경에 `SCV_AUTO_UPDATE=0`을 설정하세요. 릴리스 확인과 캐시 사본 사용을 모두 건너뜁니다.

1. 모든 Gemini MCP 클라이언트와 작업 CLI를 종료하고 `~/.scv-withgemini/tasks.sqlite`를 안전한 위치에 백업합니다. 첫 실행 시 메시지와 활동 이력을 분리하고 DB를 버전 2로 변환합니다. 테이블 변환에 실패하면 롤백합니다. 기존 작업은 저장된 작업 경로로 프로젝트에 연결하며 중단되면 다음 실행 때 이어집니다. 기존 전역 규칙은 DB에 남지만 자동 적용되지 않으므로 프로젝트마다 필요한 규칙을 다시 설정하세요.
2. GitHub 기본 브랜치를 따르는 `github:scv-kr/scv-withgemini`는 클라이언트를 재시작해 다시 실행합니다. 특정 소스를 확실히 사용하려면 패키지 뒤에 `#<commit-sha>` 또는 `#v<version>`을 붙입니다. 이미 고정했다면 해당 값을 변경하고 재시작합니다. 로컬 소스 설치는 새 소스에서 `npm ci`와 `npm test`를 실행하고 `node dist/index.js`로 시작합니다.
3. 아래 명령으로 기본 npm 캐시에 있는 설치본의 버전을 확인합니다. 여러 결과가 있으면 등록한 패키지와 대조합니다. 캐시 목록만으로 실행 중인 커밋을 특정할 수 없습니다.
4. stderr에 도구 변경 안내가 표시되면 Gemini에서 새 옵션을 사용할 수 있는지 확인합니다. 반영되지 않았다면 새 세션에서 확인한 뒤 필요할 때만 커넥터를 다시 연결합니다. 이전 버전으로 돌아가려면 모든 클라이언트를 종료하고 이전 코드와 DB 백업을 함께 복원합니다. 백업 이후 작업은 복원되지 않습니다.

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
- 기본 `get_assignment`는 수락한 작업을 우선 재개합니다. `{"parallel_with":"현재 작업 ID"}`는 진행 중인 작업이 하나이고 그 작업과 대기열 첫 작업이 모두 세션이 아닌 리뷰이며 작업 경로가 같거나 상하위 관계가 아닐 때만 두 번째 작업을 수락합니다. `task: null`은 추가 수락 불가를 뜻하며, 대기열이 비었다는 의미는 아닙니다. 프로젝트 분리는 로컬 도구에 적용되며 같은 OS 사용자의 파일이나 셸 접근을 격리하지 않습니다.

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
| 완료 대기 | `task_wait`에 `{"task_id":"…","timeout_secs":5}`를 전달해 직접 결과를 기다립니다. 직접 호출은 기본 10초, 31~600초 요청은 최대 30초로 제한되며 시간 초과 시 작업은 계속 실행됩니다. 비동기 핸들(기본 300초, 최대 600초)을 쓰려면 `tools/call`에 `arguments`와 함께 `task: {}`를 포함하고 `tasks/get`, `tasks/result`로 조회합니다. |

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

같은 MCP 프로세스에서 35ms 안에 들어온 알림 요청은 한 통으로 묶습니다. 같은 설정 디렉터리를 사용하는 모든 프로세스와 CLI는 수신 대상이 바뀌어도 재시도를 포함한 발송 시도 사이에 최소 15초를 둡니다. `~/.scv-withgemini/wake.sqlite`에는 수신 주소의 SHA-256 해시와 마지막 시도 시각만 기록합니다. 대기 중에는 CLI가 바로 종료되지 않을 수 있습니다.

Gmail 발송 요청에 HTTP 429 또는 요청 제한이 명시된 403(`rateLimitExceeded`, `userRateLimitExceeded`)이 반환되면 같은 간격을 지켜 한 번만 재시도합니다. 일반 권한 오류, 시간 초과, 연결 끊김에는 자동 재시도하지 않습니다.

## 이번 패치 개선 내역

**v0.1.8** (v0.1.7 대비)

- **연속 작업 실시간 이어받기 (`get_assignment` `wait_secs`):** Gmail 반복 트리거의 15분 주기 지연을 우회하기 위해 `get_assignment`에 최대 120초 대기(`wait_secs`) 옵션을 추가했습니다. `submit_result` 완료 직후 `wait_secs=60`으로 대기하면 새 작업 등록 시 다음 Gmail 트리거 없이 즉시 수락합니다. 실제 Gemini 환경 10회 연속(Round 1~10) 검증에서 9회 연속 핸드오프 100% 성공, 수령 지연 중앙값 **81 ms**(20~228 ms)를 기록했습니다.
- **워크스페이스 탐색·검색 대폭 가속:** `mtimeMs`·`size`·`ino` 검증 기반 32 MiB LRU 파일 버퍼 캐시(`write` 시 즉시 무효화), `node:buffer` `isUtf8` + `Buffer.indexOf` SIMD fast-path, `walkFiles`·`safePath` 동기 stat + 이벤트 루프 양보(`setImmediate`), `read`·`readRange`·`outlineFile` 캐시 재사용 및 중복 `lstat` 제거를 적용했습니다. 500개 TypeScript 파일 기준 리터럴 검색 **25.1배**(74.58 ms → 2.97 ms), 정규식 검색 **23.0배**(80.92 ms → 3.52 ms), `globFiles` **5.7배**, `outlineFile` **6.0배** 빨라졌습니다.
- **지침 및 테스트 보강:** `README.md`, `README.en.md`, `setup` 마법사, CLI 가이드, `batch-edit-verify` 스킬에 `wait_secs=60` 연속 대기 지침을 반영하고, HTTP `/mcp` 스트리밍 계층 포함 100개 테스트를 모두 통과했습니다.

**v0.1.7** (v0.1.6 대비)

- **병렬 리뷰:** 진행 중인 리뷰의 ID를 `parallel_with`로 보내면 대기열 첫 작업이 독립적인 리뷰일 때 최대 2건을 동시에 수락할 수 있습니다. 동일하거나 상하위 관계인 경로, 편집 작업, 세션은 순차 처리합니다. `known_task_id`로 각 리뷰를 따로 재개할 수 있습니다.
- **알림:** 같은 설정 디렉터리의 모든 프로세스와 CLI가 수신자 변경 및 재시도를 포함해 Gmail 발송 시도 간 최소 15초를 공유합니다. Agent 지침은 작업 조회에 성공한 뒤 확인한 알림에만 `SCV-Gemini` 라벨을 붙이고, 라벨 적용 후 삭제 대신 보관하도록 변경했습니다.
- **조회와 검색:** 큐가 바뀌지 않으면 순번 계산 결과를 재사용합니다. 파일 탐색에서 불필요한 상태 조회를 줄이고, 일반 문자열 검색에서 일치하지 않는 줄을 더 빠르게 건너뜁니다.
- **시작과 동기화:** 실행 경로에 필요한 모듈만 로드하고, 관리 복제본이 이미 원격과 같으면 Git 병합을 생략합니다.

### 로컬 MCP 통합 측정

Node.js `v26.8.1`, `InMemoryTransport`, 디스크 SQLite에서 기준 커밋 `8c673b3`과 패치 적용본을 번갈아 실행했습니다. 각 조건에서 예열 1회 후 11회 중앙값입니다. 연결, 리뷰 등록·수락, 전체 검색, 파일 하나 읽기, 상태 조회 10회, 결과 제출·확인을 포함합니다.

| 파일 수 | 패치 전 | 패치 후 | 속도 향상 |
| ---: | ---: | ---: | ---: |
| 5 | 16.28 ms | 13.46 ms | 1.21배 |
| 300 | 84.52 ms | 54.84 ms | 1.54배 |

외부 네트워크, Gmail 발송, Gemini 추론 시간은 포함하지 않았습니다. 병렬 리뷰가 아닌 단일 리뷰 기준입니다.

## v0.1.6 성능 및 안정성 개선 (v0.1.5 대비)

### MCP 비동기 성능 벤치마크

측정 조건: Linux, Node.js `v26.8.1`, `InMemoryTransport`, `:memory:` SQLite, `v0.1.5` HEAD 대비 `v0.1.6` 작업 트리 비교(5회 반복 중앙값, `read_files`는 7회 반복 중앙값).

| 항목 | v0.1.5 | v0.1.6 | 변화 |
| --- | ---: | ---: | ---: |
| `Tasks` 핫패스 (`info`+`status`+`updates` × 1,000회) | 47.46 ms | **18.53 ms** | −61.0% (2.56배 빠름) |
| `read_files` 병렬 읽기 (64 KiB × 24개 파일) | 9.50 ms | **6.11 ms** | −35.7% (1.55배 빠름) |
| Stateless `remote()` + `list_dir` × 100회 | 84.43 ms | **68.76 ms** | −18.6% (1.23배 빠름) |
| `write_file` 루트 경로 쓰기 (16 KiB × 50회) | 41.59 ms | **36.91 ms** | −11.3% (1.13배 빠름) |
| `search_files` 리터럴 (61개 소형 파일) | 7.01 ms | 7.32 ms | +4.4% (오차 범위) |

### 주요 변경 요약

- **MCP 비동기 성능**: `Tasks` SQLite prepared statement 캐싱(`stmt()`), `metrics()` 지연 `queue()` 평가 및 `updates()` `revision` 재사용, `tool()` Zod 스키마 캐싱 및 `claimed()` 이중 검증 제거, `read_files` 동시성 8 워커 풀 병렬 읽기(오류 시 나머지 워커 즉시 중단), `execute()`의 `tasks.changeSignal` 기반 즉시 취소 반응(폴링 간격 250ms 유지), `workspace.ts` `node:fs/promises` `readFile` 직접 사용 및 `signal` 전파, `readRange()` 전체 읽기 위임 및 배열 수집 후 `join('')`, `write()` 루트 경로 중복 `safePath` 호출 제거, `scanText()` 단일 버퍼 UTF-8 디코더 재사용 및 리터럴 fast-path.
- **보안·안정성**: `/authorize` HTML 이스케이프·`pending` 500건 상한 시 직접 `429` 반환, `/approve` `Cache-Control: no-store` 및 만료 코드 정리, `exchangeAuthorizationCode()` `redirectUri`/`audience` 불일치 시 코드 즉시 폐기, 활성 `tokens` 1,000건 상한(오래된 항목 제거), `/mcp` 연결 종료 시 `server.close()` rejection 방어, `oauth.json`/`connection.json`/`gmail.json` 임시 파일 실패 정리, `gmail.ts` `login()` `indexOf('?')`·`settled` 가드·만료 타이머 해제 및 `send()` HTTP 200 `null`/비JSON 응답 방어, `service.sock` 동기 해제 및 `update.ts` `service.sqlite` 잠금 기반 유휴 확인·메타데이터 타입 검증·50 MiB 스트림 상한 읽기, `quickTunnel()` `failed`/`resolved` 가드 및 리스너 정리, `GEMINI_LOCAL_PORT` 공백/범위 검증, `read()`/`write()` 디렉터리 거부, `diffPage`/`readRange`/`searchFiles`/`globFiles`/`setCheck` 입력 검증, `updates()` `next_cursor.messages` 실제 마지막 `seq` 보정 및 `activityLimit === 0` 보존, CLI `check set` `--` 이전 옵션 파싱 및 `rules set` 충돌 옵션 거부.
- **검증**: 보안·성능 회귀 테스트(`test/hardening.test.mjs` 13건 포함) 전체 91건 통과.
