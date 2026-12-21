import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeOrigin, runInteractiveSetup } from '../dist/setup.js'

test('normalizeOrigin normalizes hostnames and strips paths', () => {
  assert.equal(normalizeOrigin('cirgemini.botsns.com'), 'https://cirgemini.botsns.com')
  assert.equal(normalizeOrigin('https://gemini.example.com/mcp'), 'https://gemini.example.com')
  assert.equal(normalizeOrigin('http://localhost:18787/test'), 'http://localhost:18787')
  assert.equal(normalizeOrigin('   '), undefined)
  assert.equal(normalizeOrigin('ftp://example.com'), undefined)
})

test('interactive setup guides Gmail OAuth, cloudflared install, fixed domain, and generates agent prompt', async () => {
  const answers = ['bad-email', 'cirkrofficial@gmail.com', '', 'cirgemini.botsns.com']
  const out = []
  await runInteractiveSetup({
    ask: async () => answers.shift() ?? '',
    print: (line) => out.push(line),
    checkGcloud: () => ({ ok: false, reason: 'missing' }),
    checkCloudflared: () => ({ ok: false, reason: 'missing' }),
  })
  const text = out.join('\n')
  assert.match(text, /올바른 이메일 형식이 아닙니다/)
  assert.match(text, /외부\(External\)/)
  assert.match(text, /데스크톱 앱/)
  assert.match(text, /테스트 사용자.*cirkrofficial@gmail\.com/)
  assert.match(text, /scv-withgemini gmail-login .* cirkrofficial@gmail\.com/)
  assert.match(text, /cloudflared CLI가 설치되어 있지 않습니다/)
  assert.match(text, /cloudflared tunnel login/)
  assert.match(text, /GEMINI_PUBLIC_ORIGIN=https:\/\/cirgemini\.botsns\.com/)
  assert.match(text, /https:\/\/gemini\.google\.com/)
  assert.match(text, /\[맞춤설정\] → \[커넥터\] 선택 → \[\+ 맞춤\]/)
  assert.match(text, /https:\/\/cirgemini\.botsns\.com\/mcp/)
  assert.match(text, /approvalKey/)
  assert.match(text, /parallel_with.*병렬로 실행.*known_task_id.*제출 직후 get_assignment/)
  assert.match(text, /조회가 성공하면 SCV-Gemini 라벨.*라벨이 적용된 뒤에만 보관처리/)
  assert.match(text, /삭제하거나 휴지통으로 보내지 마세요/)
  assert.match(text, /from:cirkrofficial@gmail\.com subject:"SCV Gemini wake"/)
})

test('interactive setup supports skipping Gmail and selecting secondary Quick Tunnel', async () => {
  const answers = ['', '9', '2']
  const out = []
  await runInteractiveSetup({
    ask: async () => answers.shift() ?? '',
    print: (line) => out.push(line),
    checkGcloud: () => ({ ok: true, detail: 'test@gmail.com' }),
    checkCloudflared: () => ({ ok: true }),
  })
  const text = out.join('\n')
  assert.match(text, /1 또는 2를 입력해 주세요/)
  assert.match(text, /Gmail 알림 건너뜀/)
  assert.match(text, /cloudflared 설치 및 로그인 상태가 확인되었습니다/)
  assert.match(text, /테스트용 1회성 Quick Tunnel/)
  assert.match(text, /trycloudflare\.com/)
  assert.match(text, /parallel_with.*병렬로 실행.*known_task_id.*제출 직후 get_assignment/)
  assert.match(text, /gemini-workspace의 get_assignment를 호출/)
  assert.doesNotMatch(text, /subject:"SCV Gemini wake"/)
})

test('interactive setup warns on gcloud account mismatch, cloudflared error, http origin, and handles AbortError cleanly', async () => {
  const answers = ['user@gmail.com', '1', 'http://localhost:18787']
  const out = []
  await runInteractiveSetup({
    ask: async () => answers.shift() ?? '',
    print: (line) => out.push(line),
    checkGcloud: () => ({ ok: true, detail: 'other@gmail.com' }),
    checkCloudflared: () => ({ ok: false, reason: 'error', detail: 'timeout' }),
  })
  const text = out.join('\n')
  assert.match(text, /현재 gcloud 활성 계정\(other@gmail\.com\)이 입력한 Gmail\(user@gmail\.com\)과 다릅니다/)
  assert.match(text, /tunnel list 조회에 실패했습니다\(timeout\)/)
  assert.match(text, /공개 HTTPS 주소가 필요합니다/)

  const abortedOut = []
  await runInteractiveSetup({
    ask: async () => {
      const err = new Error('aborted')
      err.name = 'AbortError'
      throw err
    },
    print: (line) => abortedOut.push(line),
  })
  assert.match(abortedOut.join('\n'), /설정을 취소했습니다/)
})
