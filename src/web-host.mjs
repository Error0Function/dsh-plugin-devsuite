import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { killTree, sanitizeDiagnosticText } from './commands.mjs'

/** Own one installed Web process. Restart returns a fresh handle after the previous process closes. */
export async function startWebServer(options) {
  const { bin, workspaceDir, env, patchFile, signal, profile = 'web',
    args = [bin, '--profile', profile, ...(patchFile ? ['--patch', patchFile] : []), '--no-open', '--port', '0'],
    startupTimeoutMs = 30_000, stopTimeoutMs = 5_000, graceMs = 2_000, killChild,
  } = options
  signal?.throwIfAborted()
  if (!workspaceDir || (!options.args && (!bin || !env?.DSH_HOME))) throw new Error('Provide bin, workspaceDir and an isolated DSH_HOME')
  const launch = options.args ? { command: process.execPath, args, env } : options.resolveLaunch({
    mode: 'lib', srcBin: bin, libBin: bin, configArgs: args.slice(1), env,
  })
  const child = spawn(launch.command, launch.args, {
    cwd: workspaceDir, env: launch.env, detached: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const ready = Promise.withResolvers()
  const listeners = new Set()
  const lines = []
  const secrets = []
  let entryUrl, exitInfo, spawnError, stopping, restarting
  for (const input of [child.stdout, child.stderr]) {
    createInterface({ input, crlfDelay: Infinity }).on('line', line => {
      const match = !entryUrl && line.match(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+\S*/)?.[0]
      if (match) {
        const url = URL.parse(match)
        if (url) {
          entryUrl = match
          secrets.push(match, ...url.searchParams.values())
          ready.resolve()
        }
      }
      lines.push(sanitizeDiagnosticText(line, secrets))
      if (lines.length > 20) lines.shift()
    })
  }
  const exitDetail = () => exitInfo
    ? [spawnError?.message ?? `exit=${exitInfo.code ?? exitInfo.signal}`, ...lines].join('\n')
    : 'running'
  const closed = new Promise(resolve => {
    child.once('error', error => { spawnError = error; ready.reject(error) })
    child.once('close', (code, signal) => {
      exitInfo = { code, signal }
      resolve(exitInfo)
      ready.reject(new Error(`DSH Web exited before publishing an entry URL (${exitDetail()})`))
      for (const listener of listeners) listener(exitInfo)
      listeners.clear()
    })
  })
  const terminate = sig => {
    if (exitInfo || !child.pid) return
    if (killChild) killChild(child, sig)
    else if (process.platform === 'win32') killTree(child)
    else child.kill(sig)
  }
  async function shutdown() {
    if (exitInfo) return exitInfo
    let grace, timeout
    try {
      const windows = process.platform === 'win32'
      terminate(windows ? 'SIGKILL' : 'SIGTERM')
      if (!windows) grace = setTimeout(() => terminate('SIGKILL'), graceMs)
      return await Promise.race([closed, new Promise((_, reject) => {
        timeout = setTimeout(() => {
          terminate('SIGKILL')
          reject(new Error(`Timed out waiting for DSH Web server (pid=${child.pid}) to exit after ${stopTimeoutMs}ms`))
        }, stopTimeoutMs)
      })])
    } finally { clearTimeout(grace); clearTimeout(timeout) }
  }
  const stop = () => stopping ??= shutdown()
  const abort = () => ready.reject(signal.reason)
  signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => ready.reject(new Error(`Timed out waiting for DSH Web address after ${startupTimeoutMs}ms`)), startupTimeoutMs)
  try {
    await ready.promise
    signal?.throwIfAborted()
    if (exitInfo) throw new Error(exitDetail())
  } catch (error) {
    await stop()
    throw error
  } finally {
    signal?.removeEventListener('abort', abort)
    clearTimeout(timer)
  }
  return {
    entryUrl, origin: new URL(entryUrl).origin, pid: child.pid, detached: false, secrets, closed, stop, exitDetail,
    get exited() { return Boolean(exitInfo) },
    recentOutput: () => lines.slice(),
    onExit(listener) {
      if (exitInfo) queueMicrotask(() => listener(exitInfo))
      else listeners.add(listener)
      return () => listeners.delete(listener)
    },
    restart({ patchFile = options.patchFile, env: next = env } = {}) {
      if (next?.DSH_HOME !== env?.DSH_HOME) throw new Error('Restart requires the same DSH_HOME')
      return restarting ??= stop().then(() => startWebServer({ ...options, env: next, patchFile }))
    },
  }
}
