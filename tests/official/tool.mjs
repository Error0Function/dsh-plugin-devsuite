import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runToolProbe } from '../../src/tool-probe.mjs'

const [directory, example] = process.argv.slice(2)
assert(directory && example, 'Usage: node tests/official/tool.mjs <official-root> <example-dir>')
const root = realpathSync(directory)
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const manifest = join(root, 'package.json')
assert(existsSync(manifest), `Missing official test manifest: ${manifest}`)
const { devDependencies } = json(manifest)
const fromRoot = createRequire(manifest)
function official(name, version = '0.3.0-rc.3') {
  assert.equal(devDependencies?.[name], version, `Expected ${name}@${version} in ${manifest}`)
  const modules = join(root, 'node_modules')
  const pkg = realpathSync(join(modules, name))
  const installed = json(join(pkg, 'package.json'))
  assert(pkg.startsWith(modules + sep) && installed.name === name && installed.version === version, `Invalid ${name} at ${pkg}`)
  const entry = realpathSync(fromRoot.resolve(name))
  assert(entry.startsWith(pkg + sep), `Unexpected resolution of ${name}: ${entry}`)
  return entry
}

const cordis = official('@deepseek-ai/cordis', '4.2.1')
const tools = official('@deepseek-ai/dsh-tools')
const loop = official('@deepseek-ai/dsh-agent-loop-testkit')
const fixtures = official('@deepseek-ai/dsh-tool-testkit')
for (const owner of [loop, fixtures]) {
  assert.equal(createRequire(owner).resolve('@deepseek-ai/dsh-tools'), tools)
  assert.equal(createRequire(owner).resolve('@deepseek-ai/cordis'), cordis)
}
const { Context } = await import(pathToFileURL(cordis))
const { mountAgentLoopTestDependencies } = await import(pathToFileURL(loop))
const { executeModelToolFixture } = await import(pathToFileURL(fixtures))
const { isJsonValue } = createRequire(tools)('@deepseek-ai/dsh-util-values')
assert.equal(typeof isJsonValue, 'function')

// Resolve the example's peer normally from the independent test install.
using staging = mkdtempDisposableSync(join(root, '.tool-'))
for (const file of ['index.js', 'package.json']) copyFileSync(join(example, file), join(staging.path, file))
const entry = join(staging.path, 'index.js')
assert.equal(createRequire(entry).resolve('@deepseek-ai/dsh-tools'), tools)
const cases = join(staging.path, 'cases.mjs')
copyFileSync(new URL('../../examples/simple/cases.mjs', import.meta.url), cases)
const { default: spec } = await import(pathToFileURL(cases))
const ids = Object.keys(spec.cases)
assert.deepEqual(ids, ['empty', 'ascii', 'unicode', 'combining', 'render'])
assert.equal(typeof spec.cases.render.rendered, 'string')
const ctx = new Context()
try {
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(await import(pathToFileURL(entry)))
  const definition = ctx.tools.get(spec.tool)
  assert.equal(definition?.name, 'text_digest')
  const calls = []
  ctx.on('tools/result', exec => { calls.push([exec.callId, exec.arguments, exec.definition === definition]) })
  const model = (id, input) => executeModelToolFixture(ctx, {
    name: spec.tool, callId: `model:${id}`, arguments: input, signal: new AbortController().signal,
  })
  const probe = (host, cases) => runToolProbe(host, { tool: spec.tool, cases }, isJsonValue)
  const report = await probe(ctx, spec.cases)
  assert.deepEqual(Object.keys(report), ids)
  for (const [id, { input, expected, rendered }] of Object.entries(spec.cases)) {
    const result = await model(id, input)
    assert.equal(result.isError, false, id)
    assert.deepEqual(result.value, expected, id)
    if (rendered !== undefined) assert.deepEqual(result.content, [{ type: 'text', text: rendered }])
    const value = rendered === undefined ? expected : { output: expected, rendered }
    assert.deepEqual(report[id], { ok: true, input, expected: value, actual: value }, id)
    console.log(id, 'model and probe:', value)
  }
  assert.deepEqual(calls, ['native-probe', 'model'].flatMap(prefix =>
    ids.map(id => [`${prefix}:${id}`, spec.cases[id].input, true])))
  console.log('Verified ten call IDs, arguments, order and the shared tool definition')

  const invalid = await model('missing', {})
  assert.equal(invalid.isError, true)
  assert.equal(invalid.error.info.code, 'INVALID_ARGS')
  await assert.rejects(probe(ctx, { missing: { input: {}, expected: null } }), /case missing failed: invalid arguments: .*text/)
  console.log('Missing text rejected by the Host on both paths')

  // Only corrupt completed Host replies, never synthesize successful execution.
  async function corrupt(id, change, error) {
    const execute = async batch => {
      const { results } = await ctx.tools.execute(batch)
      assert.equal(results.length, 1)
      assert.equal(results[0].result.isError, false)
      return { results: change(structuredClone(results[0])) }
    }
    await assert.rejects(probe({ tools: { execute } }, { [id]: spec.cases[id] }), error)
    console.log(id, 'probe rejected:', error.source)
  }
  await corrupt('unicode', row => {
    row.result.value.codePoints++
    return [row]
  }, /case unicode did not match/)
  await corrupt('render', row => {
    row.result.content[0].text += ' '
    return [row]
  }, /case render did not match/)
  await corrupt('ascii', () => [], /expected exactly one result, got 0/)
  await corrupt('ascii', row => [row, row], /expected exactly one result, got 2/)
  await corrupt('ascii', row => [{ ...row, callId: 'other' }], /result callId .* does not match/)

  ctx.on('tools/pre-execute', async () => ({ kind: 'deny', reason: 'blocked by test policy' }))
  const denied = await model('denied', spec.cases.ascii.input)
  assert.equal(denied.isError, true)
  assert.equal(denied.error.message, 'blocked by test policy')
  await assert.rejects(probe(ctx, { ascii: spec.cases.ascii }), /case ascii failed: blocked by test policy/)
  console.log('Host denial verified on both paths')
} finally {
  await ctx.fiber.dispose()
}
