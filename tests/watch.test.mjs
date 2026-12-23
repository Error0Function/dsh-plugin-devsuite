import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import * as kitWatch from '../src/watch.mjs'

const execFileAsync = promisify(execFile)
const testDir = dirname(fileURLToPath(import.meta.url))
const kitDir = dirname(testDir)
const kitWatchPath = join(kitDir, 'src', 'watch.mjs')

const commitA = 'a'.repeat(40)
const commitB = 'b'.repeat(40)
const ubuntuRunner = 'ubuntu-26.04'
const windowsRunner = 'windows-2025'
const testRunners = [ubuntuRunner, windowsRunner]
const digest = (character) => character.repeat(64)

// Ordinary tests use the kit's built-in range subset; the CLI package lookup test opts out.
const savedOfflineSemver = process.env.WATCH_OFFLINE_SEMVER
process.env.WATCH_OFFLINE_SEMVER = '1'
after(() => {
  if (savedOfflineSemver === undefined) delete process.env.WATCH_OFFLINE_SEMVER
  else process.env.WATCH_OFFLINE_SEMVER = savedOfflineSemver
})

async function createPluginFixture(candidateSource) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-watch-kit-fixture-'))
  const scriptsDir = join(dir, 'scripts')
  mkdirSync(scriptsDir, { recursive: true })
  writeFileSync(join(scriptsDir, 'dsh-watch-candidate.mjs'), candidateSource)
  writeFileSync(join(dir, 'cli.mjs'), [
    `import { createWatch } from '${pathToFileURL(kitWatchPath).href}'`,
    `import * as plan from './scripts/dsh-watch-candidate.mjs'`,
    'await createWatch(plan).runCli()',
  ].join('\n'))
  const candidate = await import(pathToFileURL(join(scriptsDir, 'dsh-watch-candidate.mjs')).href)
  const watch = kitWatch.createWatch({
    baselinePackage: candidate.baselinePackage,
    expectedGroups: candidate.expectedGroups,
    checkCandidate: candidate.checkCandidate,
  })
  return {
    dir,
    scriptsDir,
    watch,
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }),
  }
}

function createVerdictWatch() {
  return kitWatch.createWatch({
    baselinePackage: '@deepseek-ai/dsh',
    expectedGroups: { Behavior: ['a'] },
    checkCandidate: () => { throw new Error('Verdict-only tests never execute the candidate') },
  })
}

function makeState(overrides = {}) {
  return {
    version: '0.3.0-rc.3',
    commit: commitA,
    source: '0.1.0',
    sourceKey: 'tag:0.1.0',
    baseline: '0.3.0-rc.1',
    range: '>=0.3.0-rc.1',
    packageName: 'dsh-sample',
    packageVersion: '0.1.0',
    mode: 'new',
    attempt: 1,
    maxRetries: 3,
    retest: false,
    existingIssue: null,
    priorPlatforms: {},
    ...overrides,
  }
}

function makeMainState(overrides = {}) {
  return makeState({ source: 'main', sourceKey: 'main', ...overrides })
}

function makeManifest(overrides = {}) {
  return {
    name: 'dsh-sample',
    version: '0.1.0',
    engines: { dsh: '>=0.3.0-rc.1' },
    devDependencies: { '@deepseek-ai/dsh': '0.3.0-rc.1' },
    ...overrides,
  }
}

function makePublished(overrides = {}) {
  return {
    status: 'passed',
    passed: true,
    packageName: 'dsh-sample',
    version: '0.1.0',
    requestedVersion: '0.1.0',
    sha256: digest('1'),
    ...overrides,
  }
}

function makeSourceChannel(overrides = {}) {
  return {
    status: 'passed',
    passed: true,
    commit: commitA,
    sha256: digest('2'),
    ...overrides,
  }
}

function makeChannels({ packageName = 'dsh-sample', packageVersion = '0.1.0', commit = commitA, published = {}, source = {} } = {}) {
  return {
    published: makePublished({ packageName, version: packageVersion, requestedVersion: packageVersion, ...published }),
    source: makeSourceChannel({ commit, ...source }),
  }
}

function makeGroups(detail = 'ok') {
  return [{ title: 'Plugin behavior', checks: [{ name: 'Native probe', status: 'Passed', detail }] }]
}

function makeEvidence(overrides = {}) {
  return {
    groupCount: 1,
    checkCount: 1,
    passedCount: 1,
    groups: [{ title: 'Plugin behavior', status: 'passed', checks: [{ name: 'Native probe', status: 'passed' }], passed: 1 }],
    ...overrides,
  }
}

function makeLegacyEvidence() {
  return {
    groupCount: 1,
    checkCount: 1,
    passedCount: 1,
    groups: [{ title: 'Plugin behavior', status: 'passed', checks: 1, passed: 1 }],
  }
}

function makePlatformRecord(runner, overrides = {}) {
  return {
    source: '0.1.0',
    version: '0.3.0-rc.3',
    runner,
    commit: commitA,
    packageName: 'dsh-sample',
    packageVersion: '0.1.0',
    outcome: 'passed',
    passed: true,
    resumed: false,
    channels: makeChannels(),
    evidence: makeEvidence(),
    ...overrides,
  }
}

function makeLegacyPlatform(runner) {
  return {
    source: '0.1.0',
    version: '0.3.0-rc.3',
    runner,
    commit: commitA,
    packageName: 'dsh-sample',
    packageVersion: '0.1.0',
    outcome: 'passed',
    passed: true,
    evidence: makeLegacyEvidence(),
  }
}

function makeSourceRecord(overrides = {}) {
  return {
    version: '0.3.0-rc.3',
    source: '0.1.0',
    sourceKey: 'tag:0.1.0',
    commit: commitA,
    packageName: 'dsh-sample',
    packageVersion: '0.1.0',
    attempts: 1,
    maxRetries: 3,
    outcome: 'passed',
    passed: true,
    closedAt: null,
    platforms: {
      [ubuntuRunner]: makePlatformRecord(ubuntuRunner),
      [windowsRunner]: makePlatformRecord(windowsRunner),
    },
    ...overrides,
  }
}

function makeArtifact(runner, overrides = {}) {
  return {
    version: '0.3.0-rc.3',
    commit: commitA,
    source: '0.1.0',
    runner,
    packageName: 'dsh-sample',
    packageVersion: '0.1.0',
    passed: true,
    outcome: 'passed',
    channels: makeChannels(),
    groups: makeGroups(),
    ...overrides,
  }
}

function makeIssue(overrides = {}) {
  return {
    number: 1,
    title: 'DSH 0.3.0-rc.3',
    state: 'open',
    labels: [{ name: 'dsh-version-watch' }],
    user: { login: 'github-actions[bot]' },
    html_url: 'https://example.invalid/issues/1',
    ...overrides,
  }
}

function watchMarker(watch, meta) {
  return '<!-- ' + watch.markerName + ':' + JSON.stringify(meta) + ' -->'
}

function schema3Marker(watch, sources, overrides = {}) {
  return watchMarker(watch, {
    schema: 3,
    version: '0.3.0-rc.3',
    latestSource: 'tag:0.1.0',
    latestOutcome: 'passed',
    sources,
    ...overrides,
  })
}

function toolchainFor(runner) {
  return runner === ubuntuRunner ? 'linux/x64' : 'win32/x64'
}

async function createWatchHarness(prefix, candidateSource = classicCandidateStub) {
  const fixture = await createPluginFixture(candidateSource)
  const workDir = mkdtempSync(join(tmpdir(), prefix))
  const { watch } = fixture
  return {
    ...fixture,
    workDir,
    selectTarget: (options = {}) => watch.selectWatchTarget({
      env: {},
      workDir,
      githubApi: createFakeGitHub().api,
      listTags: async () => '0.1.0\n',
      resolveCommit: async () => commitA,
      readSourceManifest: async () => makeManifest(),
      listPublishedDsh: async () => ['0.3.0-rc.3'],
      ...options,
    }),
    runCheck: (options = {}) => watch.runWatchCheck({
      ...options,
      env: options.env ?? {},
      workDir,
      getToolchain: options.getToolchain ?? (async () => toolchainFor(options.runner)),
    }),
    reconcile: (options = {}) => watch.reconcileWatchIssue({
      ...options,
      env: options.env ?? {},
      workDir,
    }),
    cleanup: () => {
      fixture.cleanup()
      rmSync(workDir, { recursive: true, force: true, maxRetries: 3 })
    },
  }
}

function writeMockPnpm(binDir, script) {
  mkdirSync(binDir, { recursive: true })
  const mockPnpmScript = join(binDir, 'mock-pnpm.mjs')
  writeFileSync(mockPnpmScript, script)
  if (process.platform === 'win32') {
    writeFileSync(join(binDir, 'pnpm.cmd'), `@echo off\r\n"${process.execPath}" "${mockPnpmScript}" %*\r\n`)
  } else {
    writeFileSync(join(binDir, 'pnpm'), `#!/bin/sh\nexec "${process.execPath}" "${mockPnpmScript}" "$@"\n`, { mode: 0o755 })
  }
}

function pathEnv(binDir) {
  const separator = process.platform === 'win32' ? ';' : ':'
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') || 'PATH'
  return { [pathKey]: `${binDir}${separator}${process.env[pathKey] ?? ''}` }
}
function createFakeGitHub(initialIssues = []) {
  const labels = new Set()
  const issues = initialIssues.map((item) => ({
    labels: [{ name: 'dsh-version-watch' }],
    user: { login: 'github-actions[bot]' },
    ...item,
  }))
  const comments = []
  let createCalls = 0
  let patchCalls = 0

  const api = async (path, method = 'GET', body) => {
    if (path === 'labels/dsh-version-watch' && method === 'GET') return labels.has('dsh-version-watch') ? 200 : 404
    if (path === 'labels' && method === 'POST') {
      labels.add(body.name)
      return { name: body.name }
    }
    if (path.startsWith('issues?') && method === 'GET') {
      const url = new URL(`http://fake/${path}`)
      const page = Number(url.searchParams.get('page') || '1')
      const perPage = Number(url.searchParams.get('per_page') || '100')
      const start = (page - 1) * perPage
      return issues.slice(start, start + perPage).map((item) => ({ ...item }))
    }
    if (path === 'issues' && method === 'POST') {
      createCalls++
      const number = issues.reduce((max, item) => Math.max(max, item.number), 0) + 1
      const next = {
        number,
        title: body.title,
        body: body.body,
        state: 'open',
        labels: (body.labels ?? []).map((name) => (typeof name === 'string' ? { name } : name)),
        user: { login: 'github-actions[bot]' },
        html_url: `https://example.invalid/issues/${number}`,
      }
      issues.push(next)
      return { ...next }
    }
    const issueMatch = /^issues\/(\d+)$/.exec(path)
    if (issueMatch && method === 'GET') {
      const found = issues.find((item) => item.number === Number(issueMatch[1]))
      if (!found) throw new Error(`Missing issue ${issueMatch[1]}`)
      return { ...found }
    }
    if (issueMatch && method === 'PATCH') {
      patchCalls++
      const found = issues.find((item) => item.number === Number(issueMatch[1]))
      if (!found) throw new Error(`Missing issue ${issueMatch[1]}`)
      if (body.title !== undefined) found.title = body.title
      if (body.body !== undefined) found.body = body.body
      if (body.state !== undefined) found.state = body.state
      if (body.state_reason !== undefined) found.state_reason = body.state_reason
      return { ...found }
    }
    const commentMatch = /^issues\/(\d+)\/comments$/.exec(path)
    if (commentMatch && method === 'POST') {
      comments.push({ issueNumber: Number(commentMatch[1]), body: body.body })
      return { id: comments.length }
    }
    throw new Error(`Unexpected GitHub call: ${method} ${path}`)
  }

  return { api, issues, comments, stats: () => ({ createCalls, patchCalls, commentCount: comments.length }) }
}

async function startHttpFakeGitHub(gh, repoSlug = 'local/skill-fixture') {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const chunks = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const parsedBody = rawBody ? JSON.parse(rawBody) : undefined
    const prefix = `/repos/${repoSlug}/`
    const relPath = url.pathname.startsWith(prefix) ? `${url.pathname.slice(prefix.length)}${url.search}` : url.pathname
    try {
      const result = await gh.api(relPath, req.method || 'GET', parsedBody)
      if (typeof result === 'number') {
        res.writeHead(result)
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end(String(error))
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return { server, apiUrl: `http://127.0.0.1:${port}` }
}

function writeResultArtifact(workDir, runner, res) {
  const dir = join(workDir, 'results', `watch-${runner}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'result.json'), JSON.stringify(res) + '\n')
}

const classicCandidateStub = `
export const baselinePackage = '@deepseek-ai/dsh'
export const expectedGroups = { 'Plugin behavior': ['Native probe'] }
export async function checkCandidate({ commit, version, source, packageName, packageVersion }) {
  return {
    passed: true,
    channels: {
      ...(source === 'main' ? {} : {
        published: {
          status: 'passed',
          passed: true,
          packageName,
          version: packageVersion,
          requestedVersion: packageVersion,
                sha256: '1'.repeat(64),
        },
      }),
      source: { status: 'passed', passed: true, commit, sha256: '2'.repeat(64) },
    },
    groups: [
      {
        title: 'Plugin behavior',
        checks: [{ name: 'Native probe', status: 'Passed', detail: version + '@' + commit.slice(0, 7) }],
      },
    ],
  }
}
`

test('watch module stays project-agnostic with no static consumer import', () => {
  const script = readFileSync(kitWatchPath, 'utf8')
  assert.doesNotMatch(script, /cozy/i)
  assert.doesNotMatch(script, /from\s+['"]\.\/dsh-watch-candidate/)
  assert.doesNotMatch(script, /export\s+.*from\s+['"]\.\.\//)
  assert.doesNotMatch(script, /allowPublishedFallback|parseLegacyWatchTitle/)
})
test('classifyCandidateResult rejects empty checks, missing/Not run/failed or contradictory checks, groups, and channels even when passed=true and outcome=passed', async () => {
  const { classifyCandidateResult } = createVerdictWatch()

  assert.throws(() => classifyCandidateResult({ passed: true, outcome: 'passed', groups: [] }))

  const passingGroups = [{ title: 'Behavior', checks: [{ name: 'a', status: 'Passed' }] }]
  const behavior = (checks) => [{ title: 'Behavior', checks }]
  const candidate = (channels, extra = {}) => ({ passed: true, outcome: 'passed', channels, groups: passingGroups, ...extra })
  const falsePositiveCases = [
    {
      label: 'empty checks array',
      input: { passed: true, outcome: 'passed', groups: behavior([]) },
      expectedOutcome: 'not_run',
    },
    {
      label: 'second group has empty checks',
      expectedGroups: { A: ['ok'], B: ['b'] },
      input: {
        passed: true,
        outcome: 'passed',
        groups: [
          { title: 'A', checks: [{ name: 'ok', status: 'Passed' }] },
          { title: 'B', checks: [] },
        ],
      },
      expectedOutcome: 'not_run',
    },
    {
      label: 'missing checks field on group',
      input: { passed: true, outcome: 'passed', groups: [{ title: 'Behavior' }] },
      expectedOutcome: 'not_run',
    },
    {
      label: 'Not run check with passed=true/outcome=passed',
      input: { passed: true, outcome: 'passed', groups: behavior([{ name: 'a', status: 'Not run' }]) },
      expectedOutcome: 'not_run',
    },
    {
      label: 'missing check status',
      input: { passed: true, outcome: 'passed', groups: behavior([{ name: 'a' }]) },
      expectedOutcome: 'not_run',
    },
    {
      label: 'Failed check with passed=true/outcome=passed',
      input: { passed: true, outcome: 'passed', groups: behavior([{ name: 'a', status: 'Failed' }]) },
      expectedOutcome: 'plugin_failed',
    },
    {
      label: 'unknown check status',
      input: { passed: true, outcome: 'passed', groups: behavior([{ name: 'a', status: 'skipped' }]) },
      expectedOutcome: 'plugin_failed',
    },
    {
      label: 'contradictory check.passed=false on Passed check',
      input: { passed: true, outcome: 'passed', groups: behavior([{ name: 'a', status: 'Passed', passed: false }]) },
      expectedOutcome: 'plugin_failed',
    },
    {
      label: 'contradictory group.status=failed with passing check',
      input: { passed: true, outcome: 'passed', groups: [{ title: 'Behavior', status: 'failed', checks: [{ name: 'a', status: 'Passed' }] }] },
      expectedOutcome: 'plugin_failed',
    },
    {
      label: 'contradictory group.status=not_run with passing check',
      input: { passed: true, outcome: 'passed', groups: [{ title: 'Behavior', status: 'Not run', checks: [{ name: 'a', status: 'Passed' }] }] },
      expectedOutcome: 'not_run',
    },
    {
      label: 'contradictory top-level passed=false with outcome=passed and passing check',
      input: { passed: false, outcome: 'passed', groups: passingGroups },
      expectedOutcome: 'plugin_failed',
    },
    {
      label: 'contradictory top-level outcome=drift with passed=true and passing check',
      input: { passed: true, outcome: 'drift', groups: passingGroups },
      expectedOutcome: 'drift',
    },
    {
      label: 'missing passed and outcome',
      input: { groups: passingGroups },
      expectedOutcome: 'plugin_failed',
    },
    { label: 'empty supplied channels object', input: candidate({}), expectedOutcome: 'not_run' },
    { label: 'null supplied channel entry', input: candidate({ published: null }), expectedOutcome: 'plugin_failed' },
    {
      label: 'contradictory channel status=passed with passed=false',
      input: candidate({ host: { status: 'passed', passed: true }, published: { status: 'passed', passed: false } }),
      expectedOutcome: 'plugin_failed',
    },
    {
      label: 'channel status=passed with empty checks',
      input: candidate({ host: { status: 'passed', passed: true, checks: [] } }),
      expectedOutcome: 'not_run',
    },
    {
      label: 'channel status=passed with host_blocked nested check',
      input: candidate({ host: { status: 'passed', passed: true, checks: [{ name: 'cli', status: 'host_blocked' }] } }),
      expectedOutcome: 'host_blocked',
    },
    {
      label: 'extra supplied channel failed',
      input: candidate({ host: { status: 'passed', passed: true }, custom: { passed: false, status: 'drift' } }),
      expectedOutcome: 'drift',
    },
    {
      label: 'published channel package name contradicts requested package',
      input: candidate({ published: { status: 'passed', passed: true, packageName: 'other-pkg', version: '0.1.0' } }),
      expectedOutcome: 'plugin_failed',
    },
    {
      label: 'published channel version contradicts requested package version',
      input: candidate({ published: { status: 'passed', passed: true, packageName: 'pkg', version: '0.2.0' } }),
      expectedOutcome: 'plugin_failed',
    },
    {
      label: 'published channel requestedVersion contradicts requested package version',
      input: candidate({ published: { status: 'passed', passed: true, packageName: 'pkg', version: '0.1.0', requestedVersion: '0.2.0' } }),
      expectedOutcome: 'plugin_failed',
    },
    {
      label: 'published latest fallback is not allowed for a tag source',
      source: '0.1.0',
      input: candidate({ published: { status: 'passed', passed: true, packageName: 'pkg', version: '0.2.0', requestedVersion: '0.1.0', usedLatestFallback: true } }),
      expectedOutcome: 'plugin_failed',
    },
    {
      label: 'published non-boolean latest fallback flag',
      input: candidate({ published: { status: 'passed', passed: true, packageName: 'pkg', version: '0.1.0', usedLatestFallback: 'yes' } }),
      expectedOutcome: 'plugin_failed',
    },
    {
      label: 'source channel commit contradicts requested commit',
      input: candidate({ source: { status: 'passed', passed: true, commit: commitB } }),
      expectedOutcome: 'plugin_failed',
    },
    {
      label: 'source channel package name contradicts requested package',
      input: candidate({ source: { status: 'passed', passed: true, packageName: 'other-pkg' } }),
      expectedOutcome: 'plugin_failed',
    },
  ]

  for (const tc of falsePositiveCases) {
    const classified = classifyCandidateResult(tc.input, {
      commit: commitA,
      packageName: 'pkg',
      packageVersion: '0.1.0',
      source: tc.source,
      expectedGroups: tc.expectedGroups ?? { Behavior: ['a'] },
    })
    assert.equal(classified.passed, false, `${tc.label}: passed must be false`)
    assert.equal(classified.outcome, tc.expectedOutcome, `${tc.label}: unexpected outcome`)
  }

  const mainFallback = classifyCandidateResult({
    passed: true,
    outcome: 'passed',
    channels: {
      published: { status: 'passed', passed: true, packageName: 'pkg', version: '0.2.0', requestedVersion: '0.1.0', usedLatestFallback: true, sha256: '1'.repeat(64) },
      source: { status: 'passed', passed: true, commit: commitA, sha256: '2'.repeat(64) },
    },
    groups: [{ title: 'Behavior', checks: [{ name: 'a', status: 'Passed' }] }],
  }, { commit: commitA, packageName: 'pkg', packageVersion: '0.1.0', source: 'main', expectedGroups: { Behavior: ['a'] } })
  assert.equal(mainFallback.passed, false)
})

test('checkCandidate({ scratch, commit, version, range }) contract works with real plugin-ci commands.mjs', async () => {
  const fixture = await createWatchHarness('dsh-watch-classic-')
  const { watch, workDir } = fixture
  try {
    const gh = createFakeGitHub()
    const manifest = makeManifest({ name: 'dsh-generic-plugin' })

    // Seed pre-existing caller files in shared workDir -> selectWatchTarget must NOT rmSync workDir!
    writeFileSync(join(workDir, 'caller-preserved.txt'), 'keep-me\n')
    mkdirSync(join(workDir, 'semver', 'node_modules', 'semver'), { recursive: true })
    writeFileSync(join(workDir, 'semver', 'keep.txt'), 'keep-semver\n')

    const sel = await fixture.selectTarget({
      githubApi: gh.api,
      readSourceManifest: async () => manifest,
      listPublishedDsh: async () => ['0.3.0-rc.1', '0.3.0-rc.2'],
    })
    assert.equal(sel.selected, true)
    assert.equal(sel.state.version, '0.3.0-rc.2')
    assert.equal(readFileSync(join(workDir, 'caller-preserved.txt'), 'utf8'), 'keep-me\n')
    assert.equal(readFileSync(join(workDir, 'semver', 'keep.txt'), 'utf8'), 'keep-semver\n')

    const linuxRes = await fixture.runCheck({
      state: sel.state,
      env: { WATCH_TOKEN: 'secret-token-should-strip' },
      runner: ubuntuRunner,
    })
    assert.equal(linuxRes.passed, true)
    assert.equal(linuxRes.outcome, 'passed')
    assert.equal(linuxRes.channels.source.status, 'passed')
    assert.equal(linuxRes.channels.published.status, 'passed')
    assert.equal(linuxRes.channels.published.sha256, digest('1'))
    assert.equal(linuxRes.evidence.checkCount, 1)
    assert.deepEqual(linuxRes.evidence.groups[0].checks, [{ name: 'Native probe', status: 'passed' }])

    const winRes = await fixture.runCheck({
      state: sel.state,
      runner: windowsRunner,
      runCandidate: async () => ({
        passed: false,
        groups: [{
          title: 'Plugin behavior',
          checks: [
            { name: 'Native probe', status: 'Failed', detail: 'probe crashed --> check logs' },
            { name: 'Followup', status: 'Not run', detail: 'skipped after probe failure' },
          ],
        }],
      }),
    })
    assert.equal(winRes.passed, false)
    assert.equal(winRes.outcome, 'plugin_failed')
    assert.equal(winRes.channels, undefined)

    writeResultArtifact(workDir, ubuntuRunner, linuxRes)
    writeResultArtifact(workDir, windowsRunner, winRes)

    const rec = await fixture.reconcile({
      state: sel.state,
      githubApi: gh.api,
    })
    assert.equal(rec.overallPassed, false)
    assert.equal(rec.overallOutcome, 'plugin_failed')
    assert.equal(gh.issues.length, 1)
    assert.equal(gh.issues[0].title, 'DSH 0.3.0-rc.2')
    assert.equal(gh.issues[0].state, 'open')
    assert.match(gh.issues[0].body, /Original published artifact/)
    assert.match(gh.issues[0].body, /Source rebuild/)
    assert.doesNotMatch(gh.issues[0].body, /Drift/)
    assert.match(gh.issues[0].body, /<!-- dsh-version-watch:/)

    const parsedState = watch.parseWatchIssueState(gh.issues[0].body)
    assert.equal(parsedState.schema, 3)
    assert.equal(parsedState.version, '0.3.0-rc.2')
    assert.match(parsedState.sources['tag:0.1.0'].platforms[windowsRunner].groups[0].checks[0].detail, /-->/)
  } finally {
    fixture.cleanup()
  }
})

test('requires explicit nonempty expected groups and checks, accepts reordered results, and rejects missing, extra, duplicate, or misnamed results', async () => {
  const watch = createVerdictWatch()
  const validChannels = makeChannels()
  const baseResult = {
    passed: true,
    outcome: 'passed',
    channels: validChannels,
    groups: [
      { title: 'A', checks: [{ name: 'a', status: 'Passed' }] },
      { title: 'B', checks: [{ name: 'b1', status: 'Passed' }, { name: 'b2', status: 'Passed' }] },
    ],
  }
  const context = { commit: commitA, packageName: 'dsh-sample', packageVersion: '0.1.0', source: '0.1.0' }
  const valid = watch.classifyCandidateResult(baseResult, { ...context, expectedGroups: { A: ['a'], B: ['b1', 'b2'] } })
  assert.equal(valid.passed, true)

  const reordered = watch.classifyCandidateResult({
    ...baseResult,
    groups: [
      { title: 'B', checks: [{ name: 'b2', status: 'Passed' }, { name: 'b1', status: 'Passed' }] },
      { title: 'A', checks: [{ name: 'a', status: 'Passed' }] },
    ],
  }, { ...context, expectedGroups: { B: ['b1', 'b2'], A: ['a'] } })
  assert.equal(reordered.passed, true)

  for (const [label, expectedGroups] of [
    ['missing', undefined],
    ['empty object', {}],
    ['empty group', { A: [] }],
    ['empty check name', { A: [''] }],
    ['duplicate check name', { A: ['a', 'a'] }],
    ['empty group title', { ' ': ['a'] }],
    ['array', ['A']],
  ]) {
    const res = watch.classifyCandidateResult(baseResult, { ...context, expectedGroups })
    assert.equal(res.passed, false, label)
    assert.equal(res.outcome, 'plugin_failed', label)
  }

  for (const [label, expectedGroups, expectedOutcome] of [
    ['missing group', { A: ['a'], B: ['b1', 'b2'], C: ['c'] }, 'not_run'],
    ['missing check', { A: ['a'], B: ['b1', 'b2', 'b3'] }, 'not_run'],
    ['extra group', { A: ['a'] }, 'plugin_failed'],
    ['extra check', { A: ['a'], B: ['b1'] }, 'plugin_failed'],
    ['misnamed group', { A: ['a'], C: ['b1', 'b2'] }, 'plugin_failed'],
    ['misnamed check', { A: ['a'], B: ['b1', 'other'] }, 'plugin_failed'],
  ]) {
    const res = watch.classifyCandidateResult(baseResult, { ...context, expectedGroups })
    assert.equal(res.passed, false, label)
    assert.equal(res.outcome, expectedOutcome, label)
  }

  const duplicateCheck = watch.classifyCandidateResult({
    ...baseResult,
    groups: [
      { title: 'A', checks: [{ name: 'a', status: 'Passed' }, { name: 'a', status: 'Passed' }] },
      { title: 'B', checks: [{ name: 'b1', status: 'Passed' }, { name: 'b2', status: 'Passed' }] },
    ],
  }, { ...context, expectedGroups: { A: ['a'], B: ['b1', 'b2'] } })
  assert.equal(duplicateCheck.outcome, 'plugin_failed')

  for (const [label, exportLine] of [
    ['missing export', ''],
    ['empty object', 'export const expectedGroups = {}'],
    ['empty group', 'export const expectedGroups = { A: [] }'],
    ['duplicate checks', "export const expectedGroups = { A: ['a', 'a'] }"],
    ['empty check name', "export const expectedGroups = { A: [''] }"],
  ]) {
    const stub = [
      "export const baselinePackage = '@deepseek-ai/dsh'",
      exportLine,
      'export async function checkCandidate({ commit }) {',
      '  return {',
      '    passed: true,',
      '    channels: {',
      "      published: { status: 'passed', passed: true, packageName: 'dsh-sample', version: '0.1.0', requestedVersion: '0.1.0', sha256: '1'.repeat(64) },",
      "      source: { status: 'passed', passed: true, commit, sha256: '2'.repeat(64) },",
      '    },',
      "    groups: [{ title: 'A', checks: [{ name: 'a', status: 'Passed' }] }],",
      '  }',
      '}',
    ].join('\n')
    const badFixture = await createWatchHarness('dsh-watch-expected-', stub)
    try {
      const result = await badFixture.runCheck({ state: makeState(), runner: ubuntuRunner })
      assert.equal(result.passed, false, label)
      assert.equal(result.outcome, 'plugin_failed', label)
    } finally {
      badFixture.cleanup()
    }
  }
})

test('fresh execution ignores saved platform proof and checkpoints, while changed expectations invalidate history-based skipping', async () => {
  const fixture = await createWatchHarness('dsh-watch-reuse-')
  const { watch, workDir } = fixture
  try {
    const state = makeState()
    const channels = makeChannels()
    const groups = makeGroups()
    const platform = (runner) => ({ ...passed, runner })
    const passed = await fixture.runCheck({
      state,
      runner: ubuntuRunner,
      runCandidate: async () => ({ passed: true, channels, groups }),
    })
    assert.equal(passed.passed, true)
    assert.equal(passed.resumed, undefined)

    const tampered = [
      ['counts-only evidence', { ...passed, evidence: makeLegacyEvidence() }],
      ['missing evidence despite valid groups', { ...passed, evidence: undefined }],
      ['missing expected check in evidence', { ...passed, evidence: { ...passed.evidence, groups: [{ ...passed.evidence.groups[0], checks: [{ name: 'Other', status: 'passed' }] }] } }],
      ['duplicate check in evidence', {
        ...passed,
        evidence: {
          ...passed.evidence,
          checkCount: 2,
          passedCount: 2,
          groups: [{ ...passed.evidence.groups[0], passed: 2, checks: [{ name: 'Native probe', status: 'passed' }, { name: 'Native probe', status: 'passed' }] }],
        },
      }],
      ['missing published channel', { ...passed, channels: { source: passed.channels.source } }],
      ['invalid digest', { ...passed, channels: { ...passed.channels, published: { ...passed.channels.published, sha256: 'not-a-digest' } } }],
    ]
    const savedProofs = [['valid saved proof', passed], ...tampered]
    for (const [label, prior] of savedProofs) {
      let calls = 0
      const result = await fixture.runCheck({
        state: { ...state, priorPlatforms: { [ubuntuRunner]: prior } },
        runner: ubuntuRunner,
        runCandidate: async () => {
          calls++
          return { passed: true, channels, groups }
        },
      })
      assert.equal(calls, 1, label + ': saved prior must never skip execution')
      assert.equal(result.resumed, undefined, label)
      assert.equal(result.passed, true, label)
    }

    rmSync(join(workDir, 'results'), { recursive: true, force: true })
    const noArtifactGh = createFakeGitHub()
    const noArtifact = await fixture.reconcile({
      state: {
        ...state,
        existingIssue: null,
        priorPlatforms: {
          [ubuntuRunner]: platform(ubuntuRunner),
          [windowsRunner]: platform(windowsRunner),
        },
      },
      githubApi: noArtifactGh.api,
    })
    assert.equal(noArtifact.overallOutcome, 'not_run', 'saved proof cannot replace missing current artifacts')
    assert.equal(noArtifact.overallPassed, false)
    assert.equal(noArtifact.shouldClose, false)
    assert.equal(noArtifact.results[0][1], undefined)
    assert.equal(noArtifact.results[1][1], undefined)
    assert.equal(noArtifactGh.issues[0].state, 'open')

    // Only artifacts produced by both platforms in the current run can pass reconciliation.
    writeResultArtifact(workDir, ubuntuRunner, platform(ubuntuRunner))
    writeResultArtifact(workDir, windowsRunner, platform(windowsRunner))
    const artifactGh = createFakeGitHub()
    const withArtifacts = await fixture.reconcile({
      state: { ...state, existingIssue: null },
      githubApi: artifactGh.api,
    })
    assert.equal(withArtifacts.overallPassed, true)
    assert.equal(withArtifacts.shouldClose, true)

    const savedSource = makeSourceRecord({
      platforms: { [ubuntuRunner]: platform(ubuntuRunner), [windowsRunner]: platform(windowsRunner) },
    })
    const markerBody = schema3Marker(watch, { 'tag:0.1.0': savedSource })
    const selectWith = (module, marker) => module.selectWatchTarget({
      env: {},
      workDir,
      githubApi: createFakeGitHub([makeIssue({ body: marker })]).api,
      listTags: async () => '0.1.0\n',
      resolveCommit: async () => commitA,
      readSourceManifest: async () => makeManifest(),
      listPublishedDsh: async () => ['0.3.0-rc.3'],
    })
    const currentSel = await selectWith(watch, markerBody)
    assert.equal(currentSel.selected, false, 'valid history may still guide version selection')

    const changedStub = [
      "export const baselinePackage = '@deepseek-ai/dsh'",
      "export const expectedGroups = { 'Plugin behavior': ['Other check'] }",
      'export async function checkCandidate({ commit }) {',
      '  return {',
      '    passed: true,',
      '    channels: {',
      "      published: { status: 'passed', passed: true, packageName: 'dsh-sample', version: '0.1.0', requestedVersion: '0.1.0', sha256: '1'.repeat(64) },",
      "      source: { status: 'passed', passed: true, commit, sha256: '2'.repeat(64) },",
      '    },',
      "    groups: [{ title: 'Plugin behavior', checks: [{ name: 'Other check', status: 'Passed' }] }],",
      '  }',
      '}',
    ].join('\n')
    const changedFixture = await createPluginFixture(changedStub)
    try {
      const changedWatch = changedFixture.watch
      const changedSel = await selectWith(changedWatch, markerBody)
      assert.equal(changedSel.selected, true, 'changed expectations must invalidate saved proof')
      assert.equal(changedSel.state.mode, 'retry')
      assert.equal(Object.hasOwn(changedSel.state, 'retest'), false)
      assert.equal(Object.hasOwn(changedSel.state, 'priorPlatforms'), false)

      let calls = 0
      const result = await changedWatch.runWatchCheck({
        state: { ...state, priorPlatforms: { [ubuntuRunner]: passed } },
        env: {},
        workDir,
        runner: ubuntuRunner,
        getToolchain: async () => 'linux/x64',
        runCandidate: async () => {
          calls++
          return {
            passed: true,
            channels,
            groups: [{ title: 'Plugin behavior', checks: [{ name: 'Other check', status: 'Passed' }] }],
          }
        },
      })
      assert.equal(calls, 1, 'changed expectations must rerun the candidate')
      assert.equal(result.resumed, undefined)
      assert.equal(result.passed, true)
    } finally {
      changedFixture.cleanup()
    }
  } finally {
    fixture.cleanup()
  }
})

test('a passing main reconcile never closes an issue while a historical tag pass lacks current proof, and preserves that history', async () => {
  const fixture = await createWatchHarness('dsh-watch-history-')
  const { watch, workDir } = fixture
  try {
    const legacyTag = makeSourceRecord({
      platforms: { [ubuntuRunner]: makeLegacyPlatform(ubuntuRunner), [windowsRunner]: makeLegacyPlatform(windowsRunner) },
    })
    assert.equal(watch.hasUnresolvedLatestTag({ 'tag:0.1.0': legacyTag }, '0.3.0-rc.3'), true)
    const markerBody = schema3Marker(watch, { 'tag:0.1.0': legacyTag }, { latestSource: 'main', latestOutcome: 'passed' })
    const gh = createFakeGitHub([makeIssue({ body: markerBody })])
    const mainState = makeMainState({
      existingIssue: { number: 1, state: 'open', url: 'https://example.invalid/issues/1' },
    })
    for (const runner of testRunners) {
      writeResultArtifact(workDir, runner, makeArtifact(runner, {
        source: 'main',
        resumed: false,
        toolchain: toolchainFor(runner),
        channels: { source: makeSourceChannel() },
        evidence: makeEvidence(),
        groups: makeGroups('main ok'),
      }))
    }
    const rec = await fixture.reconcile({ state: mainState, githubApi: gh.api })
    assert.equal(rec.overallPassed, true)
    assert.equal(rec.shouldClose, false)
    assert.equal(rec.issue.number, 1)
    assert.equal(gh.issues[0].state, 'open')
    assert.match(gh.comments[0].body, /keeping issue open because the latest checked release tag has an unresolved failure/)
    assert.doesNotMatch(gh.comments[0].body, /Closing record/)
    const marker = /<!-- dsh-version-watch:(\{.*\}) -->/.exec(gh.issues[0].body)
    assert.ok(marker, 'updated issue keeps its state marker')
    const next = JSON.parse(marker[1])
    assert.equal(next.sources['tag:0.1.0'].passed, true, 'historical tag pass is preserved')
    assert.equal(next.sources['tag:0.1.0'].outcome, 'passed')
    assert.equal(next.sources['tag:0.1.0'].attempts, 1)
    assert.equal(next.sources.main.passed, true)
    assert.equal(next.latestSource, 'main')
    assert.equal(next.latestOutcome, 'passed')
    assert.equal(watch.hasUnresolvedLatestTag(next.sources, '0.3.0-rc.3'), true)
  } finally {
    fixture.cleanup()
  }
})
test('a marker opener in a check detail cannot hide a failed tag during main reconciliation or later reads', async (t) => {
  const fixture = await createWatchHarness('dsh-watch-marker-')
  t.after(() => fixture.cleanup())
  const tag = makeSourceRecord({ passed: false, outcome: 'plugin_failed' })
  const body = schema3Marker(fixture.watch, { 'tag:0.1.0': tag })
  const gh = createFakeGitHub([makeIssue({ body })])
  for (const runner of testRunners) {
    writeResultArtifact(fixture.workDir, runner, makeArtifact(runner, {
      source: 'main', channels: { source: makeSourceChannel() },
      groups: makeGroups('diagnostic <!-- dsh-version-watch:{unfinished'),
    }))
  }
  const result = await fixture.reconcile({ state: makeMainState(), githubApi: gh.api })
  assert.equal(result.overallPassed, true)
  assert.equal(result.shouldClose, false, 'main must not hide a failed tag')
  assert.equal(gh.issues[0].state, 'open')
  const next = fixture.watch.parseWatchIssueState(gh.issues[0].body)
  assert.equal(next?.sources['tag:0.1.0'].outcome, 'plugin_failed', 'the next run must still find the tag')
  assert.equal(next.sources.main.passed, true)
})

test('candidate execution failures keep their outcome during reconciliation instead of becoming expected-group mismatches', async () => {
  const fixture = await createWatchHarness('dsh-watch-execution-failure-')
  const { workDir } = fixture
  try {
    const state = makeState()
    const channels = makeChannels()
    const groups = makeGroups()
    const drift = await fixture.runCheck({
      state,
      runner: ubuntuRunner,
      runCandidate: async () => {
        const err = new Error('host patch changed')
        err.watchStatus = 'drift'
        throw err
      },
    })
    assert.equal(drift.outcome, 'drift')
    assert.equal(drift.executionFailure, true)
    assert.equal(drift.passed, false)
    writeResultArtifact(workDir, ubuntuRunner, drift)
    const passing = await fixture.runCheck({
      state,
      runner: windowsRunner,
      runCandidate: async () => ({ passed: true, channels, groups }),
    })
    assert.equal(passing.passed, true)
    writeResultArtifact(workDir, windowsRunner, passing)
    const gh = createFakeGitHub()
    const rec = await fixture.reconcile({ state, githubApi: gh.api })
    assert.equal(rec.overallOutcome, 'drift')
    assert.equal(rec.overallPassed, false)
    assert.equal(rec.shouldClose, false)
    assert.equal(rec.results[0][1].outcome, 'drift')
    assert.equal(rec.results[0][1].channels, undefined)
    assert.equal(gh.issues[0].state, 'open')
  } finally {
    fixture.cleanup()
  }
})


test('required source and published channels plus optional host and drift channels work without masking or project coupling', async () => {
  const fixture = await createWatchHarness('dsh-watch-channels-')
  const { watch, workDir } = fixture
  try {
    const gh = createFakeGitHub()
    const baseState = makeState({
      source: '0.2.0',
      sourceKey: 'tag:0.2.0',
      baseline: '0.3.0-rc.2',
      packageName: 'dsh-sample-plugin',
      packageVersion: '0.2.0',
    })
    const published = { packageName: 'dsh-sample-plugin', version: '0.2.0', requestedVersion: '0.2.0' }

    const linuxRes = await fixture.runCheck({
      state: baseState,
      runner: ubuntuRunner,
      runCandidate: async () => ({
        passed: false,
        channels: {
          host: { status: 'passed', passed: true },
          published: makePublished({ status: 'plugin_failed', passed: false, ...published }),
          source: makeSourceChannel(),
          drift: { status: 'passed', passed: true },
        },
        groups: [{ title: 'Plugin behavior', checks: [{ name: 'Native probe', status: 'passed', detail: 'published channel failed' }] }],
      }),
    })
    assert.equal(linuxRes.outcome, 'plugin_failed')
    assert.equal(linuxRes.passed, false)
    assert.equal(linuxRes.channels.published.status, 'plugin_failed')
    assert.equal(linuxRes.channels.source.status, 'passed')

    const winRes = await fixture.runCheck({
      state: baseState,
      runner: windowsRunner,
      runCandidate: async () => ({
        passed: false,
        channels: {
          host: { status: 'passed', passed: true },
          published: makePublished(published),
          source: makeSourceChannel(),
          drift: { status: 'drift', passed: false },
        },
        groups: [{ title: 'Plugin behavior', checks: [{ name: 'Native probe', status: 'passed', detail: 'drift channel failed' }] }],
      }),
    })
    assert.equal(winRes.outcome, 'drift')

    writeResultArtifact(workDir, ubuntuRunner, linuxRes)
    writeResultArtifact(workDir, windowsRunner, winRes)

    const rec = await fixture.reconcile({
      state: baseState,
      githubApi: gh.api,
    })
    assert.equal(rec.overallOutcome, 'plugin_failed')
    assert.equal(rec.shouldClose, false)
    assert.match(gh.issues[0].body, /\| Runner \| Outcome \| Official host \| Original published artifact \| Source rebuild \| Drift \|/)

    const partialBody = watch.formatWatchIssueBody({
      state: { ...baseState, version: '0.3.0-rc.4' },
      results: [
        [ubuntuRunner, {
          commit: commitA,
          outcome: 'passed',
          passed: true,
          toolchain: 'linux/x64',
          channels: { host: { status: 'passed', passed: true }, source: { status: 'passed', passed: true, sha256: digest('a') } },
          groups: [{ title: 'Host', status: 'passed', checks: [{ name: 'CLI', status: 'passed', detail: '' }] }],
        }],
        [windowsRunner, undefined],
      ],
      overallOutcome: 'not_run',
      overallPassed: false,
      rangeNote: 'Within engines.dsh: >=0.3.0-rc.1',
    })
    assert.match(partialBody, /\| Runner \| Outcome \| Official host \| Source rebuild \|/)
    assert.doesNotMatch(partialBody, /Original published artifact|Drift/)
  } finally {
    fixture.cleanup()
  }
})

test('reconcile requires matching version, runner, commit, source, validated nonempty evidence, never replaces mismatched artifacts with prior, and only claims artifact+source when every platform verified both', async () => {
  const fixture = await createWatchHarness('dsh-watch-reconcile-strict-')
  const { workDir } = fixture
  try {
    const baseState = makeState({
      source: '0.2.0',
      sourceKey: 'tag:0.2.0',
      baseline: '0.3.0-rc.2',
      packageVersion: '0.2.0',
      mode: 'retry',
      attempt: 2,
    })

    const validGroups = makeGroups()
    const validEvidence = makeEvidence()
    const validChannels = makeChannels({ packageVersion: '0.2.0' })
    const validPlatformRecord = (runner) => makePlatformRecord(runner, {
      source: '0.2.0', packageVersion: '0.2.0', channels: validChannels, evidence: validEvidence,
    })
    const validArtifact = (runner, extra = {}) => makeArtifact(runner, {
      source: '0.2.0', packageVersion: '0.2.0', channels: validChannels, groups: validGroups, ...extra,
    })
    baseState.priorPlatforms = {
      [ubuntuRunner]: validPlatformRecord(ubuntuRunner),
      [windowsRunner]: validPlatformRecord(windowsRunner),
    }

    // Case A: mismatched runner/source/version/commit artifacts MUST NOT be replaced with priorPlatforms!
    for (const [label, badArtifact] of [
      ['wrong runner', validArtifact('ubuntu-26.04')],
      ['missing source', validArtifact('windows-2025', { source: undefined })],
      ['wrong source', validArtifact('windows-2025', { source: 'main' })],
      ['wrong version', validArtifact('windows-2025', { version: '0.3.0-rc.2' })],
      ['wrong commit', validArtifact('windows-2025', { commit: commitB })],
      ['wrong package name', validArtifact('windows-2025', { packageName: 'other-pkg' })],
      ['wrong package version', validArtifact('windows-2025', { packageVersion: '0.9.0' })],
      ['corrupt json', null],
    ]) {
      const gh = createFakeGitHub()
      rmSync(join(workDir, 'results'), { recursive: true, force: true })
      writeResultArtifact(workDir, ubuntuRunner, validArtifact(ubuntuRunner))
      if (badArtifact === null) {
        mkdirSync(join(workDir, 'results', `watch-${windowsRunner}`), { recursive: true })
        writeFileSync(join(workDir, 'results', `watch-${windowsRunner}`, 'result.json'), '{bad-json')
      } else {
        writeResultArtifact(workDir, windowsRunner, badArtifact)
      }
      const rec = await fixture.reconcile({ state: baseState, githubApi: gh.api })
      assert.equal(rec.overallPassed, false, `${label}: must not pass via prior fallback`)
      assert.equal(rec.overallOutcome, 'not_run', `${label}: mismatched/corrupt artifact must yield not_run`)
      assert.equal(rec.results[1][1], undefined, `${label}: must not replace mismatched artifact with prior`)
    }

    // Case B: artifact or resumed prior lacking nonempty passing evidence cannot pass
    {
      const gh = createFakeGitHub()
      rmSync(join(workDir, 'results'), { recursive: true, force: true })
      writeResultArtifact(workDir, ubuntuRunner, validArtifact(ubuntuRunner, { resumed: true, groups: [] }))
      writeResultArtifact(workDir, windowsRunner, validArtifact(windowsRunner, {
        channels: undefined,
        groups: [{ title: 'Plugin behavior', checks: [{ name: 'Native probe', status: 'Not run' }] }],
      }))
      const rec = await fixture.reconcile({ state: baseState, githubApi: gh.api })
      assert.equal(rec.overallPassed, false)
      assert.equal(rec.overallOutcome, 'plugin_failed')
      assert.equal(rec.results[0][1].outcome, 'plugin_failed')

      // runWatchCheck must also refuse to resume a prior lacking nonempty passing evidence
      const emptyPriorState = {
        ...baseState,
        priorPlatforms: {
          [ubuntuRunner]: { commit: commitA, outcome: 'passed', passed: true },
        },
      }
      let candidateCalled = 0
      const chk = await fixture.runCheck({
        state: emptyPriorState,
        runner: ubuntuRunner,
        runCandidate: async () => {
          candidateCalled++
          return { passed: true, channels: validChannels, groups: validGroups }
        },
      })
      assert.equal(candidateCalled, 1, 'empty prior must not bypass checkCandidate')
      assert.equal(chk.resumed, undefined)
      assert.equal(chk.passed, true)
    }

    // Case C: a passing main source-only result closes with the generic message.
    {
      const gh = createFakeGitHub()
      rmSync(join(workDir, 'results'), { recursive: true, force: true })
      const mainState = { ...baseState, source: 'main', sourceKey: 'main' }
      for (const runner of testRunners) {
        writeResultArtifact(workDir, runner, validArtifact(runner, {
          source: 'main',
          channels: { source: validChannels.source },
        }))
      }
      const rec = await fixture.reconcile({ state: mainState, githubApi: gh.api })
      assert.equal(rec.overallPassed, true)
      assert.equal(rec.shouldClose, true)
      assert.match(gh.comments[0].body, /^Closing record: all checks passed at /m)
      assert.doesNotMatch(gh.comments[0].body, /original published artifact and rebuilt source/)
    }

    // Case D: a release tag without published channels, or with differing published digests across runners, cannot close.
    {
      const gh = createFakeGitHub()
      rmSync(join(workDir, 'results'), { recursive: true, force: true })
      for (const runner of testRunners) {
        writeResultArtifact(workDir, runner, validArtifact(runner, { channels: { source: validChannels.source } }))
      }
      const rec = await fixture.reconcile({ state: baseState, githubApi: gh.api })
      assert.equal(rec.overallPassed, false)
      assert.equal(rec.overallOutcome, 'not_run')
      assert.equal(rec.shouldClose, false)
      assert.equal(gh.issues[0].state, 'open')
    }
    {
      const gh = createFakeGitHub()
      rmSync(join(workDir, 'results'), { recursive: true, force: true })
      writeResultArtifact(workDir, ubuntuRunner, validArtifact(ubuntuRunner))
      writeResultArtifact(workDir, windowsRunner, validArtifact(windowsRunner, {
        channels: { ...validChannels, published: { ...validChannels.published, sha256: digest('3') } },
      }))
      const rec = await fixture.reconcile({ state: baseState, githubApi: gh.api })
      assert.equal(rec.overallPassed, false)
      assert.equal(rec.overallOutcome, 'plugin_failed')
      assert.equal(rec.shouldClose, false)
      assert.equal(gh.issues[0].state, 'open')
    }
  } finally {
    fixture.cleanup()
  }
})

test('aggregated issue lifecycle keeps GITHUB_OUTPUT and prior sources compact while preserving per-source summary and current results', async () => {
  const fixture = await createWatchHarness('dsh-watch-lifecycle-')
  const { watch, workDir } = fixture
  const outputPath = join(workDir, 'github-output.txt')
  try {
    const gh = createFakeGitHub()
    let currentTags = '0.1.0\n'
    const commitByRef = { HEAD: commitA, 'refs/tags/0.1.0': commitA, 'refs/tags/0.2.0': commitB }
    const manifestByCommit = {
      [commitA]: makeManifest({ devDependencies: { '@deepseek-ai/dsh': '0.3.0-rc.2' } }),
      [commitB]: makeManifest({ version: '0.2.0', devDependencies: { '@deepseek-ai/dsh': '0.3.0-rc.2' } }),
    }
    const passResult = (commit, detail = 'ok', tag = true) => {
      const packageVersion = commit === commitA ? '0.1.0' : '0.2.0'
      return {
        passed: true,
        channels: {
          host: { status: 'passed', passed: true },
          ...(tag && { published: makePublished({ version: packageVersion, requestedVersion: packageVersion, sha256: digest('a') }) }),
          source: makeSourceChannel({ commit, sha256: digest('b') }),
          drift: { status: 'passed', passed: true },
        },
        groups: [{ title: 'Plugin behavior', checks: [{ name: 'Native probe', status: 'passed', detail }] }],
      }
    }
    const failResult = (status = 'plugin_failed', detail = 'failed-detail') => ({
      passed: false,
      groups: [{ title: 'Plugin behavior', checks: [{ name: 'Native probe', status, detail }] }],
    })
    const selectOptions = (env, extra = {}) => ({
      env,
      githubApi: gh.api,
      listTags: async () => currentTags,
      resolveCommit: async (ref) => commitByRef[ref],
      readSourceManifest: async (commit) => manifestByCommit[commit],
      listPublishedDsh: async () => ['0.3.0-rc.2', '0.3.0-rc.3'],
      maxRetries: 2,
      ...extra,
    })
    const runAndWrite = async (runner, state, runCandidate) => {
      const result = await fixture.runCheck({
        state,
        runner,
        getToolchain: async () => (runner === ubuntuRunner ? 'linux' : 'win'),
        runCandidate,
      })
      writeResultArtifact(workDir, runner, result)
      return result
    }

    // 1. Tag 0.1.0 fails on Windows -> opens Issue #1
    const sel1 = await fixture.selectTarget(selectOptions({}))
    assert.equal(sel1.selected, true)
    await runAndWrite(ubuntuRunner, sel1.state, async () => passResult(commitA, 'verbose-linux-attempt1'))
    await runAndWrite(windowsRunner, sel1.state, async () => failResult('plugin_failed', 'verbose-win-attempt1'))
    await fixture.reconcile({ state: sel1.state, githubApi: gh.api })

    // 2. Retry check: GITHUB_OUTPUT state must be compact (no verbose groups), Linux runs again.
    writeFileSync(outputPath, '')
    const sel2 = await fixture.selectTarget(selectOptions({ GITHUB_OUTPUT: outputPath }))
    assert.equal(sel2.state.mode, 'retry')
    assert.equal(Object.hasOwn(sel2.state, 'priorPlatforms'), false)
    assert.equal(Object.hasOwn(sel2.state, 'retest'), false)
    assert.doesNotMatch(readFileSync(outputPath, 'utf8'), /verbose-linux-attempt1/)

    let linuxCalls = 0
    await runAndWrite(ubuntuRunner, sel2.state, async () => { linuxCalls++; return passResult(commitA) })
    assert.equal(linuxCalls, 1, 'retry executes Linux again instead of resuming')
    await runAndWrite(windowsRunner, sel2.state, async () => failResult('plugin_failed', 'verbose-win-attempt2'))
    await fixture.reconcile({ state: sel2.state, githubApi: gh.api })

    // Attempt 2 state must not keep attempt 1 verbose Linux groups or attempt 1 Windows detail
    const attempt2State = watch.parseWatchIssueState(gh.issues[0].body)
    const attempt2Linux = attempt2State.sources['tag:0.1.0'].platforms[ubuntuRunner]
    assert.equal(attempt2Linux.resumed, undefined)
    assert.equal(attempt2Linux.groups[0].checks[0].detail, 'ok')
    assert.doesNotMatch(JSON.stringify(attempt2State), /verbose-linux-attempt1|verbose-win-attempt1/)

    // 3. Manual VERIFY_VERSION on main passes -> MUST NOT close Issue #1 while tag:0.1.0 is unresolved!
    commitByRef.HEAD = commitB
    const selMain = await fixture.selectTarget(selectOptions({ VERIFY_VERSION: '0.3.0-rc.3' }))
    await runAndWrite(ubuntuRunner, selMain.state, async () => passResult(commitB, 'main-linux-detail', false))
    await runAndWrite(windowsRunner, selMain.state, async () => passResult(commitB, 'main-win-detail', false))
    const recMain = await fixture.reconcile({ state: selMain.state, githubApi: gh.api })
    assert.equal(recMain.overallPassed, true)
    assert.equal(recMain.shouldClose, false)
    assert.equal(gh.issues[0].state, 'open')

    // Previous source tag:0.1.0 must have its verbose groups compacted out while retaining per-source summary!
    const afterMainState = watch.parseWatchIssueState(gh.issues[0].body)
    assert.equal(afterMainState.sources['tag:0.1.0'].platforms[windowsRunner].groups, undefined)
    assert.equal(afterMainState.sources['tag:0.1.0'].passed, false)
    assert.equal(afterMainState.sources['tag:0.1.0'].outcome, 'plugin_failed')
    assert.doesNotMatch(JSON.stringify(afterMainState.sources['tag:0.1.0']), /verbose-win-attempt2/)

    // 4. New release tag 0.2.0 passes on BOTH platforms with published+source -> closes Issue #1 and claims artifact+source
    currentTags = '0.1.0\n0.2.0\n'
    const selTag2 = await fixture.selectTarget(selectOptions({}))
    await runAndWrite(ubuntuRunner, selTag2.state, async () => passResult(commitB))
    await runAndWrite(windowsRunner, selTag2.state, async () => passResult(commitB))
    const recTag2 = await fixture.reconcile({ state: selTag2.state, githubApi: gh.api })
    assert.equal(recTag2.shouldClose, true)
    assert.equal(gh.issues[0].state, 'closed')
    assert.match(gh.comments.at(-1).body, /original published artifact and rebuilt source/)

    // 5. Force retest on closed issue re-runs all platforms and reopens on failure
    const selRetest = await fixture.selectTarget(selectOptions(
      { VERIFY_VERSION: '0.3.0-rc.3', FORCE_RETEST: 'true' },
      { maxRetries: 3 },
    ))
    assert.equal(selRetest.state.mode, 'retest-passed')
    assert.equal(Object.hasOwn(selRetest.state, 'retest'), false)
    assert.equal(Object.hasOwn(selRetest.state, 'priorPlatforms'), false)
    await runAndWrite(ubuntuRunner, selRetest.state, async () => failResult('drift'))
    await runAndWrite(windowsRunner, selRetest.state, async () => passResult(commitB, 'ok', false))
    const recRetest = await fixture.reconcile({ state: selRetest.state, githubApi: gh.api })
    assert.equal(recRetest.overallOutcome, 'drift')
    assert.equal(gh.issues[0].state, 'open')
    assert.equal(gh.issues[0].state_reason, 'reopened')
    assert.equal(gh.stats().createCalls, 1)
  } finally {
    fixture.cleanup()
  }
})

test('protects human issues, handles unrecognized/corrupt markers, and preserves legacy issues untouched', async () => {
  const fixture = await createWatchHarness('dsh-watch-protect-')
  const { workDir } = fixture
  try {
    const forgedState = JSON.stringify({
      schema: 3,
      version: '0.3.0-rc.3',
      sources: { 'tag:0.1.0': { source: '0.1.0', commit: commitA, passed: true, attempts: 1 } },
    })
    const gh = createFakeGitHub([
      makeIssue({
        body: `Human notes quoting marker:\n<!-- dsh-version-watch:${forgedState} -->`,
        user: { login: 'octocat' },
      }),
      makeIssue({
        number: 2,
        body: 'Manually filed note without marker',
        html_url: 'https://example.invalid/issues/2',
      }),
      makeIssue({
        number: 3,
        body: '<!-- dsh-version-watch:{not valid json -->\n<!-- dsh-version-watch:{"schema":99,"version":"0.3.0-rc.3","sources":{}} -->',
        html_url: 'https://example.invalid/issues/3',
      }),
      makeIssue({
        number: 4,
        title: 'DSH 0.3.0-rc.2 · 0.1.0',
        body: 'DSH 0.3.0-rc.2, source 0.1.0 @ ' + commitA,
        state: 'closed',
        html_url: 'https://example.invalid/issues/4',
      }),
    ])

    const sel = await fixture.selectTarget({
      githubApi: gh.api,
      listPublishedDsh: async () => ['0.3.0-rc.2', '0.3.0-rc.3'],
    })
    assert.equal(sel.selected, true)
    assert.equal(sel.state.version, '0.3.0-rc.2', 'title-only history cannot skip a required check')
    assert.equal(sel.state.existingIssue, null)

    writeResultArtifact(workDir, ubuntuRunner, await fixture.runCheck({ state: sel.state, runner: ubuntuRunner }))
    writeResultArtifact(workDir, windowsRunner, await fixture.runCheck({ state: sel.state, runner: windowsRunner }))

    await fixture.reconcile({ state: sel.state, githubApi: gh.api })
    assert.equal(gh.issues.length, 5)
    assert.equal(gh.issues[0].state, 'open')
    assert.equal(gh.issues[3].title, 'DSH 0.3.0-rc.2 · 0.1.0')
    assert.equal(gh.issues[4].title, 'DSH 0.3.0-rc.2')
    assert.equal(gh.issues[4].state, 'closed')
  } finally {
    fixture.cleanup()
  }
})

test('dsh-watch CLI executes select, check, and issue end-to-end using a bounded installed semver package inside an isolated git repo with local fake GitHub HTTP', async () => {
  const fixture = await createWatchHarness('dsh-watch-e2e-')
  const scratch = fixture.workDir
  const gh = createFakeGitHub()
  const { server, apiUrl } = await startHttpFakeGitHub(gh, 'local/skill-fixture')
  const runnerTemp = join(scratch, 'runner-temp')
  const outputPath = join(scratch, 'github-output.txt')
  const summaryPath = join(scratch, 'github-summary.md')

  try {
    writeFileSync(join(fixture.dir, 'package.json'), JSON.stringify(makeManifest({ name: 'dsh-skill-fixture' }), null, 2))
    writeFileSync(join(fixture.dir, '.gitignore'), 'node_modules/\n')
    // Answer only the calls the exercised CLI commands make; anything else fails instead of guessing.
    const semverDir = join(fixture.dir, 'node_modules', 'semver')
    mkdirSync(semverDir, { recursive: true })
    writeFileSync(join(semverDir, 'package.json'), JSON.stringify({ name: 'semver', version: '0.0.0-watch-fixture', main: 'index.js' }))
    writeFileSync(join(semverDir, 'index.js'), [
      'module.exports = {',
      "  gt() { throw new Error('gt is not exercised by this fixture') },",
      '  validRange(range) {',
      "    if (range !== '>=0.3.0-rc.1') throw new Error('Unexpected range: ' + range)",
      '    return range',
      '  },',
      '  satisfies(version, range, options) {',
      "    if (version !== '0.3.0-rc.2' || range !== '>=0.3.0-rc.1' || options?.includePrerelease !== true) throw new Error('Unexpected satisfies call')",
      "    require('node:fs').writeFileSync('semver-called', version)",
      '    return true',
      '  },',
      '}',
    ].join('\n'))
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: fixture.dir })
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: fixture.dir })
    await execFileAsync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: fixture.dir })
    await execFileAsync('git', ['add', '.'], { cwd: fixture.dir })
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: fixture.dir })
    await execFileAsync('git', ['tag', '0.1.0'], { cwd: fixture.dir })

    const binDir = join(scratch, 'bin')
    writeMockPnpm(binDir, `process.stdout.write(process.argv.includes('view') ? '["0.3.0-rc.1","0.3.0-rc.3"]\\n' : '10.0.0\\n')\n`)

    writeFileSync(outputPath, '')
    const cliEnv = {
      ...process.env,
      ...pathEnv(binDir),
      RUNNER_TEMP: runnerTemp,
      GITHUB_API_URL: apiUrl,
      GITHUB_SERVER_URL: 'https://example.invalid',
      GITHUB_REPOSITORY: 'local/skill-fixture',
      GITHUB_RUN_ID: '77',
      GITHUB_OUTPUT: outputPath,
      GITHUB_STEP_SUMMARY: summaryPath,
      WATCH_TOKEN: 'fixture-only-token',
      VERIFY_VERSION: '0.3.0-rc.2',
    }
    delete cliEnv.WATCH_OFFLINE_SEMVER

    await execFileAsync(process.execPath, ['cli.mjs', 'select'], { cwd: fixture.dir, env: cliEnv })
    const stateMatch = /^state=(.+)$/m.exec(readFileSync(outputPath, 'utf8'))
    assert.ok(stateMatch)
    const state = JSON.parse(stateMatch[1])

    await execFileAsync(process.execPath, ['cli.mjs', 'check'], {
      cwd: fixture.dir,
      env: { ...cliEnv, WATCH_STATE: JSON.stringify(state), WATCH_RUNNER: ubuntuRunner },
    })

    const watchWork = join(runnerTemp, 'dsh-watch')
    const linuxResult = JSON.parse(readFileSync(join(watchWork, 'result.json'), 'utf8'))
    assert.equal(linuxResult.passed, true)
    assert.equal(linuxResult.runner, ubuntuRunner)

    mkdirSync(join(watchWork, 'results', `watch-${ubuntuRunner}`), { recursive: true })
    copyFileSync(join(watchWork, 'result.json'), join(watchWork, 'results', `watch-${ubuntuRunner}`, 'result.json'))
    mkdirSync(join(watchWork, 'results', `watch-${windowsRunner}`), { recursive: true })
    writeFileSync(join(watchWork, 'results', `watch-${windowsRunner}`, 'result.json'), JSON.stringify({
      ...linuxResult,
      runner: windowsRunner,
    }))

    await execFileAsync(process.execPath, ['cli.mjs', 'issue'], {
      cwd: fixture.dir,
      env: { ...cliEnv, WATCH_STATE: JSON.stringify(state) },
    })

    assert.equal(gh.issues.length, 1)
    assert.equal(gh.issues[0].title, 'DSH 0.3.0-rc.2')
    assert.equal(gh.issues[0].state, 'closed')
    assert.match(gh.comments[0].body, /Closing record: all checks passed at/)

    assert.equal(readFileSync(join(fixture.dir, 'semver-called'), 'utf8'), state.version)

    // Scheduled select uses mock pnpm view.
    const schedOutput = join(scratch, 'sched-output.txt')
    writeFileSync(schedOutput, '')
    await execFileAsync(process.execPath, ['cli.mjs', 'select'], {
      cwd: fixture.dir,
      env: { ...cliEnv, GITHUB_OUTPUT: schedOutput, VERIFY_VERSION: '' },
    })
    const schedState = JSON.parse(/^state=(.+)$/m.exec(readFileSync(schedOutput, 'utf8'))[1])
    assert.equal(schedState.version, '0.3.0-rc.3')
    assert.equal(schedState.source, '0.1.0')
    assert.equal(schedState.sourceKey, 'tag:0.1.0')
  } finally {
    server.close()
    fixture.cleanup()
  }
})

test('requires github-actions[bot] author and watch label for both selection and updates', async () => {
  const fixture = await createWatchHarness('dsh-watch-bot-')
  const { watch, workDir } = fixture
  try {
    const marker = watchMarker(watch, { schema: 3, version: '0.3.0-rc.3', sources: {} })
    const baseIssue = () => makeIssue({ body: marker })
    const mutations = [
      ['missing user field', (issue) => { delete issue.user }],
      ['missing labels field', (issue) => { delete issue.labels }],
      ['missing login field', (issue) => { issue.user = {} }],
      ['empty labels array', (issue) => { issue.labels = [] }],
    ]

    for (const [label, mutate] of mutations) {
      const selectGh = createFakeGitHub([baseIssue()])
      mutate(selectGh.issues[0])
      const sel = await fixture.selectTarget({
        githubApi: selectGh.api,
      })
      assert.equal(sel.selected, true, label + ': selection must not reuse incomplete issue')
      assert.equal(sel.state.existingIssue, null, label + ': incomplete issue must not become existingIssue')

      const updateGh = createFakeGitHub([baseIssue()])
      mutate(updateGh.issues[0])
      const state = makeState({
        mode: 'retry',
        existingIssue: { number: 1, state: 'open', url: 'https://example.invalid/issues/1' },
      })
      rmSync(join(workDir, 'results'), { recursive: true, force: true })
      for (const runner of testRunners) {
        writeResultArtifact(workDir, runner, makeArtifact(runner, {
          passed: false,
          outcome: 'plugin_failed',
          channels: undefined,
          groups: [{ title: 'Plugin behavior', checks: [{ name: 'Native probe', status: 'Failed', detail: 'nope' }] }],
        }))
      }
      const rec = await fixture.reconcile({ state, githubApi: updateGh.api })
      assert.equal(rec.issue.number, 2, label + ': update must target a new valid issue')
      assert.equal(updateGh.issues[0].body, marker, label + ': incomplete issue body must stay untouched')
      assert.equal(updateGh.issues[0].state, 'open', label + ': incomplete issue state must stay untouched')
      assert.equal(updateGh.comments.length, 1, label + ': only the new issue gets a comment')
      assert.equal(updateGh.comments[0].issueNumber, 2, label)
      assert.equal(updateGh.stats().patchCalls, 0, label + ': no PATCH to incomplete issue')
    }
  } finally {
    fixture.cleanup()
  }
})

test('aggregate reuse requires complete current proof, ignores obsolete schemas and keeps unresolved tags blocking', async () => {
  const fixture = await createWatchHarness('dsh-watch-identity-')
  const { watch, workDir } = fixture
  try {
    const validEvidence = makeEvidence()
    const validChannels = makeChannels()
    const platform = (runner, extra = {}) => makePlatformRecord(runner, extra)
    const legacyPlatform = (runner) => platform(runner, { evidence: makeLegacyEvidence() })
    const sourceRecord = (overrides = {}) => makeSourceRecord(overrides)
    const issueWithBody = (body) => createFakeGitHub([makeIssue({ body })])
    const schema3Body = (sources) => schema3Marker(watch, sources)
    const selectWith = (gh) => fixture.selectTarget({ githubApi: gh.api })

    // Current complete proof is reused only when every platform carries exact evidence and channels.
    const currentSel = await selectWith(issueWithBody(schema3Body({ 'tag:0.1.0': sourceRecord() })))
    assert.equal(currentSel.selected, false, 'fully validated current source must not be rechecked')

    for (const schema of [undefined, 1, 2]) {
      const body = watchMarker(watch, { schema, version: '0.3.0-rc.3', sources: { 'tag:0.1.0': sourceRecord() } })
      assert.equal(watch.parseWatchIssueState(body), undefined)
      const selected = await selectWith(issueWithBody(body))
      assert.equal(selected.state.existingIssue, null)
    }

    const legacyAggregate = await selectWith(issueWithBody(schema3Body({
      'tag:0.1.0': sourceRecord({
        platforms: { 'ubuntu-26.04': legacyPlatform('ubuntu-26.04'), 'windows-2025': legacyPlatform('windows-2025') },
      }),
    })))
    assert.equal(legacyAggregate.selected, true, 'counts-only pass must be rechecked')
    assert.equal(legacyAggregate.state.mode, 'retry')
    assert.equal(Object.hasOwn(legacyAggregate.state, 'retest'), false)
    assert.equal(legacyAggregate.state.existingIssue.number, 1)
    assert.equal(Object.hasOwn(legacyAggregate.state, 'priorPlatforms'), false)

    // Preserve the legacy record, but never treat its title as a test result.
    const legacyTitleGh = createFakeGitHub([makeIssue({ title: 'DSH 0.3.0-rc.3 · 0.1.0', body: 'legacy body' })])
    const legacyTitleSel = await selectWith(legacyTitleGh)
    assert.equal(legacyTitleSel.selected, true)
    assert.equal(legacyTitleSel.state.existingIssue, null)
    for (const field of ['version', 'commit', 'source', 'runner', 'packageName', 'packageVersion', 'evidence']) {
      const partial = platform('ubuntu-26.04')
      delete partial[field]
      const retry = await selectWith(issueWithBody(schema3Body({ 'tag:0.1.0': sourceRecord({
        outcome: 'plugin_failed', passed: false, platforms: { 'ubuntu-26.04': partial },
      }) })))
      assert.equal(Object.hasOwn(retry.state, 'priorPlatforms'), false, `Do not reconstruct ${field} during compaction`)
    }

    const bothPlatforms = (overrideRunner, extra) => ({
      'ubuntu-26.04': overrideRunner === 'ubuntu-26.04' ? extra : platform('ubuntu-26.04'),
      'windows-2025': overrideRunner === 'windows-2025' ? extra : platform('windows-2025'),
    })
    const negativeCases = [
      ['contradictory source name', { source: 'main' }, 'new-source'],
      ['contradictory sourceKey', { sourceKey: 'tag:0.2.0' }, 'new-source'],
      ['contradictory package name', { packageName: 'other-pkg' }, 'new-source'],
      ['contradictory package version', { packageVersion: '0.2.0' }, 'new-source'],
      ['unverified pass with no platforms', { platforms: {} }, 'retry'],
      ['unverified pass with missing identity', {
        platforms: {
          'ubuntu-26.04': { commit: commitA, outcome: 'passed', passed: true, evidence: validEvidence, channels: validChannels },
          'windows-2025': platform('windows-2025'),
        },
      }, 'retry'],
      ['unverified pass with no evidence', {
        platforms: {
          'ubuntu-26.04': platform('ubuntu-26.04', { evidence: undefined }),
          'windows-2025': platform('windows-2025'),
        },
      }, 'retry'],
      ['unverified pass ignores retry cap', { attempts: 3, platforms: {} }, 'retry'],
      ['missing version on platform', { platforms: bothPlatforms('ubuntu-26.04', platform('ubuntu-26.04', { version: undefined })) }, 'retry'],
      ['missing runner on platform', { platforms: bothPlatforms('ubuntu-26.04', platform('ubuntu-26.04', { runner: undefined })) }, 'retry'],
      ['missing source on platform', { platforms: bothPlatforms('ubuntu-26.04', platform('ubuntu-26.04', { source: undefined })) }, 'retry'],
      ['missing published channel', {
        platforms: bothPlatforms('ubuntu-26.04', platform('ubuntu-26.04', { channels: { source: validChannels.source } })),
      }, 'retry'],
      ['missing digest', {
        platforms: bothPlatforms('ubuntu-26.04', platform('ubuntu-26.04', {
          channels: { ...validChannels, published: { ...validChannels.published, sha256: null } },
        })),
      }, 'retry'],
      ['externally expected digest mismatch', {
        platforms: bothPlatforms('ubuntu-26.04', platform('ubuntu-26.04', {
          channels: { ...validChannels, published: { ...validChannels.published, expectedSha256: '3'.repeat(64) } },
        })),
      }, 'retry'],
      ['published digest differs between runners', {
        platforms: {
          'ubuntu-26.04': platform('ubuntu-26.04'),
          'windows-2025': platform('windows-2025', {
            channels: { ...validChannels, published: { ...validChannels.published, sha256: '3'.repeat(64) } },
          }),
        },
      }, 'retry'],
      ['legacy counts-only evidence on one platform', {
        platforms: bothPlatforms('ubuntu-26.04', legacyPlatform('ubuntu-26.04')),
      }, 'retry'],
      ['missing expected check in saved evidence', {
        platforms: bothPlatforms('ubuntu-26.04', platform('ubuntu-26.04', {
          evidence: { ...validEvidence, groups: [{ ...validEvidence.groups[0], checks: [{ name: 'Other', status: 'passed' }] }] },
        })),
      }, 'retry'],
      ['duplicate check in saved evidence', {
        platforms: bothPlatforms('ubuntu-26.04', platform('ubuntu-26.04', {
          evidence: {
            ...validEvidence,
            checkCount: 2,
            passedCount: 2,
            groups: [{ ...validEvidence.groups[0], passed: 2, checks: [{ name: 'Native probe', status: 'passed' }, { name: 'Native probe', status: 'passed' }] }],
          },
        })),
      }, 'retry'],
      ['contradictory platform commit', { platforms: bothPlatforms('ubuntu-26.04', platform('ubuntu-26.04', { commit: commitB })) }, 'retry'],
      ['contradictory platform source channel commit', {
        platforms: bothPlatforms('ubuntu-26.04', platform('ubuntu-26.04', {
          channels: { ...validChannels, source: { ...validChannels.source, commit: commitB } },
        })),
      }, 'retry'],
      ['contradictory platform published package', {
        platforms: bothPlatforms('ubuntu-26.04', platform('ubuntu-26.04', {
          channels: { ...validChannels, published: { ...validChannels.published, packageName: 'other-pkg' } },
        })),
      }, 'retry'],
    ]
    for (const [label, overrides, expectedMode] of negativeCases) {
      const sel = await selectWith(issueWithBody(schema3Body({ 'tag:0.1.0': sourceRecord(overrides) })))
      assert.equal(sel.selected, true, label + ': must not suppress retry')
      assert.equal(sel.state.mode, expectedMode, label + ': unexpected mode')
      assert.equal(sel.state.attempt, 1, label + ': unverified/contradictory attempts must reset')
      assert.equal(Object.hasOwn(sel.state, 'retest'), false, label)
      assert.equal(Object.hasOwn(sel.state, 'priorPlatforms'), false, label)
    }

    // Latest tag stays unresolved unless its complete current proof validates.
    const historical = { 'tag:0.1.0': sourceRecord() }
    assert.equal(watch.hasUnresolvedLatestTag(historical, '0.3.0-rc.2'), true)
    historical['tag:0.1.0'].platforms['ubuntu-26.04'].groups = [{ title: 'Plugin behavior',
      checks: [{ name: 'Native probe', status: 'plugin_failed' }] }]
    const compacted = watch.parseWatchIssueState(watch.formatWatchIssueBody({
      state: { source: 'main', version: '0.3.0-rc.3', commit: commitB, packageName: 'dsh-sample', packageVersion: '0.1.0' },
      results: [], overallOutcome: 'not_run', overallPassed: false, priorSources: historical,
    }))
    assert.equal(watch.hasUnresolvedLatestTag(compacted.sources, '0.3.0-rc.3'), true)
    assert.equal(watch.hasUnresolvedLatestTag({ 'tag:0.1.0': sourceRecord() }, '0.3.0-rc.3'), false)
    for (const [label, record] of [
      ['legacy counts-only evidence', sourceRecord({
        platforms: { 'ubuntu-26.04': legacyPlatform('ubuntu-26.04'), 'windows-2025': legacyPlatform('windows-2025') },
      })],
      ['missing platforms', sourceRecord({ platforms: {} })],
      ['failed tag', sourceRecord({ passed: false, outcome: 'plugin_failed' })],
      ['main source', sourceRecord({ source: 'main' })],
      ['digest mismatch', sourceRecord({
        platforms: {
          'ubuntu-26.04': platform('ubuntu-26.04'),
          'windows-2025': platform('windows-2025', {
            channels: { ...validChannels, published: { ...validChannels.published, sha256: '3'.repeat(64) } },
          }),
        },
      })],
    ]) {
      assert.equal(watch.hasUnresolvedLatestTag({ 'tag:0.1.0': record }, '0.3.0-rc.3'), true, label + ': must stay unresolved')
    }
  } finally {
    fixture.cleanup()
  }
})

test('rejects contradictory channel identity and requires matching sha evidence before claiming published artifact and rebuilt source', async () => {
  const fixture = await createWatchHarness('dsh-watch-channel-evidence-')
  const { workDir } = fixture
  try {
    const baseState = makeState({
      source: '0.2.0',
      sourceKey: 'tag:0.2.0',
      packageVersion: '0.2.0',
    })
    const groups = makeGroups()
    const sha1 = digest('1')
    const sha2 = digest('2')
    const validPublished = (overrides = {}) => makePublished({ version: '0.2.0', requestedVersion: '0.2.0', sha256: sha1, ...overrides })
    const validSource = (overrides = {}) => makeSourceChannel({ sha256: sha2, ...overrides })
    const invalidCases = [
      ['published package name mismatch', { published: validPublished({ packageName: 'other-pkg' }), source: validSource() }],
      ['published version mismatch', { published: validPublished({ version: '0.3.0' }), source: validSource() }],
      ['published requested version mismatch', { published: validPublished({ requestedVersion: '0.3.0' }), source: validSource() }],
      ['published fallback on tag source', { published: validPublished({ version: '0.3.0', usedLatestFallback: true }), source: validSource() }],
      ['source commit mismatch', { published: validPublished(), source: validSource({ commit: commitB }) }],
      ['source package name mismatch', { published: validPublished(), source: validSource({ packageName: 'other-pkg' }) }],
      ['published missing digest', { published: validPublished({ sha256: undefined }), source: validSource() }],
      ['source missing digest', { published: validPublished(), source: validSource({ sha256: null }) }],
      ['published expected sha mismatch', { published: validPublished({ expectedSha256: digest('3') }), source: validSource() }],
    ]
    for (const [label, channels] of invalidCases) {
      const res = await fixture.runCheck({
        state: baseState,
        runner: ubuntuRunner,
        runCandidate: async () => ({ passed: true, channels, groups }),
      })
      assert.equal(res.passed, false, label)
      assert.equal(res.outcome, 'plugin_failed', label)
    }
    for (const [label, channels] of [
      ['tag missing published channel', { source: validSource() }],
      ['tag missing source channel', { published: validPublished() }],
    ]) {
      const res = await fixture.runCheck({
        state: baseState,
        runner: ubuntuRunner,
        runCandidate: async () => ({ passed: true, channels, groups }),
      })
      assert.equal(res.passed, false, label)
      assert.equal(res.outcome, 'not_run', label)
    }

    const runReconcile = async (state, channels, { expectPlatformPass = true } = {}) => {
      rmSync(join(workDir, 'results'), { recursive: true, force: true })
      const gh = createFakeGitHub()
      for (const runner of testRunners) {
        const res = await fixture.runCheck({
          state,
          runner,
          runCandidate: async () => ({
            passed: true,
            channels: typeof channels === 'function' ? channels(runner) : channels,
            groups,
          }),
        })
        if (expectPlatformPass) assert.equal(res.passed, true, 'positive channel fixture must pass for ' + runner)
        writeResultArtifact(workDir, runner, res)
      }
      const rec = await fixture.reconcile({ state, githubApi: gh.api })
      return { rec, gh }
    }

    const missingSha = await runReconcile(baseState, {
      published: { status: 'passed', passed: true, packageName: 'dsh-sample', version: '0.2.0', requestedVersion: '0.2.0', usedLatestFallback: false },
      source: { status: 'passed', passed: true, commit: commitA },
    }, { expectPlatformPass: false })
    assert.equal(missingSha.rec.overallPassed, false)
    assert.equal(missingSha.rec.overallOutcome, 'plugin_failed')
    assert.equal(missingSha.rec.shouldClose, false)
    assert.equal(missingSha.gh.issues[0].state, 'open')
    assert.equal(missingSha.gh.comments.some(c => /Closing record/.test(c.body)), false)

    const mainSourceOnly = await runReconcile({ ...baseState, source: 'main', sourceKey: 'main' }, {
      source: validSource(),
    })
    assert.equal(mainSourceOnly.rec.overallPassed, true)
    assert.equal(mainSourceOnly.rec.shouldClose, true)
    assert.match(mainSourceOnly.gh.comments[0].body, /^Closing record: all checks passed at /m)
    assert.doesNotMatch(mainSourceOnly.gh.comments[0].body, /original published artifact and rebuilt source/)

    const mainFallback = await runReconcile({ ...baseState, source: 'main', sourceKey: 'main' }, {
      published: validPublished({ version: '0.3.0', requestedVersion: '0.2.0', usedLatestFallback: true }),
      source: validSource(),
    }, { expectPlatformPass: false })
    assert.equal(mainFallback.rec.overallPassed, false)
    assert.equal(mainFallback.rec.shouldClose, false)
    assert.doesNotMatch(mainFallback.gh.comments[0].body, /Closing record/)

    const fullEvidence = await runReconcile(baseState, {
      published: validPublished(),
      source: validSource(),
    })
    assert.equal(fullEvidence.rec.overallPassed, true)
    assert.equal(fullEvidence.rec.shouldClose, true)
    assert.match(fullEvidence.gh.comments[0].body, /original published artifact and rebuilt source/)

    // Source rebuild digests are platform-specific, unlike the published artifact digest for one release tag.
    const platformSourceDigests = await runReconcile(baseState, (runner) => ({
      published: validPublished(),
      source: validSource({ sha256: runner === ubuntuRunner ? sha2 : digest('4') }),
    }))
    assert.equal(platformSourceDigests.rec.overallPassed, true)
    assert.equal(platformSourceDigests.rec.shouldClose, true)
    assert.match(platformSourceDigests.gh.comments[0].body, /original published artifact and rebuilt source/)

    // An externally expected published SHA matches case-insensitively when provided.
    const mixedCaseSha = ('abcdef'.repeat(10) + '1234')
    const expectedSha = await runReconcile(baseState, {
      published: validPublished({ sha256: mixedCaseSha.toLowerCase(), expectedSha256: mixedCaseSha.toUpperCase() }),
      source: validSource(),
    })
    assert.equal(expectedSha.rec.overallPassed, true)
    assert.equal(expectedSha.rec.shouldClose, true)

    for (const [label, identity] of [
      ['package name', { packageName: 'other-pkg' }],
      ['package version', { packageVersion: '0.9.0' }],
      ['missing package name', { packageName: undefined }],
      ['missing package version', { packageVersion: undefined }],
      ['missing version', { version: undefined }],
      ['missing runner', { runner: undefined }],
      ['missing source', { source: undefined }],
      ['missing commit', { commit: undefined }],
    ]) {
      rmSync(join(workDir, 'results'), { recursive: true, force: true })
      const gh = createFakeGitHub()
      for (const runner of testRunners) {
        writeResultArtifact(workDir, runner, makeArtifact(runner, {
          source: '0.2.0',
          packageVersion: '0.2.0',
          groups,
          ...identity,
        }))
      }
      const rec = await fixture.reconcile({ state: baseState, githubApi: gh.api })
      assert.equal(rec.overallPassed, false, label + ': mismatched artifact identity must not pass')
      assert.equal(rec.overallOutcome, 'not_run', label)
      assert.equal(rec.results.every(([, r]) => r === undefined), true, label)
    }
  } finally {
    fixture.cleanup()
  }
})

test('sanitizes secret leaks when checkCandidate throws and refuses to overwrite tampered existingIssue', async () => {
  const fixture = await createWatchHarness('dsh-watch-sanitize-')
  const { workDir } = fixture
  try {
    const state = makeState({
      existingIssue: { number: 1, state: 'open', url: 'https://example.invalid/issues/1' },
    })

    const res = await fixture.runCheck({
      state,
      env: { WATCH_TOKEN: 'super-secret-watch-token' },
      runner: ubuntuRunner,
      runCandidate: async () => {
        const err = new Error('fetch https://example.invalid/dl?token=abc123 failed with super-secret-watch-token')
        err.watchStatus = 'host_blocked'
        throw err
      },
    })
    assert.equal(res.passed, false)
    assert.equal(res.outcome, 'host_blocked')
    const detail = res.groups[0].checks[0].detail
    assert.doesNotMatch(detail, /super-secret-watch-token/)
    assert.doesNotMatch(detail, /abc123/)
    assert.match(detail, /<redacted>/)

    const gh = createFakeGitHub([makeIssue({ body: 'Converted to human issue', user: { login: 'human-reviewer' } })])
    writeResultArtifact(workDir, ubuntuRunner, res)

    const rec = await fixture.reconcile({
      state,
      githubApi: gh.api,
    })
    assert.equal(rec.issue.number, 2)
    assert.equal(gh.issues.length, 2)
    assert.equal(gh.issues[0].body, 'Converted to human issue')
    assert.equal(gh.issues[0].user.login, 'human-reviewer')
  } finally {
    fixture.cleanup()
  }
})
test('scheduled selection uses the highest release SemVer tag, ignores prefixed or non-release tags, and keeps main and tag identities separate', async () => {
  const fixture = await createWatchHarness('dsh-watch-sources-')
  const { workDir } = fixture
  const outputPath = join(workDir, 'github-output.txt')
  const summaryPath = join(workDir, 'summary.md')
  try {
    const manifestFor = (commit) => makeManifest({ version: commit === commitA ? '0.9.0' : '0.10.0' })
    writeFileSync(outputPath, '')
    const env = { GITHUB_OUTPUT: outputPath, GITHUB_STEP_SUMMARY: summaryPath }
    const githubApi = async (path) => {
      assert.equal(path, 'issues?state=all&labels=dsh-version-watch&per_page=100&page=1')
      return []
    }
    const refs = []
    const resolveCommit = async (ref) => {
      refs.push(ref)
      return ref === 'HEAD' ? commitA : commitB
    }
    const common = {
      githubApi,
      resolveCommit,
      readSourceManifest: async (commit) => manifestFor(commit),
    }
    const published = ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.10']
    const tagSelection = await fixture.selectTarget({
      ...common,
      env,
      listTags: async () => ['v9.9.9', '0.9.0', '0.10.0-rc.11', '0.10.0-rc.2', '0.10.0', 'release-0.11.0', '0.10.0+build.1'].join(String.fromCharCode(10)),
      listPublishedDsh: async () => published,
    })
    assert.equal(tagSelection.selected, true)
    assert.deepEqual(refs, ['refs/tags/0.10.0'])
    assert.equal(tagSelection.state.source, '0.10.0')
    assert.equal(tagSelection.state.sourceKey, 'tag:0.10.0')
    assert.equal(tagSelection.state.commit, commitB)
    assert.equal(tagSelection.state.packageName, 'dsh-sample')
    assert.equal(tagSelection.state.packageVersion, '0.10.0')
    assert.equal(tagSelection.state.baseline, '0.3.0-rc.1')
    assert.equal(tagSelection.state.range, '>=0.3.0-rc.1')
    assert.equal(tagSelection.state.version, '0.3.0-rc.2')
    assert.equal(tagSelection.state.mode, 'new')
    assert.equal(tagSelection.state.attempt, 1)
    assert.equal(Object.hasOwn(tagSelection.state, 'retest'), false)
    assert.equal(Object.hasOwn(tagSelection.state, 'priorPlatforms'), false)
    const outputText = readFileSync(outputPath, 'utf8')
    assert.ok(outputText.includes('version=0.3.0-rc.2'))
    assert.ok(outputText.includes('state=' + JSON.stringify(tagSelection.state)))
    assert.equal(readFileSync(join(workDir, 'state.json'), 'utf8').trim(), JSON.stringify(tagSelection.state))

    refs.length = 0
    writeFileSync(outputPath, '')
    await assert.rejects(fixture.selectTarget({
      ...common, env,
      listTags: async () => '0.11.0',
      listPublishedDsh: async () => published,
    }), /Tag 0\.11\.0 does not match package.json version 0\.10\.0/)
    refs.length = 0

    const prereleaseSelection = await fixture.selectTarget({
      ...common,
      env,
      listTags: async () => ['0.10.0-rc.10', '0.10.0-rc.2'].join(String.fromCharCode(10)),
      readSourceManifest: async commit => ({ ...manifestFor(commit), version: '0.10.0-rc.10' }),
      listPublishedDsh: async () => published,
    })
    assert.equal(prereleaseSelection.selected, true)
    assert.deepEqual(refs, ['refs/tags/0.10.0-rc.10'])
    assert.equal(prereleaseSelection.state.source, '0.10.0-rc.10')
    assert.equal(prereleaseSelection.state.sourceKey, 'tag:0.10.0-rc.10')

    const large = await fixture.selectTarget({
      ...common, env,
      listTags: async () => '0.10.0-rc.9007199254740992\n0.10.0-rc.9007199254740993',
      readSourceManifest: async commit => ({ ...manifestFor(commit), version: '0.10.0-rc.9007199254740993' }),
      listPublishedDsh: async () => ['0.3.0-rc.9007199254740993', '0.3.0-rc.9007199254740992'],
    })
    assert.equal(large.state.version, '0.3.0-rc.9007199254740992')
    assert.equal(large.state.source, '0.10.0-rc.9007199254740993')
    const privateWatch = await fixture.selectTarget({
      ...common, env: { ...env, WATCH_PRIVATE: 'true' },
      listTags: async () => { throw new Error('Private projects have no published release') },
      listPublishedDsh: async () => published,
    })
    assert.equal(privateWatch.state.source, 'main')
    assert.equal(privateWatch.state.version, '0.3.0-rc.2')

    refs.length = 0
    writeFileSync(outputPath, '')
    const ignoredSelection = await fixture.selectTarget({
      ...common,
      env,
      listTags: async () => ['v0.10.0', '0.10.0+build.1', '0.10.0-rc.01', 'release-0.11.0'].join(String.fromCharCode(10)),
      listPublishedDsh: async () => published,
    })
    assert.equal(ignoredSelection.selected, false)
    assert.equal(ignoredSelection.reason, 'No version tag; skipping the check.')
    assert.deepEqual(refs, [])
    assert.ok(readFileSync(outputPath, 'utf8').includes('version='))

    refs.length = 0
    writeFileSync(outputPath, '')
    let publishedCalls = 0
    const mainSelection = await fixture.selectTarget({
      ...common,
      env: { ...env, VERIFY_VERSION: '0.3.0-rc.3' },
      listTags: async () => {
        throw new Error('listTags must not be called for VERIFY_VERSION')
      },
      listPublishedDsh: async () => {
        publishedCalls++
        return published
      },
    })
    assert.equal(mainSelection.selected, true)
    assert.deepEqual(refs, ['HEAD'])
    assert.equal(publishedCalls, 0)
    assert.equal(mainSelection.state.source, 'main')
    assert.equal(mainSelection.state.sourceKey, 'main')
    assert.equal(mainSelection.state.commit, commitA)
    assert.equal(mainSelection.state.packageName, 'dsh-sample')
    assert.equal(mainSelection.state.packageVersion, '0.9.0')
    assert.equal(mainSelection.state.version, '0.3.0-rc.3')
    assert.equal(mainSelection.state.mode, 'new')
  } finally {
    fixture.cleanup()
  }
})

test('runWatchCheck dispatches the same project business checks with main or tag identity and only allows published fallback for main', async () => {
  const fixture = await createWatchHarness('dsh-watch-dispatch-')
  const { workDir } = fixture
  try {
    const summaryPath = join(workDir, 'summary.md')
    let mainResult
    const scenarios = [
      { name: 'main', state: makeMainState({ commit: commitA }), runner: ubuntuRunner },
      { name: 'tag', state: makeState({ commit: commitB }), runner: windowsRunner },
      { name: 'tag-not-inheriting-main', state: makeState({ commit: commitA }), runner: ubuntuRunner },
    ]
    for (const scenario of scenarios) {
      if (scenario.name === 'tag-not-inheriting-main') {
        scenario.state.priorPlatforms = { [ubuntuRunner]: mainResult }
      }
      const calls = []
      const result = await fixture.runCheck({
        state: scenario.state,
        env: { GITHUB_STEP_SUMMARY: summaryPath },
        runner: scenario.runner,
        getToolchain: async () => 'fixture-toolchain',
        runCandidate: async (args) => {
          calls.push(args)
          return {
            passed: true,
            channels: args.source === 'main'
              ? { source: makeSourceChannel({ commit: args.commit }) }
              : makeChannels({ packageName: args.packageName, packageVersion: args.packageVersion, commit: args.commit }),
            groups: makeGroups(args.version + '@' + args.commit.slice(0, 7)),
          }
        },
      })
      if (scenario.name === 'main') mainResult = result
      assert.equal(calls.length, 1)
      const args = calls[0]
      assert.equal(args.version, '0.3.0-rc.3')
      assert.equal(args.commit, scenario.state.commit)
      assert.equal(args.source, scenario.state.source)
      assert.equal(args.range, '>=0.3.0-rc.1')
      assert.equal(args.packageName, 'dsh-sample')
      assert.equal(args.packageVersion, '0.1.0')
      for (const key of ['allowPublishedFallback', 'retest', 'checkpointFile']) assert.ok(!Object.hasOwn(args, key))
      assert.ok(args.scratch.startsWith(join(workDir, 'check-')))
      assert.equal(result.passed, true)
      assert.equal(result.outcome, 'passed')
      assert.equal(result.resumed, undefined)
      assert.equal(result.source, scenario.state.source)
      assert.equal(result.commit, scenario.state.commit)
      assert.equal(result.packageName, 'dsh-sample')
      assert.equal(result.packageVersion, '0.1.0')
      assert.equal(result.runner, scenario.runner)
      assert.deepEqual(JSON.parse(readFileSync(join(workDir, 'result.json'), 'utf8')), result)
    }
  } finally {
    fixture.cleanup()
  }
})

test('fresh execution ignores stale checkpoints, removes scratch, and rejects resumed candidate results', async () => {
  const fixture = await createWatchHarness('dsh-watch-node-reuse-')
  const { workDir } = fixture
  try {
    const state = makeState()
    const channels = makeChannels()
    const groups = makeGroups()
    const staleCheckpoint = join(workDir, `checkpoint-${ubuntuRunner}.json`)
    writeFileSync(staleCheckpoint, JSON.stringify({ passed: true, outcome: 'passed', resumedFromCheckpoint: true }) + String.fromCharCode(10))
    let seenArgs
    const fresh = await fixture.runCheck({
      state,
      runner: ubuntuRunner,
      getToolchain: async () => 'fixture',
      runCandidate: async (args) => {
        seenArgs = args
        assert.ok(!Object.hasOwn(args, 'checkpointFile'))
        return { passed: true, outcome: 'passed', channels, groups }
      },
    })
    assert.equal(fresh.resumed, undefined)
    assert.equal(fresh.passed, true)
    assert.equal(fresh.outcome, 'passed')
    assert.equal(existsSync(seenArgs.scratch), false, 'scratch directory is removed after the run')

    for (const override of [{ resumedFromCheckpoint: true }, { resumed: true }, { resumed: true, resumedFromCheckpoint: true }]) {
      const resumed = await fixture.runCheck({
        state,
        runner: ubuntuRunner,
        getToolchain: async () => 'fixture',
        runCandidate: async () => ({ passed: true, outcome: 'passed', ...override, channels, groups }),
      })
      assert.equal(resumed.resumed, undefined, JSON.stringify(override))
      assert.equal(resumed.passed, false, JSON.stringify(override))
      assert.equal(resumed.outcome, 'plugin_failed', JSON.stringify(override))
      assert.equal(resumed.resumedFromCheckpoint, undefined, JSON.stringify(override))
    }
  } finally {
    fixture.cleanup()
  }
})

test('reconcile rejects resumed artifacts, requires both platform artifacts, and uses configured marker names', async () => {
  const fixture = await createWatchHarness('dsh-watch-resumed-artifact-')
  const { workDir } = fixture
  try {
    const watch = kitWatch.createWatch({
      markerName: 'sample-dsh-watch',
      baselinePackage: '@deepseek-ai/dsh',
      expectedGroups: { 'Plugin behavior': ['Native probe'] },
      checkCandidate: async () => { throw new Error('checkCandidate must not run during reconcile') },
    })
    const state = makeState()
    const channels = makeChannels()
    const groups = makeGroups()
    const run = (runner) => watch.runWatchCheck({
      state,
      env: {},
      workDir,
      runner,
      getToolchain: async () => 'fixture',
      runCandidate: async () => ({ passed: true, outcome: 'passed', channels, groups }),
    })
    const passedUbuntu = await run(ubuntuRunner)
    const passedWindows = await run(windowsRunner)
    const reconcile = (gh) => watch.reconcileWatchIssue({
      state,
      env: {},
      workDir,
      githubApi: gh.api,
    })

    // Missing one platform artifact must stay open and never use prior state.
    writeResultArtifact(workDir, ubuntuRunner, passedUbuntu)
    const missingGh = createFakeGitHub()
    const missing = await reconcile(missingGh)
    assert.equal(missing.results[0][1].passed, true)
    assert.equal(missing.results[1][1], undefined)
    assert.equal(missing.overallOutcome, 'not_run')
    assert.equal(missing.overallPassed, false)
    assert.equal(missing.shouldClose, false)
    assert.equal(missingGh.issues[0].state, 'open')
    const sampleBody = missingGh.issues[0].body
    assert.match(sampleBody, /<!-- sample-dsh-watch:/)
    assert.doesNotMatch(sampleBody, /<!-- dsh-version-watch:/)
    assert.equal(fixture.watch.parseWatchIssueState(sampleBody), undefined, 'default marker must not parse another project marker')
    assert.equal(watch.parseWatchIssueState(sampleBody).latestOutcome, 'not_run')

    for (const [label, override] of [
      ['resumed flag', { resumed: true }],
      ['resumedFromCheckpoint flag', { resumedFromCheckpoint: true }],
    ]) {
      rmSync(join(workDir, 'results'), { recursive: true, force: true, maxRetries: 3 })
      writeResultArtifact(workDir, ubuntuRunner, passedUbuntu)
      writeResultArtifact(workDir, windowsRunner, { ...passedWindows, ...override })
      const gh = createFakeGitHub()
      const rec = await reconcile(gh)
      const windows = rec.results[1][1]
      assert.equal(windows.outcome, 'plugin_failed', label)
      assert.equal(windows.passed, false, label)
      assert.match(windows.groups[0].checks[0].detail, /resumed work/, label)
      assert.equal(rec.overallOutcome, 'plugin_failed', label)
      assert.equal(rec.overallPassed, false, label)
      assert.equal(rec.shouldClose, false, label)
      assert.equal(gh.issues[0].state, 'open', label)
    }

    rmSync(join(workDir, 'results'), { recursive: true, force: true, maxRetries: 3 })
    writeResultArtifact(workDir, ubuntuRunner, passedUbuntu)
    writeResultArtifact(workDir, windowsRunner, passedWindows)
    const okGh = createFakeGitHub()
    const ok = await reconcile(okGh)
    assert.equal(ok.overallOutcome, 'passed')
    assert.equal(ok.shouldClose, true)
    assert.equal(okGh.issues[0].state, 'closed')
  } finally {
    fixture.cleanup()
  }
})

test('expectedGroups hooks are snapshotted independently per platform and hook failures fail closed', async () => {
  const fixture = await createWatchHarness('dsh-watch-expected-groups-')
  const { workDir } = fixture
  try {
    const state = makeMainState()
    const shared = { 'Plugin behavior': ['Native probe'] }
    let hookCalls = 0
    const watch = kitWatch.createWatch({
      markerName: 'sample-dsh-watch',
      baselinePackage: '@deepseek-ai/dsh',
      expectedGroups: () => { hookCalls++; return shared },
      checkCandidate: async () => ({ passed: true, channels: { source: makeSourceChannel() }, groups: makeGroups() }),
    })
    const first = watch.snapshotExpectedGroups()
    const second = watch.snapshotExpectedGroups()
    assert.notEqual(first, second)
    assert.deepEqual(first, { 'Plugin behavior': ['Native probe'] })
    first['Plugin behavior'].push('Extra')
    assert.deepEqual(second, { 'Plugin behavior': ['Native probe'] })
    assert.deepEqual(shared, { 'Plugin behavior': ['Native probe'] })
    const beforeRuns = hookCalls
    const ubuntu = await watch.runWatchCheck({ state, env: {}, workDir, runner: ubuntuRunner, getToolchain: async () => 'fixture' })
    assert.equal(ubuntu.passed, true)
    const windows = await watch.runWatchCheck({ state, env: {}, workDir, runner: windowsRunner, getToolchain: async () => 'fixture' })
    assert.equal(windows.passed, true)
    assert.equal(hookCalls, beforeRuns + 2, 'each platform snapshots expected groups independently')
    shared['Plugin behavior'].push('Extra')
    const changed = await watch.runWatchCheck({ state, env: {}, workDir, runner: ubuntuRunner, getToolchain: async () => 'fixture' })
    assert.equal(changed.passed, false)
    assert.equal(changed.outcome, 'not_run')
    assert.match(changed.groups[0].checks[0].detail, /ok/)
    assert.equal(hookCalls, beforeRuns + 3, 'each stage reads the hook again instead of caching a snapshot')

    const throwing = kitWatch.createWatch({
      markerName: 'sample-dsh-watch',
      baselinePackage: '@deepseek-ai/dsh',
      expectedGroups: () => { throw new Error('expectedGroups hook failed') },
      checkCandidate: async () => ({ passed: true, groups: [] }),
    })
    const failed = await throwing.runWatchCheck({ state, env: {}, workDir, runner: ubuntuRunner, getToolchain: async () => 'fixture' })
    assert.equal(failed.passed, false)
    assert.equal(failed.outcome, 'plugin_failed')
    assert.equal(failed.executionFailure, true)
    assert.match(failed.groups[0].checks[0].detail, /expectedGroups hook failed/)

    const explicitUndefined = fixture.watch.classifyCandidateResult(
      { passed: true, outcome: 'passed', groups: [{ title: 'Plugin behavior', checks: [{ name: 'Native probe', status: 'Passed' }] }] },
      { commit: commitA, packageName: 'dsh-sample', packageVersion: '0.1.0', source: 'main', expectedGroups: undefined },
    )
    assert.equal(explicitUndefined.passed, false)
    assert.equal(explicitUndefined.outcome, 'plugin_failed')
  } finally {
    fixture.cleanup()
  }
})

test('runtime environment injection stays per call, isolated between watchers, and strips WATCH_TOKEN from candidate environment', async () => {
  const fixture = await createWatchHarness('dsh-watch-env-isolation-')
  const { workDir } = fixture
  try {
    const state = makeMainState()
    const groups = makeGroups()
    const savedToken = process.env.WATCH_TOKEN
    process.env.WATCH_TOKEN = 'process-level-watch-token'
    try {
      const envA = { GITHUB_STEP_SUMMARY: join(workDir, 'summary-a.md'), WATCH_TOKEN: 'injected-token-a' }
      const envB = { GITHUB_STEP_SUMMARY: join(workDir, 'summary-b.md') }
      const ubuntu = await fixture.runCheck({ state, env: envA, runner: ubuntuRunner, runCandidate: async () => ({ passed: true, channels: { source: makeSourceChannel() }, groups }) })
      assert.equal(ubuntu.passed, true)
      assert.equal(envA.WATCH_TOKEN, 'injected-token-a', 'injected env must not be mutated')
      assert.equal(process.env.WATCH_TOKEN, 'process-level-watch-token', 'injected env must not affect process.env')
      const windows = await fixture.runCheck({ state, env: envB, runner: windowsRunner, runCandidate: async () => ({ passed: true, channels: { source: makeSourceChannel() }, groups }) })
      assert.equal(windows.passed, true)
      const summaryA = readFileSync(envA.GITHUB_STEP_SUMMARY, 'utf8')
      const summaryB = readFileSync(envB.GITHUB_STEP_SUMMARY, 'utf8')
      assert.match(summaryA, /ubuntu-26\.04/)
      assert.doesNotMatch(summaryA, /windows-2025/)
      assert.match(summaryB, /windows-2025/)
      assert.doesNotMatch(summaryB, /ubuntu-26\.04/)
      assert.equal(Object.hasOwn(envB, 'WATCH_TOKEN'), false)
    } finally {
      if (savedToken === undefined) delete process.env.WATCH_TOKEN
      else process.env.WATCH_TOKEN = savedToken
    }

    const watchWithMarker = (markerName) => kitWatch.createWatch({
      markerName,
      baselinePackage: '@deepseek-ai/dsh',
      expectedGroups: { 'Plugin behavior': ['Native probe'] },
      checkCandidate: fixture.watch.project.checkCandidate,
    })
    const sampleWatch = watchWithMarker('sample-dsh-watch')
    const otherWatch = watchWithMarker('other-watch')
    const issueArgs = { state, results: [], overallOutcome: 'not_run', overallPassed: false, priorSources: {} }
    const sampleBody = sampleWatch.formatWatchIssueBody(issueArgs)
    const otherBody = otherWatch.formatWatchIssueBody(issueArgs)
    assert.match(sampleBody, /<!-- sample-dsh-watch:/)
    assert.doesNotMatch(sampleBody, /<!-- other-watch:/)
    assert.match(otherBody, /<!-- other-watch:/)
    assert.equal(fixture.watch.parseWatchIssueState(sampleBody), undefined)
    assert.equal(otherWatch.parseWatchIssueState(sampleBody), undefined)
    assert.equal(sampleWatch.parseWatchIssueState(sampleBody).version, '0.3.0-rc.3')

    const tokenStub = [
      "export const baselinePackage = '@deepseek-ai/dsh'",
      "export const expectedGroups = { 'Plugin behavior': ['Native probe'] }",
      'export async function checkCandidate() {',
      "  if (process.env.WATCH_TOKEN !== undefined) throw new Error('WATCH_TOKEN leaked into candidate: ' + process.env.WATCH_TOKEN)",
      "  return { passed: true, channels: { source: { status: 'passed', passed: true, commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', sha256: '2'.repeat(64) } }, groups: [{ title: 'Plugin behavior', checks: [{ name: 'Native probe', status: 'Passed', detail: 'token-absent' }] }] }",
      '}',
    ].join(String.fromCharCode(10))
    const tokenFixture = await createPluginFixture(tokenStub)
    try {
      const cliWorkDir = join(workDir, 'cli-runner')
      const binDir = join(workDir, 'bin')
      mkdirSync(cliWorkDir, { recursive: true })
      writeMockPnpm(binDir, `process.stdout.write('10.0.0\\n')\n`)
      const cliToken = 'watch-test-only-value'
      const cliResult = await execFileAsync(process.execPath, ['cli.mjs', 'check'], {
        cwd: tokenFixture.dir,
        env: {
          ...process.env,
          ...pathEnv(binDir),
          RUNNER_TEMP: cliWorkDir,
          WATCH_TOKEN: cliToken,
          WATCH_STATE: JSON.stringify(state),
          WATCH_RUNNER: ubuntuRunner,
          WATCH_OFFLINE_SEMVER: '1',
        },
      })
      const artifact = JSON.parse(readFileSync(join(cliWorkDir, 'dsh-watch', 'result.json'), 'utf8'))
      assert.equal(artifact.passed, true)
      assert.equal(artifact.groups[0].checks[0].detail, 'token-absent')
      assert.equal(cliResult.stdout.includes(cliToken), false)
      assert.equal(cliResult.stderr.includes(cliToken), false)
    } finally {
      tokenFixture.cleanup()
    }
  } finally {
    fixture.cleanup()
  }
})
