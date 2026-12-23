// Built-in native probe. Resolve DSH only when the installed Host is ready.
import assert from 'node:assert/strict'
import { realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isJsonValue as offlineJson } from './json.mjs'

export const name = 'native-probe'
export const inject = ['tools']

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Validate a single-tool probe specification and return the evidence expectations by case name.
 * Cases with `rendered` expect and report `{ output, rendered }`; other cases report the output itself.
 * @param {{ tool: string, cases: Record<string, { input: unknown, expected: unknown, rendered?: string }> }} spec
 * @param {(value: unknown) => boolean} [isJsonValue] Host validator, or a file round trip before launch.
 * @returns {Record<string, unknown>}
 */
export function toolExpectations(spec, isJsonValue = offlineJson) {
  if (!isPlainObject(spec)) throw new Error('Tool probe specification must be a plain object with tool and cases')
  for (const key of Object.keys(spec)) {
    if (key !== 'tool' && key !== 'cases') throw new Error(`Tool probe specification has an unsupported field: ${key}`)
  }
  if (typeof spec.tool !== 'string' || !spec.tool.trim()) throw new Error('Tool probe specification needs a non-empty tool name')
  if (!isPlainObject(spec.cases) || Object.keys(spec.cases).length === 0) throw new Error('Tool probe specification needs a non-empty cases object')
  const entries = []
  for (const [caseName, value] of Object.entries(spec.cases)) {
    if (!caseName.trim()) throw new Error('Tool probe case names must not be empty')
    if (!isPlainObject(value)) throw new Error(`Tool probe case ${caseName} must be an object`)
    for (const key of Object.keys(value)) {
      if (!['input', 'expected', 'rendered'].includes(key)) throw new Error(`Tool probe case ${caseName} has an unsupported field: ${key}`)
    }
    if (!Object.hasOwn(value, 'input')) throw new Error(`Tool probe case ${caseName} is missing input`)
    if (!Object.hasOwn(value, 'expected')) throw new Error(`Tool probe case ${caseName} is missing expected`)
    if (!isJsonValue(value.input)) throw new Error(`Tool probe case ${caseName} input must be a JSON value`)
    if (!isJsonValue(value.expected)) throw new Error(`Tool probe case ${caseName} expected must be a JSON value`)
    if (Object.hasOwn(value, 'rendered')) {
      if (typeof value.rendered !== 'string') throw new Error(`Tool probe case ${caseName} rendered must be a string`)
      entries.push([caseName, { output: value.expected, rendered: value.rendered }])
    } else {
      entries.push([caseName, value.expected])
    }
  }
  return Object.fromEntries(entries)
}

/**
 * Execute each case as a raw JSON model call through the Host tools service and assert its settled result.
 * @param {any} ctx Cordis context with the tools service
 * @param {{ tool: string, cases: Record<string, { input: unknown, expected: unknown, rendered?: string }> }} spec
 * @param {(value: unknown) => boolean} [isJsonValue] JSON rules of the selected Host.
 * @returns {Promise<Record<string, unknown>>}
 */
export async function runToolProbe(ctx, spec, isJsonValue) {
  const expectedCases = toolExpectations(spec, isJsonValue)
  const tools = ctx?.tools
  if (typeof tools?.execute !== 'function') throw new Error('Tool probe needs the Host tools service execute function')
  const entries = []
  for (const [caseName, value] of Object.entries(spec.cases)) {
    const input = structuredClone(value.input)
    const callId = `native-probe:${caseName}`
    const encoded = JSON.stringify(input)
    if (encoded === undefined) throw new TypeError(`Tool probe case ${caseName} input must encode as JSON`)
    const batch = await tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: spec.tool, arguments: encoded }],
      signal: new AbortController().signal,
    })
    const results = batch?.results
    if (!Array.isArray(results) || results.length !== 1) {
      throw new Error(`Tool probe case ${caseName} expected exactly one result, got ${Array.isArray(results) ? results.length : 0}`)
    }
    const [outcome] = results
    if (outcome?.callId !== callId) {
      throw new Error(`Tool probe case ${caseName} result callId ${JSON.stringify(outcome?.callId)} does not match ${JSON.stringify(callId)}`)
    }
    const result = outcome.result
    if (result === null || typeof result !== 'object' || typeof result.isError !== 'boolean') {
      throw new Error(`Tool probe case ${caseName} did not return a successful result`)
    }
    if (result.isError) {
      const reason = result.error?.message || result.error?.info?.code || 'tool execution failed'
      throw new Error(`Tool probe case ${caseName} failed: ${reason}`)
    }
    let actual = result.value
    if (Object.hasOwn(value, 'rendered')) {
      const content = result.content
      if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text' || typeof content[0].text !== 'string') {
        throw new Error(`Tool probe case ${caseName} content must be exactly one text block`)
      }
      actual = { output: result.value, rendered: content[0].text }
    }
    const expected = expectedCases[caseName]
    assert.deepStrictEqual(actual, expected, `Tool probe case ${caseName} did not match its expected result`)
    entries.push([caseName, { ok: true, input, expected, actual }])
  }
  return Object.fromEntries(entries)
}

async function check(ctx) {
  const casesUrl = process.env.DSH_NATIVE_PROBE_CASES
  if (!casesUrl) throw new Error('DSH_NATIVE_PROBE_CASES is required for the built-in tool probe')
  const reportFile = process.env.DSH_NATIVE_PROBE_REPORT
  if (!reportFile) throw new Error('DSH_NATIVE_PROBE_REPORT is required for the built-in tool probe')
  const spec = (await import(casesUrl)).default
  // Resolve the running Host’s own dependency, including pnpm isolated installs.
  const toolsEntry = createRequire(realpathSync(process.argv[1])).resolve('@deepseek-ai/dsh-tools')
  const { isJsonValue } = createRequire(toolsEntry)('@deepseek-ai/dsh-util-values')
  assert.equal(typeof isJsonValue, 'function', 'The Host must provide dsh-util-values.isJsonValue')
  const cases = await runToolProbe(ctx, spec, isJsonValue)
  writeFileSync(reportFile, JSON.stringify({
    ok: true,
    actualCliVersion: process.env.DSH_NATIVE_PROBE_CLI_VERSION,
    runtimeLoad: { ok: true },
    cases,
  }))
}

export function apply(ctx) {
  const ready = ctx.get('appReady')
  const exit = ctx.get('appExit')
  assert.ok(ready && exit, 'The native probe needs appReady and appExit')
  ctx.effect(() => ready.onReady(() => {
    void check(ctx).then(() => exit(0), (error) => {
      console.error(error)
      exit(1)
    })
  }), 'native probe')
}
