import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { runCiTask } from '../src/ci.mjs'
import { runWebPrepare, runWebProbe } from '../src/web.mjs'
import { dshCliDir, log, read, run, sanitizeDiagnosticError } from '../src/commands.mjs'
import { createPluginFixture } from './helpers.mjs'

function runSubprocessCi(cwd, args, env = process.env) {
  const res = spawnSync(process.execPath, [join(cwd, 'scripts', 'ci.mjs'), ...args], {
    cwd,
    encoding: 'utf8',
    env,
  })
  return res
}

function expectCiPass(pluginDir, args, env) {
  const res = runSubprocessCi(pluginDir, args, env)
  assert.equal(res.status, 0, res.stderr + res.stdout)
  return res
}

function expectCiFail(pluginDir, args, env) {
  const res = runSubprocessCi(pluginDir, args, env)
  assert.notEqual(res.status, 0, res.stderr + res.stdout)
  return res
}

function readFakePnpmCommands(logPath) {
  return readFileSync(logPath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line).args)
}

test('Default single-version CLI-only plugin works offline end-to-end without Web hook or project-specific dependencies', (t) => {
  const fixture = createPluginFixture(t, {
    manifest: {
      name: '@example-org/cli-only-plugin',
      version: '0.1.0',
      type: 'module',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      engines: { dsh: '>=0.2.2-rc.1 <0.3.0-0' },
      devDependencies: { '@deepseek-ai/dsh': '0.2.3' },
      scripts: { test: 'node --version' },
    },
  })
  const { root, pluginDir, initGit, env: makeEnv } = fixture

  // Verify patch.mjs insert + realpathSync contract and native probe execution
  writeFileSync(join(pluginDir, 'tests', 'native', 'patch.mjs'), `
import { realpathSync } from 'node:fs'
export const insert = [{ id: 'extra-dep', config: { real: true, hasRealpath: typeof realpathSync === 'function' } }]
`)
  // Only this fake CLI exposes dshVersion/configExport/patchRows. See assets/native-probe.mjs for real Host APIs.
  writeFileSync(join(pluginDir, 'tests', 'native', 'probe.mjs'), `
import { writeFileSync } from 'node:fs'
export const expectedCases = { 'patch-row-contract': { real: true, hasRealpath: true } }

export async function apply(ctx) {
  const { dirname } = await import('node:path')
  if (dirname(process.env.TEMP) !== dirname(process.cwd()) || process.env.TEMP === process.cwd()) throw new Error('Temp and workspace must be siblings')
  if (ctx.dshVersion !== '0.2.3') throw new Error('Unexpected version: ' + ctx.dshVersion)
  if (!ctx.configExport.enabled) throw new Error('Plugin configuration was not enabled')
  const extra = ctx.patchRows.find((r) => Array.isArray(r.insert))?.insert?.find((i) => i.id === 'extra-dep')
  if (!extra?.config?.hasRealpath) throw new Error('Missing patch.mjs insert row')
  const output = { real: true, hasRealpath: true }
  writeFileSync(process.env.DSH_NATIVE_PROBE_REPORT, JSON.stringify({
    ok: true,
    actualCliVersion: process.env.DSH_NATIVE_PROBE_CLI_VERSION,
    runtimeLoad: { ok: true },
    cases: { 'patch-row-contract': { ok: true, input: { id: 'extra-dep' }, expected: { real: true, hasRealpath: true }, actual: output } },
  }))
}
`)

  const commit = initGit()

  const ghOutput = join(root, 'github-output.txt')
  const pnpmLog = join(root, 'pnpm.log')
  const env = makeEnv({
    GITHUB_OUTPUT: ghOutput,
    GITHUB_SHA: commit,
    FAKE_GIT_COMMIT: commit,
    FAKE_PNPM_LOG: pnpmLog,
  })

  expectCiPass(pluginDir, ['platforms'], env)
  const outText = readFileSync(ghOutput, 'utf8')
  assert.match(outText, /versions=\["0\.2\.3"\]/)
  assert.match(outText, /web_required=false/)
  assert.match(outText, /dsh_range=false/)
  const nativeMatch = /^native_matrix=(.+)$/m.exec(outText)
  assert.ok(nativeMatch)
  const nativeMatrix = JSON.parse(nativeMatch[1])
  assert.equal(nativeMatrix.length, 6)

  expectCiPass(pluginDir, ['pack'], env)
  assert.ok(readFakePnpmCommands(pnpmLog).some((args) => args[0] === 'pack'), 'pack must use the fixture pnpm shim')
  const identity = JSON.parse(readFileSync(join(pluginDir, 'dist', 'candidate.json'), 'utf8'))
  assert.equal(identity.dsh.mode, 'single')
  assert.equal(identity.web, false)
  assert.equal(identity.matrix.nativeCount, 6)
  assert.equal(identity.matrix.webCount, 0)

  expectCiPass(pluginDir, ['verify'], env)

  const consumeEnv = {
    ...env,
    CI_DSH_VERSION: '0.2.3',
    EXPECTED_PLATFORM: process.platform,
    EXPECTED_ARCH: process.arch,
  }

  const identityPath = join(pluginDir, 'dist', 'candidate.json')
  const originalIdentity = readFileSync(identityPath, 'utf8')
  try {
    const tamperedIdentity = JSON.parse(originalIdentity)
    tamperedIdentity.dsh.mode = 'range'
    writeFileSync(identityPath, JSON.stringify(tamperedIdentity))
    const tamperedConsume = expectCiFail(pluginDir, ['consume'], consumeEnv)
    assert.match(tamperedConsume.stderr + tamperedConsume.stdout, /Candidate metadata is missing valid DSH endpoints or version inventory/)
  } finally {
    writeFileSync(identityPath, originalIdentity)
  }

  expectCiPass(pluginDir, ['consume'], consumeEnv)
  expectCiPass(pluginDir, ['source'], env)

  // web-prepare refuses to run when dsh.ci.web is disabled
  const webPrepareRes = expectCiFail(pluginDir, ['web-prepare'], env)
  assert.match(webPrepareRes.stderr + webPrepareRes.stdout, /without dsh\.ci\.web: true/)

  // Baseline probe outside candidate target fails loudly
  const badBaselineRes = expectCiFail(pluginDir, ['consume'], {
    ...env,
    CI_BASELINE_PROBE: 'true',
    CI_DSH_VERSION: '0.2.4',
  })
  assert.match(badBaselineRes.stderr + badBaselineRes.stdout, /exceeds candidate target/)

  const archive = join(pluginDir, 'dist', 'example-org-cli-only-plugin.tgz')
  const recheck = ['recheck', '--tgz', archive, '--version', '0.2.3']
  const noDigest = expectCiFail(pluginDir, recheck, env)
  assert.match(noDigest.stderr, /requires --tgz/)
  const wrongDigest = expectCiFail(pluginDir, [...recheck, '--sha256', '0'.repeat(64)], env)
  assert.match(wrongDigest.stderr, /supplied SHA-256/)
  assert.doesNotMatch(wrongDigest.stdout, /install the archive/)
  const replay = expectCiPass(pluginDir, [...recheck, '--sha256', identity.sha256.toLowerCase()], env)
  assert.match(replay.stdout, /patch-row-contract/)
  assert.equal(readFakePnpmCommands(pnpmLog).filter(([command]) => command === 'pack').length, 1)

  const manifestPath = join(pluginDir, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.scripts = { test: 'node scripts/ci.mjs local', 'test:code': 'node --test' }
  writeFileSync(manifestPath, JSON.stringify(manifest))
  const original = readFileSync(archive)
  const local = expectCiPass(pluginDir, ['local'], env)
  assert.match(local.stdout, /Native probe evidence verified/)
  assert.deepEqual(readFileSync(archive), original)
  expectCiPass(pluginDir, ['test'], env)
  const invocations = readFakePnpmCommands(pnpmLog)
  assert.equal(invocations.filter(([command]) => command === 'pack').length, 2)
  assert.equal(invocations.filter(([command, name]) => command === 'run' && name === 'test:code').length, 2)
  assert.ok(!invocations.some(([command]) => command === 'test'))
})

test('Multi-version prerelease range + Linux Web E2E plugin executes prepare and consume-web hooks offline', async (t) => {
  const fixture = createPluginFixture(t, {
    cliVersions: ['0.2.2-rc.1', '0.2.2', '0.2.3-rc.1', '0.2.3'],
    pnpmOptions: { publishedVersions: ['0.2.1', '0.2.2-rc.1', '0.2.2', '0.2.3-rc.1', '0.2.3', '0.2.4'] },
    dirs: ['tests/web'],
    manifest: {
      name: '@example-org/web-plugin',
      version: '0.2.0',
      type: 'module',
      scripts: { test: 'node scripts/ci.mjs local', 'test:code': 'node --test' },
      dsh: { ci: { dshRange: true, web: true }, bundle: { patch: './cordis.patch.yml' } },
      engines: { dsh: '>=0.2.2-rc.1' },
      devDependencies: { '@deepseek-ai/dsh': '0.2.3' },
    },
  })
  const { root, pluginDir, runnerTemp, initGit, env: makeEnv } = fixture

  writeFileSync(join(pluginDir, 'tests', 'native', 'probe.mjs'), [
    "export const expectedCases = { 'configured-version': '0.2.3' }",
    "import { writeFileSync } from 'node:fs'",
    'export async function apply(ctx) {',
    '  const version = process.env.DSH_NATIVE_PROBE_CLI_VERSION',
    '  if (ctx.dshVersion !== version) throw new Error("Unexpected version: " + ctx.dshVersion)',
    '  writeFileSync(process.env.DSH_NATIVE_PROBE_REPORT, JSON.stringify({',
    '    ok: true,',
    '    actualCliVersion: version,',
    '    runtimeLoad: { ok: true },',
    '    cases: { \'configured-version\': { ok: true, input: { profile: \'headless\' }, expected: version, actual: ctx.dshVersion } },',
    '  }))',
    '}',
  ].join('\n') + '\n')
  writeFileSync(join(pluginDir, 'tests', 'web', 'probe.mjs'), `
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const expectedCases = { 'route-loads': 'opened', 'panel-interactive': 2 }

export async function prepare({ scratch, version, dshCliBin, env }) {
  if (!existsSync(dshCliBin)) throw new Error('Missing dshCliBin in prepare()')
  if (!env.DSH_HOME || !scratch) throw new Error('Missing isolated env in prepare()')
  writeFileSync(join(scratch, 'prepared.json'), JSON.stringify({ version }))
}

export async function probe({ archive, version, dshCliBin, scratch, env, read }) {
  const actualCliVersion = await read('check CLI version', process.execPath, [dshCliBin, '--version'], { cwd: scratch, env })
  if (!existsSync(archive)) throw new Error('Missing archive in web probe()')
  return {
    ok: true,
    actualCliVersion,
    configurationExport: { enabled: true, entryCount: 2, entryName: '@example-org/web-plugin', profile: 'web' },
    runtimeLoad: { ok: true },
    cases: {
      'route-loads': { ok: true, actual: 'opened' },
      'panel-interactive': { ok: true, actual: 2 },
    },
  }
}
`)

  const commit = initGit()

  const ghOutput = join(root, 'github-output.txt')
  const ghSummary = join(root, 'github-summary.md')
  const pnpmLog = join(root, 'pnpm.log')
  const env = makeEnv({
    GITHUB_OUTPUT: ghOutput,
    GITHUB_STEP_SUMMARY: ghSummary,
    GITHUB_SHA: commit,
    FAKE_GIT_COMMIT: commit,
    FAKE_PNPM_LOG: pnpmLog,
  })

  expectCiPass(pluginDir, ['platforms'], env)
  const pnpmCommands = readFakePnpmCommands(pnpmLog)
  assert.equal(pnpmCommands.filter((args) => args[0] === 'view').length >= 1, true, 'platforms must use the fixture pnpm view')
  const outText = readFileSync(ghOutput, 'utf8')
  assert.match(outText, /versions=\["0\.2\.2-rc\.1","0\.2\.2","0\.2\.3-rc\.1","0\.2\.3"\]/)
  assert.match(outText, /web_required=true/)
  assert.match(outText, /dsh_range=true/)

  const nativeMatrix = JSON.parse(/^native_matrix=(.+)$/m.exec(outText)[1])
  const webMatrix = JSON.parse(/^web_matrix=(.+)$/m.exec(outText)[1])
  assert.equal(nativeMatrix.length, 16)
  assert.equal(webMatrix.length, 4)
  assert.equal(webMatrix.every((item) => item.runner === 'ubuntu-26.04'), true)

  // Pack fails if planned inventory changed between platforms and pack
  const driftedPack = expectCiFail(pluginDir, ['pack'], {
    ...env,
    EXPECTED_VERSIONS: '["0.2.3"]',
  })
  assert.match(driftedPack.stderr + driftedPack.stdout, /changed from planned/)

  expectCiPass(pluginDir, ['pack'], {
    ...env,
    EXPECTED_VERSIONS: '["0.2.2-rc.1","0.2.2","0.2.3-rc.1","0.2.3"]',
    EXPECTED_DSH_RANGE: 'true',
    EXPECTED_WEB_REQUIRED: 'true',
  })
  assert.equal(readFakePnpmCommands(pnpmLog).filter((args) => args[0] === 'pack').length >= 1, true, 'pack must use the fixture pnpm shim')

  const rcEnv = { ...env, CI_DSH_VERSION: '0.2.3-rc.1' }
  expectCiPass(pluginDir, ['web-prepare'], rcEnv)
  expectCiPass(pluginDir, ['consume-web'], {
    ...rcEnv,
    EXPECTED_PLATFORM: process.platform,
    EXPECTED_ARCH: process.arch,
  })
  const summaryText = readFileSync(ghSummary, 'utf8')
  assert.match(summaryText, /Target: DSH 0\.2\.3-rc\.1/)
  assert.match(summaryText, /entries=2/)
  assert.match(summaryText, /cases=route-loads, panel-interactive/)

  const before = readFakePnpmCommands(pnpmLog).filter(([command]) => command === 'pack').length
  const local = expectCiPass(pluginDir, ['local'], env)
  assert.match(local.stdout, /Native probe evidence verified/)
  const updatedSummary = readFileSync(ghSummary, 'utf8').slice(summaryText.length)
  assert.match(updatedSummary, /Target: DSH 0\.2\.3,/)
  assert.match(updatedSummary, /cases=route-loads, panel-interactive/)
  assert.equal(readFakePnpmCommands(pnpmLog).filter(([command]) => command === 'pack').length, before + 1)

  const hook = join(pluginDir, 'tests', 'web', 'probe.mjs')
  const full = readFileSync(hook, 'utf8')
  writeFileSync(hook, full.replace("'panel-interactive': { ok: true, actual: 2 },", ''))
  const incomplete = expectCiFail(pluginDir, ['consume-web'], env)
  assert.match(incomplete.stderr, /missing required case: panel-interactive/)
  writeFileSync(hook, full)

  // Reject target version outside candidate inventory
  const badTargetRes = expectCiFail(pluginDir, ['consume-web'], {
    ...env,
    CI_DSH_VERSION: '0.2.4',
  })
  assert.match(badTargetRes.stderr + badTargetRes.stdout, /lies outside candidate/)

  // Reject missing tests/web/probe.mjs when dsh.ci.web is true
  await assert.rejects(() => runWebPrepare({
    cwd: pluginDir,
    deps: { webProbeFilePath: join(pluginDir, 'tests', 'web', 'missing.mjs') },
  }), /Missing the Web probe hook tests\/web\/probe\.mjs/)

  // In-process negative hook contract checks + diagnostic redaction
  const scratchDirLocal = join(root, 'local-scratch')
  await assert.rejects(() => runWebProbe({
    cwd: pluginDir,
    version: '0.2.3',
    archivePath: join(pluginDir, 'dist', 'example-org-web-plugin.tgz'),
    deps: {
      webProbeFilePath: join(pluginDir, 'tests', 'web', 'probe.mjs'),
      scratchDir: () => {
        mkdirSync(scratchDirLocal, { recursive: true })
        return scratchDirLocal
      },
      fetchDsh: async () => join(runnerTemp, 'dsh-cli-0.2.3', 'node_modules', '@deepseek-ai', 'dsh', 'bin', 'dsh.mjs'),
      loadHook: async () => ({
        async probe() {
          throw new Error('Request failed Authorization: Bearer secretToken12345 and https://x.test/cb?token=leak999')
        },
      }),
    },
  }), (error) => {
    assert.doesNotMatch(error.message, /secretToken12345|leak999/)
    assert.match(error.message, /<redacted>/)
    return true
  })
  assert.equal(existsSync(scratchDirLocal), false)
})

test('probe failure prints DSH_HOME diagnostics cleanly and redacts secrets', async (t) => {
  const fixture = createPluginFixture(t, {
    cliOptions: { behavior: 'fail-probe' },
    manifest: {
      name: '@example-org/fail-probe',
      version: '0.1.0',
      type: 'module',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      devDependencies: { '@deepseek-ai/dsh': '0.2.3' },
    },
  })
  const { pluginDir, initGit, env: makeEnv } = fixture
  writeFileSync(join(pluginDir, 'tests', 'native', 'probe.mjs'), 'export async function apply() {}\n')

  initGit()
  const env = makeEnv()
  expectCiPass(pluginDir, ['pack'], env)

  const probeRes = expectCiFail(pluginDir, ['probe'], env)
  const combined = probeRes.stdout + probeRes.stderr
  assert.match(combined, /DSH home after the failure/)
  assert.doesNotMatch(combined, /supersecret1234/)

  const err = sanitizeDiagnosticError(new Error('ghp_abcdefghij1234567890'))
  assert.doesNotMatch(err.message, /ghp_abcdefghij1234567890/)

  // Sanity check that runCiTask is exported and handles unknown tasks cleanly
  await assert.rejects(() => runCiTask('unknown-task', [], { cwd: pluginDir }), /Usage: node scripts\/ci\.mjs/)
})

test('watch-compatible probe, fetch, test, and commands.mjs exports remain intact', async (t) => {
  const fixture = createPluginFixture(t, {
    cliVersion: '0.2.5',
    manifest: {
      name: '@example-org/watch-compat',
      version: '0.1.0',
      type: 'module',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      devDependencies: { '@deepseek-ai/dsh': '0.2.3' },
      scripts: { typecheck: 'node --version', 'test:code': 'node --version' },
    },
  })
  const { root, pluginDir, initGit, env: makeEnv } = fixture
  writeFileSync(join(pluginDir, 'tests', 'native', 'probe.mjs'), `
import { writeFileSync } from 'node:fs'
export const expectedCases = { 'watch-version': '0.2.5' }
export async function apply(ctx) {
  if (ctx.dshVersion !== '0.2.5') throw new Error('Expected watch target 0.2.5, got ' + ctx.dshVersion)
  const version = process.env.DSH_NATIVE_PROBE_CLI_VERSION
  writeFileSync(process.env.DSH_NATIVE_PROBE_REPORT, JSON.stringify({
    ok: true,
    actualCliVersion: version,
    runtimeLoad: { ok: true },
    cases: { 'watch-version': { ok: true, input: {}, expected: '0.2.5', actual: ctx.dshVersion } },
  }))
}
`)
  initGit()

  const env = makeEnv({
    FAKE_PNPM_LOG: join(root, 'pnpm.log'),
  })
  assert.equal(typeof log, 'function')
  assert.equal(typeof read, 'function')
  assert.equal(typeof run, 'function')
  assert.equal(typeof dshCliDir('0.2.5'), 'string')

  expectCiPass(pluginDir, ['pack'], env)
  const archive = join(pluginDir, 'dist', 'example-org-watch-compat.tgz')

  expectCiPass(pluginDir, ['fetch', '--version', '0.2.5'], env)

  const probePositional = expectCiPass(pluginDir, ['probe', archive, '--version', '0.2.5'], env)
  const verifiedOutput = probePositional.stdout + probePositional.stderr
  assert.match(verifiedOutput, /Native configuration export verified: profile=headless, package=@example-org\/watch-compat, entry=@example-org\/watch-compat, enabled=true, entries=1/)
  assert.match(verifiedOutput, /Native probe evidence verified: runtimeLoad=ok, behavior cases=watch-version/)

  expectCiPass(pluginDir, ['probe', '--', '--tgz', archive, '--version', '0.2.5'], env)

  expectCiPass(pluginDir, ['test'], env)
  const watchCommands = readFakePnpmCommands(join(root, 'pnpm.log')).map((args) => args[0])
  assert.ok(watchCommands.includes('pack'))
  assert.ok(watchCommands.includes('run'))
  assert.ok(!watchCommands.includes('test'))
  const manifest = join(pluginDir, 'package.json')
  const old = JSON.parse(readFileSync(manifest, 'utf8'))
  writeFileSync(manifest, JSON.stringify({ ...old, scripts: { test: 'node scripts/ci.mjs local' } }))
  const recursive = expectCiFail(pluginDir, ['test'], env)
  assert.match(recursive.stderr, /require a test:code script/)
})

test('native probe rejects missing configuration export and missing or contradictory evidence even on exit 0', (t) => {
  const baseManifest = {
    name: '@example-org/native-evidence',
    version: '0.1.0',
    type: 'module',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    devDependencies: { '@deepseek-ai/dsh': '0.2.5' },
  }
  const writeProbeSource = (reportExpression) => [
    "import { writeFileSync } from 'node:fs'",
    'export const expectedCases = { contract: { value: 1 } }',
    'export async function apply() {',
    '  writeFileSync(process.env.DSH_NATIVE_PROBE_REPORT, ' + reportExpression + ')',
    '}',
  ].join('\n') + '\n'
  const validReport = "JSON.stringify({ ok: true, actualCliVersion: process.env.DSH_NATIVE_PROBE_CLI_VERSION, runtimeLoad: { ok: true }, cases: { contract: { ok: true, input: { profile: 'headless' }, expected: { value: 1 }, actual: { value: 1 } } } })"
  const fixture = createPluginFixture(t, {
    manifest: baseManifest,
    files: { 'tests/native/probe.mjs': writeProbeSource(validReport) },
    git: true,
  })
  const { root, pluginDir, env: makeEnv } = fixture
  const writeManifest = (withBundle = true) => {
    const manifest = structuredClone(baseManifest)
    if (!withBundle) delete manifest.dsh
    writeFileSync(join(pluginDir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  }
  const writeProbe = (reportExpression) => {
    writeFileSync(join(pluginDir, 'tests', 'native', 'probe.mjs'), writeProbeSource(reportExpression))
  }
  const archive = join(pluginDir, 'dist', 'example-org-native-evidence.tgz')
  const env = makeEnv({
    FAKE_PNPM_LOG: join(root, 'pnpm.log'),
  })
  const probeWith = (reportExpression) => {
    writeProbe(reportExpression)
    return runSubprocessCi(pluginDir, ['probe', archive, '--version', '0.2.5'], env)
  }

  expectCiPass(pluginDir, ['pack'], env)

  const expectProbeFailure = (reportExpression, pattern) => {
    const res = probeWith(reportExpression)
    assert.notEqual(res.status, 0)
    assert.match(res.stderr + res.stdout, pattern)
    return res
  }

  writeManifest(false)
  const missingLayer = expectProbeFailure(validReport, /does not show the installed package @example-org\/native-evidence as a contributing configuration layer/)
  writeManifest(true)

  writeFileSync(join(pluginDir, 'tests', 'native', 'probe.mjs'), 'export async function apply() {}\n')
  const readyOnly = expectCiFail(pluginDir, ['probe', archive, '--version', '0.2.5'], env)
  assert.match(readyOnly.stderr + readyOnly.stdout, /without writing its evidence report/)

  const emptyReport = expectProbeFailure("''", /evidence report is empty/)

  const invalidJson = expectProbeFailure("'{'", /evidence report is not valid JSON/)

  const failedReport = expectProbeFailure("JSON.stringify({ ok: false, actualCliVersion: process.env.DSH_NATIVE_PROBE_CLI_VERSION, runtimeLoad: { ok: true }, cases: { contract: { ok: true, input: {}, expected: 1, actual: 1 } } })", /evidence must report ok: true/)

  const missingField = expectProbeFailure("JSON.stringify({ ok: true, actualCliVersion: process.env.DSH_NATIVE_PROBE_CLI_VERSION, runtimeLoad: { ok: true }, cases: { contract: { ok: true, input: {}, expected: { value: 1 } } } })", /case contract is missing actual/)

  const wrongData = expectProbeFailure("JSON.stringify({ ok: true, actualCliVersion: process.env.DSH_NATIVE_PROBE_CLI_VERSION, runtimeLoad: { ok: true }, cases: { contract: { ok: true, input: {}, expected: { value: 1 }, actual: { value: 2 } } } })", /reported ok: true but actual does not equal expected/)

  const valid = probeWith(validReport)
  assert.equal(valid.status, 0, valid.stderr + valid.stdout)
  const validOut = valid.stdout + valid.stderr
  assert.match(validOut, /Native configuration export verified: profile=headless, package=@example-org\/native-evidence, entry=@example-org\/native-evidence, enabled=true, entries=1/)
  assert.match(validOut, /Native probe evidence verified: runtimeLoad=ok, behavior cases=contract/)
})


test('native probe parses dump-config through CLI-provided js-yaml schema when include exports no parse helper', (t) => {
  const fixture = createPluginFixture(t, {
    cliOptions: { includeFormat: 'entryListSchema' },
    manifest: {
      name: '@example-org/legacy-schema',
      version: '0.1.0',
      type: 'module',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      devDependencies: { '@deepseek-ai/dsh': '0.2.4' },
    },
  })
  const { root, pluginDir, initGit, env: makeEnv } = fixture
  writeFileSync(join(pluginDir, 'tests', 'native', 'probe.mjs'), [
    "import { writeFileSync } from 'node:fs'",
    "export const expectedCases = { 'legacy-schema': '0.2.4' }",
    'export async function apply() {',
    '  const version = process.env.DSH_NATIVE_PROBE_CLI_VERSION',
    '  writeFileSync(process.env.DSH_NATIVE_PROBE_REPORT, JSON.stringify({',
    '    ok: true,',
    '    actualCliVersion: version,',
    '    runtimeLoad: { ok: true },',
    '    cases: { \'legacy-schema\': { ok: true, input: { version }, expected: version, actual: version } },',
    '  }))',
    '}',
  ].join('\n') + '\n')
  initGit()
  const env = makeEnv({
    FAKE_PNPM_LOG: join(root, 'pnpm.log'),
  })
  expectCiPass(pluginDir, ['pack'], env)
  const archive = join(pluginDir, 'dist', 'example-org-legacy-schema.tgz')
  const probeRes = expectCiPass(pluginDir, ['probe', archive, '--version', '0.2.4'], env)
  const outputText = probeRes.stdout + probeRes.stderr
  assert.match(outputText, /Native configuration export verified: profile=headless, package=@example-org\/legacy-schema, entry=@example-org\/legacy-schema, enabled=true, entries=1/)
  assert.match(outputText, /Native probe evidence verified: runtimeLoad=ok, behavior cases=legacy-schema/)
})
