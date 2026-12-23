import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import {
  assertCandidateRun,
  assertManifestsMatch,
  assertNativeConfigExport,
  assertProbeEvidence,
  assertNativeProbeEvidence,
  cacheBustedUrl,
  expectedCiJobs,
  fetchAllRunJobs,
  hostedPlatforms,
  planDshMatrix,
  planForEvent,
  reportRunChecks,
  verifyCandidateInventory,
} from '../src/checks.mjs'
import { dispatchRelease, downloadNpmVersion, releaseCheck } from '../src/release.mjs'
import { assertWebProbeEvidence, formatWebConsumeSummary } from '../src/web.mjs'
import {
  assetsDir,
  buildExpectedJobsPayload,
  createGithubApiFixture,
  createTempWorkspace,
  defaultCommit,
  writeCandidateFixture,
} from './helpers.mjs'

test('planDshMatrix uses 6 platforms at endpoints, 2 intermediate platforms, and optional Linux Web per version', () => {
  const planFor = (options = {}) => planDshMatrix({
    min: '0.2.3',
    target: '0.2.3',
    versions: ['0.2.3'],
    dshRange: false,
    web: false,
    ...options,
  })
  const single = planFor()
  assert.equal(single.native.length, 6)
  assert.deepEqual(single.native.map((entry) => entry.runner), hostedPlatforms.map((entry) => entry.runner))
  assert.deepEqual(single.web, [])

  const multi = planFor({
    min: '0.2.2-rc.1',
    target: '0.2.3',
    versions: ['0.2.2-rc.1', '0.2.2', '0.2.3'],
    dshRange: true,
    web: true,
  })
  assert.equal(multi.native.length, 14)
  assert.equal(multi.web.length, 3)
  assert.deepEqual(multi.web.map((entry) => entry.runner), ['ubuntu-26.04', 'ubuntu-26.04', 'ubuntu-26.04'])
  assert.equal(multi.dshRange, true)
  assert.equal(multi.webEnabled, true)

  const two = planFor({
    min: '0.2.2-rc.1',
    target: '0.2.3',
    versions: ['0.2.2-rc.1', '0.2.3'],
    dshRange: true,
  })
  assert.equal(two.native.length, 12)
  assert.deepEqual(two.web, [])

  const singleWeb = planFor({ web: true })
  assert.equal(singleWeb.native.length, 6)
  assert.deepEqual(singleWeb.web, [{ version: '0.2.3', runner: 'ubuntu-26.04', platform: 'linux', arch: 'x64' }])
  assert.deepEqual(
    expectedCiJobs(singleWeb).filter((job) => job.taskType === 'web').map((job) => [job.name, job.required]),
    [['Web E2E (ubuntu-26.04, DSH 0.2.3)', true]],
  )

  for (const version of ['0.2.2-rc.1', '0.2.3']) {
    const runners = multi.native.filter((item) => item.version === version).map((item) => item.runner)
    assert.deepEqual(runners, hostedPlatforms.map((entry) => entry.runner))
  }
  assert.deepEqual(
    multi.native.filter((item) => item.version === '0.2.2').map((item) => item.runner),
    ['ubuntu-26.04', 'windows-2025'],
  )

  assert.throws(() => planFor({
    min: '0.2.2',
    target: '0.2.3',
    versions: ['0.2.2', '0.2.3'],
  }), /Single-version CI mode requires/)

  assert.throws(() => planFor({
    min: '0.2.2',
    target: '0.2.3',
    versions: ['0.2.2', '0.2.3'],
    dshRange: true,
    maxMatrixJobs: 10,
  }), /refusing to silently truncate/)
})

test('fetchAllRunJobs paginates >100 jobs, deduplicates IDs, and detects truncated total_count', async () => {
  const pages = {
    1: { total_count: 103, jobs: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `job-${i + 1}` })) },
    2: { total_count: 103, jobs: [{ id: 100, name: 'job-100' }, { id: 101, name: 'job-101' }, { id: 102, name: 'job-102' }, { id: 103, name: 'job-103' }] },
  }
  const all = await fetchAllRunJobs(async (page) => pages[page])
  assert.equal(all.length, 103)
  assert.equal(all[0].id, 1)
  assert.equal(all.at(-1).id, 103)

  await assert.rejects(() => fetchAllRunJobs(async (page) => (
    page === 1
      ? { total_count: 105, jobs: Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })) }
      : { total_count: 105, jobs: [] }
  )), /Expected 105 GitHub Actions jobs across pages, collected 100/)
})

test('assertCandidateRun verifies full matrix and rejects missing, skipped, duplicated, wrong-runner, and extra jobs', () => {
  const repo = 'example-org/example-plugin'
  const plan = planDshMatrix({
    min: '0.2.2-rc.1',
    target: '0.2.3',
    versions: ['0.2.2-rc.1', '0.2.3'],
    dshRange: true,
    web: true,
  })
  const runInfo = {
    id: 42,
    path: '.github/workflows/ci.yml',
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    head_sha: defaultCommit,
    head_branch: '0.1.0',
    head_repository: { full_name: repo },
    repository: { full_name: repo },
  }
  const jobs = buildExpectedJobsPayload(plan, { baseline: true })
  const candidate = {
    repository: repo,
    commit: defaultCommit,
    tag: '0.1.0',
    plan,
    baseline: true,
  }
  const changeJob = (name, changes) => jobs.map((job) => job.name === name ? { ...job, ...changes } : job)
  const checked = assertCandidateRun(runInfo, jobs, candidate)
  assert.equal(checked.observations.length, expectedCiJobs(plan, { baseline: true }).length)

  // PR run from a fork repo whose repository.full_name matches base repo passes with head_repository pointing to fork.
  const singlePlan = planDshMatrix({ min: '0.2.3', target: '0.2.3', versions: ['0.2.3'], dshRange: false, web: false })
  const prRun = {
    path: '.github/workflows/ci.yml',
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
    head_sha: defaultCommit,
    head_repository: { full_name: 'fork-user/example-plugin' },
    repository: { full_name: repo },
  }
  const prChecked = assertCandidateRun(prRun, buildExpectedJobsPayload(singlePlan, { includeDisabledWebPlaceholder: true }), {
    repository: repo,
    commit: defaultCommit,
    plan: singlePlan,
  })
  assert.equal(prChecked.plan.webEnabled, false)

  // Missing one of the 6 native platforms for an intermediate version
  assert.throws(() => assertCandidateRun(
    runInfo,
    jobs.filter((job) => job.name !== 'Archive probe (macos-26, DSH 0.2.2-rc.1)'),
    candidate,
  ), /Missing required CI job Archive probe \(macos-26, DSH 0\.2\.2-rc\.1\)/)

  // Skipped required Web job
  assert.throws(() => assertCandidateRun(
    runInfo,
    changeJob('Web E2E (ubuntu-26.04, DSH 0.2.3)', { conclusion: 'skipped' }),
    candidate,
  ), /did not succeed/)

  // Incomplete / in_progress non-summary job
  assert.throws(() => assertCandidateRun(
    runInfo,
    changeJob('Full tests (ubuntu-26.04)', { status: 'in_progress', conclusion: null }),
    candidate,
  ), /did not succeed/)

  // Duplicated job
  assert.throws(() => assertCandidateRun(
    runInfo,
    [...jobs, { ...jobs[0], id: 9001 }],
    candidate,
  ), /Duplicate CI job Candidate archive/)

  // Wrong runner label
  assert.throws(() => assertCandidateRun(
    runInfo,
    changeJob('Archive probe (windows-11-arm, DSH 0.2.3)', { labels: ['ubuntu-26.04'] }),
    candidate,
  ), /ran on wrong runner/)

  // Extra unexpected job
  assert.throws(() => assertCandidateRun(
    runInfo,
    [...jobs, { id: 9002, name: 'Shadow job', status: 'completed', conclusion: 'success', labels: ['ubuntu-26.04'] }],
    candidate,
  ), /Unexpected or mismatched CI job/)

  // Skipped baseline rejected when baseline=true
  assert.throws(() => assertCandidateRun(
    runInfo,
    changeJob('Minimum DSH archive probe (ubuntu-26.04)', { conclusion: 'skipped', labels: [] }),
    candidate,
  ), /did not succeed/)

  // Wrong workflow path / commit / origin
  assert.throws(() => assertCandidateRun(
    { ...runInfo, path: '.github/workflows/other.yml' },
    jobs,
    candidate,
  ), /Expected a valid CI run/)
})

test('verifyCandidateInventory, reportRunChecks, dispatchRelease, and releaseCheck enforce consistency and recovery', async (t) => {
  const dir = createTempWorkspace(t)
  const repo = 'example-org/range-web-plugin'
  const manifest = {
    name: '@example-org/range-web-plugin',
    version: '0.3.0',
    repository: { type: 'git', url: `git+https://github.com/${repo}.git` },
    dsh: { ci: { dshRange: true, web: true } },
    engines: { dsh: '>=0.2.2-rc.1' },
    devDependencies: { '@deepseek-ai/dsh': '0.2.3' },
  }
  const published = ['0.2.1', '0.2.2-rc.1', '0.2.2', '0.2.3-rc.1', '0.2.3', '0.2.4']
  const versions = ['0.2.2-rc.1', '0.2.2', '0.2.3-rc.1', '0.2.3']
  const fixture = writeCandidateFixture(dir, {
    manifest,
    versions,
    dshRange: true,
    web: true,
    min: '0.2.2-rc.1',
    target: '0.2.3',
    tag: '0.3.0',
  })

  // Tampered manifest mismatch
  assert.throws(() => assertManifestsMatch(
    manifest,
    { ...manifest, dsh: { ci: { dshRange: false, web: true } } },
  ), /Packed CI options/)

  // Tampered candidate inventory
  const rejectInventory = (identity, pattern) => assert.rejects(() => verifyCandidateInventory({
    identity,
    packed: manifest,
    expectedManifest: manifest,
    published,
  }), pattern)
  await rejectInventory(
    { ...fixture.identity, matrix: { nativeCount: 6, webCount: 1 } },
    /Candidate matrix counts/,
  )
  await rejectInventory(
    { ...fixture.identity, dsh: { ...fixture.identity.dsh, versions: ['0.2.2-rc.1', '0.2.3'] } },
    /Missing intermediate versions/,
  )
  for (const dsh of [{ dshRange: 'true' }, { mode: 'single' }]) {
    await rejectInventory(
      { ...fixture.identity, dsh: { ...fixture.identity.dsh, ...dsh } },
      /Candidate metadata is missing valid DSH endpoints or version inventory/,
    )
  }

  const completedJobs = buildExpectedJobsPayload(fixture.plan, { baseline: false })
  const pendingSummaryJobs = buildExpectedJobsPayload(fixture.plan, {
    baseline: false,
    summaryStatus: 'in_progress',
  })
  const dispatches = []
  const githubApiFor = (jobs, run = {}) => createGithubApiFixture({
    repo,
    runId: 777,
    jobs,
    run,
    manifest,
    tag: '0.3.0',
    dispatches,
  })
  const artifacts = {
    cwd: dir,
    archivePath: fixture.archivePath,
    digestPath: fixture.digestPath,
    identityPath: fixture.identityPath,
    fetchPublished: async () => published,
  }
  const summaryEnv = {
    GITHUB_REPOSITORY: repo,
    GITHUB_SHA: defaultCommit,
    GITHUB_RUN_ID: '777',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF_TYPE: 'tag',
    GITHUB_REF_NAME: '0.3.0',
    CANDIDATE: 'success',
    TESTS: 'success',
    SOURCE: 'success',
    CONSUMPTION: 'success',
    WEB: 'success',
    BASELINE: 'skipped',
    BASELINE_REQUIRED: 'false',
  }
  const reportWith = (env, writeSummary = () => {}) => reportRunChecks({
    ...artifacts,
    manifestFile: manifest,
    githubApi: githubApiFor(pendingSummaryJobs, { status: 'in_progress', conclusion: null }),
    writeSummary,
    env,
  })

  // reportRunChecks passes while summary job itself is in_progress
  const summaries = []
  const reported = await reportWith(summaryEnv, (text) => summaries.push(text))
  assert.equal(reported.inventory.versions.length, 4)
  assert.match(summaries[0], /Web E2E \(ubuntu-26\.04, DSH 0\.2\.3-rc\.1\)/)

  // reportRunChecks blocks when WEB was skipped despite web: true
  await assert.rejects(() => reportWith({ ...summaryEnv, WEB: 'skipped' }), /A required upstream job result did not succeed/)

  // dispatchRelease verifies completed CI run and dispatches with candidate_run
  const eventPath = join(dir, 'event.json')
  writeFileSync(eventPath, JSON.stringify({ workflow_run: { id: 777, head_sha: defaultCommit } }))
  const dispatchEnv = {
    GITHUB_REPOSITORY: repo,
    GITHUB_EVENT_PATH: eventPath,
    BASELINE_REQUIRED: 'false',
  }
  const dispatchWith = (githubApi) => dispatchRelease({
    ...artifacts,
    repoManifestName: manifest.name,
    githubApi,
    env: dispatchEnv,
  })
  await dispatchWith(githubApiFor(completedJobs))
  assert.deepEqual(dispatches, [{ ref: '0.3.0', inputs: { candidate_run: '777' } }])

  // dispatchRelease re-verifies the CI run's job matrix and full commit identity
  await assert.rejects(() => dispatchWith(githubApiFor(
    completedJobs.filter((job) => job.name !== 'Web E2E (ubuntu-26.04, DSH 0.2.2-rc.1)'),
  )), /Missing required CI job Web E2E \(ubuntu-26\.04, DSH 0\.2\.2-rc\.1\)/)

  await assert.rejects(() => dispatchWith(githubApiFor(completedJobs, { head_sha: 'ffffffffffffffffffffffffffffffffffffffff' })),
    /Expected a valid CI run from this repository and commit/)

  // releaseCheck passes on recovery dispatch (candidate_run) and rejects wrong tag commit
  const releaseWith = (env) => releaseCheck('777', {
    ...artifacts,
    manifestFile: manifest,
    githubApi: githubApiFor(completedJobs),
    headCommit: defaultCommit,
    env,
  })
  const checkedRelease = await releaseWith({
    GITHUB_REPOSITORY: repo,
    GITHUB_SHA: defaultCommit,
    GITHUB_REF_TYPE: 'tag',
    GITHUB_REF_NAME: '0.3.0',
    BASELINE_REQUIRED: 'false',
  })
  assert.equal(checkedRelease.inventory.plan.native.length, 16)
  assert.equal(checkedRelease.inventory.plan.web.length, 4)

  await assert.rejects(() => releaseWith({
    GITHUB_REPOSITORY: repo,
    GITHUB_SHA: 'ffffffffffffffffffffffffffffffffffffffff',
    GITHUB_REF_TYPE: 'tag',
    GITHUB_REF_NAME: '0.3.0',
  }), /does not identify the expected package and source commit/)
})

test('reportRunChecks gate requires skipped Web when disabled and rejects conflicting Web job results', async (t) => {
  const dir = createTempWorkspace(t)
  const repo = 'example-org/single-plugin'
  const manifest = {
    name: '@example-org/single-plugin',
    version: '0.4.0',
    repository: { type: 'git', url: `git+https://github.com/${repo}.git` },
    engines: { dsh: '>=0.2.2-rc.1' },
    devDependencies: { '@deepseek-ai/dsh': '0.2.3' },
  }
  const fixture = writeCandidateFixture(dir, {
    manifest,
    versions: ['0.2.3'],
    dshRange: false,
    web: false,
    tag: '0.4.0',
  })
  const githubApiWith = (jobs) => createGithubApiFixture({
    repo,
    runId: 778,
    jobs,
    run: { status: 'in_progress', conclusion: null, head_branch: '0.4.0' },
  })
  const baseEnv = {
    GITHUB_REPOSITORY: repo,
    GITHUB_SHA: defaultCommit,
    GITHUB_RUN_ID: '778',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF_TYPE: 'tag',
    GITHUB_REF_NAME: '0.4.0',
    CANDIDATE: 'success',
    TESTS: 'success',
    SOURCE: 'success',
    CONSUMPTION: 'success',
    WEB: 'skipped',
    BASELINE: 'skipped',
    BASELINE_REQUIRED: 'false',
  }
  const jobs = buildExpectedJobsPayload(fixture.plan, { includeDisabledWebPlaceholder: true })
  const input = {
    cwd: dir,
    manifestFile: manifest,
    archivePath: fixture.archivePath,
    digestPath: fixture.digestPath,
    identityPath: fixture.identityPath,
    writeSummary: () => {},
  }

  await reportRunChecks({ ...input, githubApi: githubApiWith(jobs), env: baseEnv })

  await assert.rejects(() => reportRunChecks({
    ...input,
    githubApi: githubApiWith(jobs),
    env: { ...baseEnv, WEB: 'success' },
  }), /A required upstream job result did not succeed/)

  const conflictingWebJobs = jobs.map((job) => job.name === 'Web E2E (, DSH )' ? { ...job, conclusion: 'success' } : job)
  await assert.rejects(() => reportRunChecks({
    ...input,
    githubApi: githubApiWith(conflictingWebJobs),
    env: baseEnv,
  }), /Unexpected or mismatched CI job/)
})

test('downloadNpmVersion refuses metadata with a 404 archive before upload and tolerates it only after upload', async (t) => {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  const tarball = Buffer.from('published-bytes')
  const metadata = JSON.stringify({
    name: '@scope/demo',
    version: '1.2.3',
    dist: { tarball: 'https://registry.npmjs.org/@scope/demo/-/demo-1.2.3.tgz' },
  })
  let mode = 'archive-404'
  const calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    if (String(url).includes('/-/demo-1.2.3.tgz')) {
      if (mode === 'ok') return new Response(tarball, { status: 200 })
      return new Response('missing', { status: 404 })
    }
    if (String(url).includes('/1.2.3')) {
      if (mode === 'metadata-404') return new Response('missing', { status: 404 })
      return new Response(metadata, { status: 200 })
    }
    throw new Error(`Unexpected fetch ${url}`)
  }

  await assert.rejects(() => downloadNpmVersion('@scope/demo', '1.2.3'), /HTTP 404/)
  assert.equal(calls.length, 2)
  assert.equal(await downloadNpmVersion('@scope/demo', '1.2.3', true), undefined)

  mode = 'metadata-404'
  calls.length = 0
  assert.equal(await downloadNpmVersion('@scope/demo', '1.2.3'), undefined)
  assert.equal(calls.length, 1)

  mode = 'ok'
  assert.deepEqual(await downloadNpmVersion('@scope/demo', '1.2.3'), tarball)
})

test('Project expectations distinguish targeted evidence from a complete, accurate report', () => {
  const report = {
    ok: true, actualCliVersion: '0.2.3', configurationExport: { enabled: true, entryCount: 1, entryName: 'demo-web', profile: 'web' },
    runtimeLoad: { ok: true }, cases: { count: { input: 'A💡', expected: 2, actual: 2, ok: true } },
  }
  for (const validate of [assertNativeProbeEvidence, assertWebProbeEvidence]) {
    const focused = { expectedCases: { count: 2 } }
    assert.throws(() => validate(report), /non-empty expectedCases/)
    validate(report, focused)
    assert.throws(() => validate(report, { expectedCases: { count: 2, empty: 0 } }), /missing required case: empty/)
    for (const expectedCases of [undefined, {}, [], { count: undefined }]) {
      assert.throws(() => validate(report, { expectedCases }), /non-empty expectedCases/)
    }
    const wrong = structuredClone(report)
    wrong.cases.count.actual = 3
    assert.throws(() => validate(wrong, focused), /case count/)
    wrong.cases.count.expected = 3
    assert.throws(() => validate(wrong, focused), /project expectation/)
  }
  const flagOnly = { ...report, cases: { count: { ok: true } } }
  assert.throws(() => assertWebProbeEvidence(flagOnly, { expectedCases: { count: 2 } }), /project expectation/)
})

test('Web evidence validator rejects missing configuration, runtime load, or functional case failures', () => {
  const valid = {
    ok: true,
    actualCliVersion: '0.2.3',
    configurationExport: { enabled: true, entryCount: 1, entryName: 'demo-web', profile: 'web' },
    runtimeLoad: { ok: true },
    cases: { 'panel-renders': { ok: true, actual: 'Settings' } },
  }
  const expectedCases = { 'panel-renders': 'Settings' }
  assertWebProbeEvidence(valid, { expectedVersion: '0.2.3', expectedCases })
  assert.throws(() => assertWebProbeEvidence({ ...valid, version: '0.2.4' }, { expectedVersion: '0.2.3', expectedCases }), /contradictory version/)
  assertWebProbeEvidence(valid, { expectedVersion: '0.2.3', expectedCases, packageName: 'demo-web' })
  assert.throws(() => assertProbeEvidence({ ...valid, version: '0.2.4' }, { expectedVersion: '0.2.3', profile: 'web', packageName: 'demo-web' }), /Expected passing web probe evidence/)
  assert.throws(() => assertProbeEvidence({ ...valid, configurationExport: { ...valid.configurationExport, profile: 'headless' } }, { expectedVersion: '0.2.3', profile: 'web', packageName: 'demo-web' }), /does not match/)
  for (const entryName of ['demo-web-extra', undefined]) {
    const invalid = { ...valid, configurationExport: { ...valid.configurationExport, entryName } }
    assert.throws(() => assertWebProbeEvidence(invalid, { expectedCases, packageName: 'demo-web' }), /does not match/)
  }
  assertWebProbeEvidence({ ...valid, configurationExport: { ...valid.configurationExport, entryName: 'demo-web/subpath' } }, { expectedCases, packageName: 'demo-web' })
  assert.throws(() => assertWebProbeEvidence({ ...valid, configurationExport: { ...valid.configurationExport, entryName: 'demo-web/' } }, { expectedCases, packageName: 'demo-web' }), /does not match/)
  const summary = formatWebConsumeSummary({ name: '@ex/web', version: '1.0.0', sha256: 'DEADBEEF' }, valid)
  assert.match(summary, /entries=1/)
  assert.match(summary, /cases=panel-renders/)

  assert.throws(() => assertWebProbeEvidence({ ...valid, ok: false }), /ok !== true/)
  assert.throws(() => assertWebProbeEvidence(valid, { expectedVersion: '0.2.4' }), /expected 0\.2\.4/)
  const cfg = valid.configurationExport
  assert.throws(() => assertWebProbeEvidence({ ...valid, configurationExport: { ...cfg, enabled: false } }), /enabled plugin configuration/)
  assert.throws(() => assertWebProbeEvidence({ ...valid, configurationExport: { ...cfg, enabled: true, disabled: true } }), /contradictory flags/)
  assert.throws(() => assertWebProbeEvidence({ ...valid, configurationExport: { ...cfg, enabled: false, disabled: false } }), /contradictory flags/)
  assert.throws(() => assertWebProbeEvidence({ ...valid, configurationExport: { ...cfg, enabled: undefined, disabled: false } }, { expectedCases }), /enabled/)
  assert.throws(() => assertWebProbeEvidence({ ...valid, configurationExport: { ...cfg, entryCount: 0 } }), /entryCount >= 1/)
  assert.throws(() => assertWebProbeEvidence({ ...valid, runtimeLoad: { ok: false } }), /runtimeLoad/)
  assert.throws(() => assertWebProbeEvidence({ ...valid, cases: {} }), /non-empty functional cases/)
  assert.throws(() => assertWebProbeEvidence({ ...valid, cases: { a: { ok: false } } }), /did not report ok: true/)
})

test('assertNativeConfigExport requires layer attribution and an enabled row parsed from dump output', () => {
  const text = [
    '# == @deepseek-ai/dsh-base',
    '# == @example-org/demo',
    '- id: demo',
    "  name: '@example-org/demo'",
  ].join('\n') + '\n'
  const parseEntries = () => [
    { id: 'base', name: '@deepseek-ai/dsh-base' },
    { id: 'demo', name: '@example-org/demo' },
  ]
  const options = { packageName: '@example-org/demo', parseEntries }

  assert.deepEqual(assertNativeConfigExport(text, options), {
    profile: 'headless',
    enabled: true,
    entryCount: 1,
    entryId: 'demo',
    entryName: '@example-org/demo',
    entries: [{ id: 'demo', name: '@example-org/demo' }],
  })
  assert.equal(assertNativeConfigExport(text, { ...options, profile: 'dev' }).profile, 'dev')

  const grouped = () => [{
    id: 'group',
    name: '@deepseek-ai/cordis-plugin-group',
    config: [{ id: 'child', name: '@example-org/demo/startup' }],
  }]
  assert.deepEqual(assertNativeConfigExport(text, { ...options, parseEntries: grouped }), {
    profile: 'headless',
    enabled: true,
    entryCount: 1,
    entryId: 'child',
    entryName: '@example-org/demo/startup',
    entries: [{ id: 'child', name: '@example-org/demo/startup' }],
  })

  assert.throws(() => assertNativeConfigExport('', options), /returned empty output/)
  assert.throws(() => assertNativeConfigExport('- id: demo\n', options), /no "# == " layer headers/)
  assert.throws(() => assertNativeConfigExport(text, { packageName: '@example-org/demo' }), /requires a YAML entry parser/)
  assert.throws(() => assertNativeConfigExport(text, { parseEntries }), /requires the installed package name/)
  assert.throws(() => assertNativeConfigExport(text, { ...options, parseEntries: () => { throw new Error('boom') } }), /Could not parse DSH --dump-config YAML: boom/)
  assert.throws(() => assertNativeConfigExport(text, { ...options, parseEntries: () => ({}) }), /non-empty YAML entry list/)
  assert.throws(() => assertNativeConfigExport(text, { ...options, parseEntries: () => [] }), /non-empty YAML entry list/)
  assert.throws(() => assertNativeConfigExport(text, { ...options, parseEntries: () => ['bad'] }), /non-object configuration entry/)

  const disabled = () => [{ id: 'demo', name: '@example-org/demo', disabled: true }]
  assert.throws(() => assertNativeConfigExport(text, { ...options, parseEntries: disabled }), /configuration disabled/)
  const disabledGroup = () => [{
    id: 'group',
    name: 'cordis:group',
    disabled: true,
    config: [{ id: 'demo', name: '@example-org/demo' }],
  }]
  assert.throws(() => assertNativeConfigExport(text, { ...options, parseEntries: disabledGroup }), /configuration disabled/)

  const baseOnly = () => [{ id: 'base', name: '@deepseek-ai/dsh-base' }]
  assert.throws(() => assertNativeConfigExport(text, { ...options, parseEntries: baseOnly }), /does not contain an active entry for installed package @example-org\/demo/)

  // An overlay patch row for the package cannot replace the installed bundle layer.
  const overlayOnly = [
    '# == @deepseek-ai/dsh-base',
    '# == ./tests/native/probe.patch.yml',
    '- id: injected',
    "  name: '@example-org/demo'",
  ].join('\n') + '\n'
  assert.throws(() => assertNativeConfigExport(overlayOnly, options), /does not show the installed package @example-org\/demo as a contributing configuration layer/)

  // Exact package-name layer matching rejects lookalike prefixes and accepts patched-by attribution.
  const lookalike = '# == @example-org/demo-extra\n'
  assert.throws(
    () => assertNativeConfigExport(lookalike, { ...options, parseEntries: () => [{ name: '@example-org/demo-extra' }] }),
    /does not show the installed package @example-org\/demo as a contributing configuration layer/,
  )
  const patched = '# == @deepseek-ai/dsh-base, patched by other, @example-org/demo\n'
  assert.equal(assertNativeConfigExport(patched, options).entryName, '@example-org/demo')
  const directLayer = '# == @example-org/demo, patched by other\n'
  assert.equal(assertNativeConfigExport(directLayer, options).entryName, '@example-org/demo')
})

test('assertNativeProbeEvidence rejects missing, non-JSON, and contradictory case evidence', () => {
  const valid = {
    ok: true,
    actualCliVersion: '0.2.3',
    runtimeLoad: { ok: true },
    cases: {
      'config-visible': {
        ok: true,
        input: { profile: 'headless' },
        expected: { enabled: true, values: [1, 2] },
        actual: { values: [1, 2], enabled: true },
      },
      'nullable-value': { ok: true, input: null, expected: null, actual: null },
    },
  }
  const checked = assertNativeProbeEvidence(valid, {
    expectedVersion: '0.2.3',
    expectedCases: { 'config-visible': { enabled: true, values: [1, 2] }, 'nullable-value': null },
  })
  assert.equal(checked.runtimeLoad, valid.runtimeLoad)
  assert.equal(checked.cases['config-visible'], valid.cases['config-visible'])

  assert.throws(() => assertNativeProbeEvidence(null), /did not write a JSON evidence object/)
  assert.throws(() => assertNativeProbeEvidence([]), /did not write a JSON evidence object/)
  assert.throws(() => assertNativeProbeEvidence({ ...valid, ok: false }), /must report ok: true/)
  assert.throws(() => assertNativeProbeEvidence({ ...valid, actualCliVersion: '' }), /missing actualCliVersion/)
  assert.throws(() => assertNativeProbeEvidence(valid, { expectedVersion: '0.2.4' }), /ran against DSH 0\.2\.3; expected 0\.2\.4/)
  assert.throws(() => assertNativeProbeEvidence({ ...valid, runtimeLoad: {} }), /passing runtimeLoad/)
  assert.throws(() => assertNativeProbeEvidence({ ...valid, runtimeLoad: { ok: false } }), /passing runtimeLoad/)
  assert.throws(() => assertNativeProbeEvidence({ ...valid, cases: {} }), /non-empty behavior cases/)
  assert.throws(() => assertNativeProbeEvidence({ ...valid, cases: [] }), /non-empty behavior cases/)
  assert.throws(() => assertNativeProbeEvidence({ ...valid, cases: { '': { ok: true, input: null, expected: null, actual: null } } }), /empty case name/)
  assert.throws(() => assertNativeProbeEvidence({ ...valid, cases: { ready: { ok: true } } }), /missing input/)
  assert.throws(() => assertNativeProbeEvidence({ ...valid, cases: { ready: { ok: true, input: {}, expected: null } } }), /missing actual/)
  assert.throws(() => assertNativeProbeEvidence({ ...valid, cases: { ready: { ok: false, input: {}, expected: null, actual: null } } }), /ready did not report ok: true/)
  assert.throws(() => assertNativeProbeEvidence({ ...valid, cases: { ready: 'ok' } }), /ready must be an object/)

  const circular = {}
  circular.self = circular
  for (const actual of [undefined, Number.NaN, Number.POSITIVE_INFINITY, () => {}, new Date(), circular]) {
    assert.throws(
      () => assertNativeProbeEvidence({ ...valid, cases: { ready: { ok: true, input: {}, expected: {}, actual } } }),
      /ready actual must be a JSON value/,
    )
  }

  // Wrong data must be rejected even when the probe reports ok: true and exited cleanly.
  assert.throws(() => assertNativeProbeEvidence({
    ...valid,
    cases: { ready: { ok: true, input: {}, expected: { value: 1 }, actual: { value: 2 } } },
  }), /reported ok: true but actual does not equal expected \(expected \{"value":1\}, actual \{"value":2\}\)/)
  assert.throws(() => assertNativeProbeEvidence({
    ...valid,
    cases: { ready: { ok: true, input: {}, expected: [1, 2], actual: [2, 1] } },
  }), /actual does not equal expected/)
})

test('Workflow templates use setup-node v7.2.0 SHA, keep 5m step limits, and contain no project-specific details', () => {
  const ciYml = readFileSync(join(assetsDir, '../examples/ci.yml'), 'utf8')
  const releaseYml = readFileSync(join(assetsDir, '../examples/release.yml'), 'utf8')
  const ciMjs = readFileSync(join(assetsDir, 'ci.mjs'), 'utf8')
  const commandsMjs = readFileSync(join(assetsDir, 'commands.mjs'), 'utf8')
  const dshVersionsMjs = readFileSync(join(assetsDir, 'dsh-versions.mjs'), 'utf8')

  const setupNodePin = 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0'
  assert.equal(ciYml.includes(setupNodePin), true)
  assert.equal(releaseYml.includes(setupNodePin), true)
  assert.equal(ciYml.includes('defaults:'), false)
  assert.equal(releaseYml.includes('defaults:'), false)
  assert.equal(releaseYml.includes('id-token: write'), true)
  assert.equal(ciYml.includes('node scripts/ci.mjs platforms'), true)
  assert.equal(ciYml.includes('node scripts/ci.mjs web-prepare'), true)
  assert.equal(ciYml.includes('node scripts/ci.mjs consume-web'), true)

  for (const content of [ciYml, releaseYml, ciMjs, commandsMjs, dshVersionsMjs]) {
    assert.doesNotMatch(content, /\b(cozy|speak-up|vitest|tsdown|playwright)\b/i)
  }
})

test('event policy changes only native platforms, never the selected versions or Git checks', async () => {
  const versions = ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3']
  const push = { CI_REPOSITORY_PRIVATE: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'branch' }
  for (const [env, compact] of [
    [push, true],
    [{ ...push, GITHUB_EVENT_NAME: 'pull_request' }, true],
    [{ ...push, GITHUB_EVENT_NAME: 'workflow_dispatch' }, false],
    [{ ...push, GITHUB_REF_TYPE: 'tag' }, false],
    [{ ...push, CI_REPOSITORY_PRIVATE: 'false' }, false],
    [{ ...push, CI_PROJECT_MODE: 'private', GITHUB_EVENT_NAME: 'workflow_dispatch' }, true],
  ]) {
    for (const dshRange of [false, true]) {
      const selected = dshRange ? versions : versions.slice(-1)
      const plan = planForEvent({ min: selected[0], target: selected.at(-1), versions: selected, dshRange, web: true }, env)
      assert.deepEqual(plan.web.map(row => row.version), selected)
      assert.deepEqual([...new Set(plan.native.map(row => row.version))], selected)
      assert.equal(plan.native.length, compact ? 2 * selected.length : dshRange ? 14 : 6)
      assert.deepEqual(expectedCiJobs(plan).filter(job => job.taskType === 'source').map(job => job.runner), ['ubuntu-26.04', 'windows-2025'])
    }
  }
  assert.throws(() => planForEvent({}, { CI_PROJECT_MODE: 'private' }), /private repository/)
  assert.throws(() => planForEvent({}, { CI_PROJECT_MODE: 'invalid' }), /Unknown CI project mode/)
  const manifest = { name: 'tiny', version: '0.1.0', devDependencies: { '@deepseek-ai/dsh': versions[0] } }
  const identity = { web: false, matrix: { nativeCount: 2, webCount: 0 },
    dsh: { dshRange: false, mode: 'single', min: versions[0], target: versions[0], versions: [versions[0]] } }
  const inspect = env => verifyCandidateInventory({ identity, packed: manifest, env })
  assert.equal((await inspect(push)).plan.native.length, 2)
  await assert.rejects(inspect({ ...push, GITHUB_REF_TYPE: 'tag' }), /Candidate matrix counts/)
})
