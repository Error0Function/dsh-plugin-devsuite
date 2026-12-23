import { spawn, spawnSync } from 'node:child_process'
import { stepDeadline } from './step-budget.mjs'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, relative, resolve } from 'node:path'

// Windows environment names are case-insensitive, but a plain object merged from process.env and a
// caller override can hold both Path and PATH. Combine them with the newest key first and give the
// child one normalized PATH so the shim lookup and the command agree.
function normalizeWindowsEnv(env) {
  const pathEntries = Object.entries(env).filter(([key, value]) => key.toLowerCase() === 'path' && typeof value === 'string')
  if (pathEntries.length <= 1) return env
  const lastKey = pathEntries[pathEntries.length - 1][0]
  const seen = new Set()
  const parts = []
  for (const [, value] of [...pathEntries].reverse()) {
    for (const part of value.split(delimiter)) {
      const key = part.toLowerCase()
      if (!part || seen.has(key)) continue
      seen.add(key)
      parts.push(part)
    }
  }
  const normalized = {}
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() !== 'path') normalized[key] = value
    else if (key === lastKey) normalized[lastKey] = parts.join(delimiter)
  }
  return normalized
}

function commandOptions(command, args, env) {
  if (process.platform === 'win32') env = normalizeWindowsEnv(env)
  if (process.platform !== 'win32' || !['npm', 'pnpm'].includes(command)) {
    return { file: command, args, options: { env } }
  }

  const path = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? ''
  const file = path.split(delimiter).map((dir) => dir.trim().replace(/^"|"$/g, '')).filter(Boolean).flatMap((dir) =>
    ['.exe', '.cmd', '.bat'].map((extension) => resolve(dir, command + extension)),
  ).find(existsSync)
  if (!file) throw Object.assign(new Error(`${command} was not found on PATH`), { code: 'ENOENT' })
  if (file.toLowerCase().endsWith('.exe')) return { file, args, options: { env } }

  // Windows package-manager shims are batch files. Expand the quoted arguments
  // once in cmd.exe with delayed expansion disabled, without shell parsing on Unix.
  const shimEnv = { ...env, PLUGIN_COMMAND_FILE: file }
  const quoted = args.map((arg, index) => {
    if (/["\r\n\0]/.test(arg)) throw new Error(`Unsupported Windows argument to ${command}`)
    const key = `PLUGIN_COMMAND_ARG_${index}`
    // Double a trailing backslash so the child reads the closing quote correctly.
    shimEnv[key] = arg.replace(/\\+$/, (suffix) => suffix + suffix)
    return `"%${key}%"`
  })
  return {
    file: env.ComSpec || env.COMSPEC || 'cmd.exe',
    args: ['/d', '/s', '/v:off', '/c', `""%PLUGIN_COMMAND_FILE%" ${quoted.join(' ')}"`],
    options: { env: shimEnv, windowsVerbatimArguments: true },
  }
}

// The workflow gives every step five minutes. A script stops its own commands 30 seconds earlier, so the
// watchdog can end the process tree and print why before Actions cancels the step without output.
export const stepBudgetMs = 270_000

const clock = () => new Date().toISOString().slice(11, 19)
const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`

// Prefixes progress lines with a UTC time so a silent command can be located in the job log.
export function log(message) {
  console.log(`[ci ${clock()}] ${message}`)
}

export function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: ['ignore', 2, 2] })
  } else {
    try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
  }
}

export function scratchDir(prefix) {
  return mkdtempSync(join(resolve(process.env.RUNNER_TEMP || tmpdir()), prefix))
}

export function sanitizeDiagnosticText(text, secrets = []) {
  let out = String(text ?? '')
  for (const raw of secrets) {
    if (typeof raw !== 'string' || raw.length < 4) continue
    try {
      const parsed = new URL(raw)
      if (parsed.search || parsed.hash) {
        const redactedUrl = `${parsed.origin}${parsed.pathname}${parsed.search ? '?<redacted>' : ''}${parsed.hash ? '#<redacted>' : ''}`
        out = out.split(raw).join(redactedUrl)
        if (parsed.search) out = out.split(parsed.search).join('?<redacted>')
        if (parsed.hash) out = out.split(parsed.hash).join('#<redacted>')
        continue
      }
    } catch {
      // Plain secret literal, redact below.
    }
    out = out.split(raw).join('<redacted>')
  }
  return out
    .replace(/([?&#](?:token|access_token|auth_token|session_token|session|secret|auth|code)=)[^&#\s"']+/gi, '$1<redacted>')
    .replace(/(authorization\s*:\s*)[^\r\n]+/gi, '$1<redacted>')
    .replace(/((?:set-)?cookie\s*:\s*)[^\r\n]+/gi, '$1<redacted>')
    .replace(/(x-[a-z0-9-]*(?:token|secret|auth|key|cookie|session)[a-z0-9-]*\s*:\s*)[^\r\n]+/gi, '$1<redacted>')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 <redacted>')
    .replace(/\b(?:sk-|ghp_|gho_|github_pat_)[A-Za-z0-9_-]{8,}/g, '<redacted>')
}

export function sanitizeDiagnosticError(error, secrets = []) {
  if (!(error instanceof Error)) {
    return new Error(sanitizeDiagnosticText(String(error), secrets))
  }
  const cleanMessage = sanitizeDiagnosticText(error.message, secrets)
  const cleanStack = error.stack ? sanitizeDiagnosticText(error.stack, secrets) : undefined
  const cleanCause = error.cause !== undefined ? sanitizeDiagnosticError(error.cause, secrets) : undefined
  const sanitized = new Error(cleanMessage, cleanCause === undefined ? undefined : { cause: cleanCause })
  sanitized.name = error.name
  if ('code' in error && error.code !== undefined) sanitized.code = error.code
  if (cleanStack) sanitized.stack = cleanStack
  return sanitized
}

// Lists the throwaway DSH home and prints the end of its log files, so a failed probe leaves evidence.
export function reportHome(home) {
  if (!existsSync(home)) return log(`DSH home ${home} was not created`)
  const files = []
  const walk = (dir, depth) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { if (depth < 6 && entry.name !== 'node_modules') walk(path, depth + 1) }
      else files.push({ path, size: statSync(path).size, time: statSync(path).mtimeMs })
    }
  }
  walk(home, 0)
  console.log('::group::DSH home after the failure')
  for (const file of files.slice(0, 200)) console.log(`${relative(home, file.path)} (${file.size} bytes)`)
  const logs = files.filter((file) => /\.(log|jsonl)$/i.test(file.path)).sort((a, b) => b.time - a.time).slice(0, 5)
  for (const file of logs) {
    console.log(`--- last 40 lines of ${relative(home, file.path)}`)
    console.log(sanitizeDiagnosticText(readFileSync(file.path, 'utf8').split(/\r?\n/).slice(-40).join('\n')))
  }
  console.log('::endgroup::')
}

// Lines that usually name the cause of a failed pnpm, npm, TypeScript, or node:test command.
const reasonPattern = /(^not ok |ERR_PNPM|npm error|error TS\d+|Error:)/i

// Runs one named command under the watchdog and logs its start, end, and elapsed time. A heartbeat line every
// minute shows that a silent command is still running. The limit is timeoutMs or the rest of the step budget,
// whichever is shorter; on expiry the whole process tree ends.
// capture collects stdout and stderr lines (echo prints them as they arrive); allowFailure returns a non-zero
// exit code instead of throwing. A timeout always throws.
export function run(name, command, args, {
  cwd, env = process.env, timeoutMs = Infinity, heartbeatMs = 60_000, capture = false, echo = true, diagnosticsOnly = false, allowFailure = false, quiet = false, enforceProcessBudget = true,
} = {}) {
  // Machine-readable callers reserve stdout for their result, including on timeout.
  const progress = diagnosticsOnly ? console.error : log
  const sharedDeadline = enforceProcessBudget ? stepDeadline() : undefined
  const budgetRemaining = sharedDeadline === undefined ? stepBudgetMs : sharedDeadline - Date.now()
  const limit = Math.min(timeoutMs, budgetRemaining)
  if (limit <= 0) {
    return Promise.reject(new Error(`${name} not started: ${enforceProcessBudget ? `the step budget of ${seconds(stepBudgetMs)} is spent` : `invalid timeout limit ${limit}ms`}`))
  }
  const invocation = commandOptions(command, args, env)
  if (!quiet) progress(`Start ${name}: ${command} ${args.join(' ')} (limit ${seconds(limit)})`)
  const started = Date.now()
  return new Promise((resolvePromise, reject) => {
    // A separate process group on Unix lets the watchdog end grandchildren too; taskkill /T does this on Windows.
    const child = spawn(invocation.file, invocation.args, {
      ...invocation.options, cwd, detached: process.platform !== 'win32',
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : diagnosticsOnly ? ['ignore', 2, 2] : 'inherit',
    })
    const lines = []
    let stdout = ''
    if (capture) {
      for (const [stream, isStdout] of [[child.stdout, true], [child.stderr, false]]) {
        let pending = ''
        stream.setEncoding('utf8')
        stream.on('data', (chunk) => {
          if (echo) (diagnosticsOnly ? process.stderr : process.stdout).write(chunk)
          if (isStdout) stdout += chunk
          const batch = (pending + chunk).split(/\r?\n/)
          pending = batch.pop()
          lines.push(...batch)
        })
        stream.on('end', () => { if (pending) lines.push(pending) })
      }
    }
    let timedOut = false
    const heartbeat = setInterval(() => progress(`Still running ${name} after ${seconds(Date.now() - started)}`), heartbeatMs)
    const watchdog = setTimeout(() => {
      timedOut = true
      progress(`${name} exceeded ${seconds(limit)}; ending its process tree`)
      killTree(child)
    }, limit)
    const stop = () => {
      progress(`Received a stop signal; ending ${name}`)
      killTree(child)
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    const settle = () => {
      clearInterval(heartbeat)
      clearTimeout(watchdog)
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
    child.once('error', (error) => { settle(); reject(error) })
    // close waits for the captured streams to end, so every line is collected.
    child.once('close', (exit, signal) => {
      settle()
      const elapsed = seconds(Date.now() - started)
      if (timedOut) return reject(new Error(`${name} timed out after ${elapsed}`))
      const code = exit ?? signal
      if (!quiet) progress(`${code === 0 ? 'Done' : 'Failed'} ${name}: exit ${code} in ${elapsed}`)
      if (code === 0 || allowFailure) return resolvePromise({ code, stdout, lines })
      const reason = sanitizeDiagnosticText(lines.filter((line) => reasonPattern.test(line)).slice(0, 4).join(' / '))
      reject(new Error(`${name} (exit ${code})${reason ? `: ${reason}` : ''}`))
    })
  })
}

// Runs a short query and returns its trimmed stdout without echoing it.
export async function read(name, command, args, options = {}) {
  return (await run(name, command, args, { ...options, capture: true, echo: false })).stdout.trim()
}

// The DSH CLI for one version lives in RUNNER_TEMP (emptied for every job) or the system temporary
// directory, so the fetch task and the probe in a later step share it.
export const dshCliDir = (version, env = process.env) => join(resolve(env.DSH_KIT_CACHE_DIR || env.RUNNER_TEMP || tmpdir()), `dsh-cli-${version}`)

export function cliEntry(version, env = process.env) {
  return cliEntryAt(dshCliDir(version, env), version)
}

function cliEntryAt(baseDir, version) {
  const cli = join(baseDir, 'node_modules', '@deepseek-ai', 'dsh')
  const pkgPath = join(cli, 'package.json')
  if (!existsSync(pkgPath)) return undefined
  let parsed
  try {
    parsed = JSON.parse(readFileSync(pkgPath, 'utf8'))
  } catch {
    return undefined
  }
  const { bin, version: installed } = parsed ?? {}
  if (installed !== version) return undefined
  const relBin = typeof bin === 'string' ? bin : bin?.dsh
  if (typeof relBin !== 'string' || !relBin) return undefined
  const entry = join(cli, relBin)
  return existsSync(entry) ? entry : undefined
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

export async function withDirLock(lockDir, fn, lockTimeoutMs = stepBudgetMs, { isAlive = isProcessAlive, pollMs = 200, ownerlessGraceMs = 10_000 } = {}) {
  mkdirSync(resolve(lockDir, '..'), { recursive: true })
  const lockDeadline = Date.now() + lockTimeoutMs
  const token = randomUUID()
  const ownerFile = join(lockDir, 'owner.json')
  let missingOwnerSince = null

  while (true) {
    try {
      mkdirSync(lockDir)
      const ownerTmp = join(lockDir, `owner.${process.pid}.${token}.tmp`)
      try {
        writeFileSync(ownerTmp, JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }))
        renameSync(ownerTmp, ownerFile)
      } catch (writeError) {
        try {
          if (!existsSync(ownerFile)) rmSync(lockDir, { recursive: true, force: true, maxRetries: 3 })
        } catch {
          // Leave untouched if ownership cannot be verified.
        }
        throw writeError
      }
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      if (Date.now() >= lockDeadline) {
        throw new Error(`Timed out waiting for DSH CLI install lock: ${lockDir}`)
      }
      if (existsSync(ownerFile)) {
        missingOwnerSince = null
        let rawOwner
        try {
          rawOwner = readFileSync(ownerFile, 'utf8')
        } catch (readError) {
          if (readError?.code === 'ENOENT') continue
          throw new Error(`Refusing to break unreadable DSH CLI install lock: ${lockDir}`)
        }
        let owner
        try {
          owner = JSON.parse(rawOwner)
        } catch {
          throw new Error(`Refusing to break unreadable DSH CLI install lock: ${lockDir}`)
        }
        if (!Number.isInteger(owner?.pid) || owner.pid <= 0 || typeof owner?.token !== 'string' || !owner.token) {
          throw new Error(`Refusing to break malformed DSH CLI install lock: ${lockDir}`)
        }
        // Fail closed on a dead owner rather than risking concurrent stale cleanup stealing a fresh lease.
        if (!isAlive(owner.pid)) {
          throw new Error(`Stale DSH CLI install lock held by dead PID ${owner.pid}: ${lockDir}`)
        }
        // Live owner: keep waiting until release or lockTimeoutMs; never evict a live owner based on age.
      } else {
        missingOwnerSince ??= Date.now()
        if (Date.now() - missingOwnerSince > Math.min(lockTimeoutMs, ownerlessGraceMs)) {
          throw new Error(`Refusing to break DSH CLI install lock without owner metadata: ${lockDir}`)
        }
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, Math.min(pollMs, Math.max(1, lockDeadline - Date.now()))))
    }
  }

  try {
    return await fn()
  } finally {
    try {
      if (existsSync(ownerFile)) {
        const current = JSON.parse(readFileSync(ownerFile, 'utf8'))
        if (current?.token === token && current?.pid === process.pid) {
          rmSync(lockDir, { recursive: true, force: true, maxRetries: 3 })
        }
      }
    } catch {
      // Never unconditionally remove a lock whose ownership cannot be verified.
    }
  }
}

// Installs the DSH CLI unless that version is already there, and returns its entry script. The CLI has several
// hundred packages, and pnpm installs them several times faster than npm on hosted Windows runners. In Actions
// the store sits in RUNNER_TEMP, on the same drive as the CLI, so pnpm can link instead of copy. A cold install
// can still take over a minute, so workflows fetch in a separate step.
export async function fetchDsh(version, { env = process.env, runCommand = run, isAlive = isProcessAlive, pollMs = 200 } = {}) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`Expected an exact DSH version: ${version}`)
  const dir = dshCliDir(version, env)
  const ready = cliEntry(version, env)
  if (ready) return log(`DSH ${version} is already installed in ${dir}`), ready
  return withDirLock(`${dir}.lock`, async () => {
    const cached = cliEntry(version, env)
    if (cached) return log(`DSH ${version} is already installed in ${dir}`), cached
    if (existsSync(dir) && readdirSync(dir).length > 0) {
      throw new Error(`Refusing to erase existing non-empty DSH CLI directory without a valid @deepseek-ai/dsh@${version} entry: ${dir}`)
    }
    const staging = `${dir}.staging-${process.pid}-${randomUUID()}`
    rmSync(staging, { recursive: true, force: true, maxRetries: 3 })
    mkdirSync(staging, { recursive: true })
    try {
      writeFileSync(join(staging, 'package.json'), '{ "private": true }\n')
      const args = ['add', `@deepseek-ai/dsh@${version}`, '--ignore-scripts', '--config.virtual-store-dir-max-length=48']
      if (env.GITHUB_ACTIONS && env.RUNNER_TEMP) args.push('--store-dir', join(env.RUNNER_TEMP, 'pnpm-store'))
      await runCommand(`fetch DSH ${version}`, 'pnpm', args, { cwd: staging, env })
      const rechecked = cliEntry(version, env)
      if (rechecked) return log(`DSH ${version} is already installed in ${dir}`), rechecked
      // Validate the staged install before moving it into place so a failed or partial
      // install cannot leave a non-empty cache directory that blocks later retries.
      if (!cliEntryAt(staging, version)) throw new Error(`pnpm did not install @deepseek-ai/dsh@${version} in ${dir}`)
      if (existsSync(dir)) {
        if (readdirSync(dir).length > 0) {
          throw new Error(`Refusing to erase existing non-empty DSH CLI directory: ${dir}`)
        }
        rmdirSync(dir)
      }
      renameSync(staging, dir)
    } finally {
      rmSync(staging, { recursive: true, force: true, maxRetries: 3 })
    }
    const entry = cliEntry(version, env)
    if (!entry) throw new Error(`pnpm did not install @deepseek-ai/dsh@${version} in ${dir}`)
    return entry
  }, stepBudgetMs, { isAlive, pollMs })
}
