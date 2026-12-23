import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { nativeProbe } from '../src/checks.mjs'
import { apply, runToolProbe, toolExpectations } from '../src/tool-probe.mjs'
import { createTempWorkspace } from './helpers.mjs'

const makeTemp = t => createTempWorkspace(t, 'dsh-tool-probe-')

const makeSpec = () => ({
  tool: 'text_digest',
  cases: {
    empty: { input: { text: '' }, expected: { codePoints: 0 } },
    plain: { input: { text: 'ab' }, expected: { codePoints: 2 } },
    unicode: { input: { text: 'café 💡' }, expected: { codePoints: 6 } },
    combining: { input: { text: 'e\u0301' }, expected: { codePoints: 2 } },
    render: { input: { text: 'abc' }, expected: { codePoints: 3 }, rendered: 'Code points: 3' },
  },
})

const spec = makeSpec()
const plainSpec = { tool: spec.tool, cases: { plain: spec.cases.plain } }
const renderedSpec = { tool: spec.tool, cases: { render: spec.cases.render } }

const resultBatch = (input, result) => ({
  results: [{ callId: input.calls[0].id, result }],
  additionalContexts: [],
  concluded: false,
})

function toolContext(reply = sampleReply) {
  const batches = []
  return { batches, tools: { execute(batch) {
    batches.push(batch)
    return resultBatch(batch, reply(JSON.parse(batch.calls[0].arguments)))
  } } }
}

// Offline tests cover the batch protocol. The official suite exercises the actual tool.
function sampleReply({ text }) {
  const { expected, rendered } = Object.values(spec.cases).find(row => row.input.text === text)
  const content = rendered === undefined ? [] : [{ type: 'text', text: rendered }]
  return { isError: false, value: structuredClone(expected), content }
}
const wrongValue = () => ({ isError: false, value: { codePoints: 5 } })

test('toolExpectations validates the case specification and returns rendered expectations', () => {
  assert.deepEqual(toolExpectations(makeSpec()), {
    empty: { codePoints: 0 },
    plain: { codePoints: 2 },
    unicode: { codePoints: 6 },
    combining: { codePoints: 2 },
    render: { output: { codePoints: 3 }, rendered: 'Code points: 3' },
  })
  const invalid = [
    [null, /plain object/],
    [{ ...spec, extra: true }, /unsupported field: extra/],
    [{ ...spec, tool: ' ' }, /non-empty tool name/],
    [{ ...spec, cases: {} }, /non-empty cases object/],
    [{ ...spec, cases: { ' ': { input: {}, expected: 1 } } }, /names must not be empty/],
    [{ ...spec, cases: { bad: { input: {}, expected: 1, render: 'x' } } }, /unsupported field: render/],
    [{ ...spec, cases: { bad: { expected: 1 } } }, /bad is missing input/],
    [{ ...spec, cases: { bad: { input: {} } } }, /bad is missing expected/],
    [{ ...spec, cases: { bad: { input: { value: undefined }, expected: 1 } } }, /bad input must be a JSON value/],
    [{ ...spec, cases: { bad: { input: {}, expected: Number.NaN } } }, /bad expected must be a JSON value/],
    [{ ...spec, cases: { bad: { input: {}, expected: 1, rendered: 1 } } }, /bad rendered must be a string/],
  ]
  for (const [bad, pattern] of invalid) assert.throws(() => toolExpectations(bad), pattern)
})

test('toolExpectations rejects non-lossless JSON values without parallel recursive validation', () => {
  const sparse = [1, , 3]
  const decorated = [1]
  decorated.extra = 2
  const hidden = {}
  Object.defineProperty(hidden, 'value', { value: 1 })
  const circuit = {}
  circuit.self = circuit
  const invalidValues = [
    ['sparse array', { values: sparse }],
    ['negative zero', { value: -0 }],
    ['symbol value', { value: Symbol('value') }],
    ['symbol property', { [Symbol('property')]: 1 }],
    ['non-enumerable property', { value: hidden }],
    ['custom array property', { values: decorated }],
    ['non-finite number', { value: Number.POSITIVE_INFINITY }],
    ['undefined value', { value: undefined }],
    ['circular value', circuit],
  ]
  for (const [label, value] of invalidValues) {
    assert.throws(
      () => toolExpectations({ tool: 'text_digest', cases: { bad: { input: value, expected: 1 } } }),
      /bad input must be a JSON value/,
      `${label} input`,
    )
    assert.throws(
      () => toolExpectations({ tool: 'text_digest', cases: { bad: { input: {}, expected: value } } }),
      /bad expected must be a JSON value/,
      `${label} expected`,
    )
  }
  const nullPrototype = Object.assign(Object.create(null), { text: 'ab' })
  assert.deepEqual(toolExpectations({ tool: 'text_digest', cases: { ok: { input: nullPrototype, expected: 1 } } }), { ok: 1 })
})

test('runToolProbe sends raw JSON batches through ctx.tools.execute and accepts five good cases', async () => {
  const ctx = toolContext()
  const inputSpec = makeSpec()
  const cases = await runToolProbe(ctx, inputSpec)
  assert.equal(ctx.batches.length, 5)
  const names = Object.keys(inputSpec.cases)
  ctx.batches.forEach((batch, index) => {
    const name = names[index]
    assert.deepEqual(Object.keys(batch).sort(), ['calls', 'signal'])
    assert.ok(batch.signal instanceof AbortSignal)
    assert.deepEqual(batch.calls, [{
      type: 'tool-call',
      id: `native-probe:${name}`,
      name: 'text_digest',
      arguments: JSON.stringify(inputSpec.cases[name].input),
    }])
    assert.equal(typeof batch.calls[0].arguments, 'string')
  })
  assert.deepEqual(cases, {
    empty: { ok: true, input: { text: '' }, expected: { codePoints: 0 }, actual: { codePoints: 0 } },
    plain: { ok: true, input: { text: 'ab' }, expected: { codePoints: 2 }, actual: { codePoints: 2 } },
    unicode: { ok: true, input: { text: 'café 💡' }, expected: { codePoints: 6 }, actual: { codePoints: 6 } },
    combining: { ok: true, input: { text: 'e\u0301' }, expected: { codePoints: 2 }, actual: { codePoints: 2 } },
    render: {
      ok: true,
      input: { text: 'abc' },
      expected: { output: { codePoints: 3 }, rendered: 'Code points: 3' },
      actual: { output: { codePoints: 3 }, rendered: 'Code points: 3' },
    },
  })
  assert.deepEqual(inputSpec, makeSpec())
})

test('runToolProbe rejects Host errors even without a rendered expectation', async () => {
  for (const message of ['denied by policy', 'invalid output', 'render failed']) {
    const ctx = toolContext(() => ({ isError: true, error: { message } }))
    await assert.rejects(runToolProbe(ctx, plainSpec), new RegExp(`case plain failed: ${message}`))
  }
})

test('runToolProbe checks canonical values and exact single-text content', async () => {
  const wrong = toolContext(wrongValue)
  await assert.rejects(runToolProbe(wrong, plainSpec), /case plain did not match/)
  const withContent = content => toolContext(() => ({ ...sampleReply({ text: 'abc' }), content }))
  await assert.rejects(runToolProbe(withContent([{ type: 'text', text: 'wrong' }]), renderedSpec), /case render did not match/)
  for (const content of [[{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }], [{ type: 'image' }], [{ type: 'text', text: 1 }], []]) {
    await assert.rejects(runToolProbe(withContent(content), renderedSpec), /content must be exactly one text block/)
  }
  assert.deepEqual((await runToolProbe(toolContext(() => ({ isError: false, value: { codePoints: 2 } })), plainSpec)).plain.actual, { codePoints: 2 })
})

test('runToolProbe rejects missing, extra and mismatched Host results', async () => {
  const check = results => runToolProbe({ tools: { execute: () => ({ results }) } }, plainSpec)
  const callId = 'native-probe:plain'
  const good = { callId, result: sampleReply({ text: 'ab' }) }
  await assert.rejects(check([]), /expected exactly one result, got 0/)
  await assert.rejects(check([good, good]), /expected exactly one result, got 2/)
  await assert.rejects(check([{ ...good, callId: 'other' }]), /result callId .* does not match/)
  await assert.rejects(check([{ callId }]), /did not return a successful result/)
  await assert.rejects(runToolProbe({ tools: {} }, plainSpec), /Host tools service.*execute/)
})

test('apply runs the built-in probe on ready and writes JSON evidence or exits non-zero', async (t) => {
  const dir = makeTemp(t)
  const cli = join(dir, 'cli.js')
  const tools = join(dir, 'node_modules', '@deepseek-ai', 'dsh-tools')
  const values = join(tools, 'node_modules', '@deepseek-ai', 'dsh-util-values')
  mkdirSync(values, { recursive: true })
  writeFileSync(cli, '')
  writeFileSync(join(tools, 'index.js'), '')
  writeFileSync(join(values, 'index.js'), 'exports.isJsonValue = value => value?.text !== \'official-reject\'')
  const original = process.argv[1]
  process.argv[1] = cli
  t.after(() => { process.argv[1] = original })
  const casesFile = join(dir, 'cases.mjs')
  writeFileSync(casesFile, `export default ${JSON.stringify(spec)}\n`)
  const reportFile = join(dir, 'report.json')
  const keys = ['DSH_NATIVE_PROBE_CASES', 'DSH_NATIVE_PROBE_REPORT', 'DSH_NATIVE_PROBE_CLI_VERSION']
  for (const key of keys) {
    const old = process.env[key]
    t.after(() => {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    })
  }
  process.env.DSH_NATIVE_PROBE_CASES = pathToFileURL(casesFile).href
  process.env.DSH_NATIVE_PROBE_REPORT = reportFile
  process.env.DSH_NATIVE_PROBE_CLI_VERSION = '0.3.0'
  const start = (tool) => new Promise(resolve => {
    let onReady
    apply({
      ...toolContext(tool),
      get(name) {
        if (name === 'appReady') return { onReady(fn) { onReady = fn } }
        if (name === 'appExit') return resolve
      },
      effect: fn => fn(),
    })
    onReady()
  })
  assert.equal(await start(), 0)
  assert.deepEqual(JSON.parse(readFileSync(reportFile, 'utf8')), {
    ok: true,
    actualCliVersion: '0.3.0',
    runtimeLoad: { ok: true },
    cases: await runToolProbe(toolContext(), spec),
  })
  const originalError = console.error
  console.error = () => {}
  t.after(() => { console.error = originalError })
  const badReport = join(dir, 'bad-report.json')
  process.env.DSH_NATIVE_PROBE_REPORT = badReport
  assert.equal(await start(wrongValue), 1)
  const rejected = join(dir, 'rejected.mjs')
  writeFileSync(rejected, `export default ${JSON.stringify({ tool: 'text_digest', cases: { check: { input: { text: 'official-reject' }, expected: { codePoints: 15 } } } })}`)
  process.env.DSH_NATIVE_PROBE_CASES = pathToFileURL(rejected).href
  let dispatched = false
  assert.equal(await start(() => { dispatched = true }), 1)
  assert.equal(dispatched, false)
})

function writeProject(t, { probe, cases, manifest = { name: '@example/simple', version: '0.1.0', type: 'module' } } = {}) {
  const cwd = makeTemp(t)
  mkdirSync(join(cwd, 'tests', 'native'), { recursive: true })
  writeFileSync(join(cwd, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  if (probe !== undefined) writeFileSync(join(cwd, 'tests', 'native', 'probe.mjs'), probe)
  if (cases !== undefined) writeFileSync(join(cwd, 'tests', 'native', 'cases.mjs'), cases)
  return cwd
}

function controllerDeps(cwd, options = {}) {
  const seen = { rowName: undefined, casesEnv: undefined, calls: 0 }
  const deps = {
    cwd,
    env: { ...process.env, DSH_HOME: join(cwd, 'home') },
    scratchDir: () => mkdtempSync(join(tmpdir(), 'dsh-native-fake-')),
    fetchDsh: async () => 'fake-dsh-bin',
    loadConfigDumpParser: async () => () => [],
    checkConfig: async () => ({
      profile: 'headless', enabled: true, entryCount: 1, entryId: 'plugin',
      entryName: '@example/simple', entries: [{ id: 'plugin', name: '@example/simple' }],
    }),
    reportHome: () => {},
    run: async (name, command, args, runOptions) => {
      seen.calls++
      if (args[1] === '--version') return { code: 0, stdout: '0.3.0\n', lines: [] }
      if (args.includes('--dump-config')) return { code: 0, stdout: 'dump\n', lines: [] }
      assert.ok(args.includes('probe'), `unexpected CLI arguments: ${args.join(' ')}`)
      const patchFile = args[args.indexOf('--patch') + 1]
      const rows = JSON.parse(readFileSync(patchFile, 'utf8'))
      const row = rows.find((item) => Array.isArray(item.insert))?.insert?.find((item) => item.id === 'native-probe')
      assert.ok(row, 'missing native-probe row')
      seen.rowName = row.name
      seen.casesEnv = runOptions.env.DSH_NATIVE_PROBE_CASES
      let cases
      if (options.custom) {
        const custom = await import(row.name)
        cases = Object.fromEntries(Object.entries(custom.expectedCases).map(([key, expected]) => [
          key, { ok: true, input: {}, expected, actual: expected },
        ]))
      } else {
        const probeModule = await import(row.name)
        const casesModule = await import(runOptions.env.DSH_NATIVE_PROBE_CASES)
        cases = await probeModule.runToolProbe(toolContext(), casesModule.default)
      }
      const report = { ok: true, actualCliVersion: runOptions.env.DSH_NATIVE_PROBE_CLI_VERSION, runtimeLoad: { ok: true }, cases }
      options.mutateReport?.(report)
      writeFileSync(runOptions.env.DSH_NATIVE_PROBE_REPORT, JSON.stringify(report))
      return { code: 0, stdout: '', lines: [] }
    },
  }
  return { deps, seen }
}

test('nativeProbe falls back to the built-in tool probe when probe.mjs is absent, even with an explicit probeFilePath', async (t) => {
  const cwd = writeProject(t, { cases: `export default ${JSON.stringify(spec)}\n` })
  const install = async () => {}
  const { deps, seen } = controllerDeps(cwd)
  deps.probeFilePath = join(cwd, 'tests', 'native', 'probe.mjs')
  const result = await nativeProbe('0.3.0', install, deps)
  assert.equal(seen.calls, 3)
  assert.equal(seen.rowName, new URL('../src/tool-probe.mjs', import.meta.url).href)
  assert.equal(seen.casesEnv, pathToFileURL(join(cwd, 'tests', 'native', 'cases.mjs')).href)
  assert.deepEqual(result.cases.plain.actual, { codePoints: 2 })
  assert.deepEqual(result.cases.render.actual, { output: { codePoints: 3 }, rendered: 'Code points: 3' })
  assert.equal(result.configurationExport.entryName, '@example/simple')
})

test('nativeProbe controller rejects wrong input, extra cases, wrong actual values and missing cases', async (t) => {
  const cwd = writeProject(t, { cases: `export default ${JSON.stringify(spec)}\n` })
  const install = async () => {}
  const rejectWith = async (mutateReport, pattern) => {
    const { deps } = controllerDeps(cwd, { mutateReport })
    await assert.rejects(() => nativeProbe('0.3.0', install, deps), pattern)
  }
  await rejectWith((report) => { report.cases.plain.input = { text: 'other' } }, /case plain input does not match tests\/native\/cases\.mjs/)
  await rejectWith((report) => { report.cases.extra = { ok: true, input: {}, expected: 1, actual: 1 } }, /do not match tests\/native\/cases\.mjs/)
  await rejectWith((report) => { report.cases.plain.actual = { codePoints: 99 } }, /actual does not equal expected/)
  await rejectWith((report) => { delete report.cases.render }, /missing required case: render/)
})

test('nativeProbe requires exactly one probe and rejects invalid simple cases', async (t) => {
  const customProbe = [
    "export const expectedCases = { custom: { value: 1 } }",
    "export function apply() {}",
  ].join('\n') + '\n'
  const both = writeProject(t, { probe: customProbe, cases: `export default ${JSON.stringify(spec)}\n` })
  await assert.rejects(nativeProbe('0.3.0', async () => {}, controllerDeps(both).deps), /one native probe entry/)
  const customCwd = writeProject(t, { probe: customProbe })
  const install = async () => {}
  const custom = controllerDeps(customCwd, { custom: true })
  const result = await nativeProbe('0.3.0', install, custom.deps)
  assert.equal(custom.seen.rowName, pathToFileURL(join(customCwd, 'tests', 'native', 'probe.mjs')).href)
  assert.equal(custom.seen.casesEnv, undefined)
  assert.deepEqual(result.cases.custom.actual, { value: 1 })
  const invalidCwd = writeProject(t, {
    cases: "export default { tool: 'text_digest', cases: { bad: { input: { text: 'ab' } } } }\n",
  })
  const invalid = controllerDeps(invalidCwd)
  await assert.rejects(() => nativeProbe('0.3.0', install, invalid.deps), /case bad is missing expected/)
  assert.equal(invalid.seen.calls, 0)
})
