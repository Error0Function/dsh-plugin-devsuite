import test from 'node:test'
import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { verifyPreview } from '../scripts/artifact.mjs'
import { afterNpmUpload, approve, dispatchCandidate, inspectDelivery, verifyStatement } from '../scripts/delivery.mjs'

const repository = 'Error0Function/dsh-plugin-devsuite', name = 'dsh-plugin-devsuite', tag = '1.2.3', commit = 'a'.repeat(40)
const bytes = Buffer.from('archive'), sha256 = hash('sha256', bytes)
const identity = { name, version: tag, tag, repository, commit, sha256, run: '7' }
const manifest = { name, version: tag, license: 'MIT', repository: { url: `git+https://github.com/${repository}.git` } }
const candidate = { manifest, identity, bytes, tag, archivePath: 'kit.tgz', digestPath: 'SHA256', checksum: Buffer.from(sha256) }
const env = { EXPECTED_SHA256: sha256, GITHUB_REPOSITORY: repository, GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: tag, GITHUB_SHA: commit }
const repo = { full_name: repository, private: false }
const run = { id: 7, repository: repo, head_repository: repo, head_sha: commit, head_branch: tag, path: '.github/workflows/ci.yml',
  event: 'push', status: 'completed', conclusion: 'success' }

function requiredJobs() {
  return [
    { id: 1, name: 'pack', status: 'completed', conclusion: 'success', labels: ['ubuntu-26.04'] },
    ...[['ubuntu-26.04', '24.22.3'], ['ubuntu-26.04', '26.13.1'], ['windows-2025', '26.13.1'], ['macos-26', '26.13.1']]
      .map(([os, node], index) => ({
        id: index + 2, name: `check (${os}, ${node})`, status: 'completed', conclusion: 'success', labels: [os],
      })),
  ]
}

function mockGithub({ jobs = requiredJobs(), source = manifest, tagSha = commit } = {}) {
  const dispatches = []
  const api = async (path, options = {}) => {
    let match = /^actions\/runs\/(\d+)$/.exec(path)
    if (match) return { ...run, id: Number(match[1]) }
    if (/^actions\/runs\/\d+\/jobs\?per_page=100&page=1$/.test(path)) return { total_count: jobs.length, jobs }
    if (path.startsWith('git/ref/tags/')) return { object: { type: 'commit', sha: tagSha } }
    if (path.startsWith('contents/package.json?ref=')) {
      return { content: Buffer.from(JSON.stringify(source)).toString('base64'), encoding: 'base64' }
    }
    if (path === 'actions/workflows/release.yml/dispatches') {
      dispatches.push(options.body)
      return
    }
    throw new Error(`Unexpected GitHub API call: ${path}`)
  }
  return { api, dispatches }
}

test('package identity, stable tag, public repository, run and immutable bytes must match', () => {
  approve(candidate, env, run, commit)
  for (const key of Object.keys(env)) assert.throws(() => approve(candidate, { ...env, [key]: '' }, run, commit))
  for (const delta of [{ bytes: Buffer.from('edited') }, { tag: 'v1.2.3' }, { manifest: {} },
    { identity: { ...identity, name: 'other-project' } }]) assert.throws(() => approve({ ...candidate, ...delta }, env, run, commit))
  for (const wrong of ['@fixture/example', 'other-project']) {
    const changed = { ...candidate, identity: { ...identity, name: wrong }, manifest: { ...manifest, name: wrong } }
    assert.throws(() => approve(changed, env, run, commit))
  }
  for (const key of Object.keys(run)) assert.throws(() => approve(candidate, env, { ...run, [key]: null }, commit))
  assert.throws(() => approve({ ...candidate, manifest: { ...manifest, license: 'ISC' } }, env, run, commit))
  const other = 'another-owner/dsh-plugin-devsuite'
  const fork = { ...repo, full_name: other }
  const copy = { ...candidate, identity: { ...identity, repository: other },
    manifest: { ...manifest, repository: { url: `git+https://github.com/${other}.git` } } }
  assert.throws(() => approve(copy, { ...env, GITHUB_REPOSITORY: other }, { ...run, repository: fork, head_repository: fork }, commit))
  assert.throws(() => approve(candidate, { ...env, GITHUB_REPOSITORY: other }, run, commit))
})

test('dispatchCandidate verifies the completed CI run, tag, source and required jobs before dispatching', async () => {
  const { api, dispatches } = mockGithub()
  await dispatchCandidate(run, identity, api)
  assert.deepEqual(dispatches, [{ ref: tag, inputs: { candidate_run: '7', digest: sha256 } }])
})

test('dispatchCandidate refuses mismatched candidates and CI jobs without dispatching', async () => {
  const checkMacos = job => job.name === 'check (macos-26, 26.13.1)'
  const replace = (predicate, change) => requiredJobs().map(job => (predicate(job) ? { ...job, ...change } : job))
  const scenarios = [
    ['wrong run', { event: { ...run, id: 8 } }],
    ['PR', { event: { ...run, event: 'pull_request' } }],
    ['unsuccessful notification', { event: { ...run, conclusion: 'failure' } }],
    ['prerelease', { event: { ...run, head_branch: '1.2.3-rc.1' }, candidate: { ...identity, tag: '1.2.3-rc.1', version: '1.2.3-rc.1' } }],
    ['non-tag identity', { event: { ...run, head_branch: 'main' }, candidate: { ...identity, tag: null } }],
    ['mismatched source version', { source: { ...manifest, version: '1.2.4' } }],
    ['tag mismatch', { tagSha: 'b'.repeat(40) }],
    ['incomplete required job', { jobs: replace(job => job.name === 'pack', { status: 'in_progress', conclusion: null }) }],
    ['failed required job', { jobs: replace(checkMacos, { conclusion: 'failure' }) }],
    ['duplicate required job', { jobs: [...requiredJobs(), { ...requiredJobs().find(checkMacos), id: 99 }] }],
    ['wrong-runner required job', { jobs: replace(checkMacos, { labels: ['ubuntu-26.04'] }) }],
    ['missing required job', { jobs: requiredJobs().filter(job => job.name !== 'pack') }],
  ]
  for (const [label, { event = run, candidate: subject = identity, ...options }] of scenarios) {
    const { api, dispatches } = mockGithub(options)
    await assert.rejects(() => dispatchCandidate(event, subject, api), Error, label)
    assert.deepEqual(dispatches, [], label)
  }
})

test('npm readback retries only a missing download and stops on a conflict', async () => {
  const delays = []
  const wait = ms => delays.push(ms)
  assert.equal(await afterNpmUpload(candidate, async () => false, wait), false)
  assert.deepEqual(delays, [2000, 4000, 8000, 15000, 20000, 30000])
  delays.length = 0
  assert.equal(await afterNpmUpload(candidate, async () => delays.length > 0, wait), true)
  await assert.rejects(afterNpmUpload(candidate, async () => { throw Error('different bytes') }, wait), /different bytes/)
  assert.deepEqual(delays, [2000])
})

test('partial uploads resume only after byte comparisons', async t => {
  const asset = { id: 13, state: 'uploaded', name: 'kit.tgz' }
  const release = { tag_name: tag, prerelease: false, draft: false, assets: [asset] }
  const current = { ...candidate, githubApi: async () => release, env: { GITHUB_API_URL: 'https://example.invalid' } }
  let response = bytes
  t.mock.method(globalThis, 'fetch', async () => new Response(response))
  await assert.rejects(inspectDelivery(current, 'plan', async () => false, undefined, async () => '2.0.0'), /roll latest back/)
  assert.deepEqual(await inspectDelivery(current, 'plan', async () => false, undefined, async () => '1.0.0'), { publish: true, create: false, archive: false, checksum: true })
  assert.equal((await inspectDelivery(current, 'plan', async () => true)).publish, false)
  await assert.rejects(inspectDelivery(current, 'verify', async () => true), /missing/)
  response = 'different'
  await assert.rejects(inspectDelivery(current, 'plan', async () => true), /differs/)
})

test('provenance binds workflow, ref, commit and subject', () => {
  const predicateType = 'https://slsa.dev/provenance/v1'
  const workflow = { repository: `https://github.com/${repository}`, ref: `refs/tags/${tag}`, path: '.github/workflows/release.yml' }
  const buildDefinition = { externalParameters: { workflow }, resolvedDependencies: [{ digest: { gitCommit: commit } }] }
  const statement = { predicateType, subject: [{ digest: { sha512: hash('sha512', bytes) } }], predicate: { buildDefinition } }
  const check = () => verifyStatement(candidate, { attestations: [{ predicateType, bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString('base64') } } }] })
  check()
  workflow.ref = 'refs/heads/main'
  assert.throws(check)
})

test('npm preview must identify the package and the exact packed bytes', () => {
  const candidate = { manifest: { name, version: tag }, bytes }
  const preview = { id: `${name}@${tag}`, integrity: `sha512-${hash('sha512', bytes, 'base64')}` }
  verifyPreview({ [name]: preview }, candidate)
  assert.throws(() => verifyPreview({ [name]: { ...preview, id: name } }, candidate), /publish target/)
  assert.throws(() => verifyPreview({ [name]: preview }, { ...candidate, bytes: Buffer.from('other') }), /publish archive/)
})

test('only CI packs and the release workflow isolates writes, release environments and pinned actions', () => {
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8')
  const release = readFileSync('.github/workflows/release.yml', 'utf8')
  assert.equal(ci.match(/pnpm pack/g).length, 1)
  const command = 'npm publish ./dist/kit.tgz --registry=https://registry.npmjs.org --access public --ignore-scripts --provenance'
  const preview = `${command} --dry-run --offline --json > "$RUNNER_TEMP/npm-preview.json"`
  assert.ok(ci.includes(preview))
  assert.doesNotMatch(ci.replace(preview, ''), /: write|publish/)
  assert.ok(ci.includes('node scripts/artifact.mjs record "$RUNNER_TEMP/npm-preview.json"'))
  assert.ok(release.split(/\r?\n/).some(line => line.trim() === `run: ${command}`))
  assert.doesNotMatch(release, /pnpm pack|--clobber|NPM_TOKEN|secrets\./)
  for (const step of (ci + release).matchAll(/uses: (.*)/g)) assert.match(step[1], /@[a-f0-9]{40}(?:\s+#.*)?\s*$/)
  assert.match(release, /workflow_run:/)
  assert.match(release, /workflows:\s*(?:\[\s*)?(?:-\s*)?['"]?DevSuite CI['"]?/)
  assert.match(release, /types:\s*(?:\[\s*)?(?:-\s*)?['"]?completed['"]?/)
  assert.match(release, /workflow_dispatch:/)
  assert.match(release, /candidate_run:/)
  assert.match(release, /digest:/)
  assert.doesNotMatch(release, /RELEASE_ENABLED|APPROVED_|approved\s*:/)
  assert.doesNotMatch(release.slice(0, release.indexOf('jobs:')), /:\s*write/)
  const job = name => {
    const lines = release.split(/\r?\n/)
    const start = lines.findIndex(line => line === `  ${name}:`)
    assert.ok(start >= 0, `missing ${name} job`)
    const end = lines.findIndex((line, index) => index > start && /^  [\w-]+:/.test(line))
    return lines.slice(start, end < 0 ? undefined : end).join('\n')
  }
  const dispatch = job('dispatch'), npm = job('npm'), github = job('github')
  assert.match(dispatch, /actions:\s*write/)
  assert.doesNotMatch(dispatch, /id-token:\s*write|contents:\s*write/)
  assert.match(npm, /id-token:\s*write/)
  assert.doesNotMatch(npm, /actions:\s*write|contents:\s*write/)
  assert.match(npm, /environment:\s*['"]?release['"]?/)
  assert.match(github, /contents:\s*write/)
  assert.doesNotMatch(github, /actions:\s*write|id-token:\s*write/)
  assert.match(github, /environment:\s*['"]?release['"]?/)
})
