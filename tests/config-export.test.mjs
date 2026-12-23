import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import * as checks from '../src/checks.mjs'
import { createTempWorkspace, installFakeDshCli } from './helpers.mjs'

const entry = { id: 'tool', name: 'demo' }
const condition = { __jsExpr: 'true' }
const dump = '# == demo\n- name: demo'
const verify = rows => checks.assertNativeConfigExport(dump, { packageName: 'demo', parseEntries: () => rows })

test('a condition is neither static enablement nor static disablement', () => {
  assert.throws(() => verify([{ ...entry, disabled: condition }]), /conditional/)
  for (const name of ['cordis:group', '@deepseek-ai/cordis-plugin-group']) {
    const nested = (outer, inner) => [{ name, disabled: outer, config: [{ name, config: [{ ...entry, disabled: inner }] }] }]
    assert.throws(() => verify(nested(condition, false)), /conditional/)
    assert.throws(() => verify(nested(true, condition)), /configuration disabled/)
    assert.throws(() => verify(nested(condition, true)), /configuration disabled/)
    assert.equal(verify([...nested(condition, false), entry]).entryCount, 1)
    assert.equal(verify(nested(false, false)).entryId, 'tool')
  }
})

test('isolated probes replace both home paths and case variants', t => {
  const scratch = createTempWorkspace(t)
  const env = checks.isolatedProbeEnv({ dsh_home: 'outer', Dsh_Agents_Home: 'outer', DSH_AGENTS_HOME: 'outer', Temp: 'outer' }, scratch)
  assert.equal(env.DSH_AGENTS_HOME, join(scratch, 'agents'))
  assert.ok(existsSync(env.DSH_AGENTS_HOME))
  assert.notEqual(env.DSH_AGENTS_HOME, env.DSH_HOME)
  assert.ok(!Object.values(env).includes('outer'))
})

for (const includeFormat of ['parseEntryYaml', 'entryListSchema']) {
  test(`offline ${includeFormat} accepts only the fixture CLI's exact dumps`, async t => {
    const cwd = createTempWorkspace(t)
    const bin = installFakeDshCli(cwd, '0.2.4', { includeFormat, packageName: 'demo' })
    const parseEntries = await checks.loadConfigDumpParser(bin)
    const emit = dsh => {
      writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'demo', dsh }))
      const env = { ...process.env, DSH_HOME: cwd, FAKE_PLUGIN_ROOT: cwd }
      return execFileSync(process.execPath, [bin, '--dump-config'], { cwd, encoding: 'utf8', env })
    }
    const base = emit({})
    const complete = emit({ bundle: { patch: './patch.yml' } })
    const check = text => checks.assertNativeConfigExport(text, { packageName: 'demo', parseEntries })
    assert.equal(check(complete).entryId, 'plugin-entry')
    assert.throws(() => check(base), /contributing configuration layer/)
    assert.throws(() => check(complete.replace('plugin-entry', 'other')), /Unknown offline config dump/)
    assert.throws(() => parseEntries(dump), /Unknown offline config dump/)
    if (includeFormat === 'entryListSchema') {
      const include = createRequire(bin).resolve('@deepseek-ai/cordis-plugin-include')
      const yaml = createRequire(include)('js-yaml')
      assert.throws(() => yaml.load(complete), /Wrong fixture schema/)
      assert.throws(() => yaml.load(complete, { schema: {} }), /Wrong fixture schema/)
    }
  })
}
