import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

export const defaultRoot = process.cwd()
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const minRangePattern = /^>=\s*([^\s]+)$/
const defaultCiOptions = { dshRange: false, web: false }

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Validate a release SemVer string without a leading `v` or build metadata. */
export function releaseVersion(value) {
  if (typeof value !== 'string') throw new Error(`Expected a release SemVer string, got ${typeof value}`)
  const match = versionPattern.exec(value)
  if (!match || match[4]?.split('.').some((part) => /^0\d+$/.test(part))) {
    throw new Error(`Expected a release SemVer without v or build metadata: ${value}`)
  }
  return match
}

/** Parse a release SemVer string into comparable numeric and prerelease fields. */
export function parseSemver(value) {
  const match = releaseVersion(value)
  return {
    raw: value,
    major: BigInt(match[1]),
    minor: BigInt(match[2]),
    patch: BigInt(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

/** Compare two release SemVer strings according to SemVer 2.0.0 precedence. */
export function compareSemver(left, right) {
  const a = typeof left === 'string' ? parseSemver(left) : left
  const b = typeof right === 'string' ? parseSemver(right) : right
  for (const field of ['major', 'minor', 'patch']) {
    if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const limit = Math.min(a.prerelease.length, b.prerelease.length)
  const numeric = /^\d+$/
  for (let i = 0; i < limit; i++) {
    const x = a.prerelease[i]
    const y = b.prerelease[i]
    if (x === y) continue
    const xNum = numeric.test(x)
    const yNum = numeric.test(y)
    if (xNum && yNum) return BigInt(x) < BigInt(y) ? -1 : 1
    if (xNum !== yNum) return xNum ? -1 : 1
    return x < y ? -1 : 1
  }
  if (a.prerelease.length === b.prerelease.length) return 0
  return a.prerelease.length < b.prerelease.length ? -1 : 1
}

/** Return true when `next` precedes `existing` in SemVer order. */
export function isOlderRelease(next, existing) {
  return compareSemver(next, existing) < 0
}

/** Sort and deduplicate release SemVer strings in ascending SemVer order. */
export function sortUniqueSemver(versions, label = 'version list') {
  if (!Array.isArray(versions)) throw new Error(`Expected an array for ${label}`)
  const unique = new Map()
  for (const item of versions) {
    const parsed = parseSemver(item)
    if (!unique.has(parsed.raw)) unique.set(parsed.raw, parsed)
  }
  return [...unique.values()].sort(compareSemver).map((item) => item.raw)
}

/** Report every invalid option so read-only reviews need not stop at the first key. */
export function ciOptionIssues(manifest) {
  if (!isPlainObject(manifest)) return [{ field: 'manifest', expected: 'a plain object' }]
  if (manifest.dsh === undefined) return []
  if (!isPlainObject(manifest.dsh)) return [{ field: 'dsh', expected: 'an object' }]
  const { ci } = manifest.dsh
  if (ci === undefined) return []
  if (!isPlainObject(ci)) return [{ field: 'dsh.ci', expected: 'an object' }]
  const issues = Object.keys(ci).filter(key => !Object.hasOwn(defaultCiOptions, key)).map(key => ({ key }))
  for (const key of Object.keys(defaultCiOptions)) {
    if (ci[key] !== undefined && typeof ci[key] !== 'boolean') issues.push({ field: `dsh.ci.${key}`, expected: 'a boolean' })
  }
  return issues
}

export function readCiOptions(manifest) {
  const issues = ciOptionIssues(manifest)
  if (issues.length) {
    const { field, expected } = issues[0]
    if (!field) {
      const unknown = issues.filter(issue => !issue.field).map(issue => issue.key)
      throw new Error(`Unsupported dsh.ci key(s) in package.json: ${unknown.join(', ')}`)
    }
    if (field === 'manifest') throw new Error('Expected a plain object for package.json manifest')
    const label = field === 'dsh' ? 'dsh field' : field === 'dsh.ci' ? 'dsh.ci configuration' : field
    throw new Error(`Invalid ${label} in package.json: expected ${expected}`)
  }
  const ci = manifest.dsh?.ci
  return { dshRange: ci?.dshRange ?? defaultCiOptions.dshRange, web: ci?.web ?? defaultCiOptions.web }
}

/** Read the single exact `@deepseek-ai/dsh*` version declared in `devDependencies`. */
export function readTargetDshVersion(manifest) {
  const versions = new Set(
    Object.entries(manifest?.devDependencies ?? {})
      .filter(([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))
      .map(([, version]) => version),
  )
  if (versions.size === 0) {
    throw new Error('Missing @deepseek-ai/dsh* in devDependencies')
  }
  const [version] = versions
  if (versions.size !== 1) {
    throw new Error(`The @deepseek-ai/dsh* devDependencies must share one exact version (found ${[...versions].join(', ')})`)
  }
  releaseVersion(version)
  return version
}

/** Parse `engines.dsh` strictly in the `>=<exact-semver>` format. */
export function readMinimumDshVersion(manifest) {
  const raw = manifest?.engines?.dsh
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Missing engines.dsh in package.json')
  }
  const range = raw.trim()
  const match = minRangePattern.exec(range)
  if (!match) {
    throw new Error(`Unsupported engines.dsh range (expected >=<version>): ${range}`)
  }
  const min = parseSemver(match[1]).raw
  return { min, range }
}

/** Extract and validate endpoints `[B, T]` from a plugin `package.json` manifest. */
export function readDshEndpoints(manifest) {
  const target = readTargetDshVersion(manifest)
  const { min, range } = readMinimumDshVersion(manifest)
  if (compareSemver(min, target) > 0) {
    throw new Error(`Invalid DSH version interval: minimum ${min} exceeds target ${target}`)
  }
  return { min, target, range }
}

export function assertVersionList(versions, min, target) {
  parseSemver(min)
  parseSemver(target)
  if (compareSemver(min, target) > 0) throw new Error(`Invalid DSH matrix interval: minimum ${min} exceeds target ${target}`)
  if (!Array.isArray(versions) || !versions.length) throw new Error('Expected a non-empty version list')
  const seen = new Set()
  for (const [i, version] of versions.entries()) {
    parseSemver(version)
    if (seen.has(version)) throw new Error(`Duplicate versions: ${version}`)
    seen.add(version)
    if (compareSemver(version, min) < 0 || compareSemver(version, target) > 0) {
      throw new Error(`Out-of-range versions outside [${min}, ${target}]: ${version}`)
    }
    if (i && compareSemver(versions[i - 1], version) > 0) throw new Error('Version list is not sorted in ascending SemVer order')
  }
  if (!seen.has(min)) throw new Error(`Missing lower endpoint ${min}`)
  if (!seen.has(target)) throw new Error(`Missing target endpoint ${target}`)
}

function loadManifest(options = {}) {
  const { manifest, manifestPath, cwd = defaultRoot } = options
  if (manifest !== undefined) return manifest
  return JSON.parse(readFileSync(resolve(cwd, manifestPath ?? 'package.json'), 'utf8'))
}

export async function resolveDshVersionRange(options) {
  return (await import('./dsh-inventory.mjs')).resolveDshVersionRange(options)
}

/** Installation ranges do not opt a project into a version matrix. */
export function readTestEndpoints(manifest, { dshRange } = readCiOptions(manifest)) {
  if (dshRange) return readDshEndpoints(manifest)
  const target = readTargetDshVersion(manifest)
  const declared = manifest.engines?.dsh
  const range = typeof declared === 'string' ? declared.trim() || null : null
  return { min: target, target, range }
}

export async function resolveDshSelection(options = {}) {
  const manifest = loadManifest(options)
  const ci = readCiOptions(manifest)
  if (!ci.dshRange) {
    const endpoints = readTestEndpoints(manifest, ci)
    return { ...ci, ...endpoints, source: 'single-target', versions: [endpoints.target] }
  }
  const resolved = await resolveDshVersionRange({ ...options, manifest })
  return { ...ci, ...resolved, range: resolved.range ?? null }
}

export async function validateVersionInventory(options) {
  return (await import('./dsh-inventory.mjs')).validateVersionInventory(options)
}

function readJsonArg(value) {
  const trimmed = value.trim()
  const text = trimmed.startsWith('[') ? trimmed : readFileSync(resolve(trimmed), 'utf8')
  return JSON.parse(text)
}

export async function runVersionsCli(args = process.argv.slice(2), { cwd = defaultRoot, env = process.env } = {}) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      manifest: { type: 'string' },
      min: { type: 'string' },
      target: { type: 'string' },
      published: { type: 'string' },
      verify: { type: 'string' },
    },
  })
  const published = values.published !== undefined ? readJsonArg(values.published) : undefined
  const baseOptions = {
    cwd,
    env,
    manifestPath: values.manifest,
    min: values.min,
    target: values.target,
    published,
  }
  const result = values.verify !== undefined
    ? await validateVersionInventory({ ...baseOptions, versions: readJsonArg(values.verify) })
    : (values.min !== undefined || values.target !== undefined)
        ? await resolveDshVersionRange(baseOptions)
        : await resolveDshSelection(baseOptions)
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  return result
}
if (import.meta.main) {
  runVersionsCli().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
