import { hash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expectedCiJobs, hostedPlatforms, planDshMatrix } from '../src/checks.mjs'

export const assetsDir = fileURLToPath(new URL('../src', import.meta.url))
export const defaultCommit = '0123456789abcdef0123456789abcdef01234567'

// Build a subprocess environment with the fixture directory as the first PATH entry while keeping
// the rest of the machine environment intact for git/tar. Collapse every case-insensitive PATH key
// into the platform-native one so commands.mjs never resolves a stale Path before our fixture PATH.
export function fixturePathEnv(binDir, extraEnv = {}) {
  const inherited = Object.entries(process.env).filter(([key]) => !/^(GITHUB_|RUNNER_|CI$|CI_|DSH_KIT_CACHE_DIR$)/i.test(key))
  const merged = { ...Object.fromEntries(inherited), ...extraEnv }
  const env = {}
  const inheritedPath = []
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) continue
    if (key.toLowerCase() === 'path') inheritedPath.push(value)
    else env[key] = value
  }
  env[process.platform === 'win32' ? 'Path' : 'PATH'] = [binDir, ...inheritedPath].filter(Boolean).join(delimiter)
  return env
}

export function createTempWorkspace(t, prefix = 'plugin-ci-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t?.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  // Match the paths resolved by Node when the system temp directory is a symlink.
  return realpathSync(dir)
}

export function runGit(cwd, args, extraEnv = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...extraEnv,
    },
  })
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${result.status}): ${result.stderr || result.stdout}`)
  }
  return result.stdout.trim()
}

function initGitRepo(cwd) {
  runGit(cwd, ['init'])
  runGit(cwd, ['add', '.'])
  runGit(cwd, ['commit', '-m', 'init'])
  return runGit(cwd, ['rev-parse', 'HEAD'])
}

// A single-target native job must run without the Web or registry modules.
function copyPluginKitSources(pluginDir, ci) {
  const scriptsDir = join(pluginDir, 'scripts')
  mkdirSync(scriptsDir, { recursive: true })
  const files = ['ci', 'suite', 'checks', 'commands', 'dsh-versions', 'json', 'identity', 'step-budget', 'project', 'probes', 'source', 'candidate', 'jobs']
  if (ci?.web) files.push('web')
  if (ci?.dshRange) files.push('dsh-inventory')
  for (const file of files) {
    writeFileSync(join(scriptsDir, `${file}.mjs`), readFileSync(join(assetsDir, `${file}.mjs`)))
  }
}

export function createPluginFixture(t, {
  manifest,
  files = {},
  cliVersion = manifest.devDependencies['@deepseek-ai/dsh'],
  cliVersions,
  cliOptions = {},
  pnpmOptions = {},
  git = false,
  dirs = [],
} = {}) {
  const root = createTempWorkspace(t)
  const pluginDir = join(root, 'plugin')
  const binDir = join(root, 'bin')
  const runnerTemp = join(root, 'runner-temp')
  mkdirSync(runnerTemp, { recursive: true })
  mkdirSync(join(pluginDir, 'tests', 'native'), { recursive: true })
  for (const dir of dirs) mkdirSync(join(pluginDir, dir), { recursive: true })
  copyPluginKitSources(pluginDir, manifest.dsh?.ci)
  installFakePnpm(binDir, pnpmOptions)
  for (const version of cliVersions ?? [cliVersion]) {
    installFakeDshCli(runnerTemp, version, { ...cliOptions, packageName: manifest.name })
  }
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  for (const [relPath, content] of Object.entries(files)) {
    const dest = join(pluginDir, relPath)
    mkdirSync(join(dest, '..'), { recursive: true })
    writeFileSync(dest, content)
  }
  const initGit = () => initGitRepo(pluginDir)
  const commit = git ? initGit() : null
  const env = (extra = {}) => fixturePathEnv(binDir, {
    RUNNER_TEMP: runnerTemp,
    FAKE_PLUGIN_ROOT: pluginDir,
    ...extra,
  })
  return { root, pluginDir, binDir, runnerTemp, commit, initGit, env }
}

export function createGithubApiFixture({
  repo,
  runId,
  jobs = [],
  run = {},
  manifest,
  tag,
  commit = defaultCommit,
  tagCommit = commit,
  dispatches,
} = {}) {
  return async (path, options) => {
    if (path === `actions/runs/${runId}`) {
      return {
        id: runId,
        path: '.github/workflows/ci.yml',
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        head_sha: commit,
        head_branch: tag,
        head_repository: { full_name: repo },
        repository: { full_name: repo },
        ...run,
      }
    }
    if (path.startsWith(`actions/runs/${runId}/jobs`)) {
      const page = new URL(path, 'https://fixture.invalid').searchParams.get('page') ?? '1'
      return { total_count: jobs.length, jobs: page === '1' ? jobs : [] }
    }
    if (manifest !== undefined && path === `contents/package.json?ref=${commit}`) {
      return { content: Buffer.from(JSON.stringify(manifest)).toString('base64') }
    }
    if (tag && path === `git/ref/tags/${encodeURIComponent(tag)}`) {
      return { object: { type: 'commit', sha: tagCommit } }
    }
    if (dispatches && path === 'actions/workflows/release.yml/dispatches') {
      dispatches.push(options.body)
      return {}
    }
    throw new Error(`Unexpected API path: ${path}`)
  }
}

export function createTarArchive(dir, manifest, files = {}) {
  const staging = join(dir, 'tar-staging-' + Math.random().toString(36).slice(2, 8))
  const pkgDir = join(staging, 'package')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  for (const [relPath, content] of Object.entries(files)) {
    const dest = join(pkgDir, relPath)
    mkdirSync(join(dest, '..'), { recursive: true })
    writeFileSync(dest, content)
  }
  const archiveName = manifest.name.replace(/^@/, '').replace('/', '-') + '.tgz'
  const archivePath = join(dir, 'dist', archiveName)
  mkdirSync(join(dir, 'dist'), { recursive: true })
  const res = spawnSync('tar', ['-czf', archivePath, '-C', staging, 'package'], { encoding: 'utf8' })
  rmSync(staging, { recursive: true, force: true })
  if (res.status !== 0) {
    throw new Error(`tar failed (${res.status}): ${res.stderr || res.stdout}`)
  }
  const sha256 = hash('sha256', readFileSync(archivePath)).toUpperCase()
  const digestPath = join(dir, 'dist', 'SHA256')
  writeFileSync(digestPath, sha256 + '\n')
  return { archivePath, digestPath, sha256 }
}

export function writeCandidateFixture(dir, {
  manifest,
  versions,
  dshRange = false,
  web = false,
  min,
  target,
  commit = defaultCommit,
  tag = null,
  source = dshRange ? 'registry' : 'single-target',
  range = manifest?.engines?.dsh ?? null,
  matrixOverride,
  files = { 'index.js': 'export const ok = true\n' },
} = {}) {
  const { archivePath, digestPath, sha256 } = createTarArchive(dir, manifest, files)
  const resolvedTarget = target ?? manifest.devDependencies['@deepseek-ai/dsh']
  const resolvedMin = min ?? resolvedTarget
  const resolvedVersions = versions ?? [resolvedTarget]
  const plan = planDshMatrix({
    min: resolvedMin,
    target: resolvedTarget,
    versions: resolvedVersions,
    dshRange,
    web,
  })
  const identity = {
    name: manifest.name,
    version: manifest.version,
    commit,
    tag,
    sha256,
    web,
    dsh: {
      mode: dshRange ? 'range' : 'single',
      dshRange,
      min: resolvedMin,
      target: resolvedTarget,
      range,
      source,
      versions: resolvedVersions,
    },
    matrix: matrixOverride ?? {
      nativeCount: plan.native.length,
      webCount: plan.web.length,
    },
  }
  const identityPath = join(dir, 'dist', 'candidate.json')
  writeFileSync(identityPath, JSON.stringify(identity, null, 2) + '\n')
  return { archivePath, digestPath, identityPath, sha256, identity, plan }
}

export function buildExpectedJobsPayload(plan, {
  baseline = false,
  baselineConclusion = baseline ? 'success' : 'skipped',
  includeDisabledWebPlaceholder = false,
  summaryStatus = 'completed',
  summaryConclusion = 'success',
} = {}) {
  const specs = expectedCiJobs(plan, { baseline })
  let id = 100
  const jobs = specs.map((spec) => {
    id++
    if (spec.isSummary) {
      return {
        id,
        name: spec.name,
        status: summaryStatus,
        conclusion: summaryStatus === 'completed' ? summaryConclusion : null,
        labels: [spec.runner],
      }
    }
    if (spec.taskType === 'baseline') {
      return {
        id,
        name: spec.name,
        status: 'completed',
        conclusion: baselineConclusion,
        labels: baselineConclusion === 'skipped' ? [] : [spec.runner],
      }
    }
    return {
      id,
      name: spec.name,
      status: 'completed',
      conclusion: 'success',
      labels: [spec.runner],
    }
  })
  if (includeDisabledWebPlaceholder && !plan.webEnabled) {
    jobs.push({
      id: 9999,
      name: 'Web E2E (, DSH )',
      status: 'completed',
      conclusion: 'skipped',
      labels: [],
    })
  }
  return jobs
}

export function installFakeDshCli(runnerTemp, version, {
  reportedVersion = version,
  behavior = 'pass',
  includeFormat = 'parseEntryYaml',
  packageName = 'demo',
} = {}) {
  const pkgRoot = join(runnerTemp, `dsh-cli-${version}`, 'node_modules', '@deepseek-ai', 'dsh')
  const binDir = join(pkgRoot, 'bin')
  mkdirSync(binDir, { recursive: true })
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh',
    version,
    bin: { dsh: 'bin/dsh.mjs' },
  }, null, 2) + '\n')

  // Only these two literal outputs belong to the offline orchestration fixture.
  const base = [
    { id: 'base-entry', name: '@deepseek-ai/dsh-base' },
    { id: 'headless-runner', name: '@deepseek-ai/dsh-headless/runner' },
  ]
  const rows = [base, [...base, { id: 'plugin-entry', name: packageName }]]
  const dumps = rows.map((entries, index) => {
    const layer = index ? `# == ${packageName}\n` : ''
    return `# == @deepseek-ai/dsh-base\n${layer}${JSON.stringify(entries)}\n`
  })

  const cliScript = `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
if (args[0] === '--version') {
  console.log(${JSON.stringify(reportedVersion)})
  process.exit(0)
}
const home = process.env.DSH_HOME || process.cwd()
const profileIdx = args.indexOf('--profile')
const profile = profileIdx >= 0 ? args[profileIdx + 1] : 'default'
const profileDir = join(home, 'profiles', profile)
mkdirSync(profileDir, { recursive: true })
const stateFile = join(profileDir, 'state.json')
const readState = () => existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { installed: [] }

if (args[0] === 'plugin' && args.includes('add')) {
  const addIdx = args.indexOf('add')
  const target = args[addIdx + 1]
  const workspaceFile = join(profileDir, 'pnpm-workspace.yaml')
  if (!existsSync(workspaceFile)) {
    writeFileSync(workspaceFile, 'nodeLinker: isolated\\n')
  }
  const pkg = JSON.parse(readFileSync(join(process.env.FAKE_PLUGIN_ROOT || process.cwd(), 'package.json'), 'utf8'))
  if (target.startsWith('git+') && !args.includes('--ignore-scripts')) {
    const ws = readFileSync(workspaceFile, 'utf8')
    const commit = process.env.FAKE_GIT_COMMIT || ''
    const expectedKey = pkg.name + '@' + target.split('#')[0] + (commit ? '#' + commit : '')
    if (!ws.includes(expectedKey)) {
      console.error('ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED The package ' + pkg.name + ' has scripts\\nallowBuilds:\\n  ' + JSON.stringify(expectedKey) + ': true\\n')
      process.exit(1)
    }
    writeFileSync(join(profileDir, 'pnpm-lock.yaml'), 'importers:\\n  .: {}\\npackages:\\n  ' + expectedKey + ': {}\\n')
  }
  const state = readState()
  state.installed.push({ target, version: ${JSON.stringify(version)} })
  writeFileSync(stateFile, JSON.stringify(state, null, 2))
  process.exit(0)
}

if (args.includes('--dump-config')) {
  const pkg = JSON.parse(readFileSync(join(process.env.FAKE_PLUGIN_ROOT || process.cwd(), 'package.json'), 'utf8'))
  if (pkg.name !== ${JSON.stringify(packageName)}) throw new Error('Unexpected fixture package')
  const dumps = ${JSON.stringify(dumps)}
  process.stdout.write(dumps[pkg.dsh?.bundle?.patch ? 1 : 0])
  process.exit(0)
}

if (args.includes('probe')) {
  const patchIdx = args.indexOf('--patch')
  const patchFile = patchIdx >= 0 ? args[patchIdx + 1] : null
  const patchRows = patchFile ? JSON.parse(readFileSync(patchFile, 'utf8')) : []
  const insertRow = patchRows.find((row) => Array.isArray(row.insert))?.insert?.find((entry) => entry.id === 'native-probe')
  if (!insertRow) {
    console.error('Missing native-probe row in patch file')
    process.exit(2)
  }
  if (${JSON.stringify(behavior)} === 'fail-probe') {
    const logDir = join(home, 'logs')
    mkdirSync(logDir, { recursive: true })
    writeFileSync(join(logDir, 'probe.log'), 'probe failed at https://example.test/cb?token=supersecret1234\\n')
    console.error('Simulated DSH probe failure')
    process.exit(3)
  }
  const mod = await import(insertRow.name)
  const state = readState()
  const ctx = {
    dshVersion: ${JSON.stringify(version)},
    installed: state.installed,
    patchRows,
    configExport: { enabled: true, entries: state.installed.length },
  }
  if (typeof mod.apply === 'function') {
    await mod.apply(ctx)
  } else if (typeof mod.default === 'function') {
    await mod.default(ctx)
  }
  process.exit(0)
}

console.error('Unexpected fake dsh invocation: ' + JSON.stringify(args))
process.exit(4)
`
  writeFileSync(join(binDir, 'dsh.mjs'), cliScript.trimStart())
  const includeRoot = join(runnerTemp, `dsh-cli-${version}`, 'node_modules', '@deepseek-ai', 'cordis-plugin-include')
  mkdirSync(includeRoot, { recursive: true })
  writeFileSync(join(includeRoot, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/cordis-plugin-include',
    version: '1.2.0',
    type: 'module',
    main: 'index.js',
    exports: { '.': { default: './index.js' } },
  }, null, 2) + '\n')
  const lookup = [
    `const dumps = new Map(${JSON.stringify(dumps.map((text, i) => [text, rows[i]]))})`,
    'function lookup(text) {',
    "  if (!dumps.has(text)) throw new Error('Unknown offline config dump')",
    '  return structuredClone(dumps.get(text))',
    '}',
  ].join('\n') + '\n'
  if (includeFormat === 'entryListSchema') {
    const jsYamlRoot = join(includeRoot, 'node_modules', 'js-yaml')
    mkdirSync(jsYamlRoot, { recursive: true })
    writeFileSync(join(jsYamlRoot, 'index.cjs'), lookup + [
      'exports.schema = Object.freeze({})',
      'exports.load = (text, options) => {',
      "  if (options?.schema !== exports.schema) throw new Error('Wrong fixture schema')",
      '  return lookup(text)',
      '}',
    ].join('\n') + '\n')
    writeFileSync(join(jsYamlRoot, 'package.json'), JSON.stringify({ name: 'js-yaml', main: 'index.cjs' }))
    writeFileSync(join(includeRoot, 'index.js'), "import yaml from 'js-yaml'\nexport const entryListSchema = yaml.schema\n")
  } else if (includeFormat === 'parseEntryYaml') {
    writeFileSync(join(includeRoot, 'index.js'), lookup + 'export { lookup as parseEntryYaml }\n')
  } else {
    throw new Error(`Unknown Include fixture: ${includeFormat}`)
  }
  return join(binDir, 'dsh.mjs')
}

export function installFakePnpm(binDir, { publishedVersions = ['0.2.3'] } = {}) {
  mkdirSync(binDir, { recursive: true })
  const shimJs = join(binDir, 'pnpm-shim.mjs')
  const script = `
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const args = process.argv.slice(2)
if (process.env.FAKE_PNPM_LOG) {
  appendFileSync(process.env.FAKE_PNPM_LOG, JSON.stringify({ executable: process.argv[1], args }) + '\\n')
}
if (args[0] === '--version') {
  console.log('10.0.0')
  process.exit(0)
}
if (args[0] === 'view' && args[2] === 'versions') {
  console.log(JSON.stringify(${JSON.stringify(publishedVersions)}))
  process.exit(0)
}
if (args[0] === 'install') {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  writeFileSync(join(process.cwd(), '.installed-marker'), pkg.name + '@' + pkg.version)
  process.exit(0)
}
if (args[0] === 'pack') {
  const outIdx = args.indexOf('--out')
  const outFile = outIdx >= 0 ? args[outIdx + 1] : 'package.tgz'
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  const staging = join(dirname(outFile), '.pack-tmp-' + process.pid)
  const pkgDir = join(staging, 'package')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\\n')
  writeFileSync(join(pkgDir, 'index.js'), 'export const packed = true\\n')
  const tarRes = spawnSync('tar', ['-czf', outFile, '-C', staging, 'package'], { encoding: 'utf8' })
  if (tarRes.status !== 0) {
    console.error(tarRes.stderr || tarRes.stdout)
    process.exit(tarRes.status ?? 1)
  }
  process.exit(0)
}
if (args[0] === 'publish') {
  if (process.env.FAKE_PNPM_PUBLISH_MARKER) writeFileSync(process.env.FAKE_PNPM_PUBLISH_MARKER, JSON.stringify({ args }) + '\\n')
  process.exit(0)
}
if (args[0] === 'run' || args[0] === 'test') {
  process.exit(0)
}
console.error('Unhandled fake pnpm args:', args)
process.exit(1)
`
  writeFileSync(shimJs, script.trimStart())
  if (process.platform === 'win32') {
    const cmdPath = join(binDir, 'pnpm.cmd')
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${shimJs}" %*\r\n`)
  } else {
    const shPath = join(binDir, 'pnpm')
    writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${shimJs}" "$@"\n`)
    chmodSync(shPath, 0o755)
  }
  return binDir
}

export { hostedPlatforms }
