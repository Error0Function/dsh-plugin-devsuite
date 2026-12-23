import { randomUUID } from 'node:crypto'
import { appendFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'

// Resolve from the running CLI even if the observer lives in a different checkout.
let fromBase
function runtime() {
  if (!fromBase) {
    const cli = createRequire(realpathSync(process.argv[1]))
    fromBase = createRequire(cli.resolve('@deepseek-ai/dsh-base/cordis.patch.yml'))
  }
  return fromBase
}

export function messageText(message, extract = runtime()('@deepseek-ai/dsh-llm/message').extractTextContent) {
  return extract(message?.content ?? [], { separator: '\n' })
}

/** Build the stable request envelope from the actual model request. */
export function requestEnvelope(request, extract) {
  const messages = request.messages ?? []
  return {
    type: 'llm-request',
    sessionId: request.sessionId,
    purpose: request.purpose ?? null,
    userPrompts: messages
      .filter(message => message.role === 'user' && message.source?.kind === 'user')
      .map(message => messageText(message, extract)),
  }
}

// A captured definition bypasses registry lookup, validation, policy and rendering.
export function callTool(tool, agent, args, { callId = randomUUID(), rootCallId = callId,
  signal = new AbortController().signal, execute = tool.execute } = {}) {
  return execute.call(tool, args, {
    name: tool.name, agent, arguments: args, callId, rootCallId, signal,
    token: Symbol(), deferContext() {}, concludeTurn() {},
  })
}

function* chunks(reply) {
  if (reply.failure) {
    yield { type: 'finish', reason: { kind: 'error', failure: reply.failure } }
    return
  }
  const blocks = []
  if (reply.reasoning !== undefined) blocks.push({ type: 'reasoning', text: reply.reasoning })
  if (reply.text !== undefined) blocks.push({ type: 'text', text: reply.text })
  if (reply.toolCall) {
    const { name, arguments: args, id = randomUUID() } = reply.toolCall
    blocks.push({ type: 'tool-call', id, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) })
  }
  if (!blocks.length) throw new Error('Expected a model reply or failure')
  for (const [index, block] of blocks.entries()) {
    yield { type: 'block-start', index, blockType: block.type }
    if (block.type === 'text') yield { type: 'text-delta', index, text: block.text }
    yield { type: 'block-end', index, block }
  }
  yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } }
  yield { type: 'finish', reason: { kind: reply.toolCall ? 'tool-calls' : 'stop' } }
}

async function dispatch(request, reply, auxiliaryReply) {
  const { signal, purpose } = request
  const respond = async () => purpose === undefined ? reply(request) : { text: await auxiliaryReply(request) }
  if (!signal) return respond()
  const cancelled = Promise.withResolvers()
  const abort = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try { return await Promise.race([respond(), cancelled.promise]) }
  finally { signal.removeEventListener('abort', abort) }
}

/** Observe every request before dispatch. The reply callback sees the original request and signal. */
export function scriptedModel({ LlmAdapter = runtime()('@deepseek-ai/dsh-llm').LlmAdapter,
  providers, resolveModel, listModels, observe, reply, auxiliaryReply = () => 'Auxiliary fixture response.' }) {
  function catalog(provider) {
    if (!Object.hasOwn(providers, provider)) throw new Error(`Unknown fixture provider route: ${provider}`)
    return providers[provider].models
  }
  function exact(provider, model) {
    const models = catalog(provider)
    if (!Object.hasOwn(models, model)) throw new Error(`Unknown fixture model "${model}" on provider "${provider}"`)
    return models[model]
  }
  return new class extends LlmAdapter {
    providerInfo(id) {
      return providers ? { id, name: providers[id]?.displayName ?? id } : super.providerInfo(id)
    }
    async listModels(provider) {
      if (!providers) return super.listModels(provider)
      return await listModels?.(provider) ?? Object.values(catalog(provider)).map(({ id, name }) => ({ provider, id, name }))
    }
    async resolveModel(provider, id, signal) {
      signal?.throwIfAborted()
      if (providers) return structuredClone(exact(provider, id))
      return resolveModel ? resolveModel(provider, id, signal) : { provider, id, name: id, systemPromptUpdate: 'in-history' }
    }
    async *stream(request) {
      const { signal } = request
      await observe?.(request)
      signal?.throwIfAborted()
      if (providers) exact(request.provider, request.model)
      const response = await dispatch(request, reply, auxiliaryReply)
      for (const chunk of chunks(typeof response === 'string' ? { text: response } : response)) {
        signal?.throwIfAborted()
        yield chunk
      }
    }
  }()
}

/** Attach to the real Host. Project entries share the clock and session status trace. */
export function observeWeb(ctx, file, searchProvider) {
  if (!file) throw new Error('A Web trace file is required')
  const record = entry => appendFileSync(file, JSON.stringify({ ts: Date.now(), ms: Math.round(performance.now()), pid: process.pid, ...entry }) + '\n')
  ctx.effect(() => ctx.on('agent/status', ({ agent, status }) => {
    record({ type: 'agent-status', sessionId: agent.id, status })
  }, { global: true }))
  if (searchProvider) ctx.inject(['web'], web => {
    web.web.registerSearchProvider({
      id: searchProvider, available: () => true, ready: async () => true,
      search: async () => ({ sources: [], truncated: false }),
    })
  })
  return record
}
