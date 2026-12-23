type Reply = string | {
  text?: string
  reasoning?: string
  toolCall?: { id?: string; name: string; arguments: string | object }
  failure?: { code: string; message: string; status?: number }
}
type MaybePromise<T> = T | Promise<T>
type Adapter = { stream(request: never): unknown; resolveModel(...args: never[]): unknown }
type RequestOf<A extends Adapter> = Parameters<A["stream"]>[0]

export function scriptedModel<A extends Adapter>(options: {
  LlmAdapter?: abstract new () => A
  observe?: (request: RequestOf<A>) => void
  reply: (request: RequestOf<A>) => MaybePromise<Reply>
  auxiliaryReply?: (request: RequestOf<A>) => MaybePromise<string>
  resolveModel?: A["resolveModel"]
  providers?: Record<string, { displayName: string; models: Record<string, object> }>
  listModels?: (provider: string) => MaybePromise<readonly object[] | undefined>
}): A

export function messageText(message: { content?: readonly unknown[] } | null | undefined, extract?: (...args: never[]) => string): string
export function requestEnvelope(request: { sessionId: string; purpose?: unknown; messages?: readonly { role?: string; source?: { kind?: string }; content?: readonly unknown[] }[] }, extract?: (...args: never[]) => string): { type: 'llm-request'; sessionId: string; purpose: unknown; userPrompts: string[] }
export function callTool<F extends (args: never, context: never) => unknown>(
  tool: { name: string; execute: F }, agent: Parameters<F>[1] extends { agent?: infer A } ? A : unknown,
  args: Parameters<F>[0], options?: { signal?: AbortSignal; callId?: string; rootCallId?: string; execute?: F },
): ReturnType<F>

export function observeWeb(ctx: object, file: string, searchProvider?: string): (entry: object) => void
