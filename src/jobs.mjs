import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { log, run } from './commands.mjs'
import { defaultRoot } from './dsh-versions.mjs'
import { defaultBaseline, isPlainObject, json, dshVersion, ghRepo, isTagPush, baselineRequiredFromEnv, summaryText } from './project.mjs'
import { planDshMatrix, expectedCiJobs, verifyCandidateWithInventory } from './candidate.mjs'

export function cacheBustedUrl(url, nonce = randomUUID()) {
  return `${url}${url.includes('?') ? '&' : '?'}_=${encodeURIComponent(nonce)}`
}

async function request(url, { token, accept, allowMissing = false, body, cacheBust = false } = {}) {
  const response = await fetch(cacheBust ? cacheBustedUrl(url) : url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' } : {}),
      ...(accept ? { Accept: accept } : {}),
      ...(cacheBust ? { 'Cache-Control': 'no-cache' } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok && !(allowMissing && response.status === 404)) throw new Error(`${new URL(url).pathname}: HTTP ${response.status}`)
  return response.status === 404 ? undefined : response
}

const githubRequest = (path, options = {}, env = process.env) =>
  request(`${env.GITHUB_API_URL}/repos/${ghRepo(env)}/${path}`, { token: env.GH_TOKEN, accept: 'application/vnd.github+json', ...options })

const createGithubClient = (env = process.env) => async (path, options = {}) => {
  const res = await githubRequest(path, options, env)
  if (!res) return undefined
  const text = await res.text()
  return text ? JSON.parse(text) : undefined
}

/** Collect all GitHub Actions jobs for a workflow run across paginated pages (`per_page=100`). */
export async function fetchAllRunJobs(fetchPage) {
  const all = []
  const seenIds = new Set()
  let totalCount
  for (let page = 1; ; page++) {
    const payload = await fetchPage(page)
    const pageJobs = payload?.jobs
    if (!Array.isArray(pageJobs)) {
      throw new Error(`Invalid GitHub Actions jobs response on page ${page}`)
    }
    if (typeof payload.total_count === 'number') {
      totalCount = payload.total_count
    }
    let added = 0
    for (const job of pageJobs) {
      if (job?.id !== undefined) {
        if (seenIds.has(job.id)) continue
        seenIds.add(job.id)
      }
      all.push(job)
      added++
    }
    if (pageJobs.length === 0 || added === 0) break
    if (totalCount !== undefined && all.length >= totalCount) break
    if (totalCount === undefined && pageJobs.length < 100) break
    if (page >= 100) throw new Error('Exceeded maximum GitHub Actions job pagination limit (100 pages)')
  }
  if (totalCount !== undefined && all.length !== totalCount) {
    throw new Error(`Expected ${totalCount} GitHub Actions jobs across pages, collected ${all.length}`)
  }
  return all
}

const disabledWebPlaceholderPattern = /^(?:web|Web E2E \(, DSH \))$/

export function assertCandidateRun(runInfo, jobs, {
  repository,
  commit,
  tag = null,
  plan: explicitPlan,
  minDsh,
  targetDsh,
  versions,
  dshRange = false,
  web = false,
  baseline = defaultBaseline,
  allowPendingRun = false,
  allowPendingSummary = false,
}) {
  if (!isPlainObject(runInfo)) {
    throw new Error('Missing GitHub Actions run metadata')
  }
  const expectedPath = '.github/workflows/ci.yml'
  const validPath = tag
    ? (runInfo.path === expectedPath || runInfo.path === `${expectedPath}@refs/tags/${tag}`)
    : (runInfo.path === expectedPath || /^\.github\/workflows\/ci\.yml@.+$/.test(runInfo.path ?? ''))
  const validOrigin = tag
    ? runInfo.event === 'push' && runInfo.head_repository?.full_name === repository && (!runInfo.head_branch || runInfo.head_branch === tag)
    : runInfo.event === 'pull_request'
      ? runInfo.repository?.full_name === repository
      : runInfo.head_repository?.full_name === repository
  const validRunState = allowPendingRun
    ? (runInfo.status !== 'completed' || runInfo.conclusion === 'success')
    : (runInfo.status === 'completed' && runInfo.conclusion === 'success')

  if (!validPath || !validOrigin || !validRunState || runInfo.head_sha !== commit) {
    throw new Error('Expected a valid CI run from this repository and commit')
  }

  const plan = explicitPlan ?? planDshMatrix({
    min: minDsh,
    target: targetDsh,
    versions,
    dshRange,
    web,
  })
  const expected = expectedCiJobs(plan, { baseline })

  if (!Array.isArray(jobs)) throw new Error('Missing GitHub Actions jobs array')
  const jobsByName = Map.groupBy(jobs, job => {
    if (!job || typeof job.name !== 'string' || !job.name) {
      throw new Error('Encountered GitHub Actions job without a valid name')
    }
    return job.name
  })

  const observations = expected.map(spec => {
    const matches = jobsByName.get(spec.name) ?? []
    if (matches.length === 0) {
      throw new Error(`Missing required CI job ${spec.name} (type=${spec.taskType}, runner=${spec.runner}, dsh=${spec.dshVersion})`)
    }
    if (matches.length > 1) {
      throw new Error(`Duplicate CI job ${spec.name} (${matches.length} entries; expected 1)`)
    }
    const job = matches[0]
    const complete = job.status === undefined || job.status === 'completed'
    const succeeded = complete && job.conclusion === 'success'
    if (spec.isSummary && allowPendingSummary) {
      const pendingOk = job.status !== 'completed' && (job.conclusion === null || job.conclusion === undefined)
      if (!pendingOk && !succeeded) {
        throw new Error(`CI summary job ${spec.name} has invalid state status=${job.status} conclusion=${job.conclusion}`)
      }
    } else if (!spec.required) {
      if (!succeeded && !(complete && job.conclusion === 'skipped')) {
        throw new Error(`CI optional job ${spec.name} did not succeed or skip (status=${job.status}, conclusion=${job.conclusion})`)
      }
    } else if (!succeeded) {
      throw new Error(`CI job ${spec.name} did not succeed on ${spec.runner} (DSH ${spec.dshVersion}, status=${job.status}, conclusion=${job.conclusion})`)
    }
    if ((spec.required || job.conclusion !== 'skipped') && (!Array.isArray(job.labels) || !job.labels.includes(spec.runner))) {
      throw new Error(`CI job ${spec.name} ran on wrong runner [${(job.labels ?? []).join(', ')}]; expected ${spec.runner}`)
    }
    return { ...spec, status: job.status ?? 'completed', conclusion: job.conclusion ?? null }
  })

  if (observations.length !== jobs.length) {
    const expectedNames = new Set(expected.map((spec) => spec.name))
    const unexpected = jobs.filter((job) => !expectedNames.has(job.name))
    const allowedDisabledWebPlaceholder = !plan.simple && !plan.webEnabled
      && unexpected.length === 1
      && disabledWebPlaceholderPattern.test(unexpected[0].name)
      && (unexpected[0].status === undefined || unexpected[0].status === 'completed')
      && unexpected[0].conclusion === 'skipped'
    if (!allowedDisabledWebPlaceholder) {
      throw new Error(`Unexpected or mismatched CI job(s): ${unexpected.map((j) => `${j.name} [${j.conclusion ?? j.status}]`).join(', ')}`)
    }
  }

  return { plan, expected, observations }
}

async function checkRun(runId, commit, tag, {
  plan,
  baseline = defaultBaseline,
  allowPendingRun = false,
  allowPendingSummary = false,
  repository = ghRepo(),
  githubApi = createGithubClient(),
} = {}) {
  if (!/^\d+$/.test(runId ?? '')) throw new Error('Expected a numeric CI run ID')
  const path = `actions/runs/${runId}`
  const runInfo = await githubApi(path)
  const jobs = await fetchAllRunJobs((page) => githubApi(`${path}/jobs?filter=latest&per_page=100&page=${page}`))
  const checked = assertCandidateRun(runInfo, jobs, {
    repository,
    commit,
    tag,
    plan,
    baseline,
    allowPendingRun,
    allowPendingSummary,
  })
  log(`CI run ${runId} verified ${checked.expected.length} expected job(s) across [${plan.versions.join(', ')}] @ ${commit}`)
  return checked
}

export async function reportRunChecks({
  cwd = defaultRoot,
  env = process.env,
  manifestFile,
  archivePath,
  digestPath,
  identityPath,
  fetchPublished,
  githubApi,
  writeSummary,
} = {}) {
  const emitSummary = writeSummary ?? ((text) => summaryText(text, env))

  const { CANDIDATE, TESTS, SOURCE, CONSUMPTION, WEB, BASELINE } = env
  const baselineRequired = baselineRequiredFromEnv(env)
  const needsResults = env.CI_SIMPLE === 'true' ? { Candidate: CANDIDATE, Checks: env.CHECKS } : {
    Candidate: CANDIDATE,
    Tests: TESTS,
    Source: SOURCE,
    Consumption: CONSUMPTION,
    Web: WEB,
    Baseline: BASELINE,
  }
  const lines = Object.entries(needsResults).map(([job, result]) => `- ${job}: ${result ?? 'missing'}`)

  try {
    if (CANDIDATE !== 'success') throw new Error('Candidate archive job did not succeed; required checks blocked')
    const runId = env.GITHUB_RUN_ID
    const repository = ghRepo(env)
    if (!githubApi && (!env.GH_TOKEN || !env.GITHUB_API_URL || !runId || !repository)) {
      throw new Error('Missing GitHub Actions context (GH_TOKEN, GITHUB_API_URL, GITHUB_RUN_ID, GITHUB_REPOSITORY) for required checks gate')
    }
    const apiClient = githubApi ?? createGithubClient(env)
    const { identity, inventory } = await verifyCandidateWithInventory({
      cwd, manifestFile, archivePath, digestPath, identityPath, env, fetchPublished,
    })
    const checked = await checkRun(runId, env.EXPECTED_RUN_HEAD_SHA || identity.commit, isTagPush(env) ? env.GITHUB_REF_NAME : null, {
      plan: inventory.plan,
      baseline: baselineRequired,
      allowPendingRun: true,
      allowPendingSummary: true,
      repository,
      githubApi: apiClient,
    })

    lines.push(
      `- Candidate identity: ${identity.name}@${identity.version} (${identity.commit}) SHA-256 ${identity.sha256}`,
      `- DSH selection (${inventory.plan.dshRange ? 'range' : 'single'}): [${inventory.endpoints.min}, ${inventory.endpoints.target}] -> [${inventory.versions.join(', ')}], web=${inventory.plan.webEnabled}`,
      `- Tracked jobs (${checked.observations.length}):`,
      ...checked.observations.map((item) => `  - ${item.name} [${item.taskType}, ${item.runner}, DSH ${item.dshVersion}]: ${item.status}/${item.conclusion ?? 'in_progress'}`),
    )

    const hasBadNeeds = Object.entries(needsResults).some(([key, result]) => {
      if (key === 'Web') {
        return inventory.plan.webEnabled ? result !== 'success' : result !== 'skipped'
      }
      if (key === 'Baseline') {
        return baselineRequired ? result !== 'success' : (result !== 'success' && result !== 'skipped')
      }
      return result !== 'success'
    })
    if (hasBadNeeds) {
      throw new Error('A required upstream job result did not succeed')
    }
    return { identity, inventory, checked }
  } finally {
    emitSummary(lines.join('\n'))
  }
}

export { request, githubRequest, createGithubClient, checkRun }
