import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { run, stepBudgetMs, log } from './commands.mjs'
import { assertManifestsMatch, digest, isolatedProbeEnv, readPackedManifest, repoPaths } from './checks.mjs'
import { readCiOptions, readTargetDshVersion, resolveDshSelection } from './dsh-versions.mjs'

const cli = fileURLToPath(new URL('./ci.mjs', import.meta.url))

async function lane(steps, concurrency, execute) {
  const queue = steps.values()
  await Promise.all(Array.from({ length: Math.min(concurrency, steps.length) }, async () => {
    for (const step of queue) await execute(step)
  }))
}

// Each probe gets a fresh process budget, home and temp directory, but shares the locked CLI cache.
export async function runSuite(mode, { cwd = process.cwd(), env = process.env, suite = {},
  fetchPublished, runCommand = run, temp = env.RUNNER_TEMP || tmpdir() } = {}) {
  const { manifest } = repoPaths(cwd)
  const { checks, nativeConcurrency = 2, webConcurrency = 1 } = suite
  const sourceOnly = mode === 'test'
  if (!['test', 'local', 'compat'].includes(mode)) throw new Error(`Unknown suite: ${mode}`)
  for (const count of [nativeConcurrency, webConcurrency]) {
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('Expected positive integer concurrency')
  }
  if (!checks && !manifest.scripts?.['test:code']) throw new Error('Source checks require a test:code script')
  const scripts = checks ?? [...(manifest.scripts.typecheck ? ['typecheck'] : []), 'test:code']
  if (!Array.isArray(scripts) || !scripts.length || new Set(scripts).size !== scripts.length ||
      scripts.some(name => typeof name !== 'string' || name === 'test' || !manifest.scripts?.[name]?.trim())) {
    throw new Error('Expected distinct source check scripts defined in package.json')
  }
  const { web } = readCiOptions(manifest)
  const versions = sourceOnly ? [] : mode === 'compat'
    ? (await resolveDshSelection({ cwd, env, manifest, fetchPublished })).versions
    : [readTargetDshVersion(manifest)]
  const scratch = mkdtempSync(join(temp, 'dsh-suite-'))
  const archive = join(scratch, 'candidate.tgz')
  const results = []
  const started = Date.now()
  async function execute([name, command, ...args]) {
    const row = { name, passed: false }
    const start = Date.now()
    const index = results.push(row)
    try {
      const branch = isolatedProbeEnv(env, join(scratch, String(index)))
      for (const key of Object.keys(branch)) if (/^ci_dsh_version$/i.test(key)) delete branch[key]
      branch.DSH_KIT_CACHE_DIR = env.DSH_KIT_CACHE_DIR || temp
      const { code, lines } = await runCommand(name, command, args, {
        cwd, env: branch, capture: true, echo: false, allowFailure: true,
        enforceProcessBudget: sourceOnly, timeoutMs: stepBudgetMs,
      })
      if (lines?.length) console.log(`=== ${name} ===\n${lines.join('\n')}`)
      if (code !== 0) throw new Error(`exit ${code}`)
      row.passed = true
    } catch (error) {
      row.error = error.message
    } finally {
      row.ms = Date.now() - start
    }
    return row.passed
  }
  try {
    const build = sourceOnly
      ? (manifest.scripts.build && ['build', 'pnpm', 'run', 'build'])
      : ['pack', 'pnpm', 'pack', '--out', archive]
    if (!build || await execute(build)) {
      let sha256
      if (!sourceOnly) {
        assertManifestsMatch(manifest, await readPackedManifest(archive))
        sha256 = digest(archive)
        log(`Local archive: ${manifest.name}@${manifest.version}, SHA-256 ${sha256}`)
      }
      const probes = (name, task) => versions.map(version => [
        `${name} (${version})`, process.execPath, cli, task, '--tgz', archive, '--sha256', sha256, '--version', version,
      ])
      await Promise.all([
        lane(scripts.map(name => [name, 'pnpm', 'run', name]), scripts.length, execute),
        lane(probes('native', 'recheck'), nativeConcurrency, execute),
        web && !sourceOnly && (async () => {
          if (suite.prepareWeb !== false && !await execute(['prepare Web', process.execPath, cli, 'web-prepare'])) return
          await lane(probes('web', 'recheck-web'), webConcurrency, execute)
        })(),
      ])
    }
    const failed = results.filter(row => !row.passed)
    log(`Test summary: ${Date.now() - started}ms | ` + results.map(row =>
      `${row.name} ${row.ms}ms (${row.passed ? 'passed' : row.error})`).join(' | '))
    if (failed.length) throw new AggregateError(failed, 'Suite failed: ' + failed.map(row => `${row.name}: ${row.error}`).join('; '))
    return results
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}
