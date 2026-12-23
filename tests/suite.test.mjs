import assert from 'node:assert/strict'
import { copyFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { createTarArchive, createTempWorkspace } from './helpers.mjs'
import { runSuite } from '../src/suite.mjs'
import { stepBudgetMs } from '../src/commands.mjs'
import { assertProbeEvidence } from '../src/checks.mjs'
import { assertCaseScope } from '../src/web.mjs'

const versions = ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3']
const manifest = { name: 'tool', version: '1.0.0', engines: { dsh: '>=' + versions[0] },
  dsh: { ci: { dshRange: true, web: true } }, devDependencies: { '@deepseek-ai/dsh': versions[2] },
  scripts: { build: 'build', typecheck: 'types', unit: 'unit', client: 'browser' } }

function fixture(t, fail = []) {
  const cwd = createTempWorkspace(t)
  const temp = createTempWorkspace(t)
  writeFileSync(join(cwd, 'package.json'), JSON.stringify(manifest))
  const { archivePath } = createTarArchive(createTempWorkspace(t), manifest)
  const events = [], completed = []
  let lookups = 0
  const options = { cwd, temp, env: { Ci_Dsh_Version: '9.9.9' }, suite: { checks: Object.keys(manifest.scripts).slice(1), prepareWeb: false },
    fetchPublished: async () => { lookups++; return [...versions].reverse() },
    async runCommand(name, command, args, options) {
      events.push({ name, args, ...options })
      if (name === 'pack') copyFileSync(archivePath, args.at(-1))
      assert.ok(existsSync(options.env.DSH_HOME))
      await setImmediate()
      if (fail.includes(name)) throw new Error('failure')
      completed.push(name)
      return { code: 0 }
    },
  }
  return { events, options, completed, lookups: () => lookups }
}

for (const mode of ['local', 'compat', 'test']) test(`${mode} builds once, uses the selected inventory and isolates each branch`, async t => {
  const { options, events, lookups } = fixture(t)
  const rows = await runSuite(mode, options)
  assert.ok(rows.every(row => row.passed))
  assert.equal(lookups(), mode === 'compat' ? 1 : 0)
  assert.equal(events[0].name, mode === 'test' ? 'build' : 'pack')
  assert.deepEqual(events.slice(1, 4).map(row => row.name), options.suite.checks)
  const selected = mode === 'compat' ? versions : mode === 'local' ? [versions[2]] : []
  for (const kind of ['native', 'web']) {
    const probes = events.filter(row => row.name.startsWith(kind))
    assert.deepEqual(probes.map(row => row.args.at(-1)), selected)
    for (const { args } of probes) {
      assert.equal(args[3], events[0].args.at(-1))
      assert.equal(args[4], '--sha256')
      assert.match(args[5], /^[A-F0-9]{64}$/)
      assert.ok(!args.includes('--cases'))
    }
  }
  for (const field of ['DSH_HOME', 'DSH_AGENTS_HOME', 'TMP']) assert.equal(new Set(events.map(row => row.env[field])).size, events.length)
  assert.ok(events.every(row => row.env.Ci_Dsh_Version === undefined && row.timeoutMs === stepBudgetMs && row.enforceProcessBudget === (mode === 'test')))
  assert.deepEqual(readdirSync(options.temp), [])
})

test('failed builds stop; branch errors are collected after all started work settles within lane bounds', async t => {
  const stopped = fixture(t, ['pack'])
  await assert.rejects(runSuite('local', stopped.options), /pack: failure/)
  assert.equal(stopped.events.length, 1)
  const { options, completed } = fixture(t, ['client', `native (${versions[0]})`])
  const original = options.runCommand
  const active = {}, peak = {}
  options.runCommand = async (name, ...args) => {
    const lane = name.split(' ')[0]
    active[lane] = (active[lane] ?? 0) + 1
    peak[lane] = Math.max(active[lane], peak[lane] ?? 0)
    try { return await original(name, ...args) } finally { active[lane]-- }
  }
  await assert.rejects(runSuite('compat', options), /client: failure.*native.*failure/)
  assert.ok(completed.includes(`web (${versions[2]})`))
  assert.equal(peak.web, 1)
  assert.equal(peak.native, 2)
  assert.deepEqual(readdirSync(options.temp), [])
  options.suite.nativeConcurrency = 0
  await assert.rejects(runSuite('local', options), /concurrency/)
})

test('custom evidence requires the exact target, enabled entry, load, functional success and explicit scope', () => {
  const expected = { expectedVersion: '1.0.0', profile: 'headless', packageName: 'tool' }
  const report = { ok: true, actualCliVersion: '1.0.0', runtimeLoad: { ok: true }, functional: { ok: true },
    configurationExport: { entryName: 'tool', profile: 'headless', enabled: true, entryCount: 1 } }
  assertProbeEvidence(report, expected)
  for (const delta of [{ version: '1.1.0' }, { ok: false }, { runtimeLoad: {} }, { functional: { ok: false } },
    ...[{ enabled: undefined, disabled: false }, { disabled: true }, { profile: 'web' }, { entryName: 'other' }, { entryCount: 0 }]
      .map(cfg => ({ configurationExport: { ...report.configurationExport, ...cfg } }))]) {
    assert.throws(() => assertProbeEvidence({ ...report, ...delta }, expected))
  }
  const web = { requestedCases: ['a'], cases: { a: { ok: true } } }
  assertCaseScope(web, ['a'])
  assert.throws(() => assertCaseScope(web, ['a', 'b']))
  assert.throws(() => assertCaseScope({ ...web, cases: { a: { ok: false } } }, ['a']))
})
