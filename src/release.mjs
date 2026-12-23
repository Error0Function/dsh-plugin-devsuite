import { appendFileSync, readFileSync } from 'node:fs'
import { relative, sep } from 'node:path'
import { isOlderRelease, releaseVersion } from './dsh-versions.mjs'
import {
  baselineRequiredFromEnv, candidateFiles, checkRun, createGithubClient, defaultRoot, expectedCommit, ghRepo, githubRequest,
  head, json, repoPaths, request, shaPattern, summaryText, verifyCandidate, verifyCandidateInventory,
  verifyCandidateWithInventory,
} from './checks.mjs'

const registry = 'https://registry.npmjs.org'
const defaultNpmRetryDelaysMs = [2_000, 4_000, 8_000, 15_000, 20_000, 30_000]
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function assertIdentity({ tag, version, commit, refCommit, artifact }) {
  releaseVersion(tag)
  if (tag !== version || tag !== artifact.tag || tag !== artifact.version) throw new Error(`Tag ${tag} must match package and candidate versions`)
  if (!shaPattern.test(commit) || commit !== refCommit || commit !== artifact.commit) throw new Error(`Tag ${tag}, the CI run and artifact must identify the same full commit`)
}

async function tagCommit(tag, getJson = createGithubClient()) {
  let { object } = await getJson(`git/ref/tags/${encodeURIComponent(tag)}`)
  while (object.type === 'tag') ({ object } = await getJson(`git/tags/${object.sha}`))
  if (object.type !== 'commit') throw new Error(`Tag ${tag} does not point to a commit`)
  return object.sha
}

// Normalize the shared release options once; no filesystem access happens here.
function releaseOptions({
  cwd = defaultRoot,
  env = process.env,
  manifestFile,
  archivePath,
  digestPath,
  identityPath,
  githubApi = createGithubClient(env),
  fetchPublished,
  headCommit,
} = {}) {
  return { cwd, env, manifestFile, archivePath, digestPath, identityPath, githubApi, fetchPublished, headCommit }
}

function verifyRun(runId, { env, githubApi }, { commit, tag, plan }) {
  return checkRun(runId, commit, tag, {
    plan,
    baseline: baselineRequiredFromEnv(env),
    repository: ghRepo(env),
    githubApi,
  })
}

function summarizeRelease({ env, tag, commit, identity, inventory }, runId) {
  summaryText(`Release ${tag}, commit ${commit}, CI run ${runId} (DSH [${inventory.versions.join(', ')}], web=${inventory.plan.webEnabled}), SHA-256 ${identity.sha256}.`, env)
}

// Re-verify the tag, the candidate archive, the CI run, and the checkout, and return the active release context.
async function checkedRelease(runId, settings) {
  const context = { ...settings, ...candidateFiles(settings) }
  const { cwd, env, manifest, githubApi, headCommit } = context
  const { GITHUB_REF_TYPE, GITHUB_REF_NAME: tag } = env
  if (GITHUB_REF_TYPE !== 'tag') throw new Error('The release must run on the tag ref')
  const repo = manifest.repository?.url?.replace(/^git\+/, '').replace(/\.git$/, '')
  if (repo?.toLowerCase() !== `https://github.com/${ghRepo(env)}`.toLowerCase()) {
    throw new Error('The package repository does not match the workflow repository')
  }
  const { identity, inventory } = await verifyCandidateWithInventory({
    ...context,
    manifestFile: manifest,
    commit: expectedCommit(env),
  })
  const commit = headCommit ?? await head(cwd)
  assertIdentity({
    tag,
    version: manifest.version,
    commit: expectedCommit(env),
    refCommit: await tagCommit(tag, githubApi),
    artifact: identity,
  })
  if (commit !== expectedCommit(env)) throw new Error('The release checkout is not the tagged commit')
  await verifyRun(runId, context, { commit, tag, plan: inventory.plan })
  return { ...context, tag, commit, identity, inventory }
}

export async function dispatchRelease(options = {}) {
  const settings = releaseOptions(options)
  const packageName = options.repoManifestName ?? repoPaths(settings.cwd).manifest.name
  const context = { ...settings, manifestFile: { name: packageName } }
  const { env, githubApi } = context

  const event = json(env.GITHUB_EVENT_PATH).workflow_run
  const { identity, packed } = await verifyCandidate({ ...context, commit: event.head_sha })
  const source = await githubApi(`contents/package.json?ref=${identity.commit}`)
  const taggedManifest = JSON.parse(Buffer.from(source.content, 'base64').toString('utf8'))
  if (taggedManifest.name !== packageName) throw new Error('The tagged package must match this repository')
  releaseVersion(identity.tag)
  assertIdentity({
    tag: identity.tag,
    version: taggedManifest.version,
    commit: event.head_sha,
    refCommit: await tagCommit(identity.tag, githubApi),
    artifact: identity,
  })
  const inventory = await verifyCandidateInventory({
    ...context,
    identity,
    packed,
    expectedManifest: taggedManifest,
  })
  await verifyRun(String(event.id), context, { commit: event.head_sha, tag: identity.tag, plan: inventory.plan })
  await githubApi('actions/workflows/release.yml/dispatches', {
    body: { ref: identity.tag, inputs: { candidate_run: String(event.id) } },
  })
  summaryText(`Queued release at tag ${identity.tag} for CI run ${event.id} (DSH [${inventory.versions.join(', ')}], web=${inventory.plan.webEnabled}), SHA-256 ${identity.sha256}.`, env)
  return { identity, inventory }
}

export async function releaseCheck(runId, options = {}) {
  const checked = await checkedRelease(runId, releaseOptions(options))
  summarizeRelease(checked, runId)
  return { identity: checked.identity, inventory: checked.inventory }
}

export async function downloadNpmVersion(packageName, tag, afterUpload = false) {
  // Bust Cloudflare's public 404 negative cache on registry JSON so post-publish verification sees the new version.
  const endpoint = `${registry}/${encodeURIComponent(packageName)}/${encodeURIComponent(tag)}`
  const response = await request(endpoint, { allowMissing: true, cacheBust: true })
  if (!response) return undefined
  const dist = await response.json()
  const url = dist.dist?.tarball
  if (dist.name !== packageName || dist.version !== tag || !url || new URL(url).origin !== registry) throw new Error('Unexpected npm tarball metadata')
  // Never treat an existing version with a missing tarball as permission to upload; tolerate 404 only during post-upload backoff.
  const tarball = await request(url, { allowMissing: afterUpload })
  return tarball && Buffer.from(await tarball.arrayBuffer())
}

function assertSameBytes(label, expected, actual) {
  if (!expected.equals(actual)) throw new Error(`${label} differs from the CI candidate; refusing to overwrite it`)
}

function releaseNpmTag(tag, env) {
  const prerelease = Boolean(releaseVersion(tag)[4])
  const npmTag = prerelease ? env.NPM_PRERELEASE_TAG : 'latest'
  if (!npmTag || (prerelease && npmTag === 'latest')) throw new Error('Set NPM_PRERELEASE_TAG to the project prerelease dist-tag before publishing a prerelease')
  return { prerelease, npmTag }
}

async function npmDistTags(packageName) {
  const response = await request(`${registry}/${encodeURIComponent(packageName)}`, { cacheBust: true })
  const { ['dist-tags']: tags } = await response.json()
  return tags
}

function assertGithubReleaseState(release, tag, prerelease) {
  if (!release) return
  if (release.tag_name !== tag || release.draft || release.prerelease !== prerelease) {
    throw new Error('Existing GitHub Release has a different tag or publication state')
  }
  if (!Array.isArray(release.assets)) throw new Error('Existing GitHub Release has no asset list')
}

const assetBasename = (file) => file.split(/[\\/]/).at(-1)

async function downloadGithubAsset(release, key, file, env) {
  const name = assetBasename(file)
  const match = release.assets.filter((asset) => asset?.name === name)
  if (match.length > 1 || (match.length && match[0].state !== 'uploaded')) {
    throw new Error(`Existing GitHub ${key} asset is not uniquely downloadable`)
  }
  if (!match.length) return undefined
  const response = await githubRequest(`releases/assets/${match[0].id}`, { accept: 'application/octet-stream' }, env)
  return Buffer.from(await response.arrayBuffer())
}

const getGithubRelease = (githubApi, tag) => githubApi(`releases/tags/${encodeURIComponent(tag)}`, { allowMissing: true })

async function compareGithubAssets(release, candidate, env) {
  const archive = await downloadGithubAsset(release, 'archive', candidate.archivePath, env)
  const checksum = await downloadGithubAsset(release, 'checksum', candidate.digestPath, env)
  if (archive) assertSameBytes('GitHub tarball', candidate.bytes, archive)
  if (checksum) assertSameBytes('GitHub SHA256 asset', candidate.checksum, checksum)
  return { hasArchive: Boolean(archive), hasChecksum: Boolean(checksum) }
}

async function inspectGithub(candidate, prerelease, { required = false } = {}) {
  const { tag, githubApi, env } = candidate
  const release = await getGithubRelease(githubApi, tag)
  assertGithubReleaseState(release, tag, prerelease)
  if (!release) {
    if (required) throw new Error('The GitHub Release is missing a required asset after publication')
    return { exists: false, hasArchive: false, hasChecksum: false }
  }
  const assets = await compareGithubAssets(release, candidate, env)
  if (required && (!assets.hasArchive || !assets.hasChecksum)) {
    throw new Error('The GitHub Release is missing a required asset after publication')
  }
  return { exists: true, ...assets }
}

function readCandidate(context) {
  return { ...context, bytes: readFileSync(context.archivePath), checksum: readFileSync(context.digestPath) }
}

async function matchesNpmTarball({ manifest, tag, bytes }, afterUpload = false) {
  const actual = await downloadNpmVersion(manifest.name, tag, afterUpload)
  if (!actual) return false
  assertSameBytes('npm tarball', bytes, actual)
  return true
}

const shellPath = (cwd, file) => relative(cwd, file).split(sep).join('/')

function writeOutputs(env, values) {
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`)
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, lines.join('\n') + '\n')
  else for (const line of lines) console.log(line)
}

function decisionFromEnv(env, name) {
  const value = env[name]
  if (value === 'true') return true
  if (value === 'false') return false
  throw new Error(`Missing or invalid ${name} release decision (expected true or false)`)
}

/**
 * Verify the tag, candidate run, archive, npm version, dist-tag, and GitHub Release assets without mutating either
 * endpoint. Writes workflow gates to GITHUB_OUTPUT; the project workflow then performs the explicit upload steps.
 */
export async function inspectRelease(options = {}) {
  const settings = releaseOptions(options)
  const checked = await checkedRelease(settings.env.CANDIDATE_RUN, settings)
  summarizeRelease(checked, settings.env.CANDIDATE_RUN)
  const candidate = readCandidate(checked)
  const { prerelease, npmTag } = releaseNpmTag(candidate.tag, candidate.env)

  let npmUpload = false
  if (!(await matchesNpmTarball(candidate))) {
    npmUpload = true
    const tags = await npmDistTags(candidate.manifest.name)
    const previous = tags?.[npmTag]
    if (previous && isOlderRelease(candidate.tag, previous)) {
      throw new Error(`Publishing ${candidate.tag} would move the ${npmTag} dist-tag backward from ${previous}`)
    }
  }

  const github = await inspectGithub(candidate, prerelease)
  const archive = shellPath(candidate.cwd, candidate.archivePath)
  const checksumPath = shellPath(candidate.cwd, candidate.digestPath)
  const githubAssets = [
    github.hasArchive ? null : archive,
    github.hasChecksum ? null : checksumPath,
  ].filter(Boolean)
  const githubCreate = !github.exists
  const githubUpload = githubCreate || githubAssets.length > 0
  const outputs = {
    tag: candidate.tag,
    version: candidate.manifest.version,
    prerelease: String(prerelease),
    npm_tag: npmTag,
    archive,
    checksum: checksumPath,
    npm_upload: String(npmUpload),
    github_create: String(githubCreate),
    github_assets: githubAssets.join(' '),
    github_upload: String(githubUpload),
  }
  writeOutputs(candidate.env, outputs)
  return {
    identity: candidate.identity,
    inventory: candidate.inventory,
    tag: candidate.tag,
    version: candidate.manifest.version,
    prerelease,
    npmTag,
    archivePath: candidate.archivePath,
    digestPath: candidate.digestPath,
    decisions: {
      npmUpload,
      githubCreate,
      githubArchive: !github.hasArchive,
      githubChecksum: !github.hasChecksum,
      githubUpload,
      githubAssets,
    },
    outputs,
  }
}

/**
 * Verify the npm version after the workflow's explicit publish step (or after inspection skipped it). Only a recorded
 * upload in this run tolerates the bounded 404 propagation backoff; a preexisting missing archive stays fatal.
 */
export async function verifyNpm(options = {}) {
  const { retryDelaysMs = defaultNpmRetryDelaysMs, wait = delay } = options
  const settings = releaseOptions(options)
  const uploaded = decisionFromEnv(settings.env, 'RELEASE_NPM_UPLOAD')
  const checked = await checkedRelease(settings.env.CANDIDATE_RUN, settings)
  const candidate = { manifest: checked.manifest, tag: checked.tag, bytes: readFileSync(checked.archivePath) }
  const ready = () => matchesNpmTarball(candidate, uploaded)
  let available = await ready()
  if (uploaded) {
    for (const ms of retryDelaysMs) {
      if (available) break
      await wait(ms)
      available = await ready()
    }
    if (!available) throw new Error('The exact npm version is not downloadable after publication; verify and resume with the original candidate')
  } else if (!available) {
    throw new Error('The npm version is not downloadable although inspection found an identical existing version; refusing to continue without a recorded upload')
  }
  summaryText(`- npm upload: ${uploaded ? 'published with trusted publishing' : 'skipped (same bytes)'}`, checked.env)
  summaryText('- npm download: identical to the candidate', checked.env)
  return { identity: checked.identity, inventory: checked.inventory, npm: { uploaded } }
}

/**
 * Re-read both published endpoints after the workflow's explicit npm and GitHub Release steps and compare every download
 * byte-for-byte with the original CI candidate.
 */
export async function verifyRelease(options = {}) {
  const settings = releaseOptions(options)
  const uploaded = decisionFromEnv(settings.env, 'RELEASE_GITHUB_UPLOAD')
  const checked = await checkedRelease(settings.env.CANDIDATE_RUN, settings)
  const candidate = readCandidate(checked)
  const { prerelease } = releaseNpmTag(candidate.tag, candidate.env)

  await inspectGithub(candidate, prerelease, { required: true })
  if (!(await matchesNpmTarball(candidate))) throw new Error('The npm version is missing after publication')

  summaryText(`- GitHub Release upload: ${uploaded ? 'uploaded missing assets' : 'skipped (same bytes)'}`, candidate.env)
  summaryText('- GitHub Release download: tarball and SHA256 identical to the candidate', candidate.env)
  summaryText('- DSH business probes: passed on the original archive in candidate CI; both downloads match that archive', candidate.env)
  return { identity: candidate.identity, inventory: candidate.inventory, github: { hasArchive: true, hasChecksum: true }, npm: { available: true } }
}

export { inspectGithub, matchesNpmTarball, tagCommit }
