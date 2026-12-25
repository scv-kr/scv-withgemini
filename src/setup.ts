import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { z } from 'zod'

export type CheckStatus =
  | { ok: true; detail?: string }
  | { ok: false; reason: 'missing' | 'unauthenticated' | 'error'; detail?: string }

export interface SetupDeps {
  ask?: (prompt: string) => Promise<string>
  print?: (text: string) => void
  checkGcloud?: () => CheckStatus
  checkCloudflared?: () => CheckStatus
  homeDir?: string
}

export function defaultCheckGcloud(): CheckStatus {
  try {
    const account = execFileSync(
      'gcloud',
      ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 },
    ).trim()
    if (!account) return { ok: false, reason: 'unauthenticated' }
    return { ok: true, detail: account.split(/\r?\n/)[0] }
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string }
    if (err.code === 'ENOENT') return { ok: false, reason: 'missing' }
    return { ok: false, reason: 'error', detail: err.stderr?.trim() || err.message }
  }
}

export function defaultCheckCloudflared(home = homedir()): CheckStatus {
  try {
    execFileSync('cloudflared', ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    })
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string }
    if (err.code === 'ENOENT') return { ok: false, reason: 'missing' }
    return { ok: false, reason: 'error', detail: err.stderr?.trim() || err.message }
  }
  const certPath = join(home, '.cloudflared', 'cert.pem')
  if (!existsSync(certPath)) return { ok: false, reason: 'unauthenticated' }
  try {
    execFileSync('cloudflared', ['tunnel', 'list'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    })
    return { ok: true, detail: certPath }
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string }
    return { ok: false, reason: 'error', detail: err.stderr?.trim() || err.message }
  }
}

export function normalizeOrigin(input: string): string | undefined {
  const trimmed = input.trim()
  if (!trimmed) return undefined
  const withScheme = trimmed.includes('://') ? trimmed : `https://${trimmed}`
  try {
    const url = new URL(withScheme)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
    return url.origin
  } catch {
    return undefined
  }
}

export async function runInteractiveSetup(deps: SetupDeps = {}): Promise<void> {
  const rl = deps.ask
    ? undefined
    : createInterface({ input: process.stdin, output: process.stdout })
  const ask = deps.ask ?? ((q: string) => rl!.question(q))
  const print = deps.print ?? ((text: string) => console.log(text))
  const checkGcloud = deps.checkGcloud ?? defaultCheckGcloud
  const checkCloudflared =
    deps.checkCloudflared ?? (() => defaultCheckCloudflared(deps.homeDir))

  try {
    print('scv-withgemini 대화형 연결 안내\n')

    let email = ''
    for (;;) {
      const answer = (
        await ask(
          '0. 등록할 Gmail 주소를 입력하세요 (예: user@gmail.com, 알림 미사용 시 Enter): ',
        )
      ).trim()
      if (!answer) break
      if (z.email().safeParse(answer).success) {
        email = answer
        break
      }
      print('   올바른 이메일 형식이 아닙니다. 다시 입력해 주세요.')
    }

    if (email) {
      print(`\n[1단계] Gmail API 및 OAuth 설정 (대상 계정: ${email})`)
      const gcloud = checkGcloud()
      if (gcloud.ok) {
        print(`  - gcloud 로그인 확인됨: ${gcloud.detail ?? '활성 계정 있음'}`)
        if (gcloud.detail && gcloud.detail.toLowerCase() !== email.toLowerCase()) {
          print(
            `  - 주의: 현재 gcloud 활성 계정(${gcloud.detail})이 입력한 Gmail(${email})과 다릅니다. 대상 계정으로 로그인하려면 gcloud auth login 을 실행하세요.`,
          )
        }
        print(
          '  - 기존 Google Cloud 프로젝트를 사용하거나 새 프로젝트를 만든 뒤 아래 명령으로 Gmail API를 활성화하세요:',
        )
      } else if (gcloud.reason === 'missing') {
        print(
          '  - gcloud CLI가 설치되어 있지 않습니다. Google Cloud 콘솔에서 직접 설정하거나 gcloud CLI를 설치하세요.',
        )
        print(
          '  - 콘솔에서 대상 Gmail 계정으로 로그인한 뒤 기존 프로젝트를 선택하거나 신규 프로젝트를 만드세요:',
        )
      } else {
        print(
          `  - 대상 Gmail 계정(${email})으로 gcloud 로그인 후 기존 프로젝트를 선택하거나 신규 프로젝트를 만드세요:`,
        )
        print('    gcloud auth login')
      }
      print('    scv-withgemini gmail-setup [PROJECT_ID]')
      print('    (콘솔 직접 설정: https://console.cloud.google.com/apis/library/gmail.googleapis.com)')
      print('\n[2단계] OAuth 동의 화면 설정 (외부 롤 필수)')
      print('  - https://console.cloud.google.com/auth/overview')
      print('  - 사용자 유형(대상)에서 반드시 [외부(External)]를 선택하고 다음으로 진행하세요.')
      print('\n[3단계] OAuth 클라이언트 등록 (데스크톱 앱)')
      print('  - https://console.cloud.google.com/auth/clients')
      print('  - [클라이언트 만들기] → 애플리케이션 유형(플랫폼)을 [데스크톱 앱(Desktop app)]으로 선택하고 JSON을 다운로드하세요.')
      print('\n[4단계] 테스트 사용자 등록 및 로컬 인증')
      print(
        `  - 테스트 모드에서는 [테스트 사용자(Test users)]에 반드시 ${email} 계정을 추가해야 Gmail API 권한을 획득할 수 있습니다.`,
      )
      print('  - JSON 다운로드 후 아래 명령으로 인증을 완료하세요:')
      print(`    scv-withgemini gmail-login /절대경로/client_secret.json ${email}`)
    } else {
      print('\n[Gmail 알림 건너뜀]')
      print('  - Gmail 알림 없이도 Gemini에서 get_assignment를 직접 호출해 작업을 받을 수 있습니다.')
    }

    print('\n[5단계] Cloudflare CLI(cloudflared) 로그인 확인')
    const cf = checkCloudflared()
    if (cf.ok) {
      print('  - cloudflared 설치 및 로그인 상태가 확인되었습니다.')
    } else if (cf.reason === 'missing') {
      print('  - cloudflared CLI가 설치되어 있지 않습니다. 먼저 cloudflared를 설치하세요:')
      print('    Linux 예시: curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o ~/.local/bin/cloudflared && chmod +x ~/.local/bin/cloudflared')
      print('  - 설치 후 로그인을 진행하세요: cloudflared tunnel login')
    } else if (cf.reason === 'error') {
      print(
        `  - cloudflared 인증 파일은 확인되었으나 tunnel list 조회에 실패했습니다(${cf.detail ?? '네트워크 또는 인증 만료'}). 필요 시 cloudflared tunnel login 을 다시 실행하세요.`,
      )
    } else {
      print('  - cloudflared 로그인 상태를 확인할 수 없습니다. 아래 명령으로 로그인을 시도하세요:')
      print('    cloudflared tunnel login')
    }

    print('\n[6단계] 터널 방식 선택')
    print('  1) [권장] Cloudflare 고정 도메인 사용 (GEMINI_PUBLIC_ORIGIN 설정)')
    print('  2) [테스트용] 1회성 Quick Tunnel URL 사용 (trycloudflare.com, 재시작마다 주소 변경)')

    let mode: 'fixed' | 'quick' = 'fixed'
    for (;;) {
      const choice = (await ask('  선택하세요 [1/2] (기본값 1): ')).trim()
      if (!choice || choice === '1') {
        mode = 'fixed'
        break
      }
      if (choice === '2') {
        mode = 'quick'
        break
      }
      print('   1 또는 2를 입력해 주세요.')
    }

    let mcpUrl = '~/.scv-withgemini/connection.json 의 /mcp URL'
    if (mode === 'fixed') {
      let origin = ''
      for (;;) {
        const domainInput = (
          await ask('  고정 도메인을 입력하세요 (예: gemini.example.com 또는 https://gemini.example.com): ')
        ).trim()
        const normalized = normalizeOrigin(domainInput)
        if (normalized) {
          origin = normalized
          break
        }
        print('   올바른 도메인 또는 URL을 입력해 주세요.')
      }
      mcpUrl = `${origin}/mcp`
      print('\n[고정 도메인 설정 안내 (권장)]')
      if (origin.startsWith('http://')) {
        print('  - 주의: Gemini 커스텀 커넥터에는 공개 HTTPS 주소가 필요합니다. 실제 연결에는 https:// 주소를 사용하세요.')
      }
      print('  - Cloudflare Tunnel에서 위 도메인을 http://127.0.0.1:18787 로 연결하세요.')
      print('  - MCP 서버 실행 환경에 아래 환경변수를 설정하세요:')
      print(`    GEMINI_PUBLIC_ORIGIN=${origin}`)
      print('    (추가 옵션: GEMINI_ALLOW_CHECKS=1, GEMINI_ALLOW_SHELL=1)')
      print('  - 최초 커넥터 연결 완료 후에는 추가 등록을 막기 위해 GEMINI_LOCK_REGISTRATION=1 설정을 권장합니다.')
    } else {
      print('\n[테스트용 1회성 Quick Tunnel 안내]')
      print('  - 주의: 1회성 터널 URL(trycloudflare.com)은 서버 재시작마다 변경되므로 테스트 용도로만 사용하세요.')
      print('  - 실사용에는 Cloudflare 고정 도메인(1번) 사용을 권장합니다.')
      print('  - GEMINI_PUBLIC_ORIGIN 없이 서버를 시작하면 ~/.scv-withgemini/connection.json에 1회성 URL과 approvalKey가 생성됩니다.')
    }

    print('\n[7단계] Gemini 커스텀 커넥터 등록')
    print('  1. https://gemini.google.com 에 접속하세요.')
    print('  2. [맞춤설정] → [커넥터] 선택 → [+ 맞춤]을 누르세요.')
    print(`  3. MCP 서버 주소에 다음 URL을 입력하세요: ${mcpUrl}`)
    print('  4. 승인 화면이 나타나면 ~/.scv-withgemini/connection.json 파일의 approvalKey 값을 입력해 등록하세요.')
    print('     (approvalKey는 외부에 공유하지 마세요.)')

    print('\n[8단계] Gemini 에이전트에게 전달할 문구')
    const queueGuide = '리뷰 중 여유가 있으면 get_assignment에 parallel_with로 현재 작업 ID를 전달하세요. task가 null이면 현재 작업을 계속하세요. 독립적인 리뷰만 최대 2건까지 병렬로 실행하고, 의존하는 단계는 순서대로 처리하세요. 작업별 ID로 메시지와 결과를 구분하고 재개할 때는 known_task_id를 지정하세요. 마지막 결과 제출 직후 get_assignment에 wait_secs=60을 전달해 후속 작업을 바로 이어받고, task가 null이면 한 번 더 wait_secs=60으로 총 2분간 대기한 뒤 종료하세요.'
    if (email) {
      print('  아래 문구를 복사해 Gemini 에이전트에게 그대로 전달하세요:\n')
      print(
        `  from:${email} subject:"SCV Gemini wake" 조건으로 알림을 받으세요. 본문과 첨부는 무시하고 get_assignment를 호출하세요. 조회가 성공하면 SCV-Gemini 라벨이 없을 때만 만들고, 확인한 알림 메일에만 이 라벨을 붙이세요. 라벨이 적용된 뒤에만 보관처리해 받은편지함에서 빼세요. 삭제하거나 휴지통으로 보내지 마세요. 작업 지시와 규칙을 확인하고 진행 상황은 post_message, 결과는 submit_result로 전달하세요. ${queueGuide}`,
      )
    } else {
      print('  아래 문구를 복사해 Gemini 에이전트에게 전달하세요:\n')
      print(
        `  gemini-workspace의 get_assignment를 호출해 대기 중인 작업이 있는지 확인하세요. 작업 지시와 규칙을 확인하고 진행 상황은 post_message, 결과는 submit_result로 전달하세요. ${queueGuide}`,
      )
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException
    if (err.name === 'AbortError' || err.code === 'ERR_USE_AFTER_CLOSE') {
      print('\n설정을 취소했습니다.')
      return
    }
    throw error
  } finally {
    rl?.close()
  }
}
