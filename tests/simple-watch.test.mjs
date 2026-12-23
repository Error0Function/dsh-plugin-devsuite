import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { run as kitRun } from '../src/commands.mjs'
import { createWatch } from '../src/watch.mjs'
import { watchPlan } from '../src/watch-plan.mjs'
import { createTarArchive, createTempWorkspace, runGit } from './helpers.mjs'

const NAME = 'fixture-tool'
const VERSION = '0.1.0', BASELINE = '0.1.0', TARGET = '0.2.0'
const REGISTRY = 'https://registry.npmjs.org', KIT = 'dsh-plugin-devsuite-0.1.0.tgz'
function fixture(t, dirty = false) {
  const repo = createTempWorkspace(t, 'sw-repo-')
  const manifest = { name: NAME, version: VERSION, private: true,
    scripts: { 'test:code': 'node --test tests/unit.test.mjs' },
    devDependencies: { '@deepseek-ai/dsh': BASELINE, 'dsh-plugin-devsuite': `file:vendor/${KIT}` } }
  for (const [path, content] of [
    ['package.json', JSON.stringify(manifest, null, 2) + '\n'],
    ['tests/native/cases.mjs', 'export default []\n'],
    [`vendor/${KIT}`, 'kit fixture\n'],
  ]) { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), content) }
  runGit(repo, ['init', '-q']); runGit(repo, ['add', '.']); runGit(repo, ['commit', '-q', '-m', 'fixture'])
  const commit = runGit(repo, ['rev-parse', 'HEAD'])
  if (dirty) writeFileSync(join(repo, 'package.json'), JSON.stringify({ ...manifest, version: '9.9.9' }, null, 2) + '\n')
  return { repo, commit }
}
function runner(log, failTests = false) {
  return async (name, command, args, options = {}) => {
    if (command !== 'pnpm') return kitRun(name, command, args, options)
    log.push({ args: [...args], cwd: options.cwd })
    if (args[0] === 'install') {
      assert.equal(JSON.parse(readFileSync(join(options.cwd, 'package.json'), 'utf8')).devDependencies['@deepseek-ai/dsh'], TARGET)
      assert.ok(existsSync(join(options.cwd, 'vendor', KIT)))
      return { code: 0, stdout: '', lines: [] }
    }
    if (args[0] === 'run') {
      if (failTests) throw new Error(`source tests failed in ${options.cwd}`)
      return { code: 0, stdout: '', lines: [] }
    }
    if (args[0] === 'pack') {
      const outFile = args[args.indexOf('--out') + 1]
      const staging = join(dirname(outFile), `.pack-${Date.now()}-${Math.random().toString(36).slice(2)}`)
      mkdirSync(join(staging, 'package'), { recursive: true })
      writeFileSync(join(staging, 'package', 'package.json'), readFileSync(join(options.cwd, 'package.json')))
      const result = spawnSync('tar', ['-czf', outFile, '-C', staging, 'package'], { encoding: 'utf8' })
      rmSync(staging, { recursive: true, force: true })
      if (result.status !== 0) throw new Error(result.stderr || result.stdout)
      return { code: 0, stdout: '', lines: [] }
    }
    throw new Error(`unexpected pnpm ${args[0]}`)
  }
}
function npmFixture(t, { manifestVersion = VERSION, reportedVersion = VERSION } = {}) {
  const dir = createTempWorkspace(t, 'sw-npm-')
  const { archivePath } = createTarArchive(dir, { name: NAME, version: manifestVersion }, { 'index.js': 'export const tool = "text_digest"\n' })
  const bytes = readFileSync(archivePath)
  const hash = (algorithm, encoding) => createHash(algorithm).update(bytes).digest(encoding)
  const tarballUrl = `${REGISTRY}/${NAME}/-/${NAME}-${VERSION}.tgz`
  const metadata = { name: NAME, version: reportedVersion, dist: { integrity: `sha512-${hash('sha512', 'base64')}`, tarball: tarballUrl } }
  return { bytes, metadata, metadataUrl: `${REGISTRY}/${NAME}/${VERSION}`, tarballUrl, sha256: hash('sha256', 'hex') }
}
function fetchStub(npm, requests) {
  return async (url) => {
    requests.push(String(url))
    const body = String(url) === npm.metadataUrl ? JSON.stringify(npm.metadata) : String(url) === npm.tarballUrl ? npm.bytes : null
    if (body === null) throw new Error(`unexpected fetch ${url}`)
    return new Response(body, { status: 200 })
  }
}
function probeStub(calls) {
  return async (archive, version, options = {}) => { calls.push({ archive, version, cwd: options.cwd }); return { ok: true } }
}
const hashFile = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
async function check(t, { repo, commit, source, fetch, run, probeArchive, version = TARGET }) {
  const scratch = join(createTempWorkspace(t, 'sw-scratch-'), 's')
  const project = watchPlan(JSON.parse(readFileSync(join(repo, 'package.json'))), undefined, { cwd: repo, fetch, run, probeArchive, env: process.env })
  const result = await project.checkCandidate({ scratch, commit, version, source, packageName: NAME, packageVersion: VERSION })
  return { scratch, result }
}
test('tag verifies the source rebuild and the exact published package', async (t) => {
  const { repo, commit } = fixture(t, true)
  const npm = npmFixture(t)
  const requests = [], calls = [], log = []
  const { scratch, result } = await check(t, { repo, commit, source: VERSION, fetch: fetchStub(npm, requests), run: runner(log), probeArchive: probeStub(calls) })
  assert.equal(result.passed, true)
  assert.deepEqual(result.groups[0].checks.map(({ name, status }) => `${name}:${status}`), ['Checkout:passed', 'Install:passed', 'test:code:passed', 'Pack:passed', 'Native probe:passed'])
  assert.deepEqual({ status: result.channels.source.status, commit: result.channels.source.commit }, { status: 'passed', commit })
  const { status, passed, packageName, requestedVersion, version } = result.channels.published
  assert.deepEqual({ status, passed, packageName, requestedVersion, version }, {
    status: 'passed', passed: true, packageName: NAME, requestedVersion: VERSION, version: VERSION,
  })
  assert.equal(result.channels.published.sha256.toLowerCase(), npm.sha256)
  assert.equal(log.length, 3)
  assert.equal(JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version, '9.9.9')
  assert.equal(calls.length, 2)
  const probed = new Map(calls.map((call) => [hashFile(call.archive), call]))
  assert.ok(probed.has(result.channels.source.sha256.toLowerCase()) && probed.has(npm.sha256))
  for (const call of calls) {
    assert.ok(call.cwd.startsWith(scratch) && !call.cwd.startsWith(repo))
    assert.equal(JSON.parse(readFileSync(join(call.cwd, 'package.json'), 'utf8')).devDependencies['@deepseek-ai/dsh'], TARGET)
  }
  assert.deepEqual(requests, [npm.metadataUrl, npm.tarballUrl])
})
test('main checks only the source and never touches the registry', async (t) => {
  const { repo, commit } = fixture(t)
  const requests = [], calls = []
  const fetch = async (url) => { requests.push(String(url)); throw new Error(`unexpected fetch ${url}`) }
  const { result } = await check(t, { repo, commit, source: 'main', fetch, run: runner([]), probeArchive: probeStub(calls) })
  assert.equal(result.passed, true)
  assert.equal(result.channels.published, undefined)
  assert.equal(calls.length, 1)
  assert.deepEqual(requests, [])
})
test('a failed source test leaves the published channel evaluated independently', async (t) => {
  const { repo, commit } = fixture(t)
  const npm = npmFixture(t)
  const requests = [], calls = []
  const { result } = await check(t, { repo, commit, source: VERSION, fetch: fetchStub(npm, requests), run: runner([], true), probeArchive: probeStub(calls) })
  assert.equal(result.passed, false)
  assert.equal(result.channels.source.passed, false)
  assert.equal(result.groups[0].checks[2].status === 'passed', false)
  assert.equal(result.channels.published.status, 'passed')
  assert.equal(calls.length, 2)
  assert.equal(hashFile(calls[0].archive), npm.sha256)
  assert.deepEqual(requests, [npm.metadataUrl, npm.tarballUrl])
})
test('a wrong published integrity digest fails only the published channel', async (t) => {
  const { repo, commit } = fixture(t)
  const npm = npmFixture(t)
  npm.metadata.dist.integrity = `sha512-${Buffer.alloc(64, 2).toString('base64')}`
  const requests = [], calls = []
  const { result } = await check(t, { repo, commit, source: VERSION, fetch: fetchStub(npm, requests), run: runner([]), probeArchive: probeStub(calls) })
  assert.equal(result.passed, false)
  assert.equal(result.channels.source.passed, true)
  assert.equal(result.channels.published.passed, false)
  assert.equal(calls.length, 1)
  assert.equal(hashFile(calls[0].archive), result.channels.source.sha256.toLowerCase())
  assert.deepEqual(requests, [npm.metadataUrl, npm.tarballUrl])
})
test('published npm metadata and tarball identity must match the release', async (t) => {
  for (const [options, fetches] of [[{ reportedVersion: '9.9.9' }, 1], [{ manifestVersion: '9.9.9' }, 2]]) {
    await t.test(fetches === 1 ? 'metadata' : 'tarball', async (t) => {
      const { repo, commit } = fixture(t)
      const npm = npmFixture(t, options)
      const requests = [], calls = []
      const { result } = await check(t, { repo, commit, source: VERSION, fetch: fetchStub(npm, requests), run: runner([]), probeArchive: probeStub(calls) })
      assert.equal(result.channels.source.passed, true)
      assert.equal(result.channels.published.passed, false)
      assert.equal(calls.length, 1)
      assert.equal(requests.length, fetches)
    })
  }
})

test('custom preflight, independent drift, host files, exact tag and retry bounds', async t => {
  const { repo, commit } = fixture(t)
  const manifest = JSON.parse(readFileSync(join(repo, 'package.json')))
  const scratch = createTempWorkspace(t)
  const bin = join(scratch, 'dsh/lib/bin.js')
  mkdirSync(dirname(bin), { recursive: true })
  writeFileSync(bin, '')
  mkdirSync(join(scratch, 'dsh-example'))
  writeFileSync(join(scratch, 'dsh-example/package.json'), JSON.stringify({ version: TARGET }))
  writeFileSync(join(scratch, 'dsh-example/config.yml'), 'enabled: true')
  const policy = { baselinePackage: '@deepseek-ai/dsh', checks: ['test:code'], drift: 'test:code',
    hostFiles: [{ packageName: '@deepseek-ai/dsh-example', path: 'config.yml', variable: 'HOST_CONFIG' }] }
  const input = { scratch, version: TARGET, source: 'main', commit, packageName: NAME, packageVersion: VERSION }
  const log = [], calls = []
  let cliVersion = '1.0.0', attempts = 0, tap = []
  const project = watchPlan(manifest, policy, { cwd: repo, ensureCli: async () => bin, probeArchive: probeStub(calls),
    fetch: async () => { attempts++; return new Response('', { status: 503 }) },
    async run(name, command, args, options) {
      if (command === process.execPath) return { stdout: args.includes('--version') ? cliVersion : 'config' }
      assert.equal(options.env.HOST_CONFIG, join(scratch, 'dsh-example/config.yml'))
      if (options.allowFailure) return { code: 0, lines: tap }
      return runner(log)(name, command, args, options)
    },
  })
  const blocked = await project.checkCandidate(input)
  assert.equal(blocked.channels.host.status, 'host_blocked')
  assert.equal(blocked.channels.source.status, 'not_run')
  assert.equal(log.length, 0)
  cliVersion = TARGET
  for (tap of [[], ['not ok 1 - drift'], ['ok 1 - drift # SKIP']]) {
    const result = await project.checkCandidate(input)
    assert.equal(result.channels.source.status, 'passed')
    assert.equal(result.channels.drift.status, 'drift')
    assert.equal(result.passed, false)
  }
  tap = ['ok 1 - drift']
  const main = await project.checkCandidate(input)
  assert.ok(main.passed)
  assert.ok(!Object.hasOwn(main.channels, 'published'))
  const watch = createWatch(project)
  assert.equal(watch.classifyCandidateResult(main, input).passed, true)
  for (const missing of Object.keys(main.channels)) {
    const incomplete = structuredClone(main)
    delete incomplete.channels[missing]
    assert.equal(watch.classifyCandidateResult(incomplete, input).passed, false)
  }
  assert.equal(attempts, 0)
  const tag = await project.checkCandidate({ ...input, source: VERSION })
  assert.equal(tag.channels.source.status, 'passed')
  assert.equal(tag.channels.published.status, 'plugin_failed')
  assert.equal(tag.passed, false)
  assert.equal(attempts, 3)
  assert.equal(calls.length, 5)
  await assert.rejects(project.checkCandidate({ ...input, source: '1.0.0' }), /tag must match/)
})
