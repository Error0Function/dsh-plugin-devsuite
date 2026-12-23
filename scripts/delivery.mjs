import assert from 'node:assert/strict'
import { appendFileSync, readFileSync } from 'node:fs'
import { hash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { isOlderRelease, releaseVersion } from '../src/dsh-versions.mjs'
import { artifact } from './artifact.mjs'
import { createGithubClient, fetchAllRunJobs, request } from '../src/jobs.mjs'
import { assertIdentity, inspectGithub, matchesNpmTarball, tagCommit } from '../src/release.mjs'

const requiredJobs = new Map([
  ['pack', 'ubuntu-26.04'],
  ['check (ubuntu-26.04, 24.22.3)', 'ubuntu-26.04'],
  ['check (ubuntu-26.04, 26.13.1)', 'ubuntu-26.04'],
  ['check (windows-2025, 26.13.1)', 'windows-2025'],
  ['check (macos-26, 26.13.1)', 'macos-26'],
])

async function checkJobs(id, githubApi) {
  const jobs = await fetchAllRunJobs(page => githubApi(`actions/runs/${id}/jobs?per_page=100&page=${page}`))
  const remaining = new Map(requiredJobs)
  for (const job of jobs) {
    const runner = remaining.get(job.name)
    assert.ok(runner, `Unexpected or duplicate CI job: ${job.name}`)
    assert.equal(job.status, 'completed', job.name)
    assert.equal(job.conclusion, 'success', job.name)
    assert.ok(Array.isArray(job.labels) && job.labels.includes(runner), `Expected ${job.name} on ${runner}`)
    remaining.delete(job.name)
  }
  assert.equal(remaining.size, 0, `Missing CI jobs: ${[...remaining.keys()].join(", ")}`)
}

function checkSource(identity, manifest, run, refCommit) {
  const { name, version, repository, commit, tag, sha256 } = identity
  assert.equal(name, 'dsh-plugin-devsuite')
  assert.equal(repository, 'Error0Function/dsh-plugin-devsuite')
  assert.equal(manifest.license, 'MIT')
  assert.equal(name, manifest.name)
  assert.equal(manifest.version, version)
  assert.equal(manifest.repository?.url, `git+https://github.com/${repository}.git`)
  assertIdentity({ tag, version, commit, refCommit, artifact: identity })
  assert.equal(releaseVersion(tag)[4], undefined, 'Expected a stable version')
  assert.match(sha256, /^[a-f0-9]{64}$/)
  assert.equal(run.repository.full_name, repository)
  assert.equal(run.head_repository.full_name, repository)
  assert.equal(run.repository.private, false)
  assert.equal(String(run.id), identity.run)
  assert.equal(run.head_sha, commit)
  assert.equal(run.head_branch, tag)
  assert.equal(run.path, '.github/workflows/ci.yml')
  assert.equal(run.event, 'push')
  assert.equal(run.status, 'completed')
  assert.equal(run.conclusion, 'success')
}

export function approve({ identity, bytes, manifest, tag }, env, run, refCommit) {
  checkSource(identity, manifest, run, refCommit)
  assert.equal(env.GITHUB_REPOSITORY, identity.repository)
  assert.equal(env.GITHUB_REF_TYPE, 'tag')
  assert.equal(env.GITHUB_REF_NAME, tag)
  assert.equal(tag, identity.tag)
  assert.equal(identity.commit, env.GITHUB_SHA)
  assert.equal(hash('sha256', bytes), identity.sha256)
  assert.equal(identity.sha256, env.EXPECTED_SHA256)
}

// Run on the default branch. Treat the downloaded candidate as data, never as executable code.
export async function dispatchCandidate(event, identity, githubApi) {
  assert.equal(event.event, 'push')
  assert.equal(event.conclusion, 'success')
  assert.equal(event.head_repository.full_name, identity.repository)
  assert.equal(String(event.id), identity.run)
  assert.equal(event.head_sha, identity.commit)
  assert.equal(event.head_branch, identity.tag)
  assert.equal(releaseVersion(identity.tag)[4], undefined, 'Expected a stable tag')
  assert.match(identity.commit, /^[a-f0-9]{40}$/)
  const run = await githubApi(`actions/runs/${event.id}`)
  const source = await githubApi(`contents/package.json?ref=${identity.commit}`)
  const manifest = JSON.parse(Buffer.from(source.content, 'base64').toString('utf8'))
  checkSource(identity, manifest, run, await tagCommit(identity.tag, githubApi))
  await checkJobs(event.id, githubApi)
  await githubApi('actions/workflows/release.yml/dispatches', {
    body: { ref: identity.tag, inputs: { candidate_run: identity.run, digest: identity.sha256 } },
  })
}

export function verifyStatement(candidate, metadata) {
  const { repository, commit, tag } = candidate.identity
  const rows = metadata.attestations.filter(a => a.predicateType === 'https://slsa.dev/provenance/v1')
  assert.equal(rows.length, 1)
  const statement = JSON.parse(Buffer.from(rows[0].bundle.dsseEnvelope.payload, 'base64'))
  assert.equal(statement.predicateType, rows[0].predicateType)
  assert.equal(statement.subject.length, 1)
  assert.equal(statement.subject[0].digest.sha512, hash('sha512', candidate.bytes))
  const definition = statement.predicate.buildDefinition
  const workflow = definition.externalParameters.workflow
  assert.equal(workflow.repository, `https://github.com/${repository}`)
  assert.equal(workflow.ref, `refs/tags/${tag}`)
  assert.equal(workflow.path, '.github/workflows/release.yml')
  assert.equal(definition.resolvedDependencies[0].digest.gitCommit, commit)
}

async function registryLatest(name) {
  const res = await request(`https://registry.npmjs.org/${encodeURIComponent(name)}`, { allowMissing: true, cacheBust: true })
  if (!res) return
  const data = await res.json()
  assert.equal(data.name, name)
  assert.ok(data['dist-tags'] && typeof data['dist-tags'] === 'object')
  return data['dist-tags'].latest
}

export async function inspectDelivery(candidate, phase, npm = matchesNpmTarball, github = inspectGithub, latest = registryLatest) {
  assert.ok(['plan', 'npm', 'verify'].includes(phase))
  const present = await npm(candidate)
  const assets = await github(candidate, false, { required: phase === 'verify' })
  if (phase !== 'plan') assert.ok(present, 'npm download missing')
  if (!present) {
    const current = await latest(candidate.manifest.name)
    if (current !== undefined && isOlderRelease(candidate.tag, current)) throw Error(`Would roll latest back from ${current}`)
  }
  return { publish: !present, create: !assets.exists, archive: !assets.hasArchive, checksum: !assets.hasChecksum }
}

// Retry a missing download only when this job just published it. Never retry a byte mismatch.
export async function afterNpmUpload(candidate, matches = matchesNpmTarball, wait = delay) {
  for (const ms of [0, 2000, 4000, 8000, 15000, 20000, 30000]) {
    if (ms) await wait(ms)
    if (await matches(candidate, true)) return true
  }
  return false
}

async function publishCheck(env, phase) {
  assert.match(env.CI_RUN, /^[1-9]\d*$/)
  const githubApi = createGithubClient(env)
  const candidate = { ...artifact({ ...env, GITHUB_RUN_ID: env.CI_RUN }), env, githubApi }
  const run = await githubApi(`actions/runs/${env.CI_RUN}`)
  approve(candidate, env, run, await tagCommit(candidate.tag, githubApi))
  await checkJobs(env.CI_RUN, githubApi)
  const afterUpload = phase === 'npm' && env.NPM_UPLOADED === 'true'
  const decisions = await inspectDelivery(candidate, phase, afterUpload ? afterNpmUpload : matchesNpmTarball)
  if (!decisions.publish) {
    const key = encodeURIComponent(`${candidate.manifest.name}@${candidate.tag}`)
    const res = await request(`https://registry.npmjs.org/-/npm/v1/attestations/${key}`)
    verifyStatement(candidate, await res.json())
  }
  for (const [k,v] of Object.entries(decisions)) appendFileSync(env.GITHUB_OUTPUT, `${k}=${v}\n`)
  console.log(phase, decisions)
}

if (import.meta.main) {
  if (process.argv[2] === 'dispatch') {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).workflow_run
    const identity = JSON.parse(readFileSync('dist/candidate.json', 'utf8'))
    assert.equal(hash('sha256', readFileSync('dist/kit.tgz')), identity.sha256)
    await dispatchCandidate(event, identity, createGithubClient())
  } else {
    await publishCheck(process.env, process.argv[2])
  }
}
