import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadConfigDumpParser, readConfigDump } from './checks.mjs'
import { sanitizeDiagnosticError } from './commands.mjs'

/** Use the consumer’s official loader-smoke driver, not a second CLI or a bundled DSH. */
export async function installedProfile({ bin, cwd, env, profile = 'web', root = process.cwd() }) {
  if (!env?.DSH_HOME || !env.DSH_AGENTS_HOME || !cwd) throw new Error('An isolated probe environment and cwd are required')
  const require = createRequire(resolve(root, 'package.json'))
  const driver = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-loader-smoke')).href)
  const directory = join(env.DSH_HOME, 'profiles', profile)
  const args = ['plugin', '--profile', profile]
  const cli = async (label, binArgs, variables = {}) => {
    try {
      const { stdout } = await driver.runLoaderSmoke({
        label, mode: 'lib', binScript: bin, libBinScript: bin, cwd, binArgs,
        env: { ...env, ...variables, DSH_HOME: env.DSH_HOME, DSH_AGENTS_HOME: env.DSH_AGENTS_HOME },
        processTimeoutMs: 120_000,
      })
      return stdout.trim()
    } catch (error) { throw sanitizeDiagnosticError(error) }
  }
  const launch = patch => ['--profile', profile, ...(patch ? ['--patch', patch] : [])]
  return {
    directory,
    version: () => cli('DSH version', ['--version']),
    add: file => cli('Install archive', [...args, 'add', realpathSync(file), '--ignore-scripts']),
    remove: name => cli('Remove package', [...args, 'remove', name, '--ignore-scripts']),
    async config(patch, variables) {
      const stdout = await cli('Export configuration', [...launch(patch), '--dump-config'], variables)
      const parseEntries = await loadConfigDumpParser(bin)
      return { stdout, parseEntries, ...readConfigDump(stdout, parseEntries) }
    },
    async observe(patch, prefix, variables) {
      const stdout = await cli('Observe installed Host', [...launch(patch), '--no-open', '--port', '0'], variables)
      const rows = stdout.split(/\r?\n/).filter(line => line.startsWith(prefix))
      assert.equal(rows.length, 1, `Expected one ${prefix} result`)
      return JSON.parse(rows[0].slice(prefix.length))
    },
    web(patchFile, options = {}) {
      if (profile !== 'web') throw new Error('Web operations require the web profile')
      return { ...options, bin, workspaceDir: cwd, env, patchFile, resolveLaunch: driver.resolveExampleLaunch }
    },
    inspect(name, expected) {
      const json = file => JSON.parse(readFileSync(file, 'utf8'))
      const spec = json(join(directory, 'package.json')).dependencies?.[name]
      const manifest = join(directory, 'node_modules', name, 'package.json')
      if (!expected) {
        assert.equal(spec, undefined)
        assert.equal(existsSync(manifest), false)
        return null
      }
      assert.match(spec, /^file:/)
      assert.equal(realpathSync(resolve(directory, spec.slice(5))), expected.archive)
      const pkg = json(manifest)
      assert.equal(pkg.name, name)
      assert.equal(pkg.version, expected.packed.version)
      const sha256 = hash('sha256', readFileSync(expected.archive))
      assert.equal(sha256, expected.sha256.toLowerCase())
      return { name, version: pkg.version, sha256 }
    },
  }
}

/** Patch optional entries that exist in the target release; insert the others. */
export async function webOverlay(bin, { provider, model, searchProvider, observer, extra = [] }) {
  const require = createRequire(realpathSync(bin))
  const base = require.resolve('@deepseek-ai/dsh-base/cordis.patch.yml')
  const { loadOptionalPatches } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href)
  const installed = loadOptionalPatches('web', base) ?? []
  const rows = [
    { id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model', disabled: false, config: { provider, model } },
    ...['deepseek-account', 'llm-deepseek', 'llm-deepseek-account'].map(id => ({ id, disabled: true })),
    { id: 'web', config: { searchProvider, fetchProvider: 'http' } },
  ]
  return [
    ...rows.map(row => installed.some(p => p.insert?.some(entry => entry.id === row.id)) ? row : { insert: [row] }),
    { id: 'connection', config: { trustedHosts: ['directory-picker.preview.invalid'] } },
    ...extra, { insert: [observer] },
  ]
}
