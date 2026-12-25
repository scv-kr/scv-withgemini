import { isUtf8 } from 'node:buffer'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { createReadStream, lstat as statEntry, lstatSync, readdirSync, readFileSync } from 'node:fs'
import {
  chmod, mkdir, readFile, realpath, readdir, rename, writeFile, mkdtemp, rm,
} from 'node:fs/promises'
import { join, resolve, dirname, basename, relative } from 'node:path'
import { homedir } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'

const lstat = promisify(statEntry)
const gitExec = promisify(execFile)
const pending = new Map<string, Promise<void>>()

export async function serialized<T>(key: string, run: () => Promise<T>) {
  const previous = pending.get(key)
  let release!: () => void
  const done = new Promise<void>(resolve => { release = resolve })
  pending.set(key, done)
  try {
    await previous
    return await run()
  } finally {
    release()
    if (pending.get(key) === done) pending.delete(key)
  }
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export async function projectRoot(path = process.cwd()) {
  const cwd = await realpath(path)
  let dir = cwd
  for (;;) {
    if (isManagedClone(dir)) return dirname(dirname(dir))
    if (await statIfPresent(join(dir, '.git'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return cwd
    dir = parent
  }
}

export async function workspace(
  path: string,
  exact: boolean,
  signal?: AbortSignal,
  project?: string,
) {
  if (!await statIfPresent(path)) throw Error('Workspace does not exist: ' + path)
  const cwd = await realpath(path)
  if (!(await lstat(cwd)).isDirectory())
    throw Error('Workspace is not a directory: ' + path)
  const state = join(homedir(), '.scv-withgemini')
  if (
    cwd === state ||
    cwd.startsWith(state + '/') ||
    cwd === '/' ||
    cwd === homedir()
  )
    throw Error('Select a project directory')
  if (project && await projectRoot(cwd) !== project)
    throw Error('Workspace belongs to another project')
  if (exact) return cwd
  const { root, source } = await projectOrigin(cwd, signal)
  if (project && root !== project) throw Error('Workspace belongs to another project')
  const parent = join(root, '.scv-withgemini')
  return serialized(parent, async () => {
    signal?.throwIfAborted()
    return checkout(cwd, parent, source, signal)
  })
}

async function checkout(cwd: string, parent: string, source: string, signal?: AbortSignal) {
  const git = (...args: string[]) => gitText(cwd, args, signal)
  await mkdir(parent, { recursive: true })
  if (!(await lstat(parent)).isDirectory()) throw Error('Invalid checkout parent')
  try {
    await writeFile(join(parent, '.gitignore'), '*\n', { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const target = await safePath(parent, 'gemini-agent')
  if (!await statIfPresent(target)) {
    const tmp = await mkdtemp(join(parent, 'checkout-'))
    try {
      await git(...FETCH_CONFIG, 'clone', '--no-local', '--', source, tmp)
      await rename(tmp, target)
    } catch (e) {
      await rm(tmp, { recursive: true, force: true })
      if (!['ENOTEMPTY', 'EEXIST'].includes((e as NodeJS.ErrnoException).code ?? ''))
        throw Error(`git clone failed for ${source}: ${gitReason(e)}`)
    }
  }
  await checkCheckout(target, source, signal)
  return target
}

function gitReason(e: unknown) {
  const err = e as { stderr?: string | Buffer; message?: string }
  const text = String(err.stderr ?? '').trim() || String(err.message ?? e)
  return text.split('\n')[0]
}

async function gitText(cwd: string, args: string[], signal?: AbortSignal, timeout = 120000) {
  const { stdout } = await gitExec('git', args, {
    cwd, signal, timeout,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  return stdout.trim()
}

async function projectOrigin(project: string, signal?: AbortSignal) {
  let root: string
  try {
    root = await gitText(project, ['rev-parse', '--show-toplevel'], signal)
  } catch {
    throw Error('Not a Git working tree: ' + project)
  }
  if (root === homedir() || root === '/')
    throw Error('Select a project repository')
  let origin: string
  try {
    origin = await gitText(project, ['remote', 'get-url', 'origin'], signal)
  } catch {
    throw Error(
      `No origin remote for project ${root}; set workspace_exact to use the directory as is`,
    )
  }
  if (
    !origin ||
    origin.startsWith('-') ||
    origin.includes('::') ||
    /^https?:\/\/[^/]*@/.test(origin)
  )
    throw Error('Invalid origin')
  const source = /^(https?:\/\/|ssh:\/\/|git@)/.test(origin)
    ? origin
    : resolve(root, origin)
  return { root, source }
}

const CLONE_CONFIG =
  /^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks)|remote\.origin\.(url|fetch)|branch\.[^\s]+\.(remote|merge)|user\.(name|email))$/

const FETCH_CONFIG = [
  'protocol.allow=never',
  'protocol.file.allow=always',
  'protocol.https.allow=always',
  'protocol.ssh.allow=always',
  'core.fsmonitor=false',
  'core.hooksPath=/dev/null',
  'core.alternateRefsCommand=',
  'gc.auto=0',
  'maintenance.auto=false',
  'fetch.writeCommitGraph=false',
].flatMap((c) => ['-c', c])

async function gitRun(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
  env: NodeJS.ProcessEnv = {},
) {
  const { stdout, stderr } = await gitExec('git', args, {
    cwd, signal,
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
  })
  return stderr + stdout
}

export function isManagedClone(dir: string) {
  return basename(dir) === 'gemini-agent' && basename(dirname(dir)) === '.scv-withgemini'
}

async function checkCloneConfig(repo: string, signal?: AbortSignal, label = 'clone') {
  const bad = (await gitRun(repo, ['config', '--local', '--name-only', '--list'], signal))
    .split('\n')
    .filter(Boolean)
    .find((k) => !CLONE_CONFIG.test(k))
  if (bad) throw Error(`Untrusted ${label} config: ${bad}`)
}

async function checkCheckout(clone: string, source: string, signal?: AbortSignal) {
  if (await realpath(clone) !== clone || !(await lstat(join(clone, '.git'))).isDirectory())
    throw Error('Invalid checkout')
  await checkCloneConfig(clone, signal)
  if (await gitText(clone, ['config', '--local', 'remote.origin.url'], signal) !== source)
    throw Error('Checkout origin mismatch')
}

async function openMirror(parent: string, signal?: AbortSignal) {
  const mirror = join(parent, 'mirror.git')
  if (!await statIfPresent(mirror)) {
    const tmp = await mkdtemp(join(parent, 'mirror-'))
    try {
      await gitRun(parent, ['init', '-q', '--bare', '--', tmp], signal)
      await rename(tmp, mirror)
    } catch (e) {
      await rm(tmp, { recursive: true, force: true })
      if (!await statIfPresent(mirror)) throw e
    }
  }
  if (!(await lstat(mirror)).isDirectory()) throw Error('Invalid mirror')
  if (await gitText(mirror, ['rev-parse', '--is-bare-repository'], signal) !== 'true')
    throw Error('Invalid mirror')
  await checkCloneConfig(mirror, signal, 'mirror')
  return mirror
}

export async function syncClone(clone: string, signal?: AbortSignal) {
  try {
    await gitFetch(clone, signal)
    if ((await gitRun(clone, ['-c', 'core.fsmonitor=false', 'status', '--porcelain'], signal)).trim())
      return 'clone kept: local changes'
    let revisions: string
    try {
      revisions = await gitText(clone, ['rev-parse', 'HEAD', '@{u}'], signal)
    } catch {
      return 'clone kept: no upstream'
    }
    const [before, upstream] = revisions.split('\n')
    if (before === upstream) return 'clone up to date ' + before.slice(0, 7)
    try {
      await gitRun(clone, [...FETCH_CONFIG, 'merge', '--ff-only', '--no-overwrite-ignore', '-q', '@{u}'], signal)
    } catch {
      return 'clone kept: not a fast-forward'
    }
    const after = await gitText(clone, ['rev-parse', 'HEAD'], signal)
    return before === after
      ? 'clone up to date ' + after.slice(0, 7)
      : `clone updated ${before.slice(0, 7)}..${after.slice(0, 7)}`
  } catch (e) {
    return 'clone not updated: ' + String((e as Error).message).split('\n')[0]
  }
}

export async function gitFetch(clone: string, signal?: AbortSignal) {
  const parent = dirname(clone)
  if (!isManagedClone(clone))
    throw Error(
      'Fetch needs a managed clone; workspace_exact tasks use the owner checkout',
    )
  const { root, source } = await projectOrigin(dirname(parent), signal)
  if (root !== dirname(parent)) throw Error('Invalid checkout')
  await checkCheckout(clone, source, signal)
  const mirror = await openMirror(parent, signal)
  const output = await gitRun(mirror, [
    ...FETCH_CONFIG,
    'fetch', '--no-tags', '--prune', '--',
    source, '+refs/heads/*:refs/remotes/origin/*',
  ], signal)
  await gitRun(
    clone,
    [
      ...FETCH_CONFIG,
      'fetch', '--no-tags', '--prune', '--no-write-fetch-head', '--',
      mirror, '+refs/remotes/origin/*:refs/remotes/origin/*',
    ],
    signal,
    { GIT_PROTOCOL_FROM_USER: '0' },
  )
  return { action: 'fetch' as const, output: clip(output) }
}

const RESTRICTED_NAME =
  /^\.git$|^\.env($|\.)|^\.envrc$|^\.git-credentials$|^\.ssh$|^\.npmrc$|^\.scv-withgemini$|^\.scv-codegraph$|^\.aws$|^\.gnupg$|^\.netrc$|^\.pypirc$|^\.docker$|^id_(rsa|ed25519|ecdsa|dsa)($|\.)|^credentials\.json$|^(gmail|oauth|connection)\.json$|client_secret.*\.json$|\.(pem|key|p12|pfx|kdbx|jks)$/i

async function safePath(root: string, path: string, create = false) {
  if (path === '.') return root
  if (path.includes('\0')) throw Error('Restricted path')
  let current = root
  for (const part of path.split('/')) {
    if (!part || part === '.' || part === '..' || RESTRICTED_NAME.test(part))
      throw Error('Restricted path')
    current = join(current, part)
    let stat
    try {
      stat = lstatSync(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (create && !stat) {
      await mkdir(current, { recursive: true })
      stat = lstatSync(current)
    }
    if (stat && !(stat.isDirectory() || (stat.isFile() && stat.nlink === 1)))
      throw Error('Restricted entry')
  }
  return current
}

export async function list(root: string, path: string) {
  return (await readdir(await safePath(root, path), { withFileTypes: true }))
    .filter((e) => !RESTRICTED_NAME.test(e.name) && !e.isSymbolicLink())
    .map((e) => ({
      path: join(path, e.name),
      kind: e.isDirectory() ? 'directory' : 'file',
    }))
}
export async function readRange(
  root: string, path: string, start: number, end: number | undefined, signal: AbortSignal,
) {
  if (!Number.isSafeInteger(start) || start < 1)
    throw Error('start_line must be at least 1')
  if (end !== undefined && (!Number.isSafeInteger(end) || end < start))
    throw Error('end_line must be at least start_line')
  if (start === 1 && end === undefined) return read(root, path, signal)
  const file = await safePath(root, path)
  const cached = getCachedFile(file)
  if (cached === undefined) throw Error('ENOENT')
  if (cached === false) throw Error('Expected a regular file')
  if (cached) {
    const text = cached.buf.toString('utf8')
    let line = 1
    let pos = 0
    let startPos = start === 1 ? 0 : -1
    while (pos < text.length) {
      const newline = text.indexOf('\n', pos)
      const next = newline < 0 ? text.length : newline + 1
      if (line === start && startPos === -1) startPos = pos
      if (newline >= 0) {
        if (line === end) {
          return startPos === -1 ? '' : text.slice(startPos, next)
        }
        line++
      }
      pos = next
    }
    return startPos === -1 ? '' : text.slice(startPos)
  }
  const stream = createReadStream(file, { encoding: 'utf8', signal })
  let line = 1
  let bytes = 0
  const parts: string[] = []
  for await (const chunk of stream) {
    let pos = 0
    while (pos < chunk.length) {
      const newline = chunk.indexOf('\n', pos)
      const next = newline < 0 ? chunk.length : newline + 1
      if (line >= start) {
        const part = chunk.slice(pos, next)
        bytes += Buffer.byteLength(part)
        if (bytes > 1048576) throw Error('Range too large. Request fewer lines.')
        parts.push(part)
      }
      if (newline >= 0) {
        if (line === end) return parts.join('')
        line++
      }
      pos = next
    }
  }
  return parts.join('')
}

export async function read(root: string, path: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const file = await safePath(root, path)
  const cached = getCachedFile(file)
  if (cached) return cached.buf.toString('utf8')
  if (cached === null) throw Error('File too large')
  const stat = await lstat(file)
  if (!stat.isFile()) throw Error('Not a regular file')
  if (stat.size > 1048576) throw Error('File too large')
  return signal ? readFile(file, { encoding: 'utf8', signal }) : readFile(file, 'utf8')
}
export async function write(root: string, path: string, content: string) {
  const file = await safePath(root, path)
  if (file === root || Buffer.byteLength(content) > 1048576)
    throw Error('Invalid file or size')
  const parent = dirname(path)
  if (parent !== '.') await safePath(root, parent, true)
  const existing = await statIfPresent(file)
  if (existing?.isDirectory()) throw Error('Invalid file or size')
  const tmp = join(dirname(file), '.' + basename(file) + randomUUID())
  await writeFile(tmp, content, {
    flag: 'wx',
    mode: existing?.mode ?? 0o600,
  })
  try {
    if (existing) await chmod(tmp, existing.mode & 0o777)
    await rename(tmp, file)
    const prev = fileCache.get(file)
    if (prev) {
      fileCacheBytes -= prev.buf.length
      fileCache.delete(file)
    }
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
  return { ok: true }
}

const MAX_OUTPUT = 65536

function clip(text: string) {
  if (Buffer.byteLength(text) <= MAX_OUTPUT) return text
  return Buffer.from(text).subarray(0, MAX_OUTPUT).toString('utf8') + '\n...[truncated]'
}

async function* walkFiles(
  root: string,
  startPath: string,
  mode: { glob: (path: string) => boolean; fixed: string } | { search: (directory: boolean) => void },
  signal?: AbortSignal,
  from = '',
): AsyncGenerator<string> {
  const onSkip = 'search' in mode ? mode.search : undefined
  const base = await safePath(root, startPath)
  const stat = await lstat(base)
  if (stat.isFile()) {
    const file = relative(root, base)
    if (file >= from && (!('glob' in mode) || mode.glob(file))) yield file
    return
  }
  async function* visit(dir: string): AsyncGenerator<string> {
    signal?.throwIfAborted()
    let children
    try {
      children = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      if (!onSkip || !unreadable(error)) throw error
      onSkip(true)
      return
    }
    const entries = children
      .filter(e => !e.isSymbolicLink() && e.name !== 'node_modules' && !RESTRICTED_NAME.test(e.name))
      .map(e => e.name + (e.isDirectory() ? '/' : ''))
      .sort()
    const prefix = relative(root, dir)
    let ops = 0
    for (const name of entries) {
      if ((++ops & 63) === 0) {
        signal?.throwIfAborted()
        await yieldLoop()
      }
      const directory = name.endsWith('/')
      const leaf = directory ? name.slice(0, -1) : name
      const path = prefix ? join(prefix, leaf) : leaf
      if (directory && 'glob' in mode && mode.fixed) {
        const branch = path + '/'
        if (!mode.fixed.startsWith(branch) && !branch.startsWith(mode.fixed)) continue
      }
      if (directory ? path + '/' < from && !from.startsWith(path + '/') : path < from)
        continue
      if (!directory) {
        if ('search' in mode) {
          yield path
          continue
        }
        if (!mode.glob(path)) continue
      }
      const full = join(dir, leaf)
      let st
      try {
        st = lstatSync(full)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') st = undefined
        else if (!onSkip || !unreadable(error)) throw error
        else st = undefined
      }
      if (!st) {
        onSkip?.(directory)
        continue
      }
      if (directory) {
        if (st.isDirectory()) yield* visit(full)
      } else if (st.isFile() && st.nlink === 1) {
        yield path
      }
    }
  }
  yield* visit(base)
}

async function* searchBatches(files: AsyncIterable<string>) {
  let batch: string[] = []
  for await (const path of files) {
    batch.push(path)
    if (batch.length === 64) {
      yield batch
      batch = []
    }
  }
  if (batch.length) yield batch
}

function globToRegExp(norm: string) {
  let rx = '^'
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i]
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          rx += '(?:.*/)?'
          i += 2
        } else {
          rx += '.*'
          i += 1
        }
      } else {
        rx += '[^/]*'
      }
    } else if (ch === '?') {
      rx += '[^/]'
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      rx += '\\' + ch
    } else {
      rx += ch
    }
  }
  return new RegExp(rx + '$')
}

export async function globFiles(
  root: string,
  pattern: string,
  subPath = '.',
  maxResults = 200,
  signal?: AbortSignal,
  cursor?: string,
) {
  if (!Number.isFinite(maxResults) || maxResults < 1)
    throw Error('maxResults must be at least 1')
  const norm = pattern.replaceAll('\\', '/').replace(/^\.\//, '')
  const re = globToRegExp(norm)
  const fixed = subPath === '.' ? norm.split(/[*?]/, 1)[0] : ''
  const files: string[] = []
  let truncated = false
  const glob = (rel: string) => {
    if (cursor && rel <= cursor) return false
    const target = subPath === '.' ? rel : relative(subPath, rel).replaceAll('\\', '/')
    return re.test(rel) || (target !== rel && re.test(target))
  }
  for await (const rel of walkFiles(root, subPath, { glob, fixed }, signal, cursor)) {
    if (files.length >= maxResults) {
      truncated = true
      break
    }
    files.push(rel)
  }
  return { files, truncated, ...(truncated && { next_cursor: files.at(-1) }) }
}

type SearchMatch = {
  path: string
  line: number
  text: string
  before?: string[]
  after?: string[]
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

function searchDecoder(sample: Buffer, reuseUtf8 = false) {
  let encoding = 'utf-8'
  if (sample[0] === 0xff && sample[1] === 0xfe) encoding = 'utf-16le'
  else if (sample[0] === 0xfe && sample[1] === 0xff) encoding = 'utf-16be'
  else if (sample.length >= 8 && sample.includes(0)) {
    const pairs = Math.min(2048, Math.floor(sample.length / 2))
    let even = 0
    let odd = 0
    for (let i = 0; i < pairs * 2; i += 2) {
      if (sample[i] === 0) even++
      if (sample[i + 1] === 0) odd++
    }
    if (even === 0 && odd >= pairs * 0.75) encoding = 'utf-16le'
    if (odd === 0 && even >= pairs * 0.75) encoding = 'utf-16be'
  }
  return reuseUtf8 && encoding === 'utf-8'
    ? utf8Decoder
    : new TextDecoder(encoding, { fatal: true })
}

function excerpt(text: string, index = 0, width = 0) {
  const margin = Math.max(0, Math.floor((300 - width) / 2))
  let start = Math.max(0, Math.min(index - margin, text.length - 300))
  if (start && /[\uDC00-\uDFFF]/.test(text[start])) start--
  const snippet = text.slice(start, start + 300).replace(/[\uD800-\uDBFF]$/, '')
  return text.length > 300 ? Buffer.from(snippet).toString('utf8') : snippet
}

async function scanText(
  path: string,
  chunks: AsyncIterable<Buffer> | Buffer[],
  query: string,
  regex: RegExp | null,
  after: number,
  remaining: number,
  context: number,
  signal?: AbortSignal,
) {
  const matches: SearchMatch[] = []
  const previous: string[] = []
  let decoder: TextDecoder | undefined
  let lineNumber = 1
  let head = ''
  let pending = ''
  let found: string | undefined
  let bytes = 0
  let skipped = 0
  let more = false
  let cr = false
  const regexLimit = 8 * 1024 * 1024

  function append(part: string) {
    if (head.length < 300) head += part.slice(0, 300 - head.length)
    if (lineNumber <= after || more) return
    if (regex) {
      if (bytes > regexLimit) return
      bytes += Buffer.byteLength(part)
      pending = bytes > regexLimit ? '' : pending + part
    } else if (found !== undefined) {
      if (found.length < 300) found += part.slice(0, 300 - found.length)
    } else {
      const text = pending + part
      const index = text.indexOf(query)
      if (index >= 0) {
        found = excerpt(text, index, query.length)
        pending = ''
      } else {
        pending = text.slice(-(query.length + 150))
      }
    }
  }

  function finishLine() {
    const preview = context ? excerpt(head) : ''
    if (context) {
      for (let i = matches.length - 1; i >= 0 && lineNumber - matches[i].line <= context; i--)
        matches[i].after!.push(preview)
    }
    if (regex && lineNumber > after && !more) {
      if (bytes > regexLimit) skipped++
      else {
        const match = regex.exec(pending)
        if (match) found = excerpt(pending, match.index, match[0].length)
      }
    }
    if (found !== undefined) {
      if (matches.length === remaining) more = true
      else matches.push({
        path, line: lineNumber, text: excerpt(found),
        ...(context ? { before: [...previous], after: [] } : {}),
      })
    }
    if (context) {
      previous.push(preview)
      if (previous.length > context) previous.shift()
    }
    lineNumber++
    bytes = 0
    head = pending = ''
    found = undefined
  }

  function consume(text: string) {
    if (cr) text = '\r' + text
    cr = text.endsWith('\r')
    if (cr) text = text.slice(0, -1)
    let pos = 0
    while (pos < text.length) {
      if (more && (!matches.length || lineNumber > matches[matches.length - 1].line + context)) break
      const end = text.indexOf('\n', pos)
      if (end < 0) {
        append(text.slice(pos))
        break
      }
      append(text.slice(pos, end > pos && text[end - 1] === '\r' ? end - 1 : end))
      const missed = found === undefined
      finishLine()
      pos = end + 1
      if (missed && !regex && !context && query && !more) {
        const nextHit = text.indexOf(query, pos)
        const stop = nextHit < 0 ? text.length : nextHit
        while (pos < stop) {
          const newline = text.indexOf('\n', pos)
          if (newline < 0 || newline >= stop) break
          lineNumber++
          pos = newline + 1
        }
      }
    }
  }

  if (Array.isArray(chunks) && chunks.length === 1) {
    signal?.throwIfAborted()
    const buf = chunks[0]
    let utf8Confirmed = false
    if (
      !regex &&
      query &&
      buf.length >= 2 &&
      !(buf[0] === 0xff && buf[1] === 0xfe) &&
      !(buf[0] === 0xfe && buf[1] === 0xff) &&
      !buf.includes(0)
    ) {
      if (!buf.includes(query, 0, 'utf8'))
        return { matches: [], more: false, skipped: 0 }
      utf8Confirmed = true
    }
    const dec = searchDecoder(buf, true)
    const text = dec.decode(buf)
    if (!utf8Confirmed && text.includes('\0')) return null
    if (!utf8Confirmed && !regex && !text.includes(query))
      return { matches: [], more: false, skipped: 0 }
    consume(text)
    if (cr) append('\r')
    if (head.length || lineNumber === 1) finishLine()
    return { matches, more, skipped }
  }
  for await (const chunk of chunks) {
    signal?.throwIfAborted()
    decoder ??= searchDecoder(chunk)
    const text = decoder.decode(chunk, { stream: true })
    if (text.includes('\0')) return null
    consume(text)
  }
  if (decoder) consume(decoder.decode())
  if (cr) append('\r')
  if (head.length || lineNumber === 1) finishLine()
  return { matches, more, skipped }
}

function unreadable(error: unknown) {
  return ['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EISDIR', 'EIO', 'ESTALE']
    .includes((error as NodeJS.ErrnoException).code ?? '')
}

const FILE_CACHE_MAX_BYTES = 32 * 1024 * 1024
type CachedFile = {
  mtimeMs: number
  size: number
  ino: number
  buf: Buffer
  utf8: boolean
  hasNull: boolean
  hasCR: boolean
}
const fileCache = new Map<string, CachedFile>()
let fileCacheBytes = 0

function getCachedFile(full: string): CachedFile | null | false | undefined {
  let stat
  try {
    stat = lstatSync(full)
  } catch (error) {
    if (!unreadable(error)) throw error
    return undefined
  }
  if (!stat.isFile() || stat.nlink !== 1) return false
  if (stat.size > 1048576) return null
  const hit = fileCache.get(full)
  if (
    hit &&
    hit.mtimeMs === stat.mtimeMs &&
    hit.size === stat.size &&
    hit.ino === stat.ino
  ) {
    fileCache.delete(full)
    fileCache.set(full, hit)
    return hit
  }
  let buf: Buffer
  try {
    buf = readFileSync(full)
  } catch (error) {
    if (!unreadable(error)) throw error
    return undefined
  }
  const hasNull = buf.includes(0)
  const hasUtf16Bom =
    buf.length >= 2 &&
    ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))
  const utf8 = !hasNull && !hasUtf16Bom && isUtf8(buf)
  const hasCR = utf8 && buf.includes(13)
  const entry: CachedFile = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    ino: stat.ino,
    buf,
    utf8,
    hasNull,
    hasCR,
  }
  if (hit) {
    fileCacheBytes -= hit.buf.length
    fileCache.delete(full)
  }
  while (fileCacheBytes + buf.length > FILE_CACHE_MAX_BYTES && fileCache.size > 0) {
    const oldestKey = fileCache.keys().next().value!
    const oldest = fileCache.get(oldestKey)!
    fileCacheBytes -= oldest.buf.length
    fileCache.delete(oldestKey)
  }
  if (buf.length <= FILE_CACHE_MAX_BYTES) {
    fileCache.set(full, entry)
    fileCacheBytes += buf.length
  }
  return entry
}

const yieldLoop = () => new Promise<void>(resolve => setImmediate(resolve))

export async function searchFiles(
  root: string,
  query: string,
  subPath = '.',
  isRegex = false,
  maxResults = 50,
  signal?: AbortSignal,
  cursor?: { path: string; line: number },
  context = 0,
) {
  if (!Number.isFinite(maxResults) || maxResults < 1)
    throw Error('maxResults must be at least 1')
  if (!Number.isFinite(context) || context < 0)
    throw Error('context must be non-negative')
  const re = isRegex ? new RegExp(query) : null
  const reMulti = isRegex ? new RegExp(query, 'm') : null
  const queryBuf = !isRegex ? Buffer.from(query, 'utf8') : null
  const matches: SearchMatch[] = []
  const stats = {
    scanned_files: 0,
    streamed_files: 0,
    skipped_binary: 0,
    skipped_unreadable: 0,
    skipped_directories: 0,
    skipped_regex_lines: 0,
  }
  const search = (directory: boolean) => {
    if (directory) stats.skipped_directories++
    else stats.skipped_unreadable++
  }
  const files = walkFiles(root, subPath, { search }, signal, cursor?.path)
  for await (const batch of searchBatches(files)) {
    signal?.throwIfAborted()
    await yieldLoop()
    signal?.throwIfAborted()
    for (const path of batch) {
      signal?.throwIfAborted()
      const full = join(root, path)
      const entry = getCachedFile(full)
      if (entry === false) continue
      if (entry === undefined) {
        stats.skipped_unreadable++
        continue
      }
      if (entry === null) {
        stats.streamed_files++
      } else if (entry.utf8) {
        if (queryBuf && entry.buf.indexOf(queryBuf) === -1) {
          stats.scanned_files++
          continue
        }
        if (reMulti && !entry.hasCR && !reMulti.test(entry.buf.toString('utf8'))) {
          stats.scanned_files++
          continue
        }
      }
      try {
        const chunks = entry === null
          ? createReadStream(full, { highWaterMark: 65536, signal })
          : [entry.buf]
        const result = await scanText(
          path, chunks, query, re, cursor?.path === path ? cursor.line : 0,
          maxResults - matches.length, context, signal,
        )
        if (!result) {
          stats.skipped_binary++
          continue
        }
        stats.scanned_files++
        stats.skipped_regex_lines += result.skipped
        matches.push(...result.matches)
        if (result.more) {
          const last = matches[matches.length - 1]
          return { matches, ...stats, truncated: true, next_cursor: { path: last.path, line: last.line } }
        }
      } catch (error) {
        signal?.throwIfAborted()
        if ((error as NodeJS.ErrnoException).code === 'ERR_ENCODING_INVALID_ENCODED_DATA')
          stats.skipped_binary++
        else if (unreadable(error)) stats.skipped_unreadable++
        else throw error
      }
    }
  }
  return { matches, ...stats, truncated: false }
}

async function diffPage(
  cwd: string, args: string[], cursor?: string, signal?: AbortSignal,
) {
  const parts = cursor?.split(':') ?? ['0']
  if (parts.length > 2) throw Error('Invalid diff cursor')
  const [rawOffset, previous] = parts
  const offset = Number(rawOffset)
  if (!/^\d+$/.test(rawOffset) || !Number.isSafeInteger(offset) || offset < 0)
    throw Error('Invalid diff cursor')
  const child = spawn('git', args, {
    cwd, signal, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  const digest = createHash('sha256')
  const page = Buffer.alloc(MAX_OUTPUT + 1)
  let size = 0
  let error = ''
  child.stderr.setEncoding('utf8').on('data', chunk => {
    if (error.length < 4096) error += chunk
  })
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (chunk: Buffer) => {
      digest.update(chunk)
      const start = Math.max(0, offset - size)
      if (start < chunk.length && size < offset + page.length)
        chunk.copy(page, Math.max(0, size - offset), start)
      size += chunk.length
    })
    child.once('error', reject)
    child.once('close', code => {
      if (code === 0) resolve()
      else reject(Error(error.trim() || 'git diff failed'))
    })
  })
  const hash = digest.digest('hex')
  if (previous && previous !== hash) throw Error('Diff changed. Restart without cursor.')
  if (offset > size || (page[0] & 0xc0) === 0x80) throw Error('Invalid diff cursor')
  let length = Math.min(MAX_OUTPUT, size - offset)
  while (length && (page[length] & 0xc0) === 0x80) length--
  const truncated = offset + length < size
  return {
    action: 'diff' as const,
    output: page.toString('utf8', 0, length),
    truncated,
    ...(truncated && { next_cursor: (offset + length) + ':' + hash }),
  }
}

export async function gitInfo(
  root: string,
  action: 'status' | 'diff' | 'log',
  opts: { path?: string; staged?: boolean; limit?: number; cursor?: string } = {},
  signal?: AbortSignal,
) {
  if (isManagedClone(root)) await checkCloneConfig(root, signal)
  const args = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null']
  if (action === 'status') {
    args.push('status', '--short', '--branch')
  } else if (action === 'diff') {
    args.push('diff', '--no-ext-diff', '--no-textconv')
    if (opts.staged) args.push('--staged')
  } else {
    const n = Number.isFinite(opts.limit)
      ? Math.min(Math.max(Math.trunc(opts.limit!), 1), 50)
      : 10
    args.push('log', `--max-count=${n}`, '--oneline')
  }
  if (opts.path) {
    const target = await safePath(root, opts.path)
    args.push('--', relative(root, target) || '.')
  }
  if (action === 'diff') return diffPage(root, args, opts.cursor, signal)
  const { stdout } = await gitExec('git', args, {
    cwd: root,
    signal,
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  return { action, output: clip(stdout) }
}

export async function currentBranch(root: string, signal?: AbortSignal) {
  try {
    const name = await gitText(root, ['rev-parse', '--abbrev-ref', 'HEAD'], signal, 5000)
    return name && name !== 'HEAD' ? name : null
  } catch {
    signal?.throwIfAborted()
    return null
  }
}

export async function runExec(
  root: string,
  cmd: string,
  args: string[],
  timeoutSecs: number,
  signal: AbortSignal,
) {
  const env: NodeJS.ProcessEnv = {}
  for (const k of ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR']) {
    if (process.env[k] !== undefined) env[k] = process.env[k]
  }
  env.GIT_TERMINAL_PROMPT = '0'
  signal.throwIfAborted()
  const child = spawn(cmd, args, {
    cwd: root,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let timed_out = false
  let cancelled = false
  let failure: Error | undefined
  let force: Promise<void> | undefined
  const kill = (name: NodeJS.Signals) => {
    if (!child.pid) return
    try {
      process.kill(-child.pid, name)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH')
        failure = error as Error
    }
  }
  const stop = (reason: 'timeout' | 'cancel' | 'overflow') => {
    if (force) return
    timed_out = reason === 'timeout'
    cancelled = reason === 'cancel'
    if (reason === 'overflow') failure = Error('Command output exceeded 2 MiB')
    kill('SIGTERM')
    force = new Promise<void>((resolve) => {
      setTimeout(() => {
        kill('SIGKILL')
        resolve()
      }, 300)
    })
  }
  const collect = (stream: NodeJS.ReadableStream) => {
    const chunks: Buffer[] = []
    let size = 0
    stream.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 2 * 1024 * 1024) stop('overflow')
      else if (size - chunk.length <= MAX_OUTPUT) chunks.push(chunk)
    })
    return () => clip(Buffer.concat(chunks).toString('utf8'))
  }
  const stdout = collect(child.stdout)
  const stderr = collect(child.stderr)
  const abort = () => stop('cancel')
  signal.addEventListener('abort', abort, { once: true })
  const timeoutMs =
    Math.min(Math.max(Number.isFinite(timeoutSecs) ? timeoutSecs : 120, 1), 300) * 1000
  const timer = setTimeout(() => stop('timeout'), timeoutMs)
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    await force
    if (failure) throw failure
    return {
      exit_code: timed_out ? 124 : cancelled ? 130 : code ?? 1,
      timed_out,
      ...(cancelled ? { cancelled: true } : {}),
      stdout: stdout(),
      stderr: stderr(),
    }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

const combinedSymbolRe =
  /^(?:\s*(?:export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|type|interface|enum)|(?:async\s+)?function|(?:abstract\s+)?class|(?:async\s+)?def|func\s+(?:\([^)]*\)\s*)?|(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl)|type\s+\w+\s+(?:struct|interface)\b)\s*\w+|#{1,3}\s+\S)/

export async function outlineFile(
  root: string,
  path: string,
  signal?: AbortSignal,
  maxSymbols = 200,
) {
  signal?.throwIfAborted()
  const file = await safePath(root, path)
  const cached = getCachedFile(file)
  if (cached === undefined) throw Error('ENOENT')
  if (cached === false) throw Error('Expected a regular file')
  if (cached) {
    const symbols: Array<{ line: number; text: string }> = []
    const text = cached.buf.toString('utf8')
    let lineNum = 0
    let pos = 0
    while (pos < text.length) {
      const newline = text.indexOf('\n', pos)
      const endPos = newline < 0 ? text.length : newline
      const line =
        endPos > pos && text.charCodeAt(endPos - 1) === 13
          ? text.slice(pos, endPos - 1)
          : text.slice(pos, endPos)
      lineNum++
      if (combinedSymbolRe.test(line)) {
        if (symbols.length >= maxSymbols) {
          return { path, total_lines: lineNum, symbols, truncated: true }
        }
        symbols.push({ line: lineNum, text: line.trim().slice(0, 160) })
      }
      if (newline < 0) break
      pos = newline + 1
    }
    return { path, total_lines: lineNum, symbols, truncated: false }
  }
  const stream = createReadStream(file, { encoding: 'utf8', signal })
  const symbols: Array<{ line: number; text: string }> = []
  let lineNum = 0
  let tail = ''
  let truncated = false
  try {
    for await (const chunk of stream) {
      const parts = (tail + chunk).split(/\r?\n/)
      tail = parts.pop() ?? ''
      for (const line of parts) {
        lineNum++
        if (combinedSymbolRe.test(line)) {
          if (symbols.length >= maxSymbols) {
            truncated = true
            stream.destroy()
            return { path, total_lines: lineNum, symbols, truncated }
          }
          symbols.push({ line: lineNum, text: line.trim().slice(0, 160) })
        }
      }
    }
    if (tail) {
      lineNum++
      if (combinedSymbolRe.test(tail)) {
        if (symbols.length >= maxSymbols) truncated = true
        else symbols.push({ line: lineNum, text: tail.trim().slice(0, 160) })
      }
    }
  } finally {
    stream.destroy()
  }
  return { path, total_lines: lineNum, symbols, truncated }
}

export async function workspaceContext(root: string, signal?: AbortSignal) {
  const [entriesRes, statusRes] = await Promise.allSettled([
    list(root, '.'),
    gitInfo(root, 'status', {}, signal),
  ])
  const entries =
    entriesRes.status === 'fulfilled' ? entriesRes.value.slice(0, 60) : undefined
  const entries_truncated =
    entriesRes.status === 'fulfilled' ? entriesRes.value.length > 60 : undefined
  const git_status =
    statusRes.status === 'fulfilled' ? statusRes.value.output : undefined
  let branch: string | undefined
  if (git_status) {
    const first = git_status.split(/\r?\n/, 1)[0] ?? ''
    const m = first.match(/^##\s+([^\s.]+)/)
    if (m && m[1] !== 'HEAD') branch = m[1]
  }
  return {
    ...(entries ? { entries } : {}),
    ...(entries_truncated ? { entries_truncated } : {}),
    ...(branch ? { branch } : {}),
    ...(git_status !== undefined ? { git_status } : {}),
  }
}
