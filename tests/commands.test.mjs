import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import test from 'node:test'
import { dshCliDir, fetchDsh, read, run, withDirLock } from '../src/commands.mjs'
import { withStepBudget } from '../src/step-budget.mjs'
import { createTempWorkspace } from './helpers.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('independent commands receive fresh bounded budgets while one CI scope shares its deadline', async () => {
  const originalNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    now += 271_000
    const independent = await run('independent after idle', process.execPath, ['-e', 'process.exit(0)'], { timeoutMs: 5_000, capture: true, echo: false, quiet: true })
    assert.equal(independent.code, 0)
    await assert.rejects(withStepBudget(async () => {
      now += 271_000
      return run('spent CI step', process.execPath, ['-e', 'process.exit(0)'], { timeoutMs: 5_000, capture: true, echo: false, quiet: true })
    }, 270_000), /step budget of 270.0s is spent/)
  } finally { Date.now = originalNow }
})
const commandsUrl = new URL('../src/commands.mjs', import.meta.url).href

function writeFakeCli(baseDir, version, { bin = 'bin/dsh.mjs' } = {}) {
  const pkgRoot = join(baseDir, 'node_modules', '@deepseek-ai', 'dsh')
  const entry = join(pkgRoot, bin)
  mkdirSync(join(pkgRoot, 'bin'), { recursive: true })
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version, bin: { dsh: bin } }))
  writeFileSync(entry, '')
  return entry
}

function startNodeWorker(scriptPath, extraEnv = {}, args = []) {
  const child = spawn(process.execPath, [scriptPath, ...args], {
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
  const done = new Promise((resolvePromise, rejectPromise) => {
    child.once('error', rejectPromise)
    child.once('close', (code, signal) => resolvePromise({ code, signal, stdout, stderr }))
  })
  done.catch(() => {})
  return { child, done }
}

function trackWorker(t, worker) {
  t.after(() => killWorker(worker))
  return worker
}

function killWorker(worker) {
  if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill()
}

async function waitForPath(file, worker, timeoutMs = 5_000) {
  const started = Date.now()
  while (!existsSync(file)) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null) {
      const result = await worker.done
      throw new Error(`Worker exited before ${file} (code ${result.code}): ${result.stderr || result.stdout}`)
    }
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${file}`)
    await sleep(10)
  }
}

test('withDirLock waits for a live owner to release and then removes its own lock', async (t) => {
  const dir = createTempWorkspace(t)
  const lockDir = join(dir, 'dsh-cli-test.lock')
  const order = []
  const first = withDirLock(lockDir, async () => {
    order.push('first-enter')
    await sleep(80)
    order.push('first-exit')
    return 'first'
  }, 2_000, { isAlive: () => true, pollMs: 5 })
  while (!existsSync(join(lockDir, 'owner.json'))) await sleep(2)
  const second = withDirLock(lockDir, async () => {
    order.push('second')
    return 'second'
  }, 2_000, { isAlive: () => true, pollMs: 5 })

  assert.deepEqual(await Promise.all([first, second]), ['first', 'second'])
  assert.deepEqual(order, ['first-enter', 'first-exit', 'second'])
  assert.equal(existsSync(lockDir), false)
})

test('withDirLock never evicts a live owner with stale timestamps and fails closed on invalid locks', async (t) => {
  const dir = createTempWorkspace(t)
  const old = new Date(0)
  const liveDir = join(dir, 'live.lock')
  mkdirSync(liveDir)
  const liveOwner = JSON.stringify({ pid: process.pid, token: 'live', startedAt: 0 })
  writeFileSync(join(liveDir, 'owner.json'), liveOwner)
  utimesSync(liveDir, old, old)
  utimesSync(join(liveDir, 'owner.json'), old, old)
  let entered = false
  await assert.rejects(() => withDirLock(liveDir, async () => { entered = true }, 60, { isAlive: () => true, pollMs: 5 }), /Timed out waiting for DSH CLI install lock/)
  assert.equal(entered, false)
  assert.equal(readFileSync(join(liveDir, 'owner.json'), 'utf8'), liveOwner)

  const deadDir = join(dir, 'dead.lock')
  mkdirSync(deadDir)
  const deadOwner = JSON.stringify({ pid: 424242, token: 'dead' })
  writeFileSync(join(deadDir, 'owner.json'), deadOwner)
  entered = false
  await assert.rejects(() => withDirLock(deadDir, async () => { entered = true }, 1_000, { isAlive: () => false, pollMs: 5 }), /Stale DSH CLI install lock held by dead PID 424242/)
  assert.equal(entered, false)
  assert.equal(readFileSync(join(deadDir, 'owner.json'), 'utf8'), deadOwner)

  for (const [name, content, pattern] of [
    ['malformed.lock', '{not json', /Refusing to break unreadable DSH CLI install lock/],
    ['schema.lock', JSON.stringify({ pid: process.pid }), /Refusing to break malformed DSH CLI install lock/],
    ['badpid.lock', JSON.stringify({ pid: -1, token: 'x' }), /Refusing to break malformed DSH CLI install lock/],
  ]) {
    const lockDir = join(dir, name)
    mkdirSync(lockDir)
    writeFileSync(join(lockDir, 'owner.json'), content)
    let holderEntered = false
    await assert.rejects(() => withDirLock(lockDir, async () => { holderEntered = true }, 1_000, { isAlive: () => true, pollMs: 5 }), pattern)
    assert.equal(holderEntered, false)
    assert.equal(readFileSync(join(lockDir, 'owner.json'), 'utf8'), content)
  }

  const wrongTokenDir = join(dir, 'changed.lock')
  await assert.rejects(() => withDirLock(wrongTokenDir, async () => {
    writeFileSync(join(wrongTokenDir, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'changed' }))
    throw new Error('probe failure')
  }, 1_000, { isAlive: () => true, pollMs: 5 }), /probe failure/)
  assert.equal(existsSync(join(wrongTokenDir, 'owner.json')), true)

  const releasedDir = join(dir, 'released.lock')
  await assert.rejects(() => withDirLock(releasedDir, async () => { throw new Error('lock holder failed') }, 1_000, { isAlive: () => true, pollMs: 5 }), /lock holder failed/)
  assert.equal(existsSync(releasedDir), false)
  assert.equal(await withDirLock(releasedDir, async () => 'released', 1_000, { isAlive: () => true, pollMs: 5 }), 'released')
  assert.equal(existsSync(releasedDir), false)
})

test('withDirLock refuses ownerless locks and locks left by interrupted processes', async (t) => {
  const dir = createTempWorkspace(t)
  const ownerlessDir = join(dir, 'ownerless.lock')
  mkdirSync(ownerlessDir)
  let entered = false
  await assert.rejects(
    () => withDirLock(ownerlessDir, async () => { entered = true }, 2_000, { isAlive: () => true, pollMs: 5, ownerlessGraceMs: 25 }),
    /Refusing to break DSH CLI install lock without owner metadata/,
  )
  assert.equal(entered, false)
  assert.equal(existsSync(ownerlessDir), true)
  assert.equal(existsSync(join(ownerlessDir, 'owner.json')), false)

  const shortTimeoutDir = join(dir, 'ownerless-short.lock')
  mkdirSync(shortTimeoutDir)
  await assert.rejects(
    () => withDirLock(shortTimeoutDir, async () => { entered = true }, 40, { isAlive: () => true, pollMs: 5 }),
    /Timed out waiting for DSH CLI install lock/,
  )
  assert.equal(entered, false)
  assert.equal(existsSync(shortTimeoutDir), true)

  const lockDir = join(dir, 'interrupted.lock')
  const readyFile = join(dir, 'ready.txt')
  const scriptPath = join(dir, 'interrupted-worker.mjs')
  writeFileSync(scriptPath, [
    "import { writeFileSync } from 'node:fs'",
    `import { withDirLock } from ${JSON.stringify(commandsUrl)}`,
    "const [lockDir, readyFile] = process.argv.slice(2)",
    "await withDirLock(lockDir, async () => {",
    "  writeFileSync(readyFile, String(process.pid))",
    "  await new Promise((resolvePromise) => setTimeout(resolvePromise, 60_000))",
    "}, 10_000, { pollMs: 5 })",
  ].join('\n') + '\n')
  const worker = trackWorker(t, startNodeWorker(scriptPath, {}, [lockDir, readyFile]))
  try {
    await waitForPath(readyFile, worker)
    const holderPid = Number(readFileSync(readyFile, 'utf8'))
    worker.child.kill()
    await worker.done
    assert.equal(existsSync(join(lockDir, 'owner.json')), true)
    assert.equal(JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')).pid, holderPid)
    let enteredByContender = false
    await assert.rejects(
      () => withDirLock(lockDir, async () => { enteredByContender = true }, 500, { pollMs: 5 }),
      new RegExp(`Stale DSH CLI install lock held by dead PID ${holderPid}`),
    )
    assert.equal(enteredByContender, false)
    assert.equal(existsSync(join(lockDir, 'owner.json')), true)
  } finally {
    killWorker(worker)
    await Promise.allSettled([worker.done])
  }
})

test('dshCliDir resolves under RUNNER_TEMP or the system temp directory', (t) => {
  const dir = createTempWorkspace(t)
  assert.equal(dshCliDir('1.2.3', { RUNNER_TEMP: dir }), join(resolve(dir), 'dsh-cli-1.2.3'))
  assert.equal(dshCliDir('1.2.3', {}), join(resolve(tmpdir()), 'dsh-cli-1.2.3'))
})

test('fetchDsh serializes concurrent installs, reuses the cache, and passes the expected pnpm arguments', async (t) => {
  const workspace = createTempWorkspace(t)
  const cacheRoot = join(workspace, 'cache')
  const version = '1.2.3'
  const env = { RUNNER_TEMP: cacheRoot, GITHUB_ACTIONS: 'true' }
  const calls = []
  let installs = 0
  const runCommand = async (name, command, args, options) => {
    calls.push({ name, command, args, cwd: options.cwd, env: options.env })
    assert.equal(name, `fetch DSH ${version}`)
    assert.equal(command, 'pnpm')
    assert.deepEqual(args, [
      'add', `@deepseek-ai/dsh@${version}`, '--ignore-scripts', '--config.virtual-store-dir-max-length=48',
      '--store-dir', join(cacheRoot, 'pnpm-store'),
    ])
    assert.equal(options.env, env)
    assert.equal(JSON.parse(readFileSync(join(options.cwd, 'package.json'), 'utf8')).private, true)
    installs++
    await sleep(80)
    writeFakeCli(options.cwd, version)
  }
  const [first, second] = await Promise.all([
    fetchDsh(version, { env, runCommand, pollMs: 5 }),
    fetchDsh(version, { env, runCommand, pollMs: 5 }),
  ])
  const expectedEntry = join(cacheRoot, `dsh-cli-${version}`, 'node_modules', '@deepseek-ai', 'dsh', 'bin', 'dsh.mjs')
  assert.equal(first, expectedEntry)
  assert.equal(second, expectedEntry)
  assert.equal(installs, 1)
  assert.equal(calls.length, 1)
  assert.equal(existsSync(expectedEntry), true)
  assert.deepEqual(readdirSync(cacheRoot), [`dsh-cli-${version}`])

  const cached = await fetchDsh(version, { env, runCommand, pollMs: 5 })
  assert.equal(cached, expectedEntry)
  assert.equal(installs, 1)
})

test('fetchDsh refuses non-empty invalid cache directories and invalid versions without deleting data', async (t) => {
  const workspace = createTempWorkspace(t)
  const cacheRoot = join(workspace, 'cache')
  const version = '1.2.3'
  const dir = join(cacheRoot, `dsh-cli-${version}`)
  writeFakeCli(dir, '9.9.9')
  const keepFile = join(dir, 'keep.txt')
  writeFileSync(keepFile, 'keep me')
  const env = { RUNNER_TEMP: cacheRoot }
  let called = false
  await assert.rejects(
    () => fetchDsh(version, { env, pollMs: 5, runCommand: async () => { called = true } }),
    /Refusing to erase existing non-empty DSH CLI directory without a valid @deepseek-ai\/dsh@1\.2\.3 entry/,
  )
  assert.equal(called, false)
  assert.equal(readFileSync(keepFile, 'utf8'), 'keep me')
  assert.equal(existsSync(join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')), true)
  assert.deepEqual(readdirSync(cacheRoot), [`dsh-cli-${version}`])

  await assert.rejects(
    () => fetchDsh('../1.2.3', { env, pollMs: 5, runCommand: async () => { called = true } }),
    /Expected an exact DSH version: \.\.\/1\.2\.3/,
  )
  assert.equal(called, false)
})

test('fetchDsh cleans failed staging, releases locks, and retries after failed or invalid installs', async (t) => {
  const workspace = createTempWorkspace(t)
  const cacheRoot = join(workspace, 'cache')
  const version = '1.2.3'
  const dir = join(cacheRoot, `dsh-cli-${version}`)
  mkdirSync(dir, { recursive: true })
  const env = { RUNNER_TEMP: cacheRoot }
  const outcomes = ['throw', 'invalid', 'ok']
  let calls = 0
  const runCommand = async (_name, _command, _args, options) => {
    const outcome = outcomes[calls++]
    if (outcome === 'throw') {
      mkdirSync(join(options.cwd, 'partial'), { recursive: true })
      writeFileSync(join(options.cwd, 'partial', 'file.txt'), 'partial')
      throw new Error('simulated pnpm failure')
    }
    if (outcome === 'invalid') {
      writeFakeCli(options.cwd, '9.9.9')
      return
    }
    writeFakeCli(options.cwd, version)
  }
  await assert.rejects(() => fetchDsh(version, { env, runCommand, pollMs: 5 }), /simulated pnpm failure/)
  assert.equal(calls, 1)
  assert.deepEqual(readdirSync(dir), [])
  assert.deepEqual(readdirSync(cacheRoot), [`dsh-cli-${version}`])

  await assert.rejects(
    () => fetchDsh(version, { env, runCommand, pollMs: 5 }),
    /pnpm did not install @deepseek-ai\/dsh@1\.2\.3/,
  )
  assert.equal(calls, 2)
  assert.deepEqual(readdirSync(dir), [])
  assert.deepEqual(readdirSync(cacheRoot), [`dsh-cli-${version}`])

  const entry = await fetchDsh(version, { env, runCommand, pollMs: 5 })
  assert.equal(calls, 3)
  assert.equal(entry, join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'bin', 'dsh.mjs'))
  assert.deepEqual(readdirSync(cacheRoot), [`dsh-cli-${version}`])
  assert.equal(existsSync(entry), true)
})

test('fetchDsh refuses stale locks and waits for a live owner instead of taking over by age', async (t) => {
  const workspace = createTempWorkspace(t)
  const cacheRoot = join(workspace, 'cache')
  const version = '1.2.3'
  const dir = join(cacheRoot, `dsh-cli-${version}`)
  const lockDir = `${dir}.lock`
  mkdirSync(lockDir, { recursive: true })
  const ownerFile = join(lockDir, 'owner.json')
  writeFileSync(ownerFile, JSON.stringify({ pid: 424242, token: 'dead-owner', startedAt: 0 }))
  const env = { RUNNER_TEMP: cacheRoot }
  let calls = 0
  await assert.rejects(
    () => fetchDsh(version, { env, isAlive: () => false, pollMs: 5, runCommand: async () => { calls++ } }),
    /Stale DSH CLI install lock held by dead PID 424242/,
  )
  assert.equal(calls, 0)
  assert.equal(JSON.parse(readFileSync(ownerFile, 'utf8')).token, 'dead-owner')

  rmSync(lockDir, { recursive: true, force: true })
  mkdirSync(lockDir, { recursive: true })
  writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, token: 'live-owner', startedAt: 0 }))
  const old = new Date(0)
  utimesSync(lockDir, old, old)
  utimesSync(ownerFile, old, old)
  let releasedAt = 0
  let installStartedAt = 0
  const timer = setTimeout(() => {
    releasedAt = Date.now()
    rmSync(lockDir, { recursive: true, force: true })
  }, 75)
  try {
    const entry = await fetchDsh(version, {
      env,
      pollMs: 5,
      runCommand: async (_name, _command, _args, options) => {
        calls++
        installStartedAt = Date.now()
        writeFakeCli(options.cwd, version)
      },
    })
    assert.equal(entry, join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'bin', 'dsh.mjs'))
  } finally {
    clearTimeout(timer)
  }
  assert.equal(calls, 1)
  assert.ok(releasedAt > 0)
  assert.ok(installStartedAt >= releasedAt, `install started ${installStartedAt} before live owner released lock at ${releasedAt}`)
  assert.deepEqual(readdirSync(cacheRoot), [`dsh-cli-${version}`])
})

test('fetchDsh holds one install across processes and lets the second reuse the result', async (t) => {
  const workspace = createTempWorkspace(t)
  const cacheRoot = join(workspace, 'cache')
  const version = '1.2.3'
  const logFile = join(workspace, 'installs.jsonl')
  const marker = join(workspace, 'install-started')
  const firstResult = join(workspace, 'first.json')
  const secondResult = join(workspace, 'second.json')
  const workerPath = join(workspace, 'fetch-worker.mjs')
  writeFileSync(workerPath, [
    "import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    `import { fetchDsh } from ${JSON.stringify(commandsUrl)}`,
    `const version = ${JSON.stringify(version)}`,
    "const env = { RUNNER_TEMP: process.env.WORKER_CACHE, GITHUB_ACTIONS: '' }",
    "const entry = await fetchDsh(version, {",
    "  env,",
    "  pollMs: 5,",
    "  runCommand: async (_name, _command, _args, options) => {",
    "    appendFileSync(process.env.WORKER_LOG, JSON.stringify({ pid: process.pid, args: _args, cwd: options.cwd }) + '\\n')",
    "    if (process.env.WORKER_MARKER) writeFileSync(process.env.WORKER_MARKER, String(process.pid))",
    "    await new Promise((resolvePromise) => setTimeout(resolvePromise, 150))",
    "    const pkgRoot = join(options.cwd, 'node_modules', '@deepseek-ai', 'dsh')",
    "    mkdirSync(join(pkgRoot, 'bin'), { recursive: true })",
    "    writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version, bin: { dsh: 'bin/dsh.mjs' } }))",
    "    writeFileSync(join(pkgRoot, 'bin', 'dsh.mjs'), '')",
    "  },",
    "})",
    "writeFileSync(process.env.WORKER_RESULT, JSON.stringify({ entry, pid: process.pid }))",
  ].join('\n') + '\n')
  const expectedEntry = join(cacheRoot, `dsh-cli-${version}`, 'node_modules', '@deepseek-ai', 'dsh', 'bin', 'dsh.mjs')
  const workers = []
  try {
    const first = trackWorker(t, startNodeWorker(workerPath, {
      WORKER_CACHE: cacheRoot,
      WORKER_LOG: logFile,
      WORKER_MARKER: marker,
      WORKER_RESULT: firstResult,
    }))
    workers.push(first)
    await waitForPath(marker, first)
    const second = trackWorker(t, startNodeWorker(workerPath, {
      WORKER_CACHE: cacheRoot,
      WORKER_LOG: logFile,
      WORKER_MARKER: '',
      WORKER_RESULT: secondResult,
    }))
    workers.push(second)
    const [firstDone, secondDone] = await Promise.all([first.done, second.done])
    assert.equal(firstDone.code, 0, firstDone.stderr || firstDone.stdout)
    assert.equal(secondDone.code, 0, secondDone.stderr || secondDone.stdout)
  } finally {
    for (const worker of workers) killWorker(worker)
    await Promise.allSettled(workers.map((worker) => worker.done))
  }
  const logLines = readFileSync(logFile, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line))
  assert.equal(logLines.length, 1)
  assert.equal(JSON.parse(readFileSync(firstResult, 'utf8')).entry, expectedEntry)
  assert.equal(JSON.parse(readFileSync(secondResult, 'utf8')).entry, expectedEntry)
  assert.notEqual(JSON.parse(readFileSync(firstResult, 'utf8')).pid, JSON.parse(readFileSync(secondResult, 'utf8')).pid)
  assert.deepEqual(readdirSync(cacheRoot), [`dsh-cli-${version}`])
})

test('run captures output, enforces timeouts, and keeps failure diagnostics', async () => {
  const capture = await run('capture', process.execPath, ['-e', 'console.log("stdout line"); console.error("Error: stderr line"); process.exit(2)'], {
    capture: true, echo: false, allowFailure: true, quiet: true, enforceProcessBudget: false,
  })
  assert.equal(capture.code, 2)
  assert.match(capture.stdout, /stdout line/)
  assert.ok(capture.lines.includes('stdout line'))
  assert.ok(capture.lines.includes('Error: stderr line'))

  await assert.rejects(
    () => run('failing', process.execPath, ['-e', 'console.error("Error: simulated failure"); process.exit(2)'], {
      capture: true, echo: false, quiet: true, enforceProcessBudget: false,
    }),
    /failing \(exit 2\): Error: simulated failure/,
  )

  const started = Date.now()
  await assert.rejects(
    () => run('slow', process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      capture: true, echo: false, quiet: true, timeoutMs: 150, heartbeatMs: 10_000, enforceProcessBudget: false,
    }),
    /slow timed out after/,
  )
  assert.ok(Date.now() - started < 10_000)
})

test('Windows pnpm shims prefer the newest Path key and preserve quoted paths and arguments', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = createTempWorkspace(t)
  const staleDir = join(dir, 'stale bin')
  const freshDir = join(dir, 'fresh bin')
  mkdirSync(staleDir, { recursive: true })
  mkdirSync(freshDir, { recursive: true })
  const staleMarker = join(dir, 'stale-ran.txt')
  const staleScript = join(staleDir, 'stale.mjs')
  writeFileSync(staleScript, "import { writeFileSync } from 'node:fs'\nwriteFileSync(" + JSON.stringify(staleMarker) + ", 'stale')\nprocess.exit(7)\n")
  writeFileSync(join(staleDir, 'pnpm.cmd'), ['@echo off', `"${process.execPath}" "${staleScript}" %*`, ''].join('\r\n'))
  const printer = join(freshDir, 'print-args.mjs')
  writeFileSync(printer, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n')
  writeFileSync(join(freshDir, 'pnpm.cmd'), ['@echo off', `"${process.execPath}" "${printer}" %*`, ''].join('\r\n'))

  const makeEnv = (entries) => {
    const env = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined || key.toLowerCase() === 'path') continue
      env[key] = value
    }
    for (const [key, value] of entries) env[key] = value
    return env
  }
  const args = ['add', '@deepseek-ai/dsh@0.3.0-rc.3', 'C:\\dir with space\\', 'two words', 'a&b|c^d']
  const pathKeyNewest = makeEnv([
    ['Path', staleDir],
    ['PATH', `   "${freshDir}"  `],
  ])
  const parsed = JSON.parse(await read('shim args', 'pnpm', args, { env: pathKeyNewest, quiet: true }))
  assert.deepEqual(parsed, args)
  assert.equal(existsSync(staleMarker), false)

  const pathCaseNewest = makeEnv([
    ['PATH', staleDir],
    ['Path', freshDir],
  ])
  const reversedArgs = ['one', 'C:\\trailing\\']
  const parsedAgain = JSON.parse(await read('shim args reversed', 'pnpm', reversedArgs, { env: pathCaseNewest, quiet: true }))
  assert.deepEqual(parsedAgain, reversedArgs)
  assert.equal(existsSync(staleMarker), false)

  const nodeOutput = JSON.parse(await read('node env', process.execPath, ['-e', `console.log(JSON.stringify({ keys: Object.keys(process.env).filter((key) => key.toLowerCase() === 'path'), value: process.env.PATH ?? process.env.Path }))`], { env: pathCaseNewest, quiet: true }))
  assert.equal(nodeOutput.keys.length, 1)
  assert.equal(nodeOutput.value, [freshDir, staleDir].join(delimiter))

  assert.throws(() => run('bad arg', 'pnpm', ['a"b'], { env: pathKeyNewest, quiet: true }), /Unsupported Windows argument to pnpm/)
  const emptyDir = join(dir, 'empty bin')
  mkdirSync(emptyDir, { recursive: true })
  assert.throws(
    () => run('missing', 'pnpm', [], { env: makeEnv([['Path', emptyDir], ['PATH', emptyDir]]), quiet: true }),
    (error) => error?.code === 'ENOENT' && /pnpm was not found on PATH/.test(error.message),
  )
})
