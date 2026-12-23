import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { runCiTask } from '../src/ci.mjs'
import { planDshMatrix, verifyCandidate } from '../src/checks.mjs'
import { run } from '../src/commands.mjs'
import { dispatchRelease, inspectRelease, releaseCheck, verifyNpm, verifyRelease } from '../src/release.mjs'
import {
  buildExpectedJobsPayload,
  createGithubApiFixture,
  createTempWorkspace,
  defaultCommit,
  fixturePathEnv,
  installFakePnpm,
  runGit,
  writeCandidateFixture,
} from './helpers.mjs'

const repo = 'example-org/release-plugin'
const packageName = '@example-org/release-plugin'
const dshVersion = '0.3.0-rc.1'
const NL = String.fromCharCode(10)
const archiveRel = 'dist/example-org-release-plugin.tgz'
const checksumRel = 'dist/SHA256'
const releasedAssets = (extra = {}) => ({ prerelease: false, archive: 'candidate', checksum: 'candidate', ...extra })
const identicalRemote = (extra = {}) => ({ release: releasedAssets(), npmExisting: 'candidate', ...extra })

function baseManifest(version) {
  return {
    name: packageName,
    version,
    repository: { type: 'git', url: 'git+https://github.com/' + repo + '.git' },
    engines: { dsh: '>=' + dshVersion },
    devDependencies: { '@deepseek-ai/dsh': dshVersion },
  }
}

function artifactPaths(fixture) {
  return {
    archivePath: fixture.archivePath,
    digestPath: fixture.digestPath,
    identityPath: fixture.identityPath,
  }
}

function createTaggedRunApi({ version = '0.4.0', ...options }) {
  return createGithubApiFixture({ repo, runId: 777, tag: version, ...options })
}

function setupCandidateWorkspace(t, { prefix, version = '0.4.0', minimumNode } = {}) {
  const dir = createTempWorkspace(t, prefix)
  const manifest = baseManifest(version)
  const fixture = writeCandidateFixture(dir, { manifest, tag: version, commit: defaultCommit })
  const plan = minimumNode
    ? planDshMatrix({ min: dshVersion, target: dshVersion, versions: [dshVersion], minimumNode })
    : fixture.plan
  return { dir, manifest, fixture, plan }
}

function releaseCheckEnv(dir, extra = {}) {
  return {
    GITHUB_REPOSITORY: repo,
    GITHUB_SHA: defaultCommit,
    GITHUB_REF_TYPE: 'tag',
    GITHUB_REF_NAME: '0.4.0',
    BASELINE_REQUIRED: 'false',
    GITHUB_STEP_SUMMARY: join(dir, 'summary.md'),
    ...extra,
  }
}

function candidateOptions(dir, manifest, fixture, extra = {}) {
  return {
    cwd: dir,
    manifestFile: manifest,
    ...artifactPaths(fixture),
    ...extra,
  }
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
}

function readJsonLines(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split(NL).filter(Boolean).map((line) => JSON.parse(line))
}

function readOutputs(file) {
  if (!existsSync(file)) return {}
  const outputs = {}
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)) {
    const index = line.indexOf('=')
    outputs[line.slice(0, index)] = line.slice(index + 1)
  }
  return outputs
}

const ghShimBody = [
  "const { appendFileSync } = require('node:fs')",
  'const raw = process.argv.slice(2)',
  "const args = raw[0] === 'release' ? raw.slice(1) : raw",
  "if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + String.fromCharCode(10))",
  'if (process.env.FAKE_GH_EXIT) process.exit(Number(process.env.FAKE_GH_EXIT))',
].join(NL) + NL

let sharedGhDir
function getGhDir() {
  if (sharedGhDir) return sharedGhDir
  const root = mkdtempSync(join(tmpdir(), 'plugin-kit-gh-'))
  if (process.platform === 'win32') {
    copyFileSync(process.execPath, join(root, 'gh.exe'))
  } else {
    const bodyPath = join(root, 'fake-gh.cjs')
    writeFileSync(bodyPath, ghShimBody)
    writeFileSync(join(root, 'gh'), '#!/bin/sh' + NL + 'exec "' + process.execPath + '" "' + bodyPath + '" "$@"' + NL, { mode: 0o755 })
  }
  sharedGhDir = root
  return root
}

after(() => {
  if (sharedGhDir) rmSync(sharedGhDir, { recursive: true, force: true })
})

function withGhPath(binDir, extra) {
  const env = fixturePathEnv(binDir, extra)
  const pathKey = process.platform === 'win32' ? 'Path' : 'PATH'
  env[pathKey] = [getGhDir(), env[pathKey]].filter(Boolean).join(delimiter)
  return env
}

function setupPluginRepo(t, version) {
  const dir = createTempWorkspace(t, 'plugin-kit-pack-')
  const manifest = baseManifest(version)
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + NL)
  runGit(dir, ['init', '-b', 'main'])
  runGit(dir, ['config', 'user.name', 'Test Author'])
  runGit(dir, ['config', 'user.email', 'test@example.invalid'])
  runGit(dir, ['add', 'package.json'])
  runGit(dir, ['commit', '-m', 'fixture'])
  const commit = runGit(dir, ['rev-parse', 'HEAD'])
  runGit(dir, ['tag', version])
  const binDir = join(dir, 'bin')
  installFakePnpm(binDir)
  return { dir, manifest, commit, binDir }
}

function setupPublishRepo(t, version) {
  const ctx = setupPluginRepo(t, version)
  const fixture = writeCandidateFixture(ctx.dir, { manifest: ctx.manifest, tag: version, commit: ctx.commit })
  writeFileSync(join(ctx.dir, 'release'), ghShimBody)
  const outputPath = join(ctx.dir, 'github-output.txt')
  writeFileSync(outputPath, '')
  return {
    ...ctx,
    fixture,
    outputPath,
    pnpmLog: join(ctx.dir, 'pnpm.log'),
    publishMarker: join(ctx.dir, 'published.marker'),
    ghLog: join(ctx.dir, 'gh.log'),
    summaryPath: join(ctx.dir, 'summary.md'),
  }
}

function makePublishEnv(ctx, extra = {}) {
  return withGhPath(ctx.binDir, {
    GITHUB_REPOSITORY: repo,
    GITHUB_SHA: ctx.commit,
    GITHUB_REF_TYPE: 'tag',
    GITHUB_REF_NAME: ctx.manifest.version,
    GITHUB_API_URL: 'https://api.github.test',
    GH_TOKEN: 'test-token',
    CANDIDATE_RUN: '777',
    BASELINE_REQUIRED: 'false',
    GITHUB_OUTPUT: ctx.outputPath,
    GITHUB_STEP_SUMMARY: ctx.summaryPath,
    FAKE_PNPM_LOG: ctx.pnpmLog,
    FAKE_PNPM_PUBLISH_MARKER: ctx.publishMarker,
    FAKE_GH_LOG: ctx.ghLog,
    ...extra,
  })
}

function installPublishFetch(t, ctx, options = {}) {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  const archiveName = basename(ctx.fixture.archivePath)
  const checksumName = 'SHA256'
  const candidateBytes = readFileSync(ctx.fixture.archivePath)
  const candidateChecksum = readFileSync(ctx.fixture.digestPath)
  const jobs = buildExpectedJobsPayload(options.plan ?? ctx.fixture.plan, { baseline: Boolean(options.baseline) })
  const version = ctx.manifest.version
  const tarballUrl = 'https://registry.npmjs.org/' + encodeURIComponent(packageName) + '/-/' + archiveName
  const tarball = new URL(tarballUrl)
  const calls = []
  const resolveBytes = (value, checksum = false) => value === 'candidate' ? (checksum ? candidateChecksum : candidateBytes) : value
  const npmExisting = options.npmExisting === 'candidate' ? candidateBytes : options.npmExisting
  const initialArchive = options.release ? resolveBytes(options.release.archive) : undefined
  const initialChecksum = options.release ? resolveBytes(options.release.checksum, true) : undefined
  let postPublishNpmChecks = 0
  const published = () => existsSync(ctx.publishMarker)

  function currentRelease() {
    let created = Boolean(options.release)
    let prerelease = options.release ? Boolean(options.release.prerelease) : false
    const entries = []
    if (initialArchive) entries.push([archiveName, initialArchive])
    if (initialChecksum) entries.push([checksumName, initialChecksum])
    for (const args of readJsonLines(ctx.ghLog)) {
      if (args[0] === 'create') {
        created = true
        prerelease = args.includes('--prerelease')
      }
      if (args[0] === 'upload') {
        for (const file of args.slice(2)) entries.push([basename(file), readFileSync(resolve(ctx.dir, file))])
      }
    }
    if (options.duplicateArchiveAsset && initialArchive) entries.push([archiveName, initialArchive])
    if (!created) return undefined
    const assets = entries.map(([name, bytes], index) => ({
      id: index + 1,
      name,
      state: options.assetStates?.[name] ?? 'uploaded',
      bytes,
    }))
    return {
      id: 900,
      tag_name: options.releaseTagName ?? version,
      draft: Boolean(options.releaseDraft),
      prerelease,
      assets,
    }
  }

  function npmState() {
    if (options.npmMetadataOnly) return { metadata: true }
    if (options.npmExisting !== undefined) return { metadata: true, bytes: npmExisting }
    if (published() && options.npmPublishedAfterMarker !== false) {
      if (options.npmReadyAfterChecks !== undefined) {
        postPublishNpmChecks += 1
        if (postPublishNpmChecks <= options.npmReadyAfterChecks) return { metadata: false }
      }
      return { metadata: true, bytes: candidateBytes }
    }
    return { metadata: false }
  }

  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    calls.push(url.href)
    if (url.origin === 'https://api.github.test') {
      const prefix = '/repos/' + repo + '/'
      if (!url.pathname.startsWith(prefix)) throw new Error('Unexpected GitHub API request: ' + url.href)
      const path = url.pathname.slice(prefix.length) + url.search
      if (options.githubError === 'throw') throw new Error('Simulated GitHub network failure')
      if (path.startsWith('actions/') || path.startsWith('contents/') || path.startsWith('git/')) {
        const api = createTaggedRunApi({ version, jobs, commit: ctx.commit, manifest: ctx.manifest, tagCommit: options.tagCommit })
        return jsonResponse(await api(path))
      }
      if (path === 'releases/tags/' + encodeURIComponent(version)) {
        if (options.releaseStatus) return new Response('error', { status: options.releaseStatus })
        const rel = currentRelease()
        if (!rel) return new Response('missing', { status: 404 })
        return jsonResponse({ ...rel, assets: rel.assets.map(({ bytes, ...asset }) => asset) })
      }
      if (path.startsWith('releases/assets/')) {
        if (options.assetStatus) return new Response('error', { status: options.assetStatus })
        const id = Number(path.slice('releases/assets/'.length).split('?')[0])
        const rel = currentRelease()
        const asset = rel?.assets.find((item) => item.id === id)
        if (!asset) return new Response('missing', { status: 404 })
        return new Response(asset.bytes, { status: 200 })
      }
      throw new Error('Unexpected GitHub API request: ' + path)
    }
    if (url.origin === 'https://registry.npmjs.org') {
      const segments = url.pathname.split('/').filter(Boolean)
      const first = segments.length > 0 ? decodeURIComponent(segments[0]) : ''
      if (segments.length === 1 && first === packageName) {
        if (options.packumentError === 'throw') throw new Error('Simulated npm packument failure')
        if (options.packumentStatus) return new Response('error', { status: options.packumentStatus })
        return jsonResponse({ name: packageName, 'dist-tags': options.publishTags ?? {} })
      }
      if (segments.length === 2 && first === packageName && decodeURIComponent(segments[1]) === version) {
        if (options.npmVersionError === 'throw') throw new Error('Simulated npm network failure')
        if (options.npmVersionStatus) return new Response('error', { status: options.npmVersionStatus })
        const state = npmState()
        if (!state.metadata) return new Response('missing', { status: 404 })
        return jsonResponse({ name: packageName, version, dist: { tarball: tarballUrl } })
      }
      if (url.origin === tarball.origin && url.pathname === tarball.pathname) {
        if (options.npmTarballError === 'throw') throw new Error('Simulated npm tarball failure')
        if (options.npmMetadataOnly) return new Response('missing', { status: 404 })
        if (options.npmTarball404 === true) return new Response('missing', { status: 404 })
        if (options.npmTarball404 === 'afterPublish' && published()) return new Response('missing', { status: 404 })
        let bytes
        if (options.npmExisting !== undefined) {
          bytes = npmExisting
        } else if (published() && options.npmPublishedAfterMarker !== false) {
          if (options.npmReadyAfterChecks === undefined || postPublishNpmChecks > options.npmReadyAfterChecks) bytes = candidateBytes
        }
        if (!bytes) return new Response('missing', { status: 404 })
        return new Response(bytes, { status: 200 })
      }
      throw new Error('Unexpected npm registry request: ' + url.href)
    }
    throw new Error('Unexpected fetch: ' + url.href)
  }
  return { calls, options }
}

async function runWorkflowSteps(ctx, env, outputs, { wait } = {}) {
  if (outputs.npm_upload === 'true') await publishNpm(ctx, env, outputs)
  await verifyNpmStep(ctx, env, outputs, wait ? { wait } : {})
  if (outputs.github_create === 'true') {
    await run('create the GitHub Release', 'gh', [
      'release', 'create', outputs.tag, '--verify-tag', '--generate-notes',
      ...(outputs.prerelease === 'true' ? ['--prerelease'] : []),
    ], { cwd: ctx.dir, env })
  }
  if (outputs.github_assets !== '') {
    await run('attach the original assets without overwriting', 'gh', [
      'release', 'upload', outputs.tag, ...outputs.github_assets.split(' '),
    ], { cwd: ctx.dir, env })
  }
  await verifyReleaseStep(ctx, env, outputs)
  return readOutputs(env.GITHUB_OUTPUT)
}

function assertNoUpload(ctx) {
  assert.equal(existsSync(ctx.publishMarker), false)
  assert.deepEqual(readJsonLines(ctx.pnpmLog), [])
  assert.equal(existsSync(ctx.ghLog), false)
}

function setupRemote(t, { version = '0.4.0', env: envOverrides = {}, remote = {} } = {}) {
  const ctx = setupPublishRepo(t, version)
  const env = makePublishEnv(ctx, envOverrides)
  const fetchState = installPublishFetch(t, ctx, remote)
  return { ctx, env, fetchState }
}

async function inspectAndRun(t, options) {
  const { ctx, env } = setupRemote(t, options)
  const inspect = await inspectRelease({ cwd: ctx.dir, env })
  const outputs = readOutputs(ctx.outputPath)
  await runWorkflowSteps(ctx, env, outputs)
  return { ctx, env, inspect, outputs }
}

async function inspectPostPublish(t, remote) {
  const { ctx, env } = setupRemote(t, { remote: { release: releasedAssets(), npmPublishedAfterMarker: true, ...remote } })
  const inspect = await inspectRelease({ cwd: ctx.dir, env })
  return { ctx, env, inspect, outputs: readOutputs(ctx.outputPath) }
}

function recordingWait() {
  const waits = []
  return { waits, wait: async (ms) => { waits.push(ms) } }
}

function readSummary(ctx) {
  return readFileSync(ctx.summaryPath, 'utf8')
}

function assertSummary(ctx, expected = [], unexpected = []) {
  const summary = readSummary(ctx)
  for (const text of expected) assert.ok(summary.includes(text), text)
  for (const text of unexpected) assert.ok(!summary.includes(text), 'summary must not include: ' + text)
}

async function publishNpm(ctx, env, outputs) {
  await run('publish the original tarball to npm', 'pnpm', [
    'publish', outputs.archive, '--access', 'public', '--no-git-checks', '--tag', outputs.npm_tag, '--registry', 'https://registry.npmjs.org',
  ], { cwd: ctx.dir, env })
}

function verifyNpmStep(ctx, env, outputs, extra = {}) {
  return verifyNpm({
    cwd: ctx.dir,
    env: { ...env, RELEASE_NPM_UPLOAD: outputs.npm_upload },
    ...extra,
  })
}

function verifyReleaseStep(ctx, env, outputs) {
  return verifyRelease({ cwd: ctx.dir, env: { ...env, RELEASE_GITHUB_UPLOAD: outputs.github_upload } })
}

async function assertInspectionDenied(t, { version, env, remote, message, label = message }) {
  const { ctx, env: publishEnv } = setupRemote(t, { version, env, remote })
  await assert.rejects(
    () => inspectRelease({ cwd: ctx.dir, env: publishEnv }),
    (error) => error.message.includes(message),
    label,
  )
  assertNoUpload(ctx)
}

test('pack records tag identity only for an exact release tag push matching package.json and rejects invalid or mismatched tags', async (t) => {
  const ctx = setupPluginRepo(t, '0.5.0-rc.1')
  const packEnv = (extra) => fixturePathEnv(ctx.binDir, { GITHUB_SHA: ctx.commit, ...extra })

  await runCiTask('pack', [], { cwd: ctx.dir, env: packEnv({ GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'main' }) })
  const branchIdentity = JSON.parse(readFileSync(join(ctx.dir, 'dist', 'candidate.json'), 'utf8'))
  assert.equal(branchIdentity.tag, null)
  assert.equal(branchIdentity.commit, ctx.commit)
  assert.equal(branchIdentity.version, '0.5.0-rc.1')

  await runCiTask('pack', [], { cwd: ctx.dir, env: packEnv({ GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: '0.5.0-rc.1' }) })
  const tagIdentity = JSON.parse(readFileSync(join(ctx.dir, 'dist', 'candidate.json'), 'utf8'))
  assert.equal(tagIdentity.tag, '0.5.0-rc.1')
  assert.equal(tagIdentity.commit, ctx.commit)

  await assert.rejects(
    () => runCiTask('pack', [], { cwd: ctx.dir, env: packEnv({ GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: '0.5.0' }) }),
    (error) => error.message.includes('Tag 0.5.0 must match package version 0.5.0-rc.1'),
  )
  for (const invalidTag of ['v0.5.0-rc.1', '0.5.0-rc.01', '0.5.0+build.1', '0.5', '01.5.0']) {
    await assert.rejects(
      () => runCiTask('pack', [], { cwd: ctx.dir, env: packEnv({ GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: invalidTag }) }),
      (error) => error.message.includes('Expected a release SemVer without v or build metadata'),
      invalidTag,
    )
  }
  await assert.rejects(
    () => runCiTask('pack', [], { cwd: ctx.dir, env: packEnv({ GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: '0.5.0-rc.1', GITHUB_SHA: 'f'.repeat(40) }) }),
    (error) => error.message.includes('The packing checkout is not at the CI commit'),
  )
})

test('verifyCandidate rejects a tampered or substituted archive and a mismatched digest record', async (t) => {
  const dir = createTempWorkspace(t, 'plugin-kit-verify-')
  const manifestA = baseManifest('0.4.0')
  const fixtureA = writeCandidateFixture(dir, { manifest: manifestA, tag: '0.4.0', commit: defaultCommit })
  const verify = () => verifyCandidate({
    manifestFile: manifestA,
    commit: defaultCommit,
    archivePath: fixtureA.archivePath,
    digestPath: fixtureA.digestPath,
    identityPath: fixtureA.identityPath,
  })
  const original = readFileSync(fixtureA.archivePath)
  await verify()
  writeFileSync(fixtureA.archivePath, Buffer.concat([original, Buffer.from('tampered')]))
  await assert.rejects(verify, (error) => error.message.includes('does not match its recorded SHA-256'))
  writeFileSync(fixtureA.archivePath, original)
  const identity = JSON.parse(readFileSync(fixtureA.identityPath, 'utf8'))
  writeFileSync(fixtureA.identityPath, JSON.stringify({ ...identity, sha256: 'F'.repeat(64) }))
  await assert.rejects(verify, (error) => error.message.includes('does not match its recorded SHA-256'))
  writeFileSync(fixtureA.identityPath, JSON.stringify(identity))
  const otherDir = createTempWorkspace(t, 'plugin-kit-verify-other-')
  const otherFixture = writeCandidateFixture(otherDir, { manifest: baseManifest('0.3.9'), tag: '0.3.9', commit: defaultCommit })
  writeFileSync(fixtureA.archivePath, readFileSync(otherFixture.archivePath))
  await assert.rejects(verify, (error) => error.message.includes('does not match its recorded SHA-256'))
})

test('releaseCheck rejects wrong refs, moved tags, wrong candidate tags, wrong archives, and candidate runs from another ref', async (t) => {
  const { dir, manifest, fixture } = setupCandidateWorkspace(t, { prefix: 'plugin-kit-release-check-' })
  const jobs = buildExpectedJobsPayload(fixture.plan, { baseline: false })
  const envFor = (extra = {}) => releaseCheckEnv(dir, extra)
  const apiFor = (options = {}) => createTaggedRunApi({ jobs, run: options.run, tagCommit: options.tagCommit })
  const optionsFor = (extra = {}) => candidateOptions(dir, manifest, fixture, {
    fetchPublished: async () => [dshVersion],
    headCommit: defaultCommit,
    ...extra,
  })
  await releaseCheck('777', optionsFor({ env: envFor(), githubApi: apiFor() }))
  await assert.rejects(
    () => releaseCheck('777', optionsFor({ env: envFor({ GITHUB_REF_TYPE: 'branch' }), githubApi: apiFor() })),
    (error) => error.message.includes('The release must run on the tag ref'),
  )
  await assert.rejects(
    () => releaseCheck('777', optionsFor({ env: envFor(), githubApi: apiFor({ tagCommit: 'f'.repeat(40) }) })),
    (error) => error.message.includes('Tag 0.4.0, the CI run and artifact must identify the same full commit'),
  )
  for (const run of [{ head_branch: 'main' }, { head_branch: '0.3.9' }, { event: 'pull_request' }]) {
    await assert.rejects(
      () => releaseCheck('777', optionsFor({ env: envFor(), githubApi: apiFor({ run }) })),
      (error) => error.message.includes('Expected a valid CI run from this repository and commit'),
      JSON.stringify(run),
    )
  }
  writeCandidateFixture(dir, { manifest, tag: null, commit: defaultCommit })
  await assert.rejects(
    () => releaseCheck('777', optionsFor({ env: envFor(), githubApi: apiFor() })),
    (error) => error.message.includes('Tag 0.4.0 must match package and candidate versions'),
  )
  writeCandidateFixture(dir, { manifest, tag: '0.3.9', commit: defaultCommit })
  await assert.rejects(
    () => releaseCheck('777', optionsFor({ env: envFor(), githubApi: apiFor() })),
    (error) => error.message.includes('Tag 0.4.0 must match package and candidate versions'),
  )
  const restored = writeCandidateFixture(dir, { manifest, tag: '0.4.0', commit: defaultCommit })
  writeFileSync(restored.archivePath, Buffer.concat([readFileSync(restored.archivePath), Buffer.from('wrong')]))
  await assert.rejects(
    () => releaseCheck('777', optionsFor({ env: envFor(), githubApi: apiFor() })),
    (error) => error.message.includes('does not match its recorded SHA-256'),
  )
})

test('releaseCheck expects the named baseline job when CI_MINIMUM_NODE and BASELINE_REQUIRED are set', async (t) => {
  const { dir, manifest, fixture, plan } = setupCandidateWorkspace(t, {
    prefix: 'plugin-kit-release-baseline-',
    minimumNode: '24.22.3',
  })
  const jobs = buildExpectedJobsPayload(plan, { baseline: true })
  const envFor = (extra = {}) => releaseCheckEnv(dir, {
    BASELINE_REQUIRED: 'true',
    CI_MINIMUM_NODE: '24.22.3',
    ...extra,
  })
  const api = createTaggedRunApi({ jobs })
  const optionsFor = (env) => candidateOptions(dir, manifest, fixture, {
    fetchPublished: async () => [dshVersion],
    githubApi: api,
    headCommit: defaultCommit,
    env,
  })
  const checked = await releaseCheck('777', optionsFor(envFor()))
  assert.equal(checked.inventory.plan.baseline.nodeVersion, '24.22.3')
  await assert.rejects(
    () => releaseCheck('777', optionsFor(envFor({ CI_MINIMUM_NODE: '' }))),
    (error) => error.message.includes('Missing required CI job Minimum DSH archive probe (ubuntu-26.04)'),
  )
})

test('dispatchRelease rejects moved tags, tagged version or name mismatches, a branch-packed candidate, and a candidate run from another ref', async (t) => {
  const { dir, manifest, fixture } = setupCandidateWorkspace(t, { prefix: 'plugin-kit-dispatch-' })
  const jobs = buildExpectedJobsPayload(fixture.plan, { baseline: false })
  const eventPath = join(dir, 'event.json')
  writeFileSync(eventPath, JSON.stringify({ workflow_run: { id: 777, head_sha: defaultCommit, event: 'push' } }))
  const env = {
    GITHUB_REPOSITORY: repo,
    GITHUB_EVENT_PATH: eventPath,
    BASELINE_REQUIRED: 'false',
    GITHUB_STEP_SUMMARY: join(dir, 'summary.md'),
  }
  const apiFor = (options = {}) => {
    const dispatches = []
    const api = createTaggedRunApi({
      jobs,
      run: options.run,
      tagCommit: options.tagCommit,
      manifest: options.taggedManifest ?? manifest,
      dispatches,
    })
    return { api, dispatches }
  }
  const optionsFor = (extra = {}) => ({
    cwd: dir,
    env,
    ...artifactPaths(fixture),
    repoManifestName: packageName,
    ...extra,
  })
  const valid = apiFor()
  await dispatchRelease(optionsFor({ githubApi: valid.api }))
  assert.deepEqual(valid.dispatches, [{ ref: '0.4.0', inputs: { candidate_run: '777' } }])

  const rejected = [
    [apiFor({ tagCommit: 'f'.repeat(40) }), 'Tag 0.4.0, the CI run and artifact must identify the same full commit'],
    [apiFor({ taggedManifest: { ...manifest, version: '0.4.1' } }), 'Tag 0.4.0 must match package and candidate versions'],
    [apiFor({ taggedManifest: { ...manifest, name: '@example-org/other' } }), 'The tagged package must match this repository'],
    [apiFor({ run: { head_branch: 'main' } }), 'Expected a valid CI run from this repository and commit'],
    [apiFor({ run: { event: 'pull_request' } }), 'Expected a valid CI run from this repository and commit'],
  ]
  for (const [entry, message] of rejected) {
    await assert.rejects(
      () => dispatchRelease(optionsFor({ githubApi: entry.api })),
      (error) => error.message.includes(message),
      message,
    )
    assert.deepEqual(entry.dispatches, [])
  }
  writeFileSync(fixture.archivePath, Buffer.concat([readFileSync(fixture.archivePath), Buffer.from('wrong')]))
  const wrongArchive = apiFor()
  await assert.rejects(
    () => dispatchRelease(optionsFor({ githubApi: wrongArchive.api })),
    (error) => error.message.includes('does not match its recorded SHA-256'),
  )
  assert.deepEqual(wrongArchive.dispatches, [])
  writeCandidateFixture(dir, { manifest, tag: null, commit: defaultCommit })
  const branchPacked = apiFor()
  await assert.rejects(
    () => dispatchRelease(optionsFor({ githubApi: branchPacked.api })),
    (error) => error.message.includes('Expected a release SemVer string'),
  )
  assert.deepEqual(branchPacked.dispatches, [])
})

test('inspectRelease verifies both remote endpoints before any upload and gates the explicit workflow steps for a fresh stable release', async (t) => {
  const { ctx, env, fetchState } = setupRemote(t, {
    remote: { npmPublishedAfterMarker: true, publishTags: { latest: '0.3.9' } },
  })

  const inspect = await inspectRelease({ cwd: ctx.dir, env })
  assertNoUpload(ctx)
  assert.deepEqual(readOutputs(ctx.outputPath), {
    tag: '0.4.0',
    version: '0.4.0',
    prerelease: 'false',
    npm_tag: 'latest',
    archive: archiveRel,
    checksum: checksumRel,
    npm_upload: 'true',
    github_create: 'true',
    github_assets: archiveRel + ' ' + checksumRel,
    github_upload: 'true',
  })
  assert.deepEqual(inspect.decisions, {
    npmUpload: true,
    githubCreate: true,
    githubArchive: true,
    githubChecksum: true,
    githubUpload: true,
    githubAssets: [archiveRel, checksumRel],
  })
  assert.ok(fetchState.calls.some((url) => url.startsWith('https://registry.npmjs.org/')))
  assert.ok(fetchState.calls.some((url) => url.includes('/releases/tags/')))

  const outputs = readOutputs(ctx.outputPath)
  await runWorkflowSteps(ctx, env, outputs)
  const pnpmCalls = readJsonLines(ctx.pnpmLog)
  assert.equal(pnpmCalls.length, 1)
  assert.deepEqual(pnpmCalls[0].args, [
    'publish', archiveRel, '--access', 'public', '--no-git-checks', '--tag', 'latest', '--registry', 'https://registry.npmjs.org',
  ])
  const ghCalls = readJsonLines(ctx.ghLog)
  assert.deepEqual(ghCalls, [
    ['create', '0.4.0', '--verify-tag', '--generate-notes'],
    ['upload', '0.4.0', archiveRel, checksumRel],
  ])
  assertSummary(ctx, [
    'Release 0.4.0, commit ' + ctx.commit + ', CI run 777',
    '- npm upload: published with trusted publishing',
    '- npm download: identical to the candidate',
    '- GitHub Release upload: uploaded missing assets',
    '- GitHub Release download: tarball and SHA256 identical to the candidate',
    '- DSH business probes: passed on the original archive in candidate CI; both downloads match that archive',
  ])
})

test('inspectRelease skips both uploads for identical existing npm and GitHub contents without invoking any uploader', async (t) => {
  const { ctx, env } = setupRemote(t, { remote: identicalRemote() })
  const inspect = await inspectRelease({ cwd: ctx.dir, env })
  assertNoUpload(ctx)
  const outputs = readOutputs(ctx.outputPath)
  assert.equal(outputs.npm_upload, 'false')
  assert.equal(outputs.github_create, 'false')
  assert.equal(outputs.github_assets, '')
  assert.equal(outputs.github_upload, 'false')
  assert.equal(inspect.decisions.githubCreate, false)
  assert.equal(inspect.decisions.githubAssets.length, 0)
  await runWorkflowSteps(ctx, env, outputs)
  assertNoUpload(ctx)
  assertSummary(ctx, [
    '- npm upload: skipped (same bytes)',
    '- npm download: identical to the candidate',
    '- GitHub Release upload: skipped (same bytes)',
    '- GitHub Release download: tarball and SHA256 identical to the candidate',
    '- DSH business probes: passed on the original archive in candidate CI; both downloads match that archive',
  ])
})

test('inspectRelease refuses mismatched, draft, duplicate, incomplete, or uncertain remote state without mutating either endpoint', async (t) => {
  const cases = [
    [{ release: releasedAssets({ prerelease: true }) }, 'Existing GitHub Release has a different tag or publication state'],
    [{ release: releasedAssets(), releaseTagName: '0.3.9' }, 'Existing GitHub Release has a different tag or publication state'],
    [{ release: releasedAssets(), releaseDraft: true }, 'Existing GitHub Release has a different tag or publication state'],
    [{ release: releasedAssets(), npmExisting: Buffer.from('different npm tarball bytes') }, 'npm tarball differs from the CI candidate; refusing to overwrite it'],
    [{ release: releasedAssets({ archive: Buffer.from('different GitHub tarball bytes') }), npmExisting: 'candidate' }, 'GitHub tarball differs from the CI candidate; refusing to overwrite it'],
    [{ release: releasedAssets({ checksum: Buffer.from('different checksum bytes') }), npmExisting: 'candidate' }, 'GitHub SHA256 asset differs from the CI candidate; refusing to overwrite it'],
    [{ ...identicalRemote(), duplicateArchiveAsset: true }, 'Existing GitHub archive asset is not uniquely downloadable'],
    [{ ...identicalRemote(), assetStates: { 'example-org-release-plugin.tgz': 'starter' } }, 'Existing GitHub archive asset is not uniquely downloadable'],
    [{ ...identicalRemote(), assetStates: { SHA256: 'starter' } }, 'Existing GitHub checksum asset is not uniquely downloadable'],
    [{ release: releasedAssets(), npmMetadataOnly: true }, 'HTTP 404'],
    [{ release: releasedAssets(), npmVersionError: 'throw' }, 'Simulated npm network failure'],
    [{ ...identicalRemote(), assetStatus: 500 }, 'HTTP 500'],
  ]
  for (const [remote, message] of cases) {
    await assertInspectionDenied(t, {
      remote,
      message,
      label: message + ' (' + Object.keys(remote).join(',') + ')',
    })
  }
})

test('inspectRelease refuses to move the npm dist-tag backward and enforces the configured prerelease tag', async (t) => {
  await assertInspectionDenied(t, {
    remote: {
      release: releasedAssets(),
      publishTags: { latest: '0.4.1', next: '0.5.0-rc.1' },
    },
    message: 'would move the latest dist-tag backward from 0.4.1',
  })
  {
    const { ctx, env } = setupRemote(t, {
      version: '0.5.0-rc.2',
      env: { NPM_PRERELEASE_TAG: 'next' },
      remote: {
        release: releasedAssets({ prerelease: true }),
        publishTags: { latest: '0.4.0', next: '0.5.0-rc.1' },
        npmPublishedAfterMarker: true,
      },
    })
    await inspectRelease({ cwd: ctx.dir, env })
    const outputs = readOutputs(ctx.outputPath)
    assert.equal(outputs.npm_tag, 'next')
    assert.equal(outputs.prerelease, 'true')
    assert.equal(outputs.github_upload, 'false')
    await runWorkflowSteps(ctx, env, outputs)
    const pnpmCalls = readJsonLines(ctx.pnpmLog)
    assert.equal(pnpmCalls.length, 1)
    assert.equal(pnpmCalls[0].args[0], 'publish')
    assert.equal(pnpmCalls[0].args[1], archiveRel)
    assert.equal(pnpmCalls[0].args[pnpmCalls[0].args.indexOf('--tag') + 1], 'next')
    assert.equal(pnpmCalls[0].args[pnpmCalls[0].args.indexOf('--registry') + 1], 'https://registry.npmjs.org')
    assert.equal(existsSync(ctx.ghLog), false)
    assertSummary(ctx, [
      'npm upload: published with trusted publishing',
      'npm download: identical to the candidate',
      'GitHub Release upload: skipped (same bytes)',
    ])
  }
  await assertInspectionDenied(t, {
    version: '0.5.0-rc.2',
    env: { NPM_PRERELEASE_TAG: 'next' },
    remote: {
      release: releasedAssets({ prerelease: true }),
      publishTags: { next: '0.5.0-rc.10' },
      npmPublishedAfterMarker: true,
    },
    message: 'would move the next dist-tag backward from 0.5.0-rc.10',
  })
  for (const channel of ['', 'latest']) {
    await assertInspectionDenied(t, {
      version: '0.5.0-rc.2',
      env: { NPM_PRERELEASE_TAG: channel },
      remote: { release: releasedAssets({ prerelease: true }) },
      message: 'Set NPM_PRERELEASE_TAG',
      label: JSON.stringify(channel),
    })
  }
})

test('inspectRelease recovers either missing GitHub asset independently and creates missing releases with the correct prerelease flag', async (t) => {
  {
    const { ctx, env } = setupRemote(t, {
      remote: { npmExisting: 'candidate', release: releasedAssets({ checksum: undefined }) },
    })
    const inspect = await inspectRelease({ cwd: ctx.dir, env })
    assertNoUpload(ctx)
    const outputs = readOutputs(ctx.outputPath)
    assert.equal(outputs.github_create, 'false')
    assert.equal(outputs.github_assets, checksumRel)
    assert.equal(outputs.github_upload, 'true')
    assert.deepEqual(inspect.decisions.githubAssets, [checksumRel])
    await runWorkflowSteps(ctx, env, outputs)
    assert.deepEqual(readJsonLines(ctx.ghLog), [['upload', '0.4.0', checksumRel]])
    assert.deepEqual(readJsonLines(ctx.pnpmLog), [])
    assertSummary(ctx, ['GitHub Release upload: uploaded missing assets'])
  }
  {
    const { ctx, env, outputs } = await inspectAndRun(t, {
      remote: { npmExisting: 'candidate', release: releasedAssets({ archive: undefined }) },
    })
    assert.equal(outputs.github_assets, archiveRel)
    assert.deepEqual(readJsonLines(ctx.ghLog), [['upload', '0.4.0', archiveRel]])
    assert.deepEqual(readJsonLines(ctx.pnpmLog), [])
  }
  {
    const { ctx, outputs } = await inspectAndRun(t, {
      version: '0.5.0-rc.3',
      env: { NPM_PRERELEASE_TAG: 'next' },
      remote: { npmExisting: 'candidate' },
    })
    assert.equal(outputs.github_create, 'true')
    assert.deepEqual(readJsonLines(ctx.ghLog), [
      ['create', '0.5.0-rc.3', '--verify-tag', '--generate-notes', '--prerelease'],
      ['upload', '0.5.0-rc.3', archiveRel, checksumRel],
    ])
    assert.deepEqual(readJsonLines(ctx.pnpmLog), [])
    assertSummary(ctx, ['GitHub Release upload: uploaded missing assets'])
  }
  {
    const { ctx } = await inspectAndRun(t, { remote: { npmExisting: 'candidate' } })
    assert.deepEqual(readJsonLines(ctx.ghLog), [
      ['create', '0.4.0', '--verify-tag', '--generate-notes'],
      ['upload', '0.4.0', archiveRel, checksumRel],
    ])
  }
})

test('verifyNpm tolerates post-upload 404 propagation only with bounded retry and never treats a preexisting missing archive as uploadable', async (t) => {
  {
    const { ctx, env, inspect, outputs } = await inspectPostPublish(t, { npmReadyAfterChecks: 2 })
    assert.equal(inspect.decisions.npmUpload, true)
    assertNoUpload(ctx)
    const { waits, wait } = recordingWait()
    await runWorkflowSteps(ctx, env, outputs, { wait })
    assert.deepEqual(waits, [2_000, 4_000])
    assertSummary(ctx, ['npm upload: published with trusted publishing'])
  }
  {
    const { ctx, env, outputs } = await inspectPostPublish(t, { npmReadyAfterChecks: 99 })
    await publishNpm(ctx, env, outputs)
    const { waits, wait } = recordingWait()
    await assert.rejects(
      () => verifyNpmStep(ctx, env, outputs, { wait }),
      (error) => error.message.includes('The exact npm version is not downloadable after publication; verify and resume with the original candidate'),
    )
    assert.deepEqual(waits, [2_000, 4_000, 8_000, 15_000, 20_000, 30_000])
    assert.equal(existsSync(ctx.ghLog), false)
    assertSummary(ctx, [], ['- npm upload:', '- npm download:'])
  }
  {
    const { ctx, env, outputs } = await inspectPostPublish(t, { npmTarball404: 'afterPublish' })
    await publishNpm(ctx, env, outputs)
    const { waits, wait } = recordingWait()
    await assert.rejects(
      () => verifyNpmStep(ctx, env, outputs, { wait }),
      (error) => error.message.includes('The exact npm version is not downloadable after publication'),
    )
    assert.deepEqual(waits, [2_000, 4_000, 8_000, 15_000, 20_000, 30_000])
    assert.equal(existsSync(ctx.ghLog), false)
  }
  {
    const { ctx, env } = setupRemote(t, { remote: { release: releasedAssets() } })
    const { waits, wait } = recordingWait()
    await assert.rejects(
      () => verifyNpm({ cwd: ctx.dir, env: { ...env, RELEASE_NPM_UPLOAD: 'false' }, wait }),
      (error) => error.message.includes('The npm version is not downloadable although inspection found an identical existing version'),
    )
    assert.deepEqual(waits, [])
    assertNoUpload(ctx)
  }
})

test('verifyNpm and verifyRelease fail closed on missing decisions, conflicting downloads, and malformed GitHub state', async (t) => {
  const cases = [
    {
      label: 'missing RELEASE_NPM_UPLOAD decision',
      remote: identicalRemote(),
      verify: (ctx, env) => verifyNpm({ cwd: ctx.dir, env }),
      message: 'Missing or invalid RELEASE_NPM_UPLOAD release decision',
      noUpload: true,
    },
    {
      label: 'missing RELEASE_GITHUB_UPLOAD decision',
      remote: identicalRemote(),
      verify: (ctx, env) => verifyRelease({ cwd: ctx.dir, env }),
      message: 'Missing or invalid RELEASE_GITHUB_UPLOAD release decision',
      noUpload: true,
    },
    {
      label: 'GitHub Release missing a required asset after publication',
      remote: { release: { prerelease: false }, npmExisting: 'candidate' },
      verify: (ctx, env) => verifyRelease({ cwd: ctx.dir, env: { ...env, RELEASE_GITHUB_UPLOAD: 'false' } }),
      message: 'The GitHub Release is missing a required asset after publication',
    },
    {
      label: 'existing GitHub Release becomes a prerelease before verification',
      remote: identicalRemote(),
      prepare: (remote) => { remote.release = releasedAssets({ prerelease: true }) },
      verify: (ctx, env) => verifyRelease({ cwd: ctx.dir, env: { ...env, RELEASE_GITHUB_UPLOAD: 'false' } }),
      message: 'Existing GitHub Release has a different tag or publication state',
    },
    {
      label: 'npm version missing after publication',
      remote: { release: releasedAssets() },
      verify: (ctx, env) => verifyRelease({ cwd: ctx.dir, env: { ...env, RELEASE_GITHUB_UPLOAD: 'false' } }),
      message: 'The npm version is missing after publication',
    },
    {
      label: 'npm tarball conflicts with the CI candidate',
      remote: identicalRemote({ npmExisting: Buffer.from('different npm tarball bytes') }),
      verify: (ctx, env) => verifyNpm({ cwd: ctx.dir, env: { ...env, RELEASE_NPM_UPLOAD: 'false' } }),
      message: 'npm tarball differs from the CI candidate; refusing to overwrite it',
      noUpload: true,
    },
    {
      label: 'GitHub tarball conflicts with the CI candidate',
      remote: identicalRemote({ release: releasedAssets({ archive: Buffer.from('different GitHub tarball bytes') }) }),
      verify: (ctx, env) => verifyRelease({ cwd: ctx.dir, env: { ...env, RELEASE_GITHUB_UPLOAD: 'false' } }),
      message: 'GitHub tarball differs from the CI candidate; refusing to overwrite it',
    },
  ]
  for (const scenario of cases) {
    const { ctx, env } = setupRemote(t, { remote: scenario.remote })
    scenario.prepare?.(scenario.remote)
    await assert.rejects(
      () => scenario.verify(ctx, env),
      (error) => error.message.includes(scenario.message),
      scenario.label,
    )
    if (scenario.noUpload) assertNoUpload(ctx)
  }
})

test('release workflow example keeps the verified decisions explicit and limits permissions, uploads, and triggers', () => {
  const releaseYml = readFileSync(new URL('../examples/release.yml', import.meta.url), 'utf8')
  const ref = (body) => '${{ ' + body + ' }}'
  const quoted = body => "'" + ref(body) + "'"

  assert.ok(releaseYml.includes('name: Public Release'))
  assert.ok(releaseYml.includes('workflows: [CI]'))
  assert.ok(releaseYml.includes('types: [completed]'))
  assert.ok(releaseYml.includes("github.event.workflow_run.event == 'push'"))
  assert.ok(releaseYml.includes("github.event.workflow_run.conclusion == 'success'"))
  assert.ok(releaseYml.includes('github.event.workflow_run.head_repository.full_name == github.repository'))
  assert.ok(releaseYml.includes("github.event.workflow_run.head_branch != 'main'"))
  assert.ok(releaseYml.includes("github.event.repository.private == false"))
  assert.doesNotMatch(releaseYml, /CI_MINIMUM_NODE:/, 'The generic CI baseline job has a fixed name')
  assert.ok(releaseYml.includes("BASELINE_REQUIRED: " + ref("vars.CI_BASELINE_DSH != '' && vars.CI_BASELINE_NODE != ''")))
  assert.ok(releaseYml.includes('name: candidate-' + ref('github.event.workflow_run.head_sha')))
  assert.ok(releaseYml.includes('run-id: ' + ref('github.event.workflow_run.id')))
  assert.ok(releaseYml.includes('name: candidate-' + ref('github.sha')))
  assert.ok(releaseYml.includes('run-id: ' + ref('inputs.candidate_run')))
  assert.ok(releaseYml.includes('node scripts/ci.mjs release-dispatch'))
  assert.ok(releaseYml.includes("github.event_name == 'workflow_dispatch' && github.ref_type == 'tag' && github.event.repository.private == false"))
  assert.ok(releaseYml.includes("group: 'release-" + ref('github.repository')))
  assert.ok(releaseYml.includes('cancel-in-progress: false'))
  assert.ok(releaseYml.includes('NPM_PRERELEASE_TAG: ' + ref('vars.NPM_PRERELEASE_TAG')))
  assert.ok(releaseYml.includes('node scripts/ci.mjs publish') === false)
  assert.equal(/(^|[^p])npm publish/.test(releaseYml), false)

  const dispatchJob = releaseYml.slice(releaseYml.indexOf('  dispatch:'), releaseYml.indexOf('  publish:'))
  const publishJob = releaseYml.slice(releaseYml.indexOf('  publish:'))
  assert.ok(dispatchJob.includes('contents: read'))
  assert.ok(dispatchJob.includes('actions: write'))
  assert.ok(!dispatchJob.includes('id-token'))
  assert.ok(!dispatchJob.includes('contents: write'))
  assert.ok(publishJob.includes('contents: write'))
  assert.ok(publishJob.includes('actions: read'))
  assert.ok(publishJob.includes('id-token: write'))
  assert.ok(!publishJob.includes('actions: write'))

  const order = [
    'run: node scripts/ci.mjs release-inspect' + NL,
    'run: pnpm publish "' + ref('steps.inspect.outputs.archive') + '" --access public --no-git-checks --tag "$NPM_TAG" --registry https://registry.npmjs.org' + NL,
    'run: node scripts/ci.mjs release-verify-npm' + NL,
    'run: gh release create "' + ref('steps.inspect.outputs.tag') + '" --verify-tag --generate-notes ' + ref("steps.inspect.outputs.prerelease == 'true' && '--prerelease' || ''") + NL,
    'run: gh release upload "' + ref('steps.inspect.outputs.tag') + '" ' + ref('steps.inspect.outputs.github_assets') + NL,
    'run: node scripts/ci.mjs release-verify' + NL,
  ]
  const indexes = order.map((entry) => publishJob.indexOf(entry))
  assert.ok(indexes.every((index) => index >= 0), 'all explicit release steps are present')
  assert.deepEqual(indexes, [...indexes].sort((left, right) => left - right))
  assert.ok(releaseYml.includes('id: inspect'))
  assert.ok(releaseYml.includes("if: steps.inspect.outputs.npm_upload == 'true'"))
  assert.ok(releaseYml.includes('NPM_TAG: ' + quoted('steps.inspect.outputs.npm_tag')))
  assert.ok(releaseYml.includes('RELEASE_NPM_UPLOAD: ' + quoted('steps.inspect.outputs.npm_upload')))
  assert.ok(releaseYml.includes("if: steps.inspect.outputs.github_create == 'true'"))
  assert.equal(releaseYml.match(/run: gh release create /g).length, 1)
  assert.ok(releaseYml.includes('if: steps.inspect.outputs.github_assets != \'\''))
  assert.ok(releaseYml.includes('RELEASE_GITHUB_UPLOAD: ' + quoted('steps.inspect.outputs.github_upload')))
  assert.ok(!releaseYml.includes('--clobber'))

  const npmStepStart = releaseYml.indexOf('name: Publish the original tarball to npm with trusted publishing')
  const npmStepEnd = releaseYml.indexOf('- name:', npmStepStart)
  const npmStep = releaseYml.slice(npmStepStart, npmStepEnd)
  assert.doesNotMatch(npmStep, /GH_TOKEN|\*github/, 'the npm publish step does not receive GH_TOKEN')
  const inspectStepStart = releaseYml.indexOf('name: Inspect the tag, candidate run, archive, and both remote endpoints before any upload')
  const inspectStepEnd = releaseYml.indexOf('- name:', inspectStepStart)
  assert.ok(dispatchJob.includes('env: &github { GH_TOKEN: ' + quoted('github.token')))
  assert.ok(releaseYml.slice(inspectStepStart, inspectStepEnd).includes('env: *github'))

  const lines = releaseYml.split(/\r?\n/)
  const usesLines = lines.filter((line) => line.includes('uses:'))
  assert.equal(usesLines.length, 5)
  for (const line of usesLines) {
    assert.match(line, /uses: [^@\s]+@[0-9a-f]{40} # v\d/, line)
  }
  let stepCount = 0
  let aliasCount = 0
  for (let index = 0; index < lines.length; index++) {
    if (!/^      - /.test(lines[index])) continue
    stepCount++
    if (/^      - \*/.test(lines[index])) {
      aliasCount++
      continue
    }
    let block = lines[index]
    for (let next = index + 1; next < lines.length && !/^      - /.test(lines[next]); next++) {
      if (/^    [a-zA-Z]/.test(lines[next]) || /^  [a-zA-Z]/.test(lines[next])) break
      block += NL + lines[next]
    }
    assert.match(block, /timeout-minutes: 5/, 'step timeout: ' + lines[index])
  }
  assert.ok(stepCount > 10)
  assert.equal(aliasCount, 2)
})
