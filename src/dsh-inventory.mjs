import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { read } from './commands.mjs'
import { defaultRoot, compareSemver, parseSemver, readDshEndpoints, readMinimumDshVersion, readTargetDshVersion, sortUniqueSemver, assertVersionList } from './dsh-versions.mjs'

/** Fetch official published versions of `@deepseek-ai/dsh` directly from the npm registry HTTP API. */
export async function fetchPublishedDshVersionsFromRegistry({
  packageName = '@deepseek-ai/dsh',
  registry = 'https://registry.npmjs.org',
  fetchImpl = fetch,
} = {}) {
  const base = registry.replace(/\/+$/, '')
  const url = `${base}/${encodeURIComponent(packageName)}`
  const response = await fetchImpl(url, {
    headers: { Accept: 'application/vnd.npm.install-v1+json, application/json' },
    signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok) {
    throw new Error(`Registry query for ${packageName} failed: HTTP ${response.status}`)
  }
  let payload
  try {
    payload = await response.json()
  } catch (error) {
    throw new Error(`Invalid JSON from npm registry for ${packageName}: ${error.message}`)
  }
  const versions = payload?.versions && typeof payload.versions === 'object'
    ? Object.keys(payload.versions)
    : []
  if (versions.length === 0) {
    throw new Error(`Published version list for ${packageName} from registry is empty or invalid`)
  }
  return versions
}

/**
 * Fetch official published versions of `@deepseek-ai/dsh` via `pnpm view`, falling back to
 * the official npm registry HTTP API when `pnpm` is absent from PATH.
 */
export async function fetchPublishedDshVersions({
  packageName = '@deepseek-ai/dsh',
  cwd = defaultRoot,
  env = process.env,
  registry = 'https://registry.npmjs.org',
  fetchImpl,
} = {}) {
  const queryEnv = Object.fromEntries(
    Object.entries(env).filter(([key]) => !/^(?:npm|pnpm)_config_.*registry$/i.test(key)),
  )
  queryEnv.npm_config_update_notifier = 'false'
  queryEnv.npm_config_loglevel = 'error'
  queryEnv.npm_config_registry = registry
  queryEnv.PNPM_CONFIG_REGISTRY = registry
  queryEnv.NO_UPDATE_NOTIFIER = '1'
  let raw
  try {
    raw = await read(
      `list published ${packageName} versions`,
      'pnpm',
      ['view', packageName, 'versions', '--json', '--registry', registry, '--ignore-workspace'],
      {
        cwd,
        env: queryEnv,
        quiet: true,
      },
    )
  } catch (error) {
    if (error?.code === 'ENOENT' || /\bpnpm was not found\b/i.test(error?.message ?? '')) {
      return fetchPublishedDshVersionsFromRegistry({ packageName, registry, fetchImpl })
    }
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Invalid JSON from pnpm view ${packageName} versions: ${error.message}`)
  }
  const list = typeof parsed === 'string' ? [parsed] : parsed
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`Published version list for ${packageName} is empty or invalid`)
  }
  return list
}

function resolveEndpoints(options = {}) {
  const { manifest, manifestPath, min, target, cwd = defaultRoot } = options
  const loadedManifest = manifest ?? (min !== undefined && target !== undefined
    ? undefined
    : JSON.parse(readFileSync(resolve(cwd, manifestPath ?? 'package.json'), 'utf8')))

  let resolvedMin = min
  let resolvedTarget = target
  let range
  if (loadedManifest !== undefined) {
    if (resolvedMin === undefined && resolvedTarget === undefined) {
      return readDshEndpoints(loadedManifest)
    }
    if (resolvedMin === undefined) {
      const lower = readMinimumDshVersion(loadedManifest)
      resolvedMin = lower.min
      range = lower.range
    }
    if (resolvedTarget === undefined) {
      resolvedTarget = readTargetDshVersion(loadedManifest)
    }
  }
  if (typeof resolvedMin !== 'string' || !resolvedMin) {
    throw new Error('Missing lower endpoint B')
  }
  if (typeof resolvedTarget !== 'string' || !resolvedTarget) {
    throw new Error('Missing target endpoint T')
  }
  parseSemver(resolvedMin)
  parseSemver(resolvedTarget)
  if (compareSemver(resolvedMin, resolvedTarget) > 0) {
    throw new Error(`Invalid DSH version interval: minimum ${resolvedMin} exceeds target ${resolvedTarget}`)
  }
  return { min: resolvedMin, target: resolvedTarget, range }
}

/**
 * Resolve all DSH versions in the closed interval `[B, T]` (including prereleases),
 * sorted ascending and deduplicated. Equal endpoints return `[T]` without network access
 * unless an explicit `published` list is injected to verify against.
 */
export async function resolveDshVersionRange(options = {}) {
  const { published, fetchPublished, packageName = '@deepseek-ai/dsh', cwd = defaultRoot, env = process.env } = options
  const { min, target, range } = resolveEndpoints(options)

  if (published === undefined && fetchPublished === undefined && min === target) {
    return { min, target, range, source: 'equal-endpoints', versions: [target] }
  }

  const rawPublished = published !== undefined
    ? published
    : await (fetchPublished ? fetchPublished() : fetchPublishedDshVersions({ packageName, cwd, env }))

  const sortedPublished = sortUniqueSemver(rawPublished, `published ${packageName} versions`)
  const known = new Set(sortedPublished)
  if (!known.has(min)) {
    throw new Error(`Missing lower endpoint ${min} in published ${packageName} versions`)
  }
  if (!known.has(target)) {
    throw new Error(`Missing target endpoint ${target} in published ${packageName} versions`)
  }

  const versions = sortedPublished.filter((version) =>
    compareSemver(min, version) <= 0 && compareSemver(version, target) <= 0)
  return {
    min,
    target,
    range,
    source: published !== undefined ? 'injected' : 'registry',
    versions,
  }
}

/**
 * Validate a candidate DSH version list against `[B, T]` and the authoritative published
 * release list (resolved via `published`, `fetchPublished`, or `pnpm view`).
 */
export async function validateVersionInventory(options = {}) {
  const { versions, published, fetchPublished, packageName = '@deepseek-ai/dsh', cwd = defaultRoot, env = process.env } = options
  const { min, target, range } = resolveEndpoints(options)
  assertVersionList(versions, min, target)
  const { versions: expected } = await resolveDshVersionRange({ min, target, published, fetchPublished, packageName, cwd, env })
  const known = new Set(expected)
  const seen = new Set(versions)
  const unexpected = versions.filter(item => !known.has(item))
  const missing = expected.filter(item => !seen.has(item))
  if (unexpected.length) throw new Error(`Unpublished or unexpected versions: ${unexpected.join(', ')}`)
  if (missing.length) throw new Error(`Missing intermediate versions in [${min}, ${target}]: ${missing.join(', ')}`)
  return { min, target, range, versions: [...versions] }
}
