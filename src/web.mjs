import { existsSync, realpathSync, rmSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { fetchDsh, log, read, reportHome, run, sanitizeDiagnosticError, scratchDir } from './commands.mjs'
import { readCiOptions } from './dsh-versions.mjs'
import { assertConfigurationExport, assertProbeEvidence, checkCases, defaultRoot, dshTarget, isolatedProbeEnv, isPlainObject, repoPaths } from './checks.mjs'

/** Validate structured evidence returned by a plugin's `tests/web/probe.mjs` `probe()` hook. */
export function assertWebProbeEvidence(result, { expectedVersion, expectedCases, packageName } = {}) {
  if (!isPlainObject(result)) {
    throw new Error('Web probe hook exited without returning a result object')
  }
  if (result.ok !== true) {
    throw new Error('Web probe hook returned ok !== true')
  }
  if (typeof result.actualCliVersion !== 'string' || !result.actualCliVersion) {
    throw new Error('Web probe evidence is missing actualCliVersion')
  }
  if (expectedVersion && result.version !== undefined && result.version !== expectedVersion) {
    throw new Error(`Web probe evidence reports contradictory version ${result.version}; expected ${expectedVersion}`)
  }
  if (expectedVersion && result.actualCliVersion !== expectedVersion) {
    throw new Error(`Web probe ran against DSH ${result.actualCliVersion}; expected ${expectedVersion}`)
  }
  const cfg = assertConfigurationExport(result.configurationExport, { label: 'Web probe', profile: 'web', packageName })
  if (!isPlainObject(result.runtimeLoad) || result.runtimeLoad.ok !== true) {
    throw new Error('Web probe evidence is missing passing runtimeLoad ({ ok: true })')
  }
  const cases = result.cases
  if (!isPlainObject(cases) || Object.keys(cases).length === 0) {
    throw new Error('Web probe evidence is missing non-empty functional cases')
  }
  for (const [name, value] of Object.entries(cases)) {
    if (!isPlainObject(value) || value.ok !== true) {
      throw new Error(`Web probe functional case ${name} did not report ok: true`)
    }
    if (Object.hasOwn(value, 'expected') && !isDeepStrictEqual(value.expected, value.actual)) {
      throw new Error(`Web probe case ${name} actual does not equal expected`)
    }
  }
  checkCases(cases, expectedCases, 'Web')
  return { configurationExport: cfg, runtimeLoad: result.runtimeLoad, cases }
}

export function assertCaseScope(report, required) {
  if (!Array.isArray(required) || !required.length || new Set(required).size !== required.length ||
      !isDeepStrictEqual(report.requestedCases, required) || !isPlainObject(report.cases) ||
      Object.keys(report.cases).length !== required.length) throw new Error('Unexpected Web case scope')
  for (const name of required) {
    if (report.cases[name]?.ok !== true) throw new Error(`Missing passing Web case: ${name}`)
  }
}

// Render only the result already checked by runWebProbe against the project's cases.
export function formatWebConsumeSummary(identity, result, { platform = process.platform, arch = process.arch, nodeVersion = process.versions.node } = {}) {
  const { configurationExport, cases } = result
  const entryLabel = configurationExport.entryName ?? identity.name
  return [
    `- Web E2E probe: ${identity.name}@${identity.version} (SHA-256 ${identity.sha256})`,
    `- Target: DSH ${result.actualCliVersion}, ${platform}/${arch}, Node ${nodeVersion}`,
    `- Configuration export: entry=${entryLabel}, enabled=true, entries=${configurationExport.entryCount}`,
    `- Runtime load: ok=${result.runtimeLoad.ok}`,
    `- Functional Web E2E: cases=${Object.keys(cases).join(', ')}`,
  ].join('\n')
}

export const runWebPrepare = options => runHook('prepare', options)
export const runWebProbe = options => runHook('probe', options)

async function runHook(phase, { cwd = defaultRoot, env = process.env, manifestFile, packed, identity, version, archivePath, cases, deps = {} } = {}) {
  const paths = repoPaths(cwd, manifestFile)
  const manifest = paths.manifest
  const archive = archivePath ?? paths.archive
  const hookPath = deps.webProbeFilePath ?? paths.webProbeFile
  const preparing = phase === 'prepare'
  if (preparing && !readCiOptions(manifest).web) throw new Error('Web prepare was invoked for a package without dsh.ci.web: true in package.json')
  if (!existsSync(hookPath)) throw new Error('Missing the Web probe hook tests/web/probe.mjs')
  const mod = deps.loadHook ? await deps.loadHook(hookPath) : await import(pathToFileURL(realpathSync(hookPath)).href)
  if (preparing && mod.prepare === undefined) return { skipped: true }
  if (typeof mod[phase] !== 'function') throw new Error(`tests/web/probe.mjs must export a ${phase}(context) function`)
  const target = version ?? dshTarget(manifest, env)
  const scratch = (deps.scratchDir ?? scratchDir)(preparing ? 'dsh-web-prepare-' : 'dsh-web-')
  const isoEnv = isolatedProbeEnv(env, scratch)
  try {
    const bin = await (deps.fetchDsh ?? fetchDsh)(target, { env })
    const context = {
      root: cwd, manifest, version: target, dshCliBin: bin, scratch, env: isoEnv,
      archive: preparing && !existsSync(archive) ? archive : realpathSync(archive),
      run: deps.run ?? run, read: deps.read ?? read, log,
    }
    if (preparing) {
      await mod.prepare(context)
      return { skipped: false }
    }
    const actual = await context.run('check DSH CLI version for Web E2E', process.execPath, [bin, '--version'], {
      cwd: scratch, env: isoEnv, capture: true, echo: false,
    })
    const cliVersion = actual.stdout.trim()
    if (cliVersion !== target) throw new Error(`Expected DSH CLI version ${target}, got ${cliVersion || '(empty)'}`)
    if (cases !== undefined && (!mod.scopes || !Object.hasOwn(mod.scopes, cases))) throw new Error(`Unknown Web scope: ${cases}`)
    const result = await mod.probe({ ...context, packed, identity, cases })
    const expected = { expectedVersion: target, profile: 'web', packageName: manifest.name, cases }
    assertProbeEvidence(result, expected)
    if (mod.assertEvidence) {
      const required = cases === undefined ? mod.requiredCases : mod.scopes[cases]
      assertCaseScope(result, required)
      await mod.assertEvidence(result, expected)
    } else {
      assertWebProbeEvidence(result, { expectedVersion: target, expectedCases: mod.expectedCases, packageName: manifest.name })
    }
    return result
  } catch (error) {
    const inspectHome = deps.reportHome ?? reportHome
    inspectHome(isoEnv.DSH_HOME)
    throw sanitizeDiagnosticError(error)
  } finally {
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }) } catch (error) { console.warn(`Cleanup skipped: ${error.message}`) }
  }
}
