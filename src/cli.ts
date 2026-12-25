import { realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { projectRoot } from './workspace.js'
import { gmail } from './gmail.js'
import { retryBusy, Tasks, terminal } from './tasks.js'

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  if (i === -1) return undefined
  if (i + 1 >= args.length) throw Error(`Missing value for ${name}`)
  return args[i + 1]
}

export async function runCli(dir: string, argv: string[]): Promise<number> {
  const [group, sub, ...rest] = argv
  const notify = gmail(dir)
  const project = await projectRoot()
  const tasks = await Tasks.open(join(dir, 'tasks.sqlite'), project, notify)
  if (group === 'project' && sub === 'move') {
    if (rest.length !== 2 || rest[0] !== '--from')
      throw Error('Usage: scv-withgemini project move --from /previous/project')
    console.log(JSON.stringify(await tasks.moveProject(rest[1])))
    return 0
  }
  if (group === 'task') {
    if (sub === 'list') {
      const state = flag(rest, '--state')
      const limitRaw = flag(rest, '--limit')
      let limit = 0
      if (limitRaw !== undefined) {
        limit = Number(limitRaw)
        if (!Number.isSafeInteger(limit) || limit < 1) throw Error('Invalid --limit')
      }
      const jobs = await retryBusy(() => tasks.list(state, limit, true))
      if (!jobs.length) {
        console.log('No tasks.')
        return 0
      }
      for (const t of jobs) {
        const queue = t.queue_position ? '  #' + t.queue_position : ''
        const wait = t.waiting_reason ? '  ' + t.waiting_reason + ' ' + t.waiting_secs + 's' : ''
        const warning = t.stalled ? '  stalled ' + t.idle_secs + 's' : ''
        console.log(
          `${t.id}  ${t.state.padEnd(14)}  ${t.kind.padEnd(6)}  ${t.updated_at}  ${t.workspace}${queue}${wait}${warning}${t.stale_wake ? '  unclaimed ' + t.unclaimed_secs + 's' : ''}`,
        )
      }
      return 0
    }
    if (sub === 'status' && rest[0]) {
      const task = await retryBusy(() => tasks.get(rest[0]))
      console.log(JSON.stringify({ ...task, ...await retryBusy(() => tasks.metrics(task)) }, null, 2))
      return 0
    }
    if (sub === 'result' && rest[0]) {
      const t = await retryBusy(() => tasks.info(rest[0]))
      if (!terminal(t.state)) {
        console.error(`Task ${t.id} is not finished (state: ${t.state})`)
        return 3
      }
      console.log(JSON.stringify(t.result, null, 2))
      return t.state === 'completed' ? 0 : 3
    }
    if (sub === 'send' && rest[0] && rest.length >= 2) {
      const t = await retryBusy(() => tasks.info(rest[0]))
      const text = rest.slice(1).join(' ').trim()
      if (!text) throw Error('Empty message')
      const seq = await retryBusy(() => tasks.message(t, 'owner', text))
      const { state, wake } = await tasks.wakeAndWait(t)
      console.log(JSON.stringify({ id: t.id, seq, state, wake }))
      return wake.outcome === 'failed' ? 2 : 0
    }
    if (sub === 'wake' && rest[0]) {
      const out = await tasks.wakeAndWait(await retryBusy(() => tasks.info(rest[0])))
      console.log(JSON.stringify(out))
      return out.wake.outcome === 'failed' ? 2 : 0
    }
    if (sub === 'cancel' && rest[0]) {
      const t = await retryBusy(() => tasks.cancel(rest[0]))
      console.log(JSON.stringify({ id: t.id, state: t.state }))
      return 0
    }
    if (sub === 'watch' && rest[0]) {
      const id = rest[0]
      const timeoutSecs = Number(flag(rest.slice(1), '--timeout-secs') ?? 300)
      if (!Number.isFinite(timeoutSecs)) throw Error('Invalid --timeout-secs')
      const deadline = Date.now() + Math.max(timeoutSecs, 1) * 1000
      let cursor = { activity: 0, messages: 0 }
      for (;;) {
        const {
          task: t,
          activity,
          messages,
          next_cursor,
        } = await retryBusy(() => tasks.updates(id, cursor, -1))
        cursor = next_cursor
        for (const line of activity.lines) console.log(`[activity] ${line}`)
        for (const m of messages)
          console.log(`[${m.actor} #${m.seq}] ${m.text}`)
        if (terminal(t.state)) {
          if (t.result) console.log(JSON.stringify(t.result, null, 2))
          return t.state === 'completed' ? 0 : 3
        }
        if (Date.now() >= deadline) {
          console.error(`Watch timed out (state: ${t.state})`)
          return 4
        }
        await delay(500)
      }
    }
    throw Error(
      'Usage: scv-withgemini task <list|status <id>|result <id>|send <id> <text>|wake <id>|cancel <id>|watch <id>>',
    )
  }
  if (group === 'check') {
    const sep = sub === 'set' ? rest.indexOf('--') : -1
    const opts = sep === -1 ? rest : rest.slice(0, sep)
    const path = flag(opts, '--workspace')
    if (!path) throw Error('Missing --workspace <path>')
    const ws = await realpath(path).catch(() => resolve(path))
    if (await projectRoot(ws) !== project) throw Error('Workspace belongs to another project')
    if (sub === 'set') {
      const name = flag(opts, '--name')
      if (!name) throw Error('Missing --name <name>')
      if (sep === -1 || sep + 1 >= rest.length)
        throw Error('Missing command after --')
      const timeoutRaw = flag(opts, '--timeout-secs')
      let timeoutSecs = 120
      if (timeoutRaw !== undefined) {
        timeoutSecs = Number(timeoutRaw)
        if (!Number.isSafeInteger(timeoutSecs) || timeoutSecs < 1)
          throw Error('Invalid --timeout-secs')
      }
      const saved = await retryBusy(() => tasks.setCheck(
        ws,
        name,
        rest.slice(sep + 1),
        timeoutSecs,
      ))
      console.log(JSON.stringify(saved, null, 2))
      return 0
    }
    if (sub === 'list') {
      console.log(JSON.stringify(await retryBusy(() => tasks.listChecks(ws)), null, 2))
      return 0
    }
    if (sub === 'remove') {
      const name = flag(rest, '--name')
      if (!name) throw Error('Missing --name <name>')
      const removed = await retryBusy(() => tasks.removeCheck(ws, name))
      console.log(JSON.stringify({ removed }))
      return removed ? 0 : 1
    }
    throw Error(
      'Usage: scv-withgemini check <set --workspace <path> --name <name> [--timeout-secs <N>] -- <cmd...>|list --workspace <path>|remove --workspace <path> --name <name>>',
    )
  }
  if (group === 'rules') {
    if (sub === 'show') {
      console.log(JSON.stringify(await retryBusy(() => tasks.getRules()), null, 2))
      return 0
    }
    if (sub === 'set') {
      const clearText = rest.includes('--clear-text')
      const clearBranch = rest.includes('--clear-branch')
      const textVal = flag(rest, '--text')
      const branchVal = flag(rest, '--branch')
      if (clearText && textVal !== undefined)
        throw Error('Cannot combine --text and --clear-text')
      if (clearBranch && branchVal !== undefined)
        throw Error('Cannot combine --branch and --clear-branch')
      const text = clearText ? null : textVal
      const branch = clearBranch ? null : branchVal
      if (text === undefined && branch === undefined)
        throw Error(
          'Specify --text <text>, --clear-text, --branch <name>, or --clear-branch',
        )
      console.log(JSON.stringify(await retryBusy(() => tasks.setRules({ text, branch })), null, 2))
      return 0
    }
    throw Error(
      'Usage: scv-withgemini rules <show|set [--text <text>|--clear-text] [--branch <name>|--clear-branch]>',
    )
  }
  return -1
}

export const usage = `scv-withgemini 사용법
  scv-withgemini                  stdio MCP 서버 시작
  scv-withgemini setup            연결 안내
  scv-withgemini --help           명령 목록 (-h, help)
  scv-withgemini gmail-setup [PROJECT_ID]
  scv-withgemini tunnel-setup HOSTNAME [TUNNEL_NAME]
  scv-withgemini gmail-login CLIENT_JSON RECIPIENT
  scv-withgemini gmail-status
  scv-withgemini project move --from /previous/project
  scv-withgemini task list [--state STATE] [--limit N]
  scv-withgemini task status <id>
  scv-withgemini task watch <id> [--timeout-secs N]
  scv-withgemini task result <id>
  scv-withgemini task send <id> <text>
  scv-withgemini task wake <id>
  scv-withgemini task cancel <id>
  scv-withgemini check set --workspace PATH --name NAME [--timeout-secs N] -- COMMAND
  scv-withgemini check list --workspace PATH
  scv-withgemini check remove --workspace PATH --name NAME
  scv-withgemini rules show
  scv-withgemini rules set [--text TEXT|--clear-text] [--branch NAME|--clear-branch]

설정 안내 보기
  npx --allow-git=all -y github:scv-kr/scv-withgemini setup`

export const setupGuide = `scv-withgemini 연결 안내
TTY 터미널에서 scv-withgemini setup을 실행하면 대화형 안내를 진행합니다.

1. Linux에서 Node.js 22.13 이상, npm, Git을 준비하세요.
   터널 연결은 Cloudflare 고정 도메인 사용을 권장합니다(1순위):
   HTTPS 요청을 127.0.0.1:18787로 전달하고 GEMINI_PUBLIC_ORIGIN에 경로 없는 주소를 지정하세요.
   예시로 GEMINI_PUBLIC_ORIGIN=https://gemini.example.com 을 사용할 수 있습니다.
   GEMINI_LOCAL_PORT를 바꾸면 전달 포트도 맞추세요.
   (차순위 테스트용) 1회성 Quick Tunnel URL을 쓰려면 cloudflared를 설치하세요.
   Quick Tunnel은 재시작할 때마다 새 주소로 바뀌므로 테스트 용도로만 권장합니다.
2. agy에 등록하고 해당 프로젝트 폴더에서 시작하세요.
   agy mcp add scv-withgemini npx --allow-git=all -y github:scv-kr/scv-withgemini
   다른 stdio 클라이언트에는 다음과 같이 등록하세요.
     command = npx
     args = ["--allow-git=all", "-y", "github:scv-kr/scv-withgemini"]
   작업과 규칙은 가장 가까운 Git 루트별로 구분합니다. Git 밖에서는 실행 폴더를 사용합니다.
   기존 전역 규칙은 자동 적용되지 않습니다. 프로젝트별로 rules set과 rules show를 사용하세요.
   Gemini는 공유 대기열에서 한 번에 한 작업을 처리합니다.
   같은 설정의 클라이언트는 서버와 터널을 공유합니다. 설정을 변경하면 모두 재시작하세요.
   편집 작업의 명령 실행 권한은 기본적으로 꺼져 있고 OS 샌드박스가 없습니다.
     GEMINI_ALLOW_CHECKS=1  사전 등록한 검사 실행
     GEMINI_ALLOW_SHELL=1   원격 셸 명령 실행
3. https://gemini.google.com 에서 [맞춤설정] → [커넥터] → [+ 맞춤]을 눌러
   ~/.scv-withgemini/connection.json의 /mcp URL을 등록하세요.
   승인 페이지와 콜백 호스트를 확인한 후 approvalKey를 입력하세요. 키를 공유하지 마세요.
   고정 주소로 연결한 뒤 GEMINI_LOCK_REGISTRATION=1로 추가 등록을 막을 수 있습니다.
   Quick Tunnel은 재시작할 때 새 주소로 다시 등록해야 합니다.
4. Gemini에 get_assignment 호출을 요청하세요. 작업이 없으면 {"task":null}을 반환합니다.
5. 선택 사항으로 Gmail 알림을 연결하려면:
   - 대상 Gmail 계정으로 gcloud auth login 후 기존 또는 신규 프로젝트에서 gmail-setup을 실행하세요.
   - OAuth 동의 화면은 반드시 [외부(External)]로 설정하고 [테스트 사용자]에 대상 Gmail 계정을 추가하세요.
   - OAuth 클라이언트는 [데스크톱 앱]으로 생성해 JSON을 내려받고 gmail-login을 실행한 뒤 MCP를 재시작하세요.
   - Gemini에 from:<발신계정> subject:"SCV Gemini wake" 조건으로 메일을 확인하고
     본문과 첨부는 무시한 채 get_assignment로 작업을 조회하도록 지시하세요.
     조회가 성공하면 SCV-Gemini 라벨이 없을 때만 만들고, 확인한 알림 메일에만 이 라벨을 붙이세요. 라벨이 적용된 뒤에만 보관처리해 받은편지함에서 빼세요. 삭제하거나 휴지통으로 보내지 마세요.
     진행 상황은 post_message, 결과는 submit_result로 전달하도록 지시하세요.
   - Gemini에 다음 처리 지침을 전달하세요: 리뷰 중 여유가 있으면 get_assignment에 parallel_with로 현재 작업 ID를 전달하세요. task가 null이면 현재 작업을 계속하세요. 독립적인 리뷰만 최대 2건까지 병렬로 실행하고, 의존하는 단계는 순서대로 처리하세요. 작업별 ID로 메시지와 결과를 구분하고 재개할 때는 known_task_id를 지정하세요. 마지막 결과 제출 직후 get_assignment에 wait_secs=60을 전달해 후속 작업을 바로 이어받고, task가 null이면 한 번 더 wait_secs=60으로 총 2분간 대기한 뒤 종료하세요.

6. 로컬 MCP에서 task_create를 호출합니다. 현재 프로젝트의 절대 경로를 사용하세요.
   {"assistant":"gemini-agent","kind":"review","workspace":"/absolute/project","instructions":"최근 커밋 검토"}
   기본 사본은 .scv-withgemini/gemini-agent에 생성합니다. workspace_exact=true는 지정한 폴더를 직접 사용합니다.
   진행 상황은 task_get에 updates_only=true와 이전 next_cursor를 after로 전달해 확인합니다.
   wake_delivered는 Gmail API가 요청을 수락한 상태입니다. 작업 수락은 accepted로 표시됩니다.
   wake_failed이면 gmail-status와 발신 계정 설정을 확인하세요. 중복 발송을 피하려면
   받은편지함과 트리거를 확인한 뒤 task wake <id>로 재시도하세요.

업데이트 전 모든 클라이언트와 작업 CLI를 종료하고 tasks.sqlite를 백업하세요.
도구 변경 안내가 뜨면 커넥터를 다시 연결하고 새 세션을 시작하세요.`
