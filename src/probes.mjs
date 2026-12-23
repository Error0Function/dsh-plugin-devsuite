import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { packageMember } from './identity.mjs'
import { fetchDsh, log, reportHome, run, sanitizeDiagnosticError, scratchDir } from './commands.mjs'
import { isJsonValue } from './json.mjs'
import { defaultRoot } from './dsh-versions.mjs'
import { isPlainObject, json } from './project.mjs'

function isolatedProbeEnv(baseEnv, scratch) {
  const homeDir = join(scratch, 'home')
  const tmpDir = join(scratch, 'tmp')
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(tmpDir, { recursive: true })
  const agentsDir = join(scratch, 'agents')
  mkdirSync(agentsDir, { recursive: true })
  const env = { ...baseEnv }
  // Windows treats differently cased copies of a variable as the same key.
  for (const key of Object.keys(env)) {
    if (/^(DSH_HOME|DSH_AGENTS_HOME|DSH_TELEMETRY_DISABLED|TMPDIR|TEMP|TMP)$/i.test(key)) delete env[key]
  }
  return {
    ...env,
    DSH_HOME: homeDir,
    DSH_AGENTS_HOME: agentsDir,
    DSH_TELEMETRY_DISABLED: '1',
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
  }
}

function flattenConfigEntries(entries, inheritedDisabled = false, out = []) {
  if (!Array.isArray(entries)) return out
  for (const entry of entries) {
    if (!isPlainObject(entry)) throw new Error('DSH --dump-config contains a non-object configuration entry')
    const own = entry.disabled ?? false
    const disabled = inheritedDisabled === true || own === true ? true
      : inheritedDisabled === false && own === false ? false : null
    out.push({ ...entry, disabled })
    const isGroup = entry.group === true || entry.name === 'cordis:group' || entry.name === '@deepseek-ai/cordis-plugin-group'
    if (isGroup && Array.isArray(entry.config)) flattenConfigEntries(entry.config, disabled, out)
  }
  return out
}

// Resolve the parser that the DSH CLI itself uses for Include-dialect YAML, never from plugin dependencies.
export async function loadConfigDumpParser(bin) {
  const requireFromCli = createRequire(realpathSync(bin))
  let includePath
  try {
    includePath = requireFromCli.resolve('@deepseek-ai/cordis-plugin-include')
  } catch (error) {
    throw new Error(`Could not resolve @deepseek-ai/cordis-plugin-include from the DSH CLI to parse --dump-config YAML: ${error?.message ?? error}`)
  }
  const include = await import(pathToFileURL(includePath).href)
  if (typeof include.parseEntryYaml === 'function') return include.parseEntryYaml
  // DSH 0.2.x exposes the js-yaml schema used by Include instead of a parse helper.
  if (include.entryListSchema) {
    let yaml
    try {
      yaml = createRequire(includePath)('js-yaml')
    } catch (error) {
      throw new Error(`Could not load the CLI-provided js-yaml parser for --dump-config YAML: ${error?.message ?? error}`)
    }
    if (typeof yaml?.load === 'function') return (text) => yaml.load(text, { schema: include.entryListSchema })
  }
  throw new Error('The DSH CLI @deepseek-ai/cordis-plugin-include does not provide a parser for --dump-config YAML')
}

/** Parse the composed dump once. A null disabled flag denotes a runtime condition. */
export function readConfigDump(dump, parseEntries) {
  if (typeof dump !== 'string' || !dump.trim()) {
    throw new Error('DSH --dump-config returned empty output')
  }
  const headers = []
  for (const line of dump.split(/\r?\n/)) {
    if (line.startsWith('# == ')) headers.push(line.slice(5).trim())
  }
  if (headers.length === 0) {
    throw new Error('DSH --dump-config output has no "# == " layer headers')
  }
  if (typeof parseEntries !== 'function') {
    throw new Error('Native configuration export check requires a YAML entry parser')
  }
  let parsed
  try {
    parsed = parseEntries(dump)
  } catch (error) {
    throw new Error(`Could not parse DSH --dump-config YAML: ${error?.message ?? error}`)
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('DSH --dump-config did not contain a non-empty YAML entry list')
  }
  const layers = new Set()
  for (const label of headers) {
    const [base, patches] = label.split(', patched by ')
    layers.add(base)
    for (const patch of patches?.split(',') ?? []) layers.add(patch.trim())
  }
  return { rows: flattenConfigEntries(parsed), layers, entryCount: parsed.length }
}

/**
 * Validate composed `dsh --dump-config` YAML for the installed bundle's enabled row.
 * @param {string} dump CLI stdout with `# == <layer>` headers and composed YAML entries.
 * @param {{ packageName: string, profile?: string, parseEntries: (text: string) => unknown }} options
 * @returns {{ profile: string, enabled: true, entryCount: number, entryId: unknown, entryName: string, entries: { id: unknown, name: string }[] }}
 */
export function assertNativeConfigExport(dump, { packageName, profile = 'headless', parseEntries } = {}) {
  if (typeof packageName !== 'string' || !packageName) {
    throw new Error('Native configuration export check requires the installed package name')
  }
  const { rows, layers } = readConfigDump(dump, parseEntries)
  if (![...layers].some((name) => packageMember(name, packageName))) {
    throw new Error(`DSH --dump-config does not show the installed package ${packageName} as a contributing configuration layer`)
  }
  const matches = rows.filter((entry) => packageMember(entry.name, packageName))
  const active = matches.filter((entry) => entry.disabled === false)
  if (active.length === 0) {
    if (matches.some(entry => entry.disabled === null)) throw new Error(`DSH --dump-config has only conditional or disabled entries for ${packageName}`)
    if (matches.length > 0) throw new Error(`DSH --dump-config has the installed package ${packageName} configuration disabled`)
    throw new Error(`DSH --dump-config does not contain an active entry for installed package ${packageName}`)
  }
  return {
    profile,
    enabled: true,
    entryCount: active.length,
    entryId: active[0].id ?? null,
    entryName: active[0].name,
    entries: active.map((entry) => ({ id: entry.id ?? null, name: entry.name })),
  }
}

function readNativeProbeReport(file) {
  if (!existsSync(file)) {
    throw new Error('Native probe exited without writing its evidence report to DSH_NATIVE_PROBE_REPORT')
  }
  const text = readFileSync(file, 'utf8')
  if (!text.trim()) throw new Error('Native probe evidence report is empty')
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('Native probe evidence report is not valid JSON')
  }
}

// Expectations belong to the project, never to the report under review.
function checkCases(cases, expectedCases, label) {
  if (!isPlainObject(expectedCases) || !Object.keys(expectedCases).length || !isJsonValue(expectedCases)) {
    throw new Error(`${label} probe must export a non-empty expectedCases object with JSON values`)
  }
  for (const [name, expected] of Object.entries(expectedCases)) {
    if (!name.trim() || !Object.hasOwn(cases, name)) throw new Error(`${label} probe missing required case: ${name}`)
    if (!Object.hasOwn(cases[name], 'actual') || !isDeepStrictEqual(cases[name].actual, expected)) {
      throw new Error(`${label} probe case ${name} actual does not match the project expectation`)
    }
  }
}

export function assertConfigurationExport(cfg, { label = 'Hook', profile, packageName } = {}) {
  if (!isPlainObject(cfg)) throw new Error(`${label} evidence is missing configurationExport`)
  for (const key of ['enabled', 'disabled']) {
    if (cfg[key] !== undefined && typeof cfg[key] !== 'boolean') {
      throw new Error(`${label} configurationExport.${key} must be a boolean when provided`)
    }
  }
  if (cfg.enabled !== undefined && cfg.enabled === cfg.disabled) {
    throw new Error(`${label} configurationExport has contradictory flags (enabled=${cfg.enabled}, disabled=${cfg.disabled})`)
  }
  if ((profile && cfg.profile !== profile) || (packageName && !packageMember(cfg.entryName, packageName))) {
    throw new Error(`${label} configurationExport does not match ${packageName} in ${profile}`)
  }
  if (cfg.enabled !== true || !Number.isInteger(cfg.entryCount) || cfg.entryCount < 1) {
    throw new Error(`${label} configurationExport must confirm an enabled plugin configuration with entryCount >= 1`)
  }
  return cfg
}

export function assertProbeEvidence(report, { expectedVersion, profile, packageName }) {
  if (!isPlainObject(report) || report.ok !== true || !report.actualCliVersion ||
      report.actualCliVersion !== expectedVersion || (report.version !== undefined && report.version !== expectedVersion)) {
    throw new Error(`Expected passing ${profile} probe evidence for DSH ${expectedVersion}`)
  }
  assertConfigurationExport(report.configurationExport, { profile, packageName, label: profile })
  if (!isPlainObject(report.runtimeLoad) || report.runtimeLoad.ok !== true) {
    throw new Error(`Missing passing ${profile} runtimeLoad`)
  }
  if (profile === 'headless' && (!isPlainObject(report.functional) || report.functional.ok !== true)) {
    throw new Error('Missing passing native functional evidence')
  }
}

/**
 * Validate the JSON evidence written by a project's `tests/native/probe.mjs`.
 * @param {unknown} result Parsed evidence report; behavior cases must contain input, expected, actual and ok: true.
 * @param {{ expectedVersion?: string, expectedCases: Record<string, unknown> }} options
 * @returns {{ runtimeLoad: Record<string, unknown>, cases: Record<string, unknown> }}
 */
export function assertNativeProbeEvidence(result, { expectedVersion, expectedCases } = {}) {
  if (!isPlainObject(result)) {
    throw new Error('Native probe did not write a JSON evidence object')
  }
  if (result.ok !== true) {
    throw new Error('Native probe evidence must report ok: true')
  }
  if (typeof result.actualCliVersion !== 'string' || !result.actualCliVersion.trim()) {
    throw new Error('Native probe evidence is missing actualCliVersion')
  }
  if (expectedVersion && result.actualCliVersion !== expectedVersion) {
    throw new Error(`Native probe ran against DSH ${result.actualCliVersion}; expected ${expectedVersion}`)
  }
  if (!isPlainObject(result.runtimeLoad) || result.runtimeLoad.ok !== true) {
    throw new Error('Native probe evidence is missing passing runtimeLoad ({ ok: true })')
  }
  if (!isPlainObject(result.cases) || Object.keys(result.cases).length === 0) {
    throw new Error('Native probe evidence is missing non-empty behavior cases')
  }
  for (const [name, value] of Object.entries(result.cases)) {
    if (!name.trim()) throw new Error('Native probe evidence contains an empty case name')
    if (!isPlainObject(value)) {
      throw new Error(`Native probe case ${name} must be an object with ok: true, input, expected and actual`)
    }
    if (value.ok !== true) {
      throw new Error(`Native probe case ${name} did not report ok: true`)
    }
    for (const key of ['input', 'expected', 'actual']) {
      if (!Object.hasOwn(value, key)) throw new Error(`Native probe case ${name} is missing ${key}`)
      if (!isJsonValue(value[key])) throw new Error(`Native probe case ${name} ${key} must be a JSON value`)
    }
    if (!isDeepStrictEqual(value.expected, value.actual)) {
      throw new Error(`Native probe case ${name} reported ok: true but actual does not equal expected (expected ${JSON.stringify(value.expected)}, actual ${JSON.stringify(value.actual)})`)
    }
  }
  checkCases(result.cases, expectedCases, 'Native')
  return { runtimeLoad: result.runtimeLoad, cases: result.cases }
}

// Installs the archive with the DSH CLI in a throwaway home and runs the project's native probe.
export async function probeArchive(input, version, deps = {}) {
  const target = realpathSync(input)
  return nativeProbe(
    version,
    (cli, options) => cli('install the archive', ['plugin', '--profile', 'headless', 'add', target, '--ignore-scripts'], options),
    deps,
  )
}

export async function nativeProbe(version, install, deps = {}) {
  const cwd = deps.cwd ?? defaultRoot
  const probePath = deps.probeFilePath ?? join(cwd, 'tests', 'native', 'probe.mjs')
  const casesPath = deps.casesFilePath ?? join(cwd, 'tests', 'native', 'cases.mjs')
  const patchPath = deps.patchFilePath ?? join(cwd, 'tests', 'native', 'patch.mjs')
  const customProbe = existsSync(probePath)
  if (customProbe && existsSync(casesPath)) throw new Error('Expected one native probe entry')
  if (!customProbe && !existsSync(casesPath)) throw new Error('Missing the native probe tests/native/probe.mjs or tests/native/cases.mjs')
  const makeScratch = deps.scratchDir ?? scratchDir
  const fetchCli = deps.fetchDsh ?? fetchDsh
  const runCli = deps.run ?? run
  const inspectHome = deps.reportHome ?? reportHome
  const loadParser = deps.loadConfigDumpParser ?? loadConfigDumpParser
  const baseEnv = deps.env ?? process.env

  const casesUrl = customProbe ? undefined : pathToFileURL(realpathSync(casesPath)).href
  let toolSpec, expectedCases
  if (!customProbe) {
    const { toolExpectations } = await import('./tool-probe.mjs')
    toolSpec = (await import(casesUrl)).default
    expectedCases = toolExpectations(toolSpec)
  }
  const scratch = makeScratch('dsh-native-')
  try {
    const env = isolatedProbeEnv(baseEnv, scratch)
    const patch = join(scratch, 'probe.patch.yml')
    const reportFile = join(scratch, 'native-probe-evidence.json')
    const row = { id: 'native-probe', name: customProbe ? pathToFileURL(realpathSync(probePath)).href : new URL('./tool-probe.mjs', import.meta.url).href }
    // Windows sandbox temp must not inherit the workspace grant.
    const workspace = join(scratch, 'workspace')
    mkdirSync(workspace)
    const options = { cwd: workspace, env }

    try {
      const bin = await fetchCli(version, { env: baseEnv })
      const patchMod = deps.loadPatchModule
        ? await deps.loadPatchModule(bin)
        : (existsSync(patchPath) ? await import(pathToFileURL(patchPath).href) : undefined)
      let patchRows
      if (patchMod && patchMod.insert !== undefined) {
        if (!Array.isArray(patchMod.insert)) {
          throw new Error('tests/native/patch.mjs must export insert as an array of patch rows')
        }
        patchRows = [{ id: 'headless-runner', disabled: true }, { insert: [...patchMod.insert, row] }]
      } else if (patchMod && typeof patchMod.patches === 'function') {
        const extra = await patchMod.patches(bin)
        if (!Array.isArray(extra)) throw new Error('tests/native/patch.mjs patches() must return an array')
        patchRows = [{ id: 'headless-runner', disabled: true }, ...extra, { insert: [row] }]
      } else {
        patchRows = [{ id: 'headless-runner', disabled: true }, { insert: [row] }]
      }
      // JSON is valid YAML, so the patch needs no YAML serializer.
      writeFileSync(patch, JSON.stringify(patchRows, null, 2) + '\n')

      const cli = (name, args, overrides) => runCli(name, process.execPath, [bin, ...args], { ...options, ...overrides })
      const versionOut = (await cli('check the DSH CLI', ['--version'], { capture: true, echo: false })).stdout.trim()
      if (versionOut !== version) {
        throw new Error(`Expected DSH CLI version ${version}, got ${versionOut || '(empty)'}`)
      }
      await install(cli, options)
      const manifest = json(join(cwd, 'package.json'))
      const dump = await cli('dump the headless profile configuration', ['--profile', 'headless', '--patch', patch, '--dump-config'], { capture: true, echo: false })
      const configExport = deps.checkConfig
        ? await deps.checkConfig(dump.stdout, { bin, profile: 'headless' })
        : assertNativeConfigExport(dump.stdout, { packageName: manifest.name, profile: 'headless', parseEntries: await loadParser(bin) })
      log(`Native configuration export verified: profile=${configExport.profile}, package=${manifest.name}, entry=${configExport.entryName}, enabled=true, entries=${configExport.entryCount}`)
      await cli('run the native probe', ['--profile', 'headless', '--patch', patch, 'probe'], {
        env: {
          ...env, DSH_NATIVE_PROBE_CLI_VERSION: versionOut, DSH_NATIVE_PROBE_REPORT: reportFile,
          ...(casesUrl ? { DSH_NATIVE_PROBE_CASES: casesUrl } : {}),
        },
      })
      const probe = readNativeProbeReport(reportFile)
      if (customProbe && patchMod?.assertEvidence) {
        const report = { ...probe, configurationExport: configExport }
        const context = { expectedVersion: versionOut, profile: 'headless', packageName: manifest.name }
        assertProbeEvidence(report, context)
        await patchMod.assertEvidence(report, context)
        log('Native probe evidence verified: runtime load and functional checks passed')
        return report
      }
      if (customProbe) {
        const source = await import(pathToFileURL(realpathSync(probePath)).href)
        assertNativeProbeEvidence(probe, { expectedVersion: version, expectedCases: source.expectedCases })
      } else {
        assertNativeProbeEvidence(probe, { expectedVersion: version, expectedCases })
        const names = Object.keys(probe.cases)
        const expectedNames = Object.keys(toolSpec.cases)
        if (names.length !== expectedNames.length || expectedNames.some((name) => !Object.hasOwn(probe.cases, name))) {
          throw new Error(`Native tool probe cases [${names.join(', ')}] do not match tests/native/cases.mjs [${expectedNames.join(', ')}]`)
        }
        for (const name of expectedNames) {
          if (!isDeepStrictEqual(probe.cases[name].input, JSON.parse(JSON.stringify(toolSpec.cases[name].input)))) {
            throw new Error(`Native tool probe case ${name} input does not match tests/native/cases.mjs`)
          }
        }
      }
      log(`Native probe evidence verified: runtimeLoad=ok, behavior cases=${Object.keys(probe.cases).join(', ')}`)
      return { ...probe, configurationExport: configExport }
    } catch (error) {
      inspectHome(env.DSH_HOME)
      throw sanitizeDiagnosticError(error)
    }
  } finally {
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }) } catch (error) { console.warn(`Cleanup skipped: ${error.message}`) }
  }
}

export { isolatedProbeEnv, checkCases }
