import { sanitizeDiagnosticText } from './commands.mjs'

export const WATCH_STATUSES = ['passed', 'not_run', 'host_blocked', 'drift', 'plugin_failed']
export const platforms = [
  ['ubuntu-26.04', 'linux', 'x64'],
  ['windows-2025', 'win32', 'x64'],
]
const FAILURE_PRECEDENCE = ['host_blocked', 'plugin_failed', 'drift', 'not_run']
export const CHANNEL_COLUMNS = [
  ['host', 'Official host'],
  ['published', 'Original published artifact'],
  ['source', 'Source rebuild'],
  ['drift', 'Drift'],
]
export const host = 'Official DSH host'
export const driftGroup = 'Drift checks'
const knownChannels = new Set(CHANNEL_COLUMNS.map(([name]) => name))

export const watchSourceKey = (source) => (source === 'main' ? 'main' : `tag:${source}`)
export function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

const present = value => typeof value === 'string' && value.length > 0
const matches = (record, identity) => isPlainObject(record) && Object.entries(identity).every(([key, value]) => record[key] === value)
const resumed = record => record.resumed === true || record.resumedFromCheckpoint === true

export function platformIdentity({ version, commit, source, packageName, packageVersion }, runner) {
  return { version, commit, source, packageName, packageVersion, runner }
}

export function sourceRecordIdentityMatches(record, { source, sourceKey, packageName, packageVersion }) {
  return matches(record, { source, sourceKey, packageName, packageVersion })
}

function expectedChecks(spec) {
  if (!isPlainObject(spec) || !Object.keys(spec).length) return
  const groups = new Map()
  for (const [title, names] of Object.entries(spec)) {
    if (!title.trim() || !Array.isArray(names) || !names.length) return
    const unique = new Set(names)
    if (unique.size !== names.length || [...unique].some(name => !present(name) || !name.trim())) return
    groups.set(title, unique)
  }
  return groups
}

function channelIdentityValid(key, ch, { commit, packageName, packageVersion, source } = {}) {
  if (!isPlainObject(ch)) return false
  if (key === 'published') {
    if (!present(packageName) || !present(packageVersion)) return false
    if (ch.packageName !== packageName) return false
    if (ch.requestedVersion !== packageVersion) return false
    if (source === 'main' || ch.version !== packageVersion || ch.usedLatestFallback !== undefined) return false
    if (!isSha256Digest(ch.sha256)) return false
    if (ch.expectedSha256 !== undefined) {
      if (!isSha256Digest(ch.expectedSha256)) return false
      if (ch.expectedSha256.toLowerCase() !== ch.sha256.toLowerCase()) return false
    }
    return true
  }
  if (key === 'source') {
    if (!present(commit)) return false
    if (ch.commit !== commit) return false
    if (ch.packageName !== undefined && ch.packageName !== packageName) return false
    if (ch.packageVersion !== undefined && ch.packageVersion !== packageVersion) return false
    if (ch.version !== undefined && ch.version !== packageVersion) return false
    return isSha256Digest(ch.sha256)
  }
  return true
}

function normalizeStatus(status, fallback = 'plugin_failed') {
  if (status === undefined || status === null) return fallback
  const text = String(status).trim().toLowerCase()
  if (!text) return fallback
  if (text === 'passed') return 'passed'
  if (text === 'host_blocked') return 'host_blocked'
  if (text === 'plugin_failed' || text === 'failed') return 'plugin_failed'
  if (text === 'drift') return 'drift'
  if (text === 'not_run' || text === 'not run') return 'not_run'
  return fallback
}

function pickWorstFailure(statuses, fallback = 'plugin_failed') {
  for (const status of FAILURE_PRECEDENCE) {
    if (statuses.includes(status)) return status
  }
  return fallback
}

function checkStatus(check, fallback = 'plugin_failed') {
  if (!String(check?.status ?? '').trim()) return 'not_run'
  const status = normalizeStatus(check.status, fallback)
  return status === 'passed' && check.passed === false ? fallback : status
}

function sanitizeChecks(checks) {
  if (!Array.isArray(checks)) return []
  return checks.map((entry) => ({
    name: String(entry?.name ?? 'Unnamed check'),
    status: String(entry?.status ?? '').trim() ? String(entry.status) : 'not_run',
    ...(entry?.passed !== undefined ? { passed: Boolean(entry.passed) } : {}),
    detail: sanitizeDiagnosticText(String(entry?.detail ?? '')).replace(/[\r\n]+/g, ' ').slice(0, 500),
  }))
}

function sanitizeGroup(group) {
  return {
    title: String(group?.title ?? 'Checks'),
    ...(group?.status !== undefined ? { status: String(group.status) } : {}),
    checks: sanitizeChecks(group?.checks),
  }
}

function evaluateChannel(ch, failureStatus = 'plugin_failed') {
  if (!isPlainObject(ch)) return { status: failureStatus, passed: false }
  const nonPassed = []
  if (ch.status !== undefined) {
    const declared = normalizeStatus(ch.status, failureStatus)
    if (declared !== 'passed') nonPassed.push(declared)
  }
  if (ch.checks !== undefined) {
    if (!Array.isArray(ch.checks) || !ch.checks.length) {
      nonPassed.push('not_run')
    } else {
      for (const item of ch.checks) {
        if (!isPlainObject(item)) {
          nonPassed.push(failureStatus)
          continue
        }
        const status = checkStatus(item, failureStatus)
        if (status !== 'passed') nonPassed.push(status)
      }
    }
  }
  if (ch.passed !== undefined) {
    if (typeof ch.passed !== 'boolean') nonPassed.push(failureStatus)
    else if (ch.passed === false && !nonPassed.length) nonPassed.push(failureStatus)
  } else if (ch.status === undefined && !Array.isArray(ch.checks)) {
    nonPassed.push('not_run')
  }
  if (nonPassed.length) {
    return { status: pickWorstFailure(nonPassed, failureStatus), passed: false }
  }
  return { status: 'passed', passed: true }
}

function normalizeChannels(rawChannels, context, expectedGroups) {
  if (rawChannels !== undefined && !isPlainObject(rawChannels)) {
    return { channels: undefined, channelFailures: ['plugin_failed'] }
  }
  const raw = rawChannels ?? {}
  const out = {}
  const channelFailures = []

  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    if (!knownChannels.has(key)) {
      const extraEval = evaluateChannel(value, 'plugin_failed')
      if (!extraEval.passed) channelFailures.push(extraEval.status)
      continue
    }
    const ch = isPlainObject(value) ? value : {}
    const defaultFailure = key === 'host' ? 'host_blocked' : key === 'drift' ? 'drift' : 'plugin_failed'
    let evaluated = evaluateChannel(value, defaultFailure)
    if ((key === 'published' && context.source === 'main') || (evaluated.passed && !channelIdentityValid(key, ch, context))) {
      evaluated = { status: 'plugin_failed', passed: false }
    }
    if (!evaluated.passed) channelFailures.push(evaluated.status)
    if (key === 'host' || key === 'drift') {
      out[key] = evaluated
    } else if (key === 'published') {
      out.published = {
        ...evaluated,
        packageName: ch.packageName ?? context.packageName,
        version: ch.version ?? context.packageVersion,
        requestedVersion: ch.requestedVersion ?? context.packageVersion,
        sha256: ch.sha256 ?? null,
        ...(ch.expectedSha256 !== undefined ? { expectedSha256: ch.expectedSha256 } : {}),
      }
    } else if (key === 'source') {
      out.source = {
        ...evaluated,
        commit: ch.commit ?? context.commit,
        sha256: ch.sha256 ?? null,
        ...(ch.packageName !== undefined ? { packageName: ch.packageName } : {}),
        ...(ch.packageVersion !== undefined ? { packageVersion: ch.packageVersion } : {}),
        ...(ch.version !== undefined ? { version: ch.version } : {}),
      }
    }
  }

  const required = context.source === 'main' ? ['source'] : ['published', 'source']
  if (expectedGroups?.[host]) required.push('host')
  if (expectedGroups?.[driftGroup]) required.push('drift')
  if (context.source && context.source !== 'main' && context.source !== context.packageVersion) channelFailures.push('plugin_failed')
  for (const key of required) {
    if (raw[key] === undefined) channelFailures.push('not_run')
  }
  if (!Object.keys(out).length && !channelFailures.length) channelFailures.push('not_run')
  return {
    channels: Object.keys(out).length ? out : undefined,
    channelFailures,
  }
}

// Match the exact set of declared checks, regardless of report order. Each set belongs to this evaluation.
function groupFailures(groups, expectedGroups) {
  const remaining = expectedChecks(expectedGroups)
  const failures = remaining ? [] : ['plugin_failed']
  for (const group of groups) {
    if (!isPlainObject(group)) {
      failures.push('plugin_failed')
      continue
    }
    const { title, checks, status, passed } = group
    const names = remaining?.get(title)
    if (!names) failures.push('plugin_failed') // Unexpected or repeated group.
    remaining?.delete(title)
    if (status !== undefined) {
      const declared = normalizeStatus(status)
      if (declared !== 'passed') failures.push(declared)
    }
    if (passed !== undefined && passed !== true && passed !== checks?.length) failures.push('plugin_failed')
    if (!Array.isArray(checks) || !checks.length) {
      failures.push('not_run')
      continue
    }
    for (const check of checks) {
      if (!isPlainObject(check)) {
        failures.push('plugin_failed')
        continue
      }
      if (!names?.delete(check.name)) failures.push('plugin_failed')
      const state = checkStatus(check)
      if (state !== 'passed') failures.push(state)
      else if (check.passed !== undefined && check.passed !== true) failures.push('plugin_failed')
    }
    if (names?.size) failures.push('not_run')
  }
  if (remaining?.size) failures.push('not_run')
  return failures
}

function evidenceMatchesExpected(evidence, expectedGroups) {
  if (!Array.isArray(evidence?.groups) || !evidence.groups.length) return false
  const { groups, groupCount, checkCount, passedCount } = evidence
  if (groupCount !== groups.length || passedCount !== checkCount) return false
  let total = 0
  for (const group of groups) {
    if (!Array.isArray(group?.checks) || group.passed !== group.checks.length || group.status !== 'passed') return false
    total += group.checks.length
  }
  return total === checkCount && groupFailures(groups, expectedGroups).length === 0
}

export function classifyResult(rawResult, { expectedGroups, ...identity }) {
  if (!isPlainObject(rawResult) || !Array.isArray(rawResult.groups) || !rawResult.groups.length) {
    throw new Error('checkCandidate returned no result groups')
  }

  const failures = groupFailures(rawResult.groups, expectedGroups)
  const { channels, channelFailures } = normalizeChannels(rawResult.channels, identity, expectedGroups)
  failures.push(...channelFailures)
  if (resumed(rawResult)) failures.push('plugin_failed')

  const outcomeFlag = rawResult.outcome === undefined ? undefined : normalizeStatus(rawResult.outcome)
  if (outcomeFlag && outcomeFlag !== 'passed') failures.push(outcomeFlag)
  if (rawResult.passed === undefined) {
    if (outcomeFlag !== 'passed') failures.push('plugin_failed')
  } else if (typeof rawResult.passed !== 'boolean' || (!rawResult.passed && (outcomeFlag === 'passed' || !failures.length))) {
    failures.push('plugin_failed')
  }

  const outcome = failures.length ? pickWorstFailure(failures) : 'passed'
  const passed = outcome === 'passed'

  return {
    outcome,
    passed,
    ...(channels ? { channels } : {}),
    groups: rawResult.groups.map(sanitizeGroup),
  }
}

export function buildEvidenceSummary(groups) {
  if (!Array.isArray(groups) || !groups.length) return undefined
  const summary = { groupCount: groups.length, checkCount: 0, passedCount: 0, groups: [] }
  for (const group of groups) {
    if (!isPlainObject(group) || !Array.isArray(group.checks) || !group.checks.length) return undefined
    const checks = Array.from(group.checks, check => ({
      name: String(check?.name ?? 'Unnamed check'), status: checkStatus(check),
    }))
    const passed = checks.filter(check => check.status === 'passed').length
    const status = group.status !== undefined ? normalizeStatus(group.status) : passed === checks.length ? 'passed' : 'plugin_failed'
    summary.checkCount += checks.length
    summary.passedCount += passed
    summary.groups.push({ title: String(group.title ?? 'Checks'), status, checks, passed })
  }
  return summary
}

function isSha256Digest(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)
}

export function publishedDigestsConsistent(records, source) {
  const digests = new Set()
  for (const record of records) {
    const published = record?.channels?.published
    if (isPlainObject(published) && published.passed === true) {
      if (!isSha256Digest(published.sha256)) return false
      digests.add(published.sha256.toLowerCase())
    } else if (source !== 'main') return false
  }
  return digests.size <= 1
}

function hasValidatedPassingEvidence(record, identity, expectedGroups) {
  if (!matches(record, identity) || !Object.values(identity).every(present)) return false
  if (record.passed !== true || record.outcome !== 'passed' || record.executionFailure || resumed(record)) return false
  if (record.groups !== undefined && !Array.isArray(record.groups)) return false
  if (record.groups?.length && groupFailures(record.groups, expectedGroups).length) return false
  const { channels, channelFailures } = normalizeChannels(record.channels, identity, expectedGroups)
  return !!channels && !channelFailures.length && evidenceMatchesExpected(record.evidence, expectedGroups)
}

// History guides selection only. Validate every stored runner, including any extras, against its own snapshot.
export function hasValidatedSourcePass(record, identity, getExpectedGroups) {
  if (!sourceRecordIdentityMatches(record, identity) || record.commit !== identity.commit) return false
  if (record.passed !== true || record.outcome !== 'passed' || !isPlainObject(record.platforms)) return false
  if (record.version !== identity.version) return false
  const required = platforms.map(([runner]) => runner)
  for (const runner of new Set([...Object.keys(record.platforms), ...required])) {
    if (!hasValidatedPassingEvidence(record.platforms[runner], platformIdentity(identity, runner), getExpectedGroups())) return false
  }
  return publishedDigestsConsistent(required.map(runner => record.platforms[runner]), identity.source)
}

export function hasSelfValidatedSourcePass(record, mapKey, issueVersion, getExpectedGroups) {
  if (!isPlainObject(record) || !present(record.source)) return false
  const { source, sourceKey } = record
  if (sourceKey !== watchSourceKey(source) || mapKey !== sourceKey) return false
  if (source !== 'main' && record.packageVersion !== source) return false
  if (!present(record.version) || (issueVersion !== undefined && issueVersion !== record.version)) return false
  return hasValidatedSourcePass(record, record, getExpectedGroups)
}

// Contradictions in the original groups must still block a pass after those groups are discarded.
function compactPlatform(record, getExpectedGroups) {
  if (!isPlainObject(record)) return record
  const identity = platformIdentity(record, record.runner)
  const { outcome, toolchain, channels, evidence } = record
  const passed = hasValidatedPassingEvidence(record, identity, getExpectedGroups())
  return { ...identity, outcome, passed, toolchain, channels, evidence }
}

export function compactSourceRecord(record, getExpectedGroups) {
  const { source, sourceKey, commit, version, packageName, packageVersion, attempts, maxRetries, outcome, passed, closedAt } = record
  const entries = isPlainObject(record.platforms) ? Object.entries(record.platforms) : []
  return {
    source, sourceKey, commit, version, packageName, packageVersion, attempts, maxRetries, outcome, passed,
    closedAt: closedAt ?? null,
    platforms: Object.fromEntries(entries.map(([runner, entry]) => [runner, compactPlatform(entry, getExpectedGroups)])),
  }
}

export function classifyAggregateOutcome(platformEntries) {
  const outcomes = platformEntries.map(([, res]) => {
    if (!res) return 'not_run'
    const normalized = normalizeStatus(res.outcome, res.passed === true ? 'passed' : 'plugin_failed')
    if (normalized === 'passed' && res.passed !== true) return 'plugin_failed'
    return normalized
  })
  if (outcomes.every((o) => o === 'passed')) return 'passed'
  return pickWorstFailure(outcomes)
}

export function verifiedPublishedAndSource(channels, { commit, packageName, packageVersion }) {
  if (!isPlainObject(channels)) return false
  const published = channels.published
  const sourceChannel = channels.source
  if (!isPlainObject(published) || published.passed !== true || normalizeStatus(published.status, 'plugin_failed') !== 'passed') return false
  if (!isPlainObject(sourceChannel) || sourceChannel.passed !== true || normalizeStatus(sourceChannel.status, 'plugin_failed') !== 'passed') return false
  const context = { commit, packageName, packageVersion, source: 'tag' }
  return channelIdentityValid('published', published, context) && channelIdentityValid('source', sourceChannel, context)
}

export function failureGroup(title, status, detail, name = title) {
  return { title, status, checks: [{ name, status, detail }] }
}

// Only a result for the requested platform and this run can contribute to the new issue.
export function validateArtifact(artifact, identity, getExpectedGroups) {
  if (!matches(artifact, identity)) return
  if (artifact.executionFailure === true) {
    const declared = normalizeStatus(artifact.outcome)
    const outcome = declared === 'passed' ? 'plugin_failed' : declared
    const groups = Array.isArray(artifact.groups) ? artifact.groups.map(sanitizeGroup) : []
    if (!groups.length) groups.push(failureGroup('Watch candidate execution', outcome, 'Candidate execution failed'))
    const { channels: ignored, ...rest } = artifact
    return { ...rest, outcome, passed: false, evidence: buildEvidenceSummary(groups), groups }
  }
  const invalid = (name, detail) => ({
    ...identity, ...(artifact.toolchain ? { toolchain: artifact.toolchain } : {}),
    outcome: 'plugin_failed', passed: false,
    groups: [failureGroup('Watch artifact validation', 'plugin_failed', detail, name)],
  })
  if (resumed(artifact)) {
    return invalid('Watch artifact execution', 'Artifact reports resumed work; every platform must execute in the current run')
  }
  try {
    const result = classifyResult(artifact, { ...identity, expectedGroups: getExpectedGroups() })
    const { outcome, passed, channels, groups } = result
    return { ...artifact, outcome, passed, ...(channels ? { channels } : {}), evidence: buildEvidenceSummary(groups), groups }
  } catch (error) {
    return invalid('Watch artifact validation', sanitizeDiagnosticText(error instanceof Error ? error.message : String(error ?? '')))
  }
}
