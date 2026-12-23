import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { scriptedModel } from 'dsh-plugin-devsuite/host'

// node examples/model.mjs <installed DSH CLI entry>
const cli = createRequire(realpathSync(process.argv[2]))
const { LlmAdapter } = createRequire(cli.resolve('@deepseek-ai/dsh-base/cordis.patch.yml'))('@deepseek-ai/dsh-llm')
const requests = []
const adapter = scriptedModel({
  LlmAdapter,
  observe: request => requests.push(request),
  reply({ messages }) {
    const last = messages.at(-1)
    if (last.role === 'tool') return `Count: ${last.content[0].text}`
    return { toolCall: { name: 'count', arguments: { text: last.content[0].text } } }
  },
})
const messages = [{ role: 'user', content: [{ type: 'text', text: '💡' }] }]
const ask = () => Array.fromAsync(adapter.stream({ sessionId: 'example', messages: [...messages] }))
const first = await ask()
const call = first.find(chunk => chunk.type === 'block-end').block
assert.equal(call.name, 'count')
assert.deepEqual(JSON.parse(call.arguments), { text: '💡' })
messages.push({ role: 'assistant', content: [call] }, { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: '1' }] })
const last = await ask()
assert.equal(last.find(chunk => chunk.type === 'block-end').block.text, 'Count: 1')
assert.equal(requests.length, 2)
assert.equal(requests[1].messages.at(-1).toolCallId, call.id)
