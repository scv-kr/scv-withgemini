import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
  mkdtempSync,
} from 'node:fs'
import { join, resolve, dirname, basename } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'

export function workspace(path: string, exact: boolean) {
  const cwd = realpathSync(path)
  if (!lstatSync(cwd).isDirectory()) throw Error('Expected directory')
  const state = join(homedir(), '.scv-withgemini')
  if (
    cwd === state ||
    cwd.startsWith(state + '/') ||
    cwd === '/' ||
    cwd === homedir()
  )
    throw Error('Select a project directory')
  if (exact) return cwd
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 120000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      stdio: 'pipe',
    }).trim()
  const root = git('rev-parse', '--show-toplevel')
  if (root === homedir() || root === '/')
    throw Error('Select a project repository')
  const origin = git('remote', 'get-url', 'origin')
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
  const parent = join(root, '.scv-withgemini')
  if (!existsSync(parent)) mkdirSync(parent)
  if (!lstatSync(parent).isDirectory()) throw Error('Invalid checkout parent')
  if (!existsSync(join(parent, '.gitignore')))
    writeFileSync(join(parent, '.gitignore'), '*\n', { flag: 'wx' })
  const target = safePath(parent, 'gemini-agent')
  if (!existsSync(target)) {
    const tmp = mkdtempSync(join(parent, 'checkout-'))
    git('clone', '--no-local', '--', source, tmp)
    renameSync(tmp, target)
  }
  if (git('-C', target, 'remote', 'get-url', 'origin') !== source)
    throw Error('Checkout origin mismatch')
  if (!lstatSync(join(target, '.git')).isDirectory())
    throw Error('Invalid checkout')
  return target
}

function safePath(root: string, path: string, mkdir = false) {
  if (path === '.') return root
  let current = root
  for (const part of path.split('/')) {
    if (
      !part ||
      part === '.' ||
      part === '..' ||
      /^\.git$|^\.env($|\.)|^\.ssh$|^\.npmrc$|^\.scv-withgemini$/i.test(part)
    )
      throw Error('Restricted path')
    current = join(current, part)
    if (mkdir && !existsSync(current)) mkdirSync(current)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (stat && !(stat.isDirectory() || (stat.isFile() && stat.nlink === 1)))
      throw Error('Restricted entry')
  }
  return current
}

export function list(root: string, path: string) {
  return readdirSync(safePath(root, path), { withFileTypes: true })
    .filter((e) => e.name !== '.git' && !e.isSymbolicLink())
    .map((e) => ({
      path: join(path, e.name),
      kind: e.isDirectory() ? 'directory' : 'file',
    }))
}
export function read(root: string, path: string) {
  const file = safePath(root, path)
  if (lstatSync(file).size > 1048576) throw Error('File too large')
  return readFileSync(file, 'utf8')
}
export function write(root: string, path: string, content: string) {
  const file = safePath(root, path)
  if (file === root || Buffer.byteLength(content) > 1048576)
    throw Error('Invalid file or size')
  safePath(root, dirname(path), true)
  const tmp = join(dirname(file), '.' + basename(file) + randomUUID())
  writeFileSync(tmp, content, {
    flag: 'wx',
    mode: lstatSync(file, { throwIfNoEntry: false })?.mode ?? 0o600,
  })
  renameSync(tmp, file)
  return { ok: true }
}
