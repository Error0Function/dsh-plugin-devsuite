import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scriptedModel, callTool, messageText, requestEnvelope } from 'dsh-plugin-devsuite/host'
import { sendTurn } from 'dsh-plugin-devsuite/web-operations'

class LlmAdapter {}
test('observes intermediate, auxiliary and failed calls without consuming another session’s replies', async () => {
  const requests = []
  let count = 0
  const adapter = scriptedModel({
    LlmAdapter, observe: req => requests.push(req),
    reply({ sessionId }) {
      if (sessionId === 'child') return 'child reply'
      if (++count === 3) return { failure: { code: 'SERVER', message: 'retry', status: 503 } }
      return { reasoning: 'private', text: ' ', toolCall: { name: 'count', arguments: { text: 'abc' } } }
    },
  })
  const ask = (sessionId, purpose) => Array.fromAsync(adapter.stream({ sessionId, purpose }))
  const first = await ask('parent')
  assert.deepEqual(first.filter(c => c.block).map(c => c.block.type), ['reasoning', 'text', 'tool-call'])
  assert.equal(first.at(-1).reason.kind, 'tool-calls')
  await ask('parent', 'title')
  assert.equal((await ask('child'))[1].text, 'child reply')
  const second = await ask('parent')
  assert.notEqual(first.at(-3).block.id, second.at(-3).block.id)
  assert.equal((await ask('parent'))[0].reason.failure.status, 503)
  assert.deepEqual(requests.map(r => r.purpose ?? r.sessionId), ['parent', 'title', 'child', 'parent', 'parent'])
})

test('cancellation propagates during a tool response; unknown routes never receive a reply', async () => {
  const controller = new AbortController()
  const adapter = scriptedModel({ LlmAdapter, providers: { fixture: { models: { small: { id: 'small' } } } }, reply: () => 'ok' })
  const stream = adapter.stream({ provider: 'fixture', model: 'small', signal: controller.signal })
  await stream.next()
  controller.abort()
  await assert.rejects(stream.next(), /abort/i)
  await assert.rejects(adapter.stream({ provider: 'fixture', model: 'other' }).next(), /Unknown fixture model/)
})

test('requestEnvelope records actual session, purpose and user prompts', () => {
  const request = { sessionId: 'session', purpose: undefined, messages: [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
    { role: 'user', source: { kind: 'fixture-reminder' }, content: [{ type: 'text', text: 'notice' }] },
  ] }
  const extract = content => content.map(block => block.text).join('')
  assert.deepEqual(requestEnvelope(request, extract), { type: 'llm-request', sessionId: 'session', purpose: null, userPrompts: ['first'] })
  assert.equal(messageText({ content: [{ type: 'text', text: 'outside CLI' }] }, content => content.map(block => block.text).join('')), 'outside CLI')
})

test('direct calls preserve old handle, caller identity, cancellation and unique tokens', () => {
  const agent = {}, args = {}, signal = AbortSignal.abort()
  const tool = { name: 'count', execute(input, context) { assert.equal(this, tool); assert.equal(input, context.arguments); return context } }
  const first = callTool(tool, agent, args, { signal, callId: 'inner', rootCallId: 'outer' })
  assert.equal(first.agent, agent)
  assert.equal(first.signal, signal)
  assert.equal(first.callId, 'inner')
  assert.equal(first.rootCallId, 'outer')
  const second = callTool(tool, agent, args)
  assert.equal(second.callId, second.rootCallId)
  assert.notEqual(first.token, second.token)
})

test('turn requires a fresh exact prompt, visible parent and subsequent idle unless interrupted', async () => {
  const request = { type: 'llm-request', purpose: null, sessionId: 'parent', userPrompts: ['now'] }
  const idle = { type: 'agent-status', status: 'idle', sessionId: 'parent' }
  const send = (events, options) => {
    const entries = [request, idle]
    const locator = { waitFor() {}, click() {}, filter() { return this }, count: () => 1, first() { return this }, getAttribute: () => 'parent' }
    const page = { locator: () => locator, keyboard: { type() {}, press(key) { if (key === 'Enter') entries.push(...events) } } }
    const traceReader = { sync: () => entries, slice: i => entries.slice(i), summary: () => '' }
    return sendTurn({ page, traceReader }, 'now', { timeoutMs: 1, ...options })
  }
  for (const events of [[], [idle, request], [{ ...request, userPrompts: ['now', 'later'] }, idle],
    [request, { ...idle, sessionId: 'child' }], [{ ...request, purpose: 'title' }, idle]]) {
    await assert.rejects(send(events), /Timed out/)
  }
  assert.deepEqual((await send([request, idle])).requests, [request])
  await assert.rejects(send([request, idle], { settled: () => false }), /Timed out/)
  assert.equal((await send([request], { interruptAt: () => true })).sessionId, 'parent')
  await assert.rejects(send([], { scenario: 'static' }), error => {
    assert.doesNotMatch(error.message, /now/)
    assert.doesNotMatch(error.message, /static-user-input/)
    return true
  })
})

test('a blocked fixture releases the stream on abort', async () => {
  const started = Promise.withResolvers()
  const signal = new AbortController()
  const adapter = scriptedModel({ LlmAdapter, reply() { started.resolve(); return new Promise(() => {}) } })
  const pending = adapter.stream({ signal: signal.signal }).next()
  await started.promise
  signal.abort(new Error('cancel test turn'))
  await assert.rejects(pending, /cancel test turn/)
})
