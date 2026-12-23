import type { Environment } from './ci.mjs'
export interface Turn { sessionId: string; requests: Record<string, unknown>[]; events: Record<string, unknown>[] }
type Predicate = (turn: Turn) => boolean | Promise<boolean>
type Launch = { patchFile?: string; env?: Environment; openPage?: boolean }
type Browser<P> = { newContext(): Promise<{ newPage(): Promise<P> }>; close(): Promise<void> }
type Chromium<P> = { launch(): Promise<Browser<P>>; executablePath(): string }
export interface InstalledWeb<P, Config> {
  readonly page: P | undefined; readonly signal: AbortSignal; readonly configurationExport?: Config
  readonly profile: Profile; readonly server: Server; readonly session?: View<P>; readonly traceReader?: Trace
  open(options?: ViewOptions<P>): Promise<void>; restart(options?: Launch): Promise<void>; stop(): Promise<unknown>
  newSession(preset?: string): Promise<void>
  turn(text: string, options?: { scenario?: string; sessionId?: string; timeoutMs?: number; settled?: Predicate; interruptAt?: Predicate }): Promise<Turn>
}
export type Options<P, C> = {
  bin: string; cwd: string; env: Environment; archive: string; name: string; patchFile?: string; traceFile?: string
  signal?: AbortSignal; timings?: Record<string, number>; connect?: boolean
  afterInstall?: (profile: Profile) => unknown
  onFailure?: (info: { stage: string; error: unknown; screenshot: boolean; secrets: string[]; server?: Server; traceReader?: Trace; session?: { page: P } }) => unknown
  checkConfig?: (dump: Dump, file?: string) => C | Promise<C>
} & ({ chromium: Chromium<P>; browser?: Browser<P> } | { browser: Browser<P>; chromium?: Chromium<P> })
export function withInstalledWeb<P, T, C = { profile: string; enabled: true; entryCount: number; entryName: string }>(options: Options<P, C>, run: (web: InstalledWeb<P, C>) => T | Promise<T>): Promise<T>
export function launchChromium<B>(chromium: { launch(): Promise<B>; executablePath(): string }): Promise<B>
export function assertChromiumAvailable(chromium: { executablePath(): string }): string
export function openPluginSettings(page: object, packageName: string): Promise<unknown>
export function readAttributeIfPresent(page: object, locator: object, attr: string): Promise<string | null | undefined>
export function readInputValueIfPresent(page: object, locator: object): Promise<string | undefined>
export function isEnabledIfPresent(page: object, locator: object): Promise<boolean>
export function verifyComposerPresetOptions(page: object, labels: string[], options?: { scenario?: string; signal?: AbortSignal; server?: object }): Promise<unknown>

type Dump = { stdout: string; rows: Array<{ name?: string; id?: unknown; disabled: boolean | null }>; layers: Set<string>; entryCount: number; parseEntries(text: string): unknown }
export interface Profile {
  directory: string; version(): Promise<string>; add(file: string): Promise<string>; remove(name: string): Promise<string>
  config(file?: string, env?: Environment): Promise<Dump>
  observe(file: string | undefined, prefix: string, env?: Environment): Promise<unknown>
  inspect(name: string, expected?: null): null
  inspect(name: string, expected: { archive: string; packed: { version: string }; sha256: string }): { name: string; version: string; sha256: string }
}
type ViewOptions<P> = { locale?: string; viewport?: { width: number; height: number }; goto?: (page: P, url: string) => unknown }
type View<P> = { page: P; context: { close(): Promise<void> }; assertClean(): void; errorSummary(): object }
type Controls = { scenario?: string; signal?: AbortSignal; server?: Server }
type Wait = Controls & { description?: string; intervalMs?: number; timeoutMs?: number; describeState?: () => string }
type Event = Record<string, unknown>
type Trace = { sync(): Event[]; slice(from?: number): Event[]; summary(from?: number): string }
type Server = { entryUrl: string; origin: string; exited: boolean; secrets: string[]; stop(): Promise<unknown>; restart(options?: Launch): Promise<Server> }
export function createTraceReader(file: string): Trace
export function waitForCondition<T>(check: () => T | Promise<T>, options: Wait): Promise<NonNullable<T>>
export function runTracedTurn<T>(options: Wait & { trace: Trace; action(): unknown; matches(events: Event[]): T | Promise<T> }): Promise<{ matched: T; slice: Event[]; offset: number }>
export function sendTurn<P>(web: InstalledWeb<P, unknown>, prompt: string, options?: Parameters<InstalledWeb<P, unknown>["turn"]>[1]): Promise<Turn>
export function openSessionById(page: object, sessionId: string): Promise<void>
export function selectComposerPreset(page: object, label: string, options?: Controls): Promise<void>
export function ensureSidebarOpen(page: object): Promise<void>
export function returnToNewSession(page: object): Promise<void>
export function dismissWelcomeIfVisible(page: object, options?: { expectWelcome?: boolean }): Promise<void>
export function ensureWorkspaceConnected(page: object, cwd: string, options?: Controls & { forceSwitch?: boolean }): Promise<void>
export function openTrackedPage<P>(browser: Browser<P>, url: string, options?: ViewOptions<P>): Promise<View<P>>
export function startWebServer(options: { workspaceDir: string; env: Environment; signal?: AbortSignal; patchFile?: string; startupTimeoutMs?: number; stopTimeoutMs?: number; graceMs?: number } & ({ args: string[] } | { bin: string; resolveLaunch: (...args: never[]) => object })): Promise<Server>
