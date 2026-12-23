import type { Environment } from './ci.mjs'
export interface WebContext {
  root: string; scratch: string; env: Environment; archive: string; version: string; dshCliBin: string
  manifest: { name: string; version: string }; cases?: string; log(message: string): void
  read(name: string, command: string, args: string[], options?: { cwd?: string; env?: Environment }): Promise<string>
}
export interface Report {
  ok: boolean; actualCliVersion: string; version?: string; runtimeLoad: { ok: boolean }
  configurationExport: { enabled: boolean; entryCount: number; entryName: string; profile: 'web' }
  cases: Record<string, { ok: boolean; actual?: unknown; expected?: unknown }>; requestedCases?: string[]
}
export type WebProbe<R extends Report = Report> = (context: WebContext) => R | Promise<R>
export function assertCaseScope(report: unknown, required: readonly string[]): void
export function assertWebProbeEvidence(result: unknown, options: { expectedVersion: string; packageName: string; expectedCases: Record<string, unknown> }): Pick<Report, 'configurationExport' | 'runtimeLoad' | 'cases'>
export function formatWebConsumeSummary(identity: { name: string; version: string; sha256: string }, report: Report): string
