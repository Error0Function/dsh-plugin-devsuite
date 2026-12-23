#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { version as osVersion } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { fetchDsh, log, read, run, stepBudgetMs } from './commands.mjs'
import { withStepBudget } from './step-budget.mjs'
import { readCiOptions, releaseVersion, resolveDshSelection, runVersionsCli } from './dsh-versions.mjs'
import {
  assertManifestsMatch, candidateMetadata, defaultRoot, digest, dshTarget, expectedCommit, gitSource, head, isTagPush, json,
  expectedCiJobs, planForEvent, MAX_OUTPUT_BYTES, prepareConsumeTarget, probeArchive, readPackedManifest, repoPaths, reportRunChecks,
  summaryText, verifyArchive, verifyCandidateWithInventory,
} from './checks.mjs'

const output = (key, value, env = process.env) => env.GITHUB_OUTPUT ? appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`) : console.log(`${key}=${value}`)
const optional = async (get) => {
  try { return await get() } catch (error) { return `unavailable (${error.message})` }
}

const stripDashSentinel = (args) => (args[0] === '--' ? args.slice(1) : args)

export async function runCiTask(name, args = [], { cwd = defaultRoot, env = process.env, suite, watch } = {}) {
  if (['local', 'compat', 'test'].includes(name)) {
    if (args.length) throw new Error(`Unexpected arguments to ${name}`)
    const { runSuite } = await import('./suite.mjs')
    const invoke = () => runSuite(name, { cwd, env, suite })
    return withStepBudget(invoke, stepBudgetMs)
  }
  const tasks = {
    install: () => run('install dependencies', 'pnpm', ['install', '--frozen-lockfile', '--config.virtual-store-dir-max-length=48'], { cwd, env }),
    async watch(cliArgs) {
      const { watchPlan } = await import('./watch-plan.mjs')
      const { createWatch } = await import('./watch.mjs')
      return createWatch(watchPlan(repoPaths(cwd).manifest, watch, { cwd, env })).runCli(cliArgs, { env })
    },
    async versions(cliArgs) {
      if (cliArgs.some((arg) => arg === '--published' || arg.startsWith('--published='))) {
        throw new Error('Production ci.mjs versions does not accept --published')
      }
      await runVersionsCli(cliArgs, { cwd, env })
    },
    async platforms() {
      const { manifest, webProbeFile } = repoPaths(cwd)
      const selection = await resolveDshSelection({ manifest, cwd, env })
      if (selection.web && !existsSync(webProbeFile)) {
        throw new Error('Missing the Web probe hook tests/web/probe.mjs')
      }
      const plan = planForEvent(selection, env)
      const versionsJson = JSON.stringify(plan.versions)
      const nativeJson = JSON.stringify(plan.native)
      const webJson = JSON.stringify(plan.web)
      const totalBytes = Buffer.byteLength(versionsJson) + Buffer.byteLength(nativeJson) + Buffer.byteLength(webJson)
      if (totalBytes > MAX_OUTPUT_BYTES) {
        throw new Error(`Matrix outputs require ${totalBytes} bytes, exceeding workflow output budget (${MAX_OUTPUT_BYTES}); refusing to truncate`)
      }
      if (plan.simple) {
        const commands = { tests: 'test', source: 'source', consume: 'consume' }
        const checks = expectedCiJobs(plan).filter(job => !job.isSummary && job.taskType !== 'candidate')
        const matrix = checks.map(({ name, runner, dshVersion, taskType }) => {
          const { platform, arch } = plan.native.find(entry => entry.runner === runner)
          return { name, runner, dshVersion, command: commands[taskType], platform, arch }
        })
        output('check_matrix', JSON.stringify(matrix), env)
      }
      output('min_dsh', plan.min, env)
      output('target_dsh', plan.target, env)
      output('versions', versionsJson, env)
      output('native_matrix', nativeJson, env)
      output('web_matrix', webJson, env)
      output('web_required', String(plan.webEnabled), env)
      output('dsh_range', String(plan.dshRange), env)
      log(`Planned DSH [${plan.min}, ${plan.target}] (${selection.source}, web=${plan.webEnabled}): ${plan.versions.length} version(s), ${plan.native.length} native job(s), ${plan.web.length} web job(s)`)
    },
    async pack() {
      const { manifest, archive, digestFile, identityFile, webProbeFile } = repoPaths(cwd)
      const commit = await head(cwd)
      if (expectedCommit(env) && commit !== expectedCommit(env)) throw new Error('The packing checkout is not at the CI commit')
      const tag = isTagPush(env) ? env.GITHUB_REF_NAME : null
      if (tag !== null) {
        releaseVersion(tag)
        if (tag !== manifest.version) throw new Error(`Tag ${tag} must match package version ${manifest.version}`)
      }
      mkdirSync(join(cwd, 'dist'), { recursive: true })
      await run('pack one archive', 'pnpm', ['pack', '--out', archive], { cwd, env })
      const sha256 = digest(archive)
      writeFileSync(digestFile, sha256 + '\n')

      const packed = await readPackedManifest(archive)
      assertManifestsMatch(manifest, packed)
      const selection = await resolveDshSelection({ manifest: packed, cwd, env })
      if (selection.web && !existsSync(webProbeFile)) {
        throw new Error('Missing the Web probe hook tests/web/probe.mjs')
      }
      if (env.EXPECTED_VERSIONS) {
        const planned = JSON.parse(env.EXPECTED_VERSIONS)
        if (JSON.stringify(planned) !== JSON.stringify(selection.versions)) {
          throw new Error(`Packed DSH inventory [${selection.versions.join(', ')}] changed from planned [${planned.join(', ')}]`)
        }
      }
      if (env.EXPECTED_DSH_RANGE && env.EXPECTED_DSH_RANGE !== String(selection.dshRange)) {
        throw new Error(`Packed DSH range mode (${selection.dshRange}) changed from planned (${env.EXPECTED_DSH_RANGE})`)
      }
      if (env.EXPECTED_WEB_REQUIRED && env.EXPECTED_WEB_REQUIRED !== String(selection.web)) {
        throw new Error(`Packed Web requirement (${selection.web}) changed from planned (${env.EXPECTED_WEB_REQUIRED})`)
      }
      const metadata = candidateMetadata(selection, env)
      writeFileSync(identityFile, JSON.stringify({
        name: manifest.name, version: manifest.version, commit, tag, sha256, ...metadata,
      }, null, 2) + '\n')
      console.log(sha256)
    },
    async verify() {
      await verifyCandidateWithInventory({ cwd, env })
      log('The archive, candidate identity, and DSH inventory match')
    },
    async fetch(cliArgs) {
      const { manifest } = repoPaths(cwd)
      const { values } = parseArgs({ args: stripDashSentinel(cliArgs), options: { version: { type: 'string' } } })
      await fetchDsh(values.version ?? dshTarget(manifest, env), { env })
    },
    async consume() {
      const { archive } = repoPaths(cwd)
      const baselineProbe = env.CI_BASELINE_PROBE === 'true'
      const { targetVersion, identity } = await prepareConsumeTarget({ cwd, env, baselineProbe })
      const report = await probeArchive(archive, targetVersion, { cwd, env })
      summaryText([
        `- Native archive probe: ${identity.name}@${identity.version} (SHA-256 ${identity.sha256})`,
        `- Target: DSH ${report.actualCliVersion}, ${process.platform}/${process.arch}, Node ${process.versions.node}`,
        `- Configuration export: entry=${report.configurationExport.entryName}, enabled=true, entries=${report.configurationExport.entryCount}`,
        `- Runtime load: ok=${report.runtimeLoad.ok}`,
        `- Functional probe: ${report.cases ? Object.keys(report.cases).join(', ') : 'project assertions passed'}`,
      ].join('\n'), env)
      return report
    },
    async 'web-prepare'() {
      if (!readCiOptions(repoPaths(cwd).manifest).web) throw new Error('Web prepare was invoked without dsh.ci.web: true')
      await (await import('./web.mjs')).runWebPrepare({ cwd, env })
    },
    async 'consume-web'() {
      const { manifest, archive } = repoPaths(cwd)
      const { identity, packed, targetVersion } = await prepareConsumeTarget({ cwd, env, requireWeb: true })
      const { runWebProbe, formatWebConsumeSummary } = await import('./web.mjs')
      const result = await runWebProbe({ cwd, env, manifestFile: manifest, packed, identity, version: targetVersion, archivePath: archive })
      summaryText(formatWebConsumeSummary(identity, result), env)
      return result
    },
    'recheck-web': args => tasks.recheck(args, true),
    async recheck(cliArgs, web = false) {
      const { values: { tgz, sha256, version, cases } } = parseArgs({
        args: stripDashSentinel(cliArgs),
        options: { tgz: { type: 'string' }, sha256: { type: 'string' }, version: { type: 'string' }, ...(web ? { cases: { type: 'string' } } : {}) },
      })
      if (!tgz || !version || !/^[a-f0-9]{64}$/i.test(sha256 ?? '')) {
        throw new Error('recheck requires --tgz <archive> --sha256 <recorded digest> --version <exact DSH version>')
      }
      releaseVersion(version)
      const { archive, packed } = await verifyArchive(tgz, sha256, { cwd })
      log(`Recheck ${packed.name}@${packed.version}, DSH ${version}, SHA-256 ${sha256}`)
      if (!web) return probeArchive(archive, version, { cwd, env })
      const { runWebProbe, formatWebConsumeSummary } = await import('./web.mjs')
      const identity = { name: packed.name, version: packed.version, sha256 }
      const result = await runWebProbe({ cwd, env, version, packed, identity, archivePath: archive, cases })
      summaryText(formatWebConsumeSummary(identity, result), env)
      return result
    },
    async probe(cliArgs) {
      const { manifest, archive } = repoPaths(cwd)
      const { values, positionals } = parseArgs({
        args: stripDashSentinel(cliArgs),
        allowPositionals: true,
        options: { tgz: { type: 'string' }, version: { type: 'string' } },
      })
      await probeArchive(values.tgz ?? positionals[0] ?? archive, values.version ?? dshTarget(manifest, env), { cwd, env })
    },
    source: () => gitSource({ cwd, env }),
    async summary() {
      const { manifest, archive, identityFile } = repoPaths(cwd)
      const lines = [
        `Platform ${process.platform}/${process.arch}, ${osVersion()}`,
        `Node ${process.version}, pnpm ${await optional(() => read('pnpm version', 'pnpm', ['--version'], { cwd, env }))}`,
        `DSH ${await optional(() => dshTarget(manifest, env))}, commit ${expectedCommit(env) ?? await optional(() => head(cwd))}`,
      ]
      if (env.ImageOS) lines.push(`Image ${env.ImageOS} ${env.ImageVersion ?? ''}`.trim())
      if (process.platform === 'win32') {
        const script = "'{0} {1}' -f $PSVersionTable.PSVersion, $PSVersionTable.PSEdition"
        lines.push(`PowerShell ${await optional(() => read('PowerShell version', 'pwsh', ['-NoLogo', '-NoProfile', '-Command', script], { cwd, env }))}`)
      }
      if (existsSync(archive)) lines.push(`SHA-256 ${digest(archive)}`)
      if (existsSync(identityFile)) {
        const identity = json(identityFile)
        if (identity?.dsh?.versions) {
          lines.push(`Candidate ${identity.name}@${identity.version}, mode=${identity.dsh.dshRange ? 'range' : 'single'}, DSH [${identity.dsh.min}, ${identity.dsh.target}] -> [${identity.dsh.versions.join(', ')}], web=${Boolean(identity.web)}`)
        }
        if (identity?.matrix) {
          lines.push(`Matrix plan: ${identity.matrix.nativeCount} native, ${identity.matrix.webCount} web`)
        }
      }
      summaryText(lines.map((line) => `- ${line}`).join('\n'), env)
    },
    async report() {
      await reportRunChecks({ cwd, env })
    },
    'release-dispatch': async () => (await import('./release.mjs')).dispatchRelease({ cwd, env }),
    'release-check': async ([runId]) => (await import('./release.mjs')).releaseCheck(runId ?? env.CANDIDATE_RUN, { cwd, env }),
    'release-inspect': async () => (await import('./release.mjs')).inspectRelease({ cwd, env }),
    'release-verify-npm': async () => (await import('./release.mjs')).verifyNpm({ cwd, env }),
    'release-verify': async () => (await import('./release.mjs')).verifyRelease({ cwd, env }),
  }

  const task = Object.hasOwn(tasks, name) && tasks[name]
  if (!task) throw new Error(`Usage: node scripts/ci.mjs <test|local|compat|${Object.keys(tasks).join('|')}>`)
  return withStepBudget(() => task(args), stepBudgetMs)
}

if (import.meta.main) {
  const [name, ...args] = process.argv.slice(2)
  const report = await runCiTask(name, args)
  if (name === 'recheck' || name === 'recheck-web') console.log(JSON.stringify(report))
}
