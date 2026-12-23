import { readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { read } from './commands.mjs'
import { assertVersionList, compareSemver, defaultRoot, readCiOptions, readTestEndpoints, releaseVersion, validateVersionInventory } from './dsh-versions.mjs'
import { defaultBaseline, isPlainObject, digest, json, shaPattern, repoPaths, dshVersion, expectedCommit, dshTarget, baselineRequiredFromEnv } from './project.mjs'

export const hostedPlatforms = [
  { runner: 'ubuntu-26.04', platform: 'linux', arch: 'x64' },
  { runner: 'ubuntu-26.04-arm', platform: 'linux', arch: 'arm64' },
  { runner: 'windows-2025', platform: 'win32', arch: 'x64' },
  { runner: 'windows-11-arm', platform: 'win32', arch: 'arm64' },
  { runner: 'macos-26-intel', platform: 'darwin', arch: 'x64' },
  { runner: 'macos-26', platform: 'darwin', arch: 'arm64' },
]
export const intermediatePlatforms = [
  { runner: 'ubuntu-26.04', platform: 'linux', arch: 'x64' },
  { runner: 'windows-2025', platform: 'win32', arch: 'x64' },
]
export const webPlatform = { runner: 'ubuntu-26.04', platform: 'linux', arch: 'x64' }
export const MAX_MATRIX_JOBS = 256
export const MAX_OUTPUT_BYTES = 900_000

// Project policy defaults. A project that needs range verification or Web E2E overrides these.
const defaultDshRange = false
const defaultWeb = false
// The workflow declares project policy. Visibility alone does not identify a long-term private project.
export function planForEvent(selection, env) {
  const mode = env.CI_PROJECT_MODE ?? 'standard'
  if (!['standard', 'private'].includes(mode)) throw new Error(`Unknown CI project mode: ${mode}`)
  const privateRepo = env.CI_REPOSITORY_PRIVATE === 'true'
  if (mode === 'private' && !privateRepo) throw new Error('Long-term private mode requires a private repository')
  const daily = env.GITHUB_EVENT_NAME === 'pull_request' || (env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF_TYPE === 'branch')
  const plan = planDshMatrix({ ...selection, minimumNode: env.CI_MINIMUM_NODE, compact: privateRepo && (mode === 'private' || daily) })
  if (env.CI_SIMPLE !== 'true') return plan
  if (plan.webEnabled || plan.dshRange || plan.baseline || baselineRequiredFromEnv(env)) {
    throw new Error('Use the full workflow for Web, DSH ranges or minimum Node checks')
  }
  return { ...plan, simple: true }
}

/** Build native and independent Linux Web jobs from the same ordered versions. */
export function planDshMatrix({
  min,
  target,
  versions,
  dshRange = defaultDshRange,
  web = defaultWeb,
  minimumNode,
  compact = false,
  maxMatrixJobs = MAX_MATRIX_JOBS,
}) {
  assertVersionList(versions, min, target)
  if (!dshRange && (versions.length !== 1 || min !== target)) {
    throw new Error('Single-version CI mode requires exactly one target DSH version')
  }

  const native = versions.flatMap(version => {
    const endpoint = version === min || version === target
    const targets = endpoint && !compact ? hostedPlatforms : intermediatePlatforms
    return targets.map(entry => ({ version, ...entry }))
  })
  const webMatrix = web ? versions.map(version => ({ version, ...webPlatform })) : []

  if (native.length > maxMatrixJobs) {
    throw new Error(`Native probe matrix requires ${native.length} jobs across ${versions.length} DSH versions, exceeding platform capacity (${maxMatrixJobs}); refusing to silently truncate`)
  }
  if (webMatrix.length > maxMatrixJobs) {
    throw new Error(`Web E2E matrix requires ${webMatrix.length} jobs across ${versions.length} DSH versions, exceeding platform capacity (${maxMatrixJobs}); refusing to silently truncate`)
  }

  return {
    dshRange: Boolean(dshRange),
    webEnabled: Boolean(web),
    min,
    target,
    versions: [...versions],
    native,
    web: webMatrix,
    ...(minimumNode ? { baseline: { version: min, runner: 'ubuntu-26.04', platform: 'linux', arch: 'x64', nodeVersion: minimumNode } } : {}),
  }
}

/** Expand the exact expected GitHub Actions jobs for a matrix plan. */
export function expectedCiJobs(plan, { baseline = defaultBaseline } = {}) {
  const baselineName = plan.baseline?.nodeVersion
    ? `Minimum DSH archive probe (ubuntu-26.04, DSH ${plan.min}, Node ${plan.baseline.nodeVersion})`
    : 'Minimum DSH archive probe (ubuntu-26.04)'
  return [
    { name: 'Candidate archive', taskType: 'candidate', runner: 'ubuntu-26.04', dshVersion: plan.target, required: true },
    ...['ubuntu-26.04', 'windows-2025'].flatMap((runner) => [
      { name: `Full tests (${runner})`, taskType: 'tests', runner, dshVersion: plan.target, required: true },
      { name: `Git source (${runner})`, taskType: 'source', runner, dshVersion: plan.target, required: true },
    ]),
    ...plan.native.map((entry) => ({
      name: `Archive probe (${entry.runner}, DSH ${entry.version})`,
      taskType: 'consume',
      runner: entry.runner,
      dshVersion: entry.version,
      required: true,
    })),
    ...plan.web.map((entry) => ({
      name: `Web E2E (${entry.runner}, DSH ${entry.version})`,
      taskType: 'web',
      runner: entry.runner,
      dshVersion: entry.version,
      required: true,
    })),
    ...(!plan.simple || baseline ? [{
      name: baselineName,
      taskType: 'baseline',
      runner: 'ubuntu-26.04',
      dshVersion: plan.min,
      ...(plan.baseline?.nodeVersion ? { nodeVersion: plan.baseline.nodeVersion } : {}),
      required: Boolean(baseline),
    }] : []),
    { name: 'Required checks', taskType: 'summary', runner: 'ubuntu-26.04', dshVersion: plan.target, required: true, isSummary: true },
  ]
}

/** Check an independently recorded digest before reading or installing an archive. */
export async function verifyArchive(tgz, sha256, { cwd = defaultRoot } = {}) {
  if (!tgz || !/^[0-9a-f]{64}$/i.test(sha256 ?? '')) throw new Error('Expected an archive and its recorded SHA-256')
  const archive = realpathSync(resolve(cwd, tgz))
  if (digest(archive) !== sha256.toUpperCase()) throw new Error('Archive does not match the supplied SHA-256')
  const packed = await readPackedManifest(archive)
  if (packed.name !== repoPaths(cwd).manifest.name) throw new Error('Archive belongs to a different package')
  return { archive, packed, sha256: sha256.toUpperCase() }
}

export async function readPackedManifest(archivePath) {
  return JSON.parse(await read('read the packed package.json', 'tar', ['-xOf', archivePath, 'package/package.json']))
}

export function assertManifestsMatch(expectedManifest, packed) {
  if (packed?.name !== expectedManifest?.name || packed?.version !== expectedManifest?.version) {
    throw new Error('The packed package.json does not match the expected package name and version')
  }
  const expectedCi = readCiOptions(expectedManifest)
  const packedCi = readCiOptions(packed)
  if (expectedCi.dshRange !== packedCi.dshRange || expectedCi.web !== packedCi.web) {
    throw new Error(
      `Packed CI options (dshRange=${packedCi.dshRange}, web=${packedCi.web}) do not match manifest (dshRange=${expectedCi.dshRange}, web=${expectedCi.web})`,
    )
  }
  const expected = readTestEndpoints(expectedManifest, expectedCi)
  const actual = readTestEndpoints(packed, packedCi)
  if (packedCi.dshRange) {
    if (actual.min !== expected.min || actual.target !== expected.target || actual.range !== expected.range) {
      throw new Error(`Packed DSH endpoints [${actual.min}, ${actual.target}] do not match manifest [${expected.min}, ${expected.target}]`)
    }
  } else if (expected.target !== actual.target) {
    throw new Error(`Packed target DSH version ${actual.target} does not match manifest ${expected.target}`)
  }
  return { ci: packedCi, ...actual }
}

export function candidateFiles({ cwd, manifestFile, archivePath, digestPath, identityPath }) {
  const paths = repoPaths(cwd, manifestFile)
  return {
    manifest: paths.manifest,
    archivePath: archivePath ?? paths.archive,
    digestPath: digestPath ?? paths.digestFile,
    identityPath: identityPath ?? paths.identityFile,
  }
}

export async function verifyCandidate(options = {}) {
  return verifyCandidateFiles(candidateFiles(options), options.commit)
}

async function verifyCandidateFiles({ manifest, archivePath, digestPath, identityPath }, commit = expectedCommit()) {
  const identity = json(identityPath)
  if (identity.name !== manifest.name || (manifest.version && identity.version !== manifest.version) ||
      typeof identity.version !== 'string' || !shaPattern.test(identity.commit) || (commit && identity.commit !== commit)) {
    throw new Error('The candidate does not identify the expected package and source commit')
  }
  if (digest(archivePath) !== identity.sha256 || identity.sha256 !== readFileSync(digestPath, 'utf8').trim()) {
    throw new Error('The candidate archive does not match its recorded SHA-256')
  }
  const packed = await readPackedManifest(archivePath)
  if (packed.name !== identity.name || packed.version !== identity.version) throw new Error('The packed package.json does not match the candidate')
  return { identity, packed }
}

function candidateTargets({ dshRange, min, target }) {
  return { mode: dshRange ? 'range' : 'single', dshRange, min, target }
}

const matrixCounts = plan => ({ nativeCount: plan.native.length, webCount: plan.web.length })

/** Store only the input selection and counts. Consumers always reconstruct the expected jobs. */
export function candidateMetadata(selection, env) {
  const { web, range, source, versions } = selection
  const plan = planForEvent(selection, env)
  return { web, dsh: { ...candidateTargets(selection), range, source, versions }, matrix: matrixCounts(plan) }
}

function candidateSelection(identity, packed, expectedManifest) {
  const endpoints = assertManifestsMatch(expectedManifest ?? packed, packed)
  const { ci } = endpoints
  const recorded = identity?.dsh
  const targets = candidateTargets({ ...ci, ...endpoints })
  if (!isPlainObject(recorded) || !Array.isArray(recorded.versions) ||
      Object.entries(targets).some(([field, value]) => recorded[field] !== value)) {
    throw new Error('Candidate metadata is missing valid DSH endpoints or version inventory')
  }
  if (typeof identity.web !== 'boolean' || identity.web !== ci.web) {
    throw new Error(`Candidate metadata web flag (${identity.web}) does not match manifest (${ci.web})`)
  }

  return { ci, endpoints, versions: recorded.versions }
}

function candidatePlan(identity, { ci, endpoints, versions }, env) {
  const plan = planForEvent({ ...ci, min: endpoints.min, target: endpoints.target, versions }, env)
  const { nativeCount, webCount } = matrixCounts(plan)
  if (!isPlainObject(identity.matrix) || identity.matrix.nativeCount !== nativeCount || identity.matrix.webCount !== webCount) {
    throw new Error(
      `Candidate matrix counts (${identity.matrix?.nativeCount}/${identity.matrix?.webCount}) do not match validated plan (${plan.native.length}/${plan.web.length})`,
    )
  }
  return plan
}

/**
 * Re-verify the candidate's DSH version inventory, opt-in flags, and matrix plan from its packed
 * `package/package.json` against the authoritative official registry (never trusting `candidate.json` alone).
 */
export async function verifyCandidateInventory({
  identity,
  packed,
  expectedManifest,
  env = process.env,
  fetchPublished,
  published,
  cwd = defaultRoot,
} = {}) {
  const selection = candidateSelection(identity, packed, expectedManifest)
  if (selection.ci.dshRange) {
    await validateVersionInventory({ manifest: packed, versions: selection.versions, cwd, env, published, fetchPublished })
  }
  return { ...selection, plan: candidatePlan(identity, selection, env) }
}

async function verifyCandidateWithInventory(options = {}) {
  const { env = process.env, commit = expectedCommit(env), cwd, fetchPublished, published } = options
  const files = candidateFiles(options)
  const { identity, packed } = await verifyCandidateFiles(files, commit)
  const inventory = await verifyCandidateInventory({ identity, packed, expectedManifest: files.manifest, cwd, env, fetchPublished, published })
  return { identity, packed, inventory }
}

function assertExpectedRunnerEnv(env = process.env) {
  const { EXPECTED_PLATFORM, EXPECTED_ARCH, EXPECTED_NODE_VERSION } = env
  if (EXPECTED_PLATFORM && (process.platform !== EXPECTED_PLATFORM || process.arch !== EXPECTED_ARCH)) {
    throw new Error(`Expected ${EXPECTED_PLATFORM}/${EXPECTED_ARCH}, got ${process.platform}/${process.arch}`)
  }
  if (EXPECTED_NODE_VERSION && process.versions.node !== EXPECTED_NODE_VERSION) {
    throw new Error(`Expected Node ${EXPECTED_NODE_VERSION}, got ${process.versions.node}`)
  }
}

function assertTargetInsideCandidate({ ci, endpoints, versions }, targetVersion, { baselineProbe, requireWeb }) {
  const { min, target } = endpoints
  if (requireWeb && !ci.web) {
    throw new Error('Web probe was invoked for a candidate without dsh.ci.web enabled in package.json')
  }

  releaseVersion(targetVersion)
  if (baselineProbe) {
    if (compareSemver(targetVersion, target) > 0) {
      throw new Error(`Baseline DSH ${targetVersion} exceeds candidate target ${target}`)
    }
    if (ci.dshRange && compareSemver(min, targetVersion) > 0) {
      throw new Error(`Baseline DSH ${targetVersion} precedes candidate minimum ${min}`)
    }
    return
  }

  if (compareSemver(min, targetVersion) > 0 || compareSemver(targetVersion, target) > 0) {
    throw new Error(`Target DSH ${targetVersion} lies outside candidate [${min}, ${target}]`)
  }
  if (!versions.includes(targetVersion)) {
    throw new Error(`Target DSH ${targetVersion} is missing from candidate inventory [${versions.join(', ')}]`)
  }
}

async function prepareConsumeTarget({ cwd = defaultRoot, env = process.env, baselineProbe = false, requireWeb = false } = {}) {
  const files = candidateFiles({ cwd })
  const { identity, packed } = await verifyCandidateFiles(files, expectedCommit(env))
  const selection = candidateSelection(identity, packed, files.manifest)
  candidatePlan(identity, selection, env)
  assertExpectedRunnerEnv(env)
  const targetVersion = dshTarget(files.manifest, env)
  assertTargetInsideCandidate(selection, targetVersion, { baselineProbe, requireWeb })
  return { identity, packed, targetVersion }
}

export { verifyCandidateWithInventory, prepareConsumeTarget }
