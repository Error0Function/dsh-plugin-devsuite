import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { sanitizeDiagnosticError, sanitizeDiagnosticText } from './commands.mjs'

function safeDescribe(describeState, secrets) {
  if (!describeState) return ''
  try {
    const raw = describeState()
    return raw ? sanitizeDiagnosticText(raw, secrets) : ''
  } catch (error) {
    return sanitizeDiagnosticText(`state unavailable: ${error instanceof Error ? error.message : String(error)}`, secrets)
  }
}

function formatFailure(error, { scenario, description, describeState, secrets }) {
  const sanitized = sanitizeDiagnosticError(error, secrets)
  const prefix = `[${scenario}]`
  const state = safeDescribe(describeState, secrets)
  const stateSuffix = state ? ` (observed: ${state})` : ''
  let nextMessage = sanitized.message
  if (!nextMessage.startsWith(prefix)) {
    nextMessage = `${prefix} Failed while waiting for ${description}: ${nextMessage}`
  }
  if (stateSuffix && !nextMessage.includes('observed:')) {
    nextMessage = `${nextMessage}${stateSuffix}`
  }
  if (nextMessage === sanitized.message) return sanitized

  const wrapped = error instanceof SyntaxError
    ? new SyntaxError(nextMessage, sanitized.cause === undefined ? undefined : { cause: sanitized.cause })
    : new Error(nextMessage, sanitized.cause === undefined ? undefined : { cause: sanitized.cause })
  wrapped.name = sanitized.name
  if ('code' in sanitized && sanitized.code !== undefined) wrapped.code = sanitized.code
  const stackLines = sanitized.stack ? sanitized.stack.split('\n') : []
  const frameIdx = stackLines.findIndex(line => /^\s+at\s/.test(line))
  const frames = frameIdx >= 0 ? stackLines.slice(frameIdx).join('\n') : ''
  wrapped.stack = frames ? `${wrapped.name}: ${nextMessage}\n${frames}` : `${wrapped.name}: ${nextMessage}`
  return wrapped
}

export async function waitForCondition(check, {
  description,
  scenario = 'web-e2e',
  timeoutMs = 20_000,
  intervalMs = 100,
  signal,
  server,
  describeState,
} = {}) {
  const secrets = server?.secrets ?? []
  const started = Date.now()

  while (true) {
    if (signal?.aborted) {
      const reason = signal.reason instanceof Error ? signal.reason : new Error(`Aborted waiting for ${description}`)
      throw formatFailure(reason, { scenario, description, describeState, secrets })
    }
    if (server?.exited) {
      throw formatFailure(
        new Error(`DSH Web server exited prematurely (${server.exitDetail?.() ?? 'exited'})`),
        { scenario, description, describeState, secrets },
      )
    }

    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      throw formatFailure(error, { scenario, description, describeState, secrets })
    }

    const remaining = timeoutMs - (Date.now() - started)
    if (remaining <= 0) break

    const delay = Math.min(intervalMs, remaining)
    await new Promise((resolveWait, rejectWait) => {
      let offAbort
      let offExit
      const cleanup = () => {
        clearTimeout(timer)
        offAbort?.()
        offExit?.()
      }
      const timer = setTimeout(() => {
        cleanup()
        resolveWait()
      }, delay)

      if (signal) {
        const onAbort = () => {
          cleanup()
          const reason = signal.reason instanceof Error ? signal.reason : new Error(`Aborted waiting for ${description}`)
          rejectWait(formatFailure(reason, { scenario, description, describeState, secrets }))
        }
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
        offAbort = () => signal.removeEventListener('abort', onAbort)
      }

      if (server?.onExit) {
        offExit = server.onExit(() => {
          cleanup()
          resolveWait()
        })
      }
    })
  }

  const state = safeDescribe(describeState, secrets)
  const suffix = state ? ` (observed: ${state})` : ''
  throw new Error(
    sanitizeDiagnosticText(
      `[${scenario}] Timed out waiting for ${description} after ${timeoutMs}ms${suffix}`,
      secrets,
    ),
  )
}

export function createTraceReader(traceFile) {
  const entries = []
  let byteOffset = 0
  let pending = ''
  let lineNumber = 0
  let decoder = new StringDecoder('utf8')

  const sync = () => {
    if (!existsSync(traceFile)) return entries
    const size = statSync(traceFile).size
    if (size < byteOffset) {
      entries.length = 0
      byteOffset = 0
      pending = ''
      lineNumber = 0
      decoder = new StringDecoder('utf8')
    }
    if (size <= byteOffset) return entries

    const length = size - byteOffset
    const buffer = Buffer.allocUnsafe(length)
    const fd = openSync(traceFile, 'r')
    let totalRead = 0
    try {
      while (totalRead < length) {
        const bytesRead = readSync(fd, buffer, totalRead, length - totalRead, byteOffset + totalRead)
        if (bytesRead === 0) break
        totalRead += bytesRead
      }
    } finally {
      closeSync(fd)
    }
    byteOffset += totalRead
    pending += decoder.write(buffer.subarray(0, totalRead))

    const lines = pending.split(/\r?\n/)
    pending = lines.pop() ?? ''
    for (const line of lines) {
      lineNumber += 1
      if (!line.trim()) continue
      try {
        entries.push(JSON.parse(line))
      } catch {
        // Avoid echoing raw JSONL line contents in syntax diagnostics.
        throw new SyntaxError(`Malformed trace JSONL at line ${lineNumber} (bytes=${Buffer.byteLength(line)})`)
      }
    }
    return entries
  }

  return {
    sync,
    slice(fromIndex = 0) {
      return sync().slice(fromIndex)
    },
    summary(fromIndex = 0) {
      const slice = entries.slice(fromIndex)
      const counts = {}
      for (const item of slice) {
        const key = String(item?.type ?? 'unknown')
        counts[key] = (counts[key] ?? 0) + 1
      }
      return `entries=${slice.length}, types=${JSON.stringify(counts)}, pendingBytes=${Buffer.byteLength(pending)}`
    },
  }
}

/** Capture a cursor before dispatch. The predicate must identify the intended request/session. */
export async function runTracedTurn({ trace, action, matches, ...options }) {
  options.signal?.throwIfAborted()
  if (options.server?.exited) throw new Error('DSH Web server exited before dispatch')
  const offset = trace.sync().length
  await action()
  const matched = await waitForCondition(() => matches(trace.slice(offset)), {
    description: 'new trace evidence', ...options,
    describeState: () => [trace.summary(offset), options.describeState?.()].filter(Boolean).join(', '),
  })
  return { offset, matched, slice: trace.slice(offset) }
}
