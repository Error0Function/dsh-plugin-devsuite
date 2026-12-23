import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assertNativeConfigExport, loadConfigDumpParser, readConfigDump } from '../../src/checks.mjs'

const bins = process.argv.slice(2)
assert.equal(bins.length, 3, 'Expected the rc.1, rc.2 and rc.3 CLI entry points in order')
const quoted = "# == demo\n- id: tool\n  name: 'demo'"
const nested = disabled => [
  '# == demo',
  '- id: outer',
  '  name: cordis:group',
  `  disabled: ${disabled}`,
  '  config:',
  '    - id: inner',
  '      name: cordis:group',
  '      config:',
  '        - id: tool',
  "          name: 'demo'",
].join('\n')

for (const [index, input] of bins.entries()) {
  const bin = realpathSync(input)
  const root = dirname(dirname(bin))
  const cli = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.equal(cli.name, '@deepseek-ai/dsh')
  assert.equal(cli.version, `0.3.0-rc.${index + 1}`)
  assert.equal(realpathSync(join(root, cli.bin.dsh)), bin)
  const fromCli = createRequire(bin)
  const name = '@deepseek-ai/cordis-plugin-include'
  const include = fromCli(`${name}/package.json`)
  assert.equal(include.name, name)
  const entry = fromCli.resolve(name)
  const parseEntries = await loadConfigDumpParser(bin)
  assert.equal(parseEntries, (await import(pathToFileURL(entry))).parseEntryYaml)
  const verify = text => assertNativeConfigExport(text, { packageName: 'demo', parseEntries })
  assert.deepEqual(verify(quoted).entries, [{ id: 'tool', name: 'demo' }])
  assert.equal(verify(nested('false')).entryId, 'tool')
  for (const [value, disabled] of [['false', false], ['true', true], ['!!js true', null]]) {
    const { rows } = readConfigDump(nested(value), parseEntries)
    assert.deepEqual(rows.map(row => row.id), ['outer', 'inner', 'tool'])
    assert.deepEqual(rows.map(row => row.disabled), [disabled, disabled, disabled])
  }
  assert.throws(() => verify(nested('true')), /configuration disabled/)
  assert.throws(() => verify(nested('!!js true')), /only conditional/)
  assert.throws(() => verify(quoted.replace('# == demo', '# == base')), /contributing configuration layer/)
  assert.throws(() => verify(quoted.replace("'demo'", "'demo-extra'")), /does not contain an active entry/)
  const broken = '# == demo\n- name: [broken'
  assert.throws(() => parseEntries(broken), { name: 'YAMLParseError' })
  assert.throws(() => verify(broken), /Could not parse DSH --dump-config YAML/)
  console.log(`${cli.version} Include ${include.version} (${entry}): quoted and nested enabled; disabled, conditional, missing layer, wrong package and invalid YAML rejected`)
}
