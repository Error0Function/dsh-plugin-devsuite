import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'

export const name = 'native-probe'
export const inject = ['tools']

// Replace this vector and observe() with the project's installed behavior.
const input = { text: 'Café lights 💡 — on at 6.' }
export const expectedCases = {
  digest: 'caaefde65a07c418c9292fd37f20ee20494bdcbe12f8ec878ca0a7e2ee12da56',
  codePoints: 24,
}

async function observe(ctx) {
  const callId = 'native-probe:digest'
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: 'text_digest', arguments: JSON.stringify(input) }],
    signal: new AbortController().signal,
  })
  assert.equal(batch.results.length, 1, 'text_digest must return exactly one result')
  const outcome = batch.results[0]
  assert.equal(outcome.callId, callId, 'The result must answer the requested call')
  const result = outcome.result
  assert.ok(result && result.isError === false, result?.isError ? result.error?.message : 'text_digest must succeed')
  return { digest: result.value.sha256, codePoints: result.value.codePoints }
}

async function check(ctx) {
  const observed = await observe(ctx)
  const cases = {}
  for (const [key, expected] of Object.entries(expectedCases)) {
    const actual = observed[key]
    assert.deepEqual(actual, expected, key)
    cases[key] = { ok: true, input, expected, actual }
  }
  writeFileSync(process.env.DSH_NATIVE_PROBE_REPORT, JSON.stringify({
    ok: true, actualCliVersion: process.env.DSH_NATIVE_PROBE_CLI_VERSION,
    runtimeLoad: { ok: true }, cases,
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
