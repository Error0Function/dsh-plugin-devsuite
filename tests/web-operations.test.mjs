import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { sanitizeDiagnosticError, sanitizeDiagnosticText } from '../src/commands.mjs'
import { installedProfile } from '../src/profile.mjs'
import { createTraceReader, openTrackedPage, runTracedTurn, startWebServer, waitForCondition } from '../src/web-operations.mjs'

test('startWebServer keeps detached=false, clears stop timers, rejects stop timeouts, handles abort, and redacts sensitive diagnostics', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'kit-web-server-test-'))
  try {
    const serverScript = join(scratch, 'mock-server.mjs')
    writeFileSync(serverScript, [
      "import { createServer } from 'node:http'",
      "const ignoreSigterm = process.argv.includes('--ignore-sigterm')",
      "if (ignoreSigterm) process.on('SIGTERM', () => {})",
      "const srv = createServer((_, res) => res.end('ok'))",
      "srv.listen(0, '127.0.0.1', () => {",
      '  const addr = srv.address()',
      "  console.log(`http://127.0.0.1:${addr.port}/?token=secret-auth-token-123`)",
      '})',
    ].join('\n'))

    // 1. Clean exit must leave detached=false, exit cleanly, and leave zero active timers
    const exitCheck = spawnSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import assert from 'node:assert/strict'; import { startWebServer } from ${JSON.stringify(new URL('../src/web-operations.mjs', import.meta.url).href)}; ` +
      `const srv = await startWebServer({ args: [${JSON.stringify(serverScript)}], workspaceDir: ${JSON.stringify(scratch)}, stopTimeoutMs: 5000 }); ` +
      `assert.equal(srv.detached, false); assert.match(srv.origin, /^http:\\/\\/127\\.0\\.0\\.1:\\d+$/); ` +
      `await srv.stop(); assert.equal(srv.exited, true);`,
    ], { cwd: scratch, encoding: 'utf8', timeout: 3000 })
    assert.equal(exitCheck.status, 0, exitCheck.stderr)

    // 2. Hung stop must fail explicitly on stopTimeoutMs
    let childToClean
    const hungServer = await startWebServer({
      args: [serverScript],
      workspaceDir: scratch,
      stopTimeoutMs: 60,
      graceMs: 30,
      killChild: (child) => { childToClean = child },
    })
    try {
      await assert.rejects(() => hungServer.stop(), /Timed out waiting for DSH Web server .* to exit after 60ms/)
    } finally {
      childToClean?.kill('SIGKILL')
      await hungServer.closed
    }

    // 3. Startup AbortSignal must reject and terminate child cleanly
    const hangScript = join(scratch, 'hang-startup.mjs')
    writeFileSync(hangScript, 'setTimeout(() => {}, 30000)\n')
    const controller = new AbortController()
    setTimeout(() => controller.abort(new Error('cancelled by caller')), 60)
    await assert.rejects(
      () => startWebServer({ args: [hangScript], workspaceDir: scratch, startupTimeoutMs: 5000, signal: controller.signal }),
      /cancelled by caller/,
    )

    // 4. Redaction helper & openTrackedPage error paths must strip auth tokens, headers, cookies, and session secrets
    const rawDiag = [
      'Error navigating to http://127.0.0.1:41234/?token=secret-token-xyz&session=sess-secret-1',
      'Authorization: Bearer super-secret-bearer',
      'Cookie: dsh_session=cookie-secret-val',
      'Set-Cookie: dsh_auth=set-cookie-val; HttpOnly',
      'x-session-secret: header-secret-abc',
    ].join('\n')
    const sanitized = sanitizeDiagnosticText(rawDiag, ['http://127.0.0.1:41234/?token=secret-token-xyz&session=sess-secret-1'])
    for (const secret of ['secret-token-xyz', 'sess-secret-1', 'super-secret-bearer', 'cookie-secret-val', 'set-cookie-val', 'header-secret-abc']) {
      assert.equal(sanitized.includes(secret), false, `Sanitized output leaked secret: ${secret}`)
    }
    const sanitizedErr = sanitizeDiagnosticError(
      new Error('Navigation failed at http://127.0.0.1:41234/?token=abc999 (Cookie: sid=mycookie)'),
      ['http://127.0.0.1:41234/?token=abc999'],
    )
    assert.equal(sanitizedErr.message.includes('abc999'), false)
    assert.equal(sanitizedErr.message.includes('mycookie'), false)

    const listeners = new Map()
    const navigationEvents = []
    const fakeBrowser = {
      newContext: async () => ({
        close: async () => { navigationEvents.push('closed') },
        newPage: async () => ({
          on: (event, cb) => listeners.set(event, cb),
          addInitScript: async () => undefined,
          evaluate: async (_fn, key) => {
            assert.equal(key, 'dsh.sessionPanel.pinned')
            return 'false'
          },
        }),
      }),
    }
    await assert.rejects(
      () => openTrackedPage(fakeBrowser, 'http://127.0.0.1:50000/?token=live-entry-secret', {
        goto: async () => { throw new Error('ERR_CONNECTION_REFUSED at http://127.0.0.1:50000/?token=live-entry-secret') },
        onNavigationFailure: async (failure, session) => {
          navigationEvents.push(`${failure.message} (${session.errorSummary().pageErrorCount})`)
          throw new Error('simulated evidence failure')
        },
      }),
      (error) => error instanceof Error && !error.message.includes('live-entry-secret') && !String(error.stack).includes('live-entry-secret'),
    )
    assert.deepEqual(navigationEvents, ['ERR_CONNECTION_REFUSED at http://127.0.0.1:50000/?<redacted> (0)', 'closed'])
    const tracked = await openTrackedPage(fakeBrowser, 'http://127.0.0.1:50000/?token=live-entry-secret', { goto: async () => undefined })
    listeners.get('console')?.({ type: () => 'error', text: () => 'Failed fetch http://127.0.0.1:50000/?token=live-entry-secret Authorization: Bearer tok123' })
    assert.throws(
      () => tracked.assertClean(),
      (error) => error instanceof Error && !error.message.includes('live-entry-secret') && !error.message.includes('tok123'),
    )

    // 5. Premature host exit during startup must reject immediately without waiting out startupTimeoutMs
    const crashScript = join(scratch, 'crash-startup.mjs')
    writeFileSync(crashScript, 'console.error("fatal startup error"); process.exit(1)\n')
    const crashStart = Date.now()
    await assert.rejects(
      () => startWebServer({ args: [crashScript], workspaceDir: scratch, startupTimeoutMs: 10_000 }),
      /DSH Web exited before publishing an entry URL.*fatal startup error/s,
    )
    assert.ok(Date.now() - crashStart < 2_500, 'Premature server exit must not wait out startupTimeoutMs')
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('waitForCondition and createTraceReader fail fast without leaking raw session context', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'kit-wait-reader-test-'))
  try {
    const traceFile = join(scratch, 'trace.jsonl')
    const reader = createTraceReader(traceFile)
    assert.equal(reader.sync().length, 0)

    appendFileSync(traceFile, `${JSON.stringify({ type: 'subagent-start', provider: 'spawn', runId: 'r1', childId: 'c1' })}\n`)
    assert.equal(reader.sync().length, 1)
    // A half-written line without trailing newline must wait cleanly instead of triggering a false SyntaxError
    appendFileSync(traceFile, '{"type":"subagent-end","runId":"r1"')
    assert.equal(reader.sync().length, 1)
    appendFileSync(traceFile, ',"stopReason":"completed"}\n')
    assert.equal(reader.slice(1).length, 1)
    assert.equal(reader.slice(0).length, 2)

    // Complete malformed JSONL line must fail immediately without leaking raw line content
    appendFileSync(traceFile, '{corrupt json SECRET_RAW_LINE_TEXT\n')
    const parseStarted = Date.now()
    await assert.rejects(
      () => waitForCondition(() => reader.slice(0).length > 5, {
        scenario: 'trace-parse-fail',
        description: 'trace entries',
        timeoutMs: 5_000,
        intervalMs: 50,
      }),
      (error) => {
        if (!(error instanceof Error)) return false
        const clean = sanitizeDiagnosticError(error)
        const stackHead = (clean.stack ?? '').split('\n')[0] ?? ''
        return /\[trace-parse-fail\] Failed while waiting for trace entries: Malformed trace JSONL at line 3/.test(error.message)
          && stackHead.includes('[trace-parse-fail]')
          && stackHead.includes('trace entries')
          && !error.message.includes('SECRET_RAW_LINE_TEXT')
          && !(clean.stack ?? '').includes('SECRET_RAW_LINE_TEXT')
      },
    )
    assert.ok(Date.now() - parseStarted < 1_000, 'Malformed trace JSONL must fail immediately')

    // Assertion errors must fail immediately and preserve scenario/description in both message and stack header
    const assertStarted = Date.now()
    await assert.rejects(
      () => waitForCondition(() => {
        assert.equal('error', 'completed', 'stopReason mismatch')
        return true
      }, {
        scenario: 'assert-fail-fast',
        description: 'settlement status',
        timeoutMs: 5_000,
        intervalMs: 50,
      }),
      (error) => {
        if (!(error instanceof Error)) return false
        const clean = sanitizeDiagnosticError(error)
        const stackHead = (clean.stack ?? '').split('\n')[0] ?? ''
        return /\[assert-fail-fast\] Failed while waiting for settlement status:.*stopReason mismatch/.test(error.message)
          && stackHead.includes('[assert-fail-fast]')
          && stackHead.includes('settlement status')
      },
    )
    assert.ok(Date.now() - assertStarted < 1_000, 'Assertion errors must fail immediately')

    // Mid-wait server early exit must abort wait immediately and sanitize secrets
    let exited = false
    const listeners = new Set()
    const mockServer = {
      get exited() { return exited },
      secrets: ['http://127.0.0.1:43210/?token=mid-wait-secret'],
      exitDetail: () => 'exit=1 http://127.0.0.1:43210/?token=mid-wait-secret',
      onExit(cb) {
        listeners.add(cb)
        return () => { listeners.delete(cb) }
      },
    }
    setTimeout(() => {
      exited = true
      for (const cb of listeners) cb()
    }, 40)
    const exitStarted = Date.now()
    await assert.rejects(
      () => waitForCondition(() => false, {
        scenario: 'server-exit-mid-wait',
        description: 'subagent settlement',
        timeoutMs: 5_000,
        intervalMs: 500,
        server: mockServer,
      }),
      (error) => {
        if (!(error instanceof Error)) return false
        const stackHead = (error.stack ?? '').split('\n')[0] ?? ''
        return /\[server-exit-mid-wait\] Failed while waiting for subagent settlement: DSH Web server exited prematurely/.test(error.message)
          && stackHead.includes('[server-exit-mid-wait]')
          && stackHead.includes('subagent settlement')
          && !error.message.includes('mid-wait-secret')
          && !(error.stack ?? '').includes('mid-wait-secret')
      },
    )
    assert.ok(Date.now() - exitStarted < 1_000, 'Server premature exit mid-wait must wake and fail immediately')

    // Genuine timeout must report scenario, target description, and sanitized observed summary
    await assert.rejects(
      () => waitForCondition(() => false, {
        scenario: 'timeout-diag',
        description: 'parent settled notice',
        timeoutMs: 60,
        intervalMs: 20,
        describeState: () => 'entries=2, settled=[]',
      }),
      /\[timeout-diag\] Timed out waiting for parent settled notice after 60ms \(observed: entries=2, settled=\[\]\)/,
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('one restart closes the original process, retains the home and returns a live handle', async () => {
  const args = ['-e', "console.log('http://localhost:3456/'); setInterval(() => {}, 1000)"]
  const host = await startWebServer({ args, workspaceDir: process.cwd() })
  let next
  try {
    assert.throws(() => host.restart({ env: { DSH_HOME: 'different' } }), /same DSH_HOME/)
    next = await host.restart()
    assert.equal(host.exited, true)
    assert.equal(next.exited, false)
    assert.equal(await host.restart(), next)
  } finally { await host.stop(); await next?.stop() }
})

test('a turn ignores stale records and skips dispatch on cancellation', async () => {
  const entries = ['old']
  const trace = { sync: () => entries, slice: i => entries.slice(i), summary: () => String(entries.length) }
  const action = () => entries.push('new')
  const matches = rows => rows[0]
  const turn = await runTracedTurn({ trace, action, matches })
  assert.deepEqual(turn, { offset: 1, matched: 'new', slice: ['new'] })
  await assert.rejects(runTracedTurn({ trace, action, matches, signal: AbortSignal.abort() }), /abort/i)
  assert.equal(entries.length, 2)
  await assert.rejects(runTracedTurn({ trace, action: () => {}, matches, timeoutMs: 10 }), /Timed out waiting/)
})

test('a profile requires both homes before loading the optional driver', async () => {
  for (const env of [{}, { DSH_HOME: process.cwd() }, { DSH_AGENTS_HOME: process.cwd() }]) {
    await assert.rejects(installedProfile({ cwd: process.cwd(), env }), /isolated probe environment/)
  }
})
