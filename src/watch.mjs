import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir, version as osVersion } from 'node:os'
import { join, resolve } from 'node:path'
import { log, read, run, sanitizeDiagnosticText } from './commands.mjs'
import { parseSemver, compareSemver, readMinimumDshVersion } from './dsh-versions.mjs'
import {
  CHANNEL_COLUMNS, WATCH_STATUSES, buildEvidenceSummary, classifyAggregateOutcome, classifyResult,
  compactSourceRecord, failureGroup, hasSelfValidatedSourcePass, hasValidatedSourcePass, isPlainObject,
  platformIdentity, platforms, publishedDigestsConsistent, sourceRecordIdentityMatches, validateArtifact,
  verifiedPublishedAndSource, watchSourceKey,
} from './watch-evidence.mjs'

export { WATCH_STATUSES, buildEvidenceSummary, classifyAggregateOutcome, platforms, watchSourceKey }
export const WATCH_LABEL = 'dsh-version-watch'
export const WATCH_BOT_AUTHOR = 'github-actions[bot]'
export const DEFAULT_WATCH_MARKER_NAME = 'dsh-version-watch'
export const WATCH_MARKER_NAME = DEFAULT_WATCH_MARKER_NAME
export const DEFAULT_MAX_RETRIES = 3
export const DSH_VERSION_PACKAGE = '@deepseek-ai/dsh'
export const WATCH_PLATFORMS = platforms

const WATCH_PROJECT = Symbol('dsh-plugin-devsuite.watchProject')
const PROJECT_MARKER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function escapeRegExp(text) {
  return String(text).split('.').join(String.fromCharCode(92) + '.')
}

function stateMarkerRegex(markerName) {
  const s = String.fromCharCode(92)
  return new RegExp('<!--' + s + 's*' + escapeRegExp(markerName) + ':(' + s + '{[' + s + 's' + s + 'S]*?})' + s + 's*-->', 'g')
}

function checkedMarkerName(markerName) {
  if (typeof markerName !== 'string' || !PROJECT_MARKER_NAME_RE.test(markerName)) {
    throw new Error('Invalid watch marker name: ' + String(markerName))
  }
  return markerName
}

export function normalizeWatchProject(project) {
  if (!isPlainObject(project)) throw new Error('Watch project configuration must be an object')
  if (project[WATCH_PROJECT]) return project
  const markerName = checkedMarkerName(project.markerName ?? DEFAULT_WATCH_MARKER_NAME)
  const label = project.label ?? WATCH_LABEL
  if (typeof label !== 'string' || !label.trim()) throw new Error('Watch project label must be a non-empty string')
  const botAuthor = project.botAuthor ?? WATCH_BOT_AUTHOR
  if (typeof botAuthor !== 'string' || !botAuthor) throw new Error('Watch project botAuthor must be a non-empty string')
  const baselinePackage = project.baselinePackage
  if (typeof baselinePackage !== 'string' || !baselinePackage) throw new Error('Watch project must export baselinePackage')
  const config = {
    [WATCH_PROJECT]: true,
    markerName,
    label,
    botAuthor,
    baselinePackage,
    checkCandidate: typeof project.checkCandidate === 'function' ? project.checkCandidate : undefined,
    readExpectedGroups: source => (typeof project.expectedGroups === 'function' ? project.expectedGroups(source) : project.expectedGroups),
  }
  return Object.freeze(config)
}

export function snapshotExpectedGroups(project, source) {
  const config = normalizeWatchProject(project)
  const raw = config.readExpectedGroups(source)
  return raw === undefined ? undefined : structuredClone(raw)
}

function trySnapshotExpectedGroups(project, source) {
  try {
    return snapshotExpectedGroups(project, source)
  } catch {
    return undefined
  }
}

function markerNameFrom(options = {}) {
  if (options && options[WATCH_PROJECT]) return options.markerName
  if (isPlainObject(options)) {
    if (options.markerName !== undefined) return checkedMarkerName(options.markerName)
    if (options.project !== undefined) return normalizeWatchProject(options.project).markerName
  }
  return DEFAULT_WATCH_MARKER_NAME
}

export const watchIssueTitle = (version) => `DSH ${version}`

function summary(text, echo = false, env = process.env) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`)
  if (echo || !env.GITHUB_STEP_SUMMARY) console.log(text)
}

function output(name, value, env = process.env) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`)
  log(`${name}=${value}`)
}

function createGithubClient(env, config) {
  const token = env.WATCH_TOKEN
  if (env === process.env) delete process.env.WATCH_TOKEN
  if (!env.GITHUB_API_URL || !env.GITHUB_REPOSITORY) {
    throw new Error('Missing GITHUB_API_URL or GITHUB_REPOSITORY for watch GitHub client')
  }
  const repo = `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}`
  const headers = {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  return async (path, method = 'GET', body) => {
    const response = await fetch(`${repo}/${path}`, {
      method,
      headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
    if (path === `labels/${config.label}` && method === 'GET') {
      await response.body?.cancel()
      return response.status
    }
    if (!response.ok) {
      const detail = sanitizeDiagnosticText(await response.text(), token ? [token] : [])
      throw new Error(`GitHub ${method} ${path}: HTTP ${response.status} ${detail}`)
    }
    return response.status === 204 ? undefined : response.json()
  }
}

function parseExactSemver(value) {
  try {
    return { ...parseSemver(value), version: value, build: [] }
  } catch {
    return null // Ignore unrelated Git tags and invalid historical titles.
  }
}

const isExactSemver = value => parseExactSemver(value) !== null

function parseRangeMinimum(range) {
  try {
    return readMinimumDshVersion({ engines: { dsh: range } }).min
  } catch {
    return undefined // Other range expressions require the installed semver package.
  }
}

function createBuiltInSemver() {
  return {
    parse: parseExactSemver,
    compare: compareSemver,
    gt: (left, right) => compareSemver(left, right) > 0,
    sort: (list) => [...list].sort(compareSemver),
    rsort: (list) => [...list].sort((left, right) => compareSemver(right, left)),
    validRange: (range) => Boolean(parseRangeMinimum(range)),
    satisfies: (version, range) => {
      const minimum = parseRangeMinimum(range)
      return Boolean(minimum) && Boolean(parseExactSemver(version)) && compareSemver(version, minimum) >= 0
    },
  }
}

const fallbackSemver = createBuiltInSemver()

async function loadSemver(workDir, env = process.env) {
  const offline = env?.WATCH_OFFLINE_SEMVER === '1' || process.env.WATCH_OFFLINE_SEMVER === '1'
  if (offline) return fallbackSemver
  for (const base of [import.meta.url, join(process.cwd(), 'package.json')]) {
    try {
      return createRequire(base)('semver')
    } catch {
      // Try next resolution root.
    }
  }
  const dir = join(workDir, 'semver')
  if (!existsSync(join(dir, 'node_modules', 'semver'))) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{ "private": true }\n')
    await run('install semver', 'pnpm', ['add', 'semver@7.7.4', '--ignore-scripts'], { cwd: dir })
  }
  return createRequire(join(dir, 'package.json'))('semver')
}

function safeJsonForHtmlComment(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
}

function isValidWatchStateObject(parsed) {
  return isPlainObject(parsed) && parsed.schema === 3 && isExactSemver(parsed.version) && isPlainObject(parsed.sources)
}

export function parseWatchIssueState(body, options = {}) {
  if (typeof body !== 'string') return undefined
  const matches = [...body.matchAll(stateMarkerRegex(markerNameFrom(options)))]
  for (let i = matches.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(matches[i][1])
      if (isValidWatchStateObject(parsed)) return parsed
    } catch {
      // Try earlier markers if a later comment is malformed.
    }
  }
  return undefined
}

export function getSourceRecords(state) {
  return isValidWatchStateObject(state) ? state.sources : {}
}

function hasWatchLabel(issue, config) {
  if (!Array.isArray(issue?.labels)) return false
  return issue.labels.some((item) => (typeof item === 'string' ? item === config.label : item?.name === config.label))
}

function isWatchBotIssue(issue, config) {
  if (!isPlainObject(issue) || issue.pull_request) return false
  if (!hasWatchLabel(issue, config)) return false
  return Boolean(issue.user && issue.user.login === config.botAuthor)
}

function isTrackedWatchIssue(issue, state, version, config) {
  return isWatchBotIssue(issue, config)
    && isValidWatchStateObject(state)
    && state.version === version
    && issue.title === watchIssueTitle(version)
}

export function classifyCandidateResult(rawResult, options = {}) {
  const { commit, packageName, packageVersion, source } = options
  let expectedGroups = options.expectedGroups
  if (!Object.hasOwn(options, 'expectedGroups') && options.project !== undefined) {
    expectedGroups = snapshotExpectedGroups(options.project, source)
  }
  return classifyResult(rawResult, { commit, packageName, packageVersion, source, expectedGroups })
}

function formatChecks(checks) {
  return (checks ?? []).map(({ name, status, detail }) => {
    let text = String(detail ?? '').replace(/[\r\n]+/g, ' ')
    if (text.length > 500) text = text.slice(0, 500) + '…'
    return `- ${name} — ${status}${text ? ` (${text})` : ''}`
  })
}

async function fetchTrackedIssues(githubApi, config) {
  const byVersion = new Map()
  for (let page = 1; ; page++) {
    const issues = await githubApi(`issues?state=all&labels=${encodeURIComponent(config.label)}&per_page=100&page=${page}`, 'GET')
    for (const issue of issues) {
      if (!isWatchBotIssue(issue, config)) continue
      const state = parseWatchIssueState(issue.body, config)
      if (state && isExactSemver(state.version) && isTrackedWatchIssue(issue, state, state.version, config)) {
        const entry = byVersion.get(state.version)
        if (!entry || (entry.issue.state === 'closed' && issue.state === 'open')) byVersion.set(state.version, { issue, state })
      }
    }
    if (issues.length < 100) break
  }
  return byVersion
}

export async function selectWatchTarget({ project, ...options } = {}) {
  return selectWatchTargetFor(normalizeWatchProject(project), options)
}

async function selectWatchTargetFor(config, {
  env = process.env,
  workDir = join(resolve(env.RUNNER_TEMP || tmpdir()), 'dsh-watch'),
  githubApi,
  listTags = () => read('list tags', 'git', ['tag', '--list']),
  resolveCommit = (ref) => read('resolve the source commit', 'git', ['rev-parse', `${ref}^{commit}`]),
  readSourceManifest = (commit) => read('read the source package.json', 'git', ['show', `${commit}:package.json`]).then(JSON.parse),
  listPublishedDsh = () =>
    read('list published DSH versions', 'pnpm', ['view', DSH_VERSION_PACKAGE, 'versions', '--json', '--registry', 'https://registry.npmjs.org', '--ignore-workspace']).then((raw) => {
      const parsed = JSON.parse(raw)
      return typeof parsed === 'string' ? [parsed] : parsed
    }),
  maxRetries: explicitMaxRetries,
} = {}) {
  mkdirSync(workDir, { recursive: true })
  const api = githubApi ?? createGithubClient(env, config)
  const parsedEnvRetries = Number.parseInt(env.WATCH_MAX_RETRIES ?? '', 10)
  const maxRetries = explicitMaxRetries ?? (Number.isInteger(parsedEnvRetries) && parsedEnvRetries > 0 ? parsedEnvRetries : DEFAULT_MAX_RETRIES)
  const verify = env.VERIFY_VERSION?.trim() || ''
  const tagged = !verify && env.WATCH_PRIVATE !== 'true'
  const skip = (reason) => {
    summary(reason, true, env)
    output('version', '', env)
    return { selected: false, reason }
  }
  let ref = 'HEAD'
  let source = 'main'
  if (verify) {
    if (!isExactSemver(verify)) throw new Error(`Invalid DSH version: ${verify}`)
  } else if (tagged) {
    const tags = (await listTags()).split(/\r?\n/).filter(isExactSemver)
    const tag = tags.sort(compareSemver).at(-1)
    if (!tag) return skip('No version tag; skipping the check.')
    ref = `refs/tags/${tag}`
    source = tag
  }
  const sourceKey = watchSourceKey(source)

  const commit = await resolveCommit(ref)
  const manifest = await readSourceManifest(commit)
  if (tagged && manifest.version !== source) {
    throw new Error(`Tag ${source} does not match package.json version ${manifest.version}`)
  }
  const baseline = manifest.devDependencies?.[config.baselinePackage]
  const range = manifest.engines?.dsh
  summary(`Source ${source} (${manifest.name}@${manifest.version}) @ ${commit}, DSH baseline ${baseline}.`, true, env)

  let versions = [verify]
  if (!verify) {
    if (!isExactSemver(baseline)) throw new Error(`Invalid DSH baseline: ${baseline}`)
    const published = await listPublishedDsh()
    versions = published.filter(v => isExactSemver(v) && compareSemver(v, baseline) > 0).sort(compareSemver)
    if (!versions.length) return skip('No published DSH version is newer than the baseline.')
  }

  const trackedByVersion = await fetchTrackedIssues(api, config)
  const expectedGroupsFor = () => trySnapshotExpectedGroups(config, source)

  let chosen
  for (const version of versions) {
    const found = trackedByVersion.get(version)
    if (!found) {
      chosen = { version, mode: 'new', attempt: 1, existingIssue: null }
      break
    }

    const { issue, state: priorFullState } = found
    const sourceRecords = getSourceRecords(priorFullState)
    const rawPriorSource = sourceRecords[sourceKey]
    const priorIdentity = {
      source,
      sourceKey,
      packageName: manifest.name,
      packageVersion: manifest.version,
      commit,
      version,
    }
    const priorSource = rawPriorSource && sourceRecordIdentityMatches(rawPriorSource, priorIdentity)
      ? rawPriorSource
      : undefined

    const sameCommit = priorSource?.commit === commit
    const verifiedPass = Boolean(priorSource) && sameCommit && hasValidatedSourcePass(priorSource, priorIdentity, expectedGroupsFor)
    const unverifiedPass = Boolean(priorSource) && sameCommit && priorSource.passed === true && !verifiedPass
    // Prior history only guides version selection and retry counts; it never supplies execution results.
    const usablePrior = sameCommit && !unverifiedPass && priorSource.version === version
    const priorAttempts = usablePrior && Number.isInteger(priorSource?.attempts) ? priorSource.attempts : 0
    const existingIssue = { number: issue.number, state: issue.state, url: issue.html_url }
    const select = mode => ({ version, mode, attempt: priorAttempts + 1, existingIssue })
    if (verify) {
      chosen = select(!priorSource ? 'new-source' : verifiedPass ? 'retest-passed' : 'retest')
      break
    }
    if (verifiedPass) {
      summary(`- DSH ${version} (${source}): already verified in #${issue.number}.`, true, env)
      continue
    }
    if (!sameCommit || priorAttempts < maxRetries) {
      chosen = select(!priorSource ? 'new-source' : sameCommit ? 'retry' : 'retry-new-commit')
      break
    }
    summary(`- DSH ${version} (${source}): open issue #${issue.number} reached retry cap (${priorAttempts}/${maxRetries}) for ${commit.slice(0, 8)}.`, true, env)
  }

  if (!chosen) return skip('Every newer DSH version is already verified or at its retry cap.')

  const statePayload = {
    version: chosen.version,
    commit,
    source,
    sourceKey,
    baseline,
    range,
    packageName: manifest.name,
    packageVersion: manifest.version,
    mode: chosen.mode,
    attempt: chosen.attempt,
    maxRetries,
    existingIssue: chosen.existingIssue,
  }
  const encoded = JSON.stringify(statePayload)
  writeFileSync(join(workDir, 'state.json'), encoded + '\n')
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `state=${encoded}\n`)
  output('version', chosen.version, env)
  return { selected: true, state: statePayload }
}

export function resolveRunnerName(env = process.env) {
  if (env.WATCH_RUNNER) return env.WATCH_RUNNER
  const found = platforms.find(([, platform, arch]) => process.platform === platform && process.arch === arch)
  if (!found) throw new Error(`Unexpected watch platform ${process.platform}/${process.arch}`)
  return found[0]
}

export async function runWatchCheck({ project, ...options } = {}) {
  return runWatchCheckFor(normalizeWatchProject(project), options)
}

async function runWatchCheckFor(config, {
  state: explicitState,
  env = process.env,
  workDir = join(resolve(env.RUNNER_TEMP || tmpdir()), 'dsh-watch'),
  runner = resolveRunnerName(env),
  runCandidate,
  getToolchain = async () => `${osVersion()} / ${process.arch}, Node ${process.version}, pnpm ${await read('pnpm version', 'pnpm', ['--version'])}`,
} = {}) {
  mkdirSync(workDir, { recursive: true })
  const currentState = explicitState ?? JSON.parse(env.WATCH_STATE || readFileSync(join(workDir, 'state.json'), 'utf8'))
  const leakedToken = env?.WATCH_TOKEN
  if (env === process.env) delete process.env.WATCH_TOKEN
  const { version, commit, source, range, packageName, packageVersion } = currentState
  const toolchain = await getToolchain()
  summary(`Platform ${runner} (${toolchain}, source=${source}, fresh execution).`, true, env)

  const candidate = runCandidate ?? config.checkCandidate
  const scratch = mkdtempSync(join(workDir, 'check-'))
  let normalized
  let executionFailure = false
  try {
    if (typeof candidate !== 'function') throw new Error('Watch project must export checkCandidate()')
    const expectedGroups = snapshotExpectedGroups(config, source)
    const rawResult = await candidate({
      scratch,
      commit,
      version,
      source,
      range,
      packageName,
      packageVersion,
    })
    normalized = classifyCandidateResult(rawResult, { commit, packageName, packageVersion, source, expectedGroups })
  } catch (error) {
    const detail = sanitizeDiagnosticText(
      error instanceof Error ? error.message : String(error ?? ''),
      leakedToken ? [leakedToken] : [],
    )
    const errorStatus = WATCH_STATUSES.includes(error?.watchStatus || error?.status) ? (error.watchStatus || error.status) : 'plugin_failed'
    executionFailure = true
    normalized = {
      outcome: errorStatus,
      passed: false,
      groups: [failureGroup('Watch candidate execution', errorStatus, detail)],
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }

  const evidence = buildEvidenceSummary(normalized.groups)
  const result = {
    version,
    commit,
    source,
    packageName,
    packageVersion,
    runner,
    toolchain,
    outcome: normalized.outcome,
    passed: normalized.passed,
    ...(executionFailure ? { executionFailure: true } : {}),
    ...(normalized.channels ? { channels: normalized.channels } : {}),
    ...(evidence ? { evidence } : {}),
    groups: normalized.groups,
  }
  writeFileSync(join(workDir, 'result.json'), JSON.stringify(result) + '\n')
  summary(result.groups.flatMap(({ title, checks }) => [`### ${title}`, ...formatChecks(checks)]).join('\n'), false, env)
  return result
}

export function hasUnresolvedLatestTag(sources, issueVersion, options = {}) {
  const config = options && options[WATCH_PROJECT]
    ? options
    : (options?.project !== undefined ? normalizeWatchProject(options.project) : undefined)
  const allTags = Object.entries(sources ?? {}).filter(([key]) => key.startsWith('tag:'))
  if (!allTags.length) return false
  const exactTags = allTags.filter(([key]) => isExactSemver(key.slice(4)))
  const candidates = exactTags.length ? exactTags : allTags
  candidates.sort(([a], [b]) => {
    const va = a.slice(4)
    const vb = b.slice(4)
    if (isExactSemver(va) && isExactSemver(vb)) return compareSemver(vb, va)
    return vb.localeCompare(va)
  })
  const [latestKey, latestRecord] = candidates[0]
  if (latestRecord?.passed !== true) return true
  return !hasSelfValidatedSourcePass(latestRecord, latestKey, issueVersion, () => (config ? trySnapshotExpectedGroups(config, latestRecord.source) : undefined))
}

function formatChannelCell(key, ch) {
  if (!ch) return 'not_run'
  if (key === 'published') {
    const ver = ch.version ? String(ch.version) : ''
    const sha = ch.sha256 ? String(ch.sha256).slice(0, 12) : ''
    const suffix = [ver, sha].filter(Boolean).join(' ')
    return `${ch.status ?? 'not_run'}${suffix ? ` (${suffix})` : ''}`
  }
  if (key === 'source') {
    const sha = ch.sha256 ? String(ch.sha256).slice(0, 12) : ''
    return `${ch.status ?? 'not_run'}${sha ? ` (${sha})` : ''}`
  }
  return ch.status ?? 'not_run'
}

function platformRecordFor(result, runner, currentState) {
  const identity = platformIdentity(currentState, runner)
  if (!result) return { ...identity, outcome: 'not_run', passed: false }
  for (const key of Object.keys(identity)) identity[key] = result[key] ?? identity[key]
  const evidence = isPlainObject(result.evidence) ? result.evidence : buildEvidenceSummary(result.groups)
  return {
    ...identity,
    outcome: result.outcome,
    passed: Boolean(result.passed),
    ...(result.toolchain ? { toolchain: result.toolchain } : {}),
    ...(result.channels ? { channels: result.channels } : {}),
    ...(evidence ? { evidence } : {}),
    ...(Array.isArray(result.groups) && result.groups.length ? { groups: result.groups } : {}),
  }
}

export function formatWatchIssueBody(args = {}) {
  const { project, ...rest } = args
  return composeWatchIssueFor(rest, normalizeWatchProject(project)).body
}

function composeWatchIssueFor({
  state: currentState,
  results,
  overallOutcome,
  overallPassed,
  rangeNote,
  runUrl,
  closedAt = null,
  priorSources = {},
}, config) {
  const { version, commit, source, baseline, packageName, packageVersion, attempt, maxRetries } = currentState
  const sourceKey = currentState.sourceKey || watchSourceKey(source)

  const platformRecords = Object.fromEntries(results.map(([runner, result]) => [runner, platformRecordFor(result, runner, currentState)]))

  const currentSourceRecord = {
    version,
    source,
    sourceKey,
    commit,
    packageName,
    packageVersion,
    attempts: attempt,
    maxRetries,
    outcome: overallOutcome,
    passed: overallPassed,
    closedAt,
    platforms: platformRecords,
  }

  const compactedPriorSources = Object.fromEntries(
    Object.entries(priorSources ?? {})
      .filter(([key, rec]) => key !== sourceKey && isPlainObject(rec))
      .map(([key, rec]) => [key, compactSourceRecord(rec, () => trySnapshotExpectedGroups(config, rec.source))]),
  )
  const mergedSources = { ...compactedPriorSources, [sourceKey]: currentSourceRecord }

  const marker = {
    schema: 3,
    version,
    latestSource: sourceKey,
    latestOutcome: overallOutcome,
    sources: mergedSources,
  }

  const sourcesTable = [
    '| Source | Commit | Pkg target | Attempts | Outcome | Closed at |',
    '| --- | --- | --- | --- | --- | --- |',
    ...Object.entries(mergedSources).map(([key, rec]) => {
      const pkgLabel = `${rec.packageName}@${rec.packageVersion}`
      return `| ${key} | ${String(rec.commit ?? '').slice(0, 8)} | ${pkgLabel} | ${rec.attempts ?? '-'}/${rec.maxRetries ?? maxRetries} | ${rec.outcome ?? 'unknown'} | ${rec.closedAt ?? '-'} |`
    }),
  ]

  const activeChannels = CHANNEL_COLUMNS.filter(([key]) => results.some(([, r]) => r?.channels?.[key] !== undefined))
  const summaryHeader = ['Runner', 'Outcome', ...activeChannels.map(([, title]) => title)]
  const summaryTable = [
    `| ${summaryHeader.join(' | ')} |`,
    `| ${summaryHeader.map(() => '---').join(' | ')} |`,
    ...results.map(([runner, r]) => {
      if (!r) {
        return `| ${[runner, 'not_run', ...activeChannels.map(() => 'not_run')].join(' | ')} |`
      }
      const outcomeCell = r.outcome
      const channelCells = activeChannels.map(([key]) => formatChannelCell(key, r.channels?.[key]))
      return `| ${[runner, outcomeCell, ...channelCells].join(' | ')} |`
    }),
  ]

  const details = results.flatMap(([runner, r]) => {
    if (!r) return ['', `## ${runner}`, '- Watch check — not_run (No artifact uploaded; see job log.)']
    const detailGroups = r.groups.flatMap(({ title, status, checks }) => ['', `### ${title}${status ? ` (${status})` : ''}`, ...formatChecks(checks)])
    return [
      '',
      `## ${runner}`,
      `Platform ${r.toolchain ?? 'unknown'}. Outcome: \`${r.outcome}\`.`,
      ...detailGroups,
    ]
  })

  const pkgIdentity = packageName && packageVersion ? `, source package ${packageName}@${packageVersion}` : ''
  const description = [
    `DSH ${version}, latest run source ${source} @ ${commit}${pkgIdentity}, baseline ${config.baselinePackage} ${baseline}.`,
    `${rangeNote}. Attempt ${attempt}/${maxRetries}. Latest outcome: \`${overallOutcome}\`.`,
    '',
    '### Tracked sources',
    ...sourcesTable,
    '',
    `### Latest run (${sourceKey})`,
    ...summaryTable,
    ...details,
    ...(runUrl ? ['', `[Run log](${runUrl})`] : []),
    '',
  ].join('\n').replaceAll('<!--', '&lt;!--')
  const body = `${description}\n<!-- ${config.markerName}:${safeJsonForHtmlComment(marker)} -->`
  return { body, sources: mergedSources }
}
function readJsonArtifact(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    log(`Ignoring unreadable watch artifact ${file}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

export async function reconcileWatchIssue({ project, ...options } = {}) {
  return reconcileWatchIssueFor(normalizeWatchProject(project), options)
}

async function reconcileWatchIssueFor(config, {
  state: explicitState,
  env = process.env,
  workDir = join(resolve(env.RUNNER_TEMP || tmpdir()), 'dsh-watch'),
  semver,
  githubApi,
  now = () => new Date().toISOString(),
} = {}) {
  const api = githubApi ?? createGithubClient(env, config)
  const currentState = explicitState ?? JSON.parse(env.WATCH_STATE || readFileSync(join(workDir, 'state.json'), 'utf8'))
  const { version, commit, source, range, existingIssue, attempt } = currentState
  const sourceKey = currentState.sourceKey || watchSourceKey(source)
  const semverLib = semver ?? await loadSemver(workDir, env)

  const results = platforms.map(([runner]) => {
    const file = join(workDir, 'results', `watch-${runner}`, 'result.json')
    if (!existsSync(file)) return [runner, undefined]
    const identity = platformIdentity(currentState, runner)
    const result = validateArtifact(readJsonArtifact(file), identity, () => trySnapshotExpectedGroups(config, source))
    if (!result) log(`Ignoring mismatched or unreadable watch artifact for ${runner}: ${file}`)
    return [runner, result]
  })

  const labelStatus = await api(`labels/${config.label}`, 'GET')
  if (labelStatus === 404) {
    await api('labels', 'POST', { name: config.label, color: '1d76db', description: 'DSH version compatibility watch' })
  } else if (labelStatus !== 200) {
    throw new Error(`Unable to read GitHub label: HTTP ${labelStatus}`)
  }

  let target
  if (existingIssue?.number) {
    const candidateIssue = await api(`issues/${existingIssue.number}`, 'GET')
    const candidateState = parseWatchIssueState(candidateIssue?.body, config)
    if (isTrackedWatchIssue(candidateIssue, candidateState, version, config)) {
      target = { issue: candidateIssue, state: candidateState }
    }
  }
  target ??= (await fetchTrackedIssues(api, config)).get(version)
  const targetIssue = target?.issue
  const priorSources = getSourceRecords(target?.state)

  const publishedDigestsValid = publishedDigestsConsistent(results.map(([, r]) => r), source)
  let overallOutcome = classifyAggregateOutcome(results)
  const overallPassed = overallOutcome === 'passed' && results.every(([, r]) => r?.passed === true) && publishedDigestsValid
  if (overallOutcome === 'passed' && !overallPassed) overallOutcome = 'plugin_failed'
  const closedAt = overallPassed ? now() : null

  const title = watchIssueTitle(version)
  const rangeNote = range && semverLib.validRange(range) && semverLib.satisfies(version, range, { includePrerelease: true })
    ? `Within engines.dsh: ${range}`
    : `Outside the declared range (engines.dsh: ${range || 'not declared'})`
  const runUrl = env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
    ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
    : undefined

  const { body, sources: nextSources } = composeWatchIssueFor({
    state: currentState,
    results,
    overallOutcome,
    overallPassed,
    rangeNote,
    runUrl,
    closedAt,
    priorSources,
  }, config)

  const shouldClose = overallPassed && (source !== 'main' || !hasUnresolvedLatestTag(nextSources, version, { project: config }))

  let issue
  if (targetIssue?.number) {
    issue = await api(`issues/${targetIssue.number}`, 'PATCH', {
      title,
      body,
      state: shouldClose ? 'closed' : 'open',
      ...(shouldClose ? { state_reason: 'completed' } : targetIssue.state === 'closed' ? { state_reason: 'reopened' } : {}),
    })
  } else {
    issue = await api('issues', 'POST', { title, body, labels: [config.label] })
    if (shouldClose) {
      issue = await api(`issues/${issue.number}`, 'PATCH', { state: 'closed', state_reason: 'completed' })
    }
  }

  const runnerSummary = results.map(([runner, r]) => {
    const pub = r?.channels?.published?.version
      ? ` (npm ${r.channels.published.packageName ?? currentState.packageName}@${r.channels.published.version})`
      : ''
    return `- ${runner}: ${r?.outcome ?? 'not_run'}${pub}`
  }).join('\n')

  const checkedPublishedAndSource = overallPassed &&
    publishedDigestsConsistent(results.map(([, r]) => r), 'tag') &&
    results.every(([, r]) => verifiedPublishedAndSource(r?.channels, {
      commit,
      packageName: currentState.packageName,
      packageVersion: currentState.packageVersion,
    }))
  const closingMessage = checkedPublishedAndSource
    ? `Closing record: all checks passed on original published artifact and rebuilt source at ${closedAt}.`
    : `Closing record: all checks passed at ${closedAt}.`

  const commentLines = [
    `Watch attempt ${attempt} (${sourceKey}): \`${overallOutcome}\` @ ${commit.slice(0, 8)}`,
    runnerSummary,
    ...(shouldClose
      ? [closingMessage]
      : overallPassed
        ? ['Note: manual `main` verification passed; keeping issue open because the latest checked release tag has an unresolved failure.']
        : []),
    ...(runUrl ? [`[Run log](${runUrl})`] : []),
  ]
  await api(`issues/${issue.number}/comments`, 'POST', { body: commentLines.join('\n') })

  log(`Reconciled #${issue.number} (${issue.state}, source=${sourceKey}, outcome=${overallOutcome}): ${title}`)
  summary(`\n## ${title} ([#${issue.number}](${issue.html_url}), ${issue.state}, ${overallOutcome})\n\n${body}`, false, env)
  return { issue, overallOutcome, overallPassed, shouldClose, results }
}

async function runCliFor(config, argv = process.argv.slice(2), options = {}) {
  const [command] = argv
  if (command === 'check') delete process.env.WATCH_TOKEN
  const env = options.env ?? process.env
  const stageOptions = { ...options, env }
  if (command === 'select') return selectWatchTargetFor(config, stageOptions)
  if (command === 'check') return runWatchCheckFor(config, stageOptions)
  if (command === 'issue') return reconcileWatchIssueFor(config, stageOptions)
  throw new Error('Usage: node scripts/ci.mjs watch <select|check|issue>')
}

export async function runWatchCli(project, argv = process.argv.slice(2), options = {}) {
  return runCliFor(normalizeWatchProject(project), argv, options)
}

export function createWatch(project) {
  const config = normalizeWatchProject(project)
  return {
    project: config,
    markerName: config.markerName,
    parseWatchIssueState: (body) => parseWatchIssueState(body, config),
    classifyCandidateResult: (result, options) => classifyCandidateResult(result, { ...options, project: config }),
    buildEvidenceSummary,
    snapshotExpectedGroups: source => snapshotExpectedGroups(config, source),
    selectWatchTarget: (options = {}) => selectWatchTargetFor(config, options),
    resolveRunnerName: (env = process.env) => resolveRunnerName(env),
    runWatchCheck: (options = {}) => runWatchCheckFor(config, options),
    classifyAggregateOutcome,
    hasUnresolvedLatestTag: (sources, issueVersion) => hasUnresolvedLatestTag(sources, issueVersion, config),
    formatWatchIssueBody: (args = {}) => composeWatchIssueFor(args, config).body,
    reconcileWatchIssue: (options = {}) => reconcileWatchIssueFor(config, options),
    runCli: (argv = process.argv.slice(2), options = {}) => runCliFor(config, argv, options),
  }
}
