export type Environment = Record<string, string | undefined>
export interface Project {
  cwd?: string; env?: Environment
  suite?: { checks?: string[]; nativeConcurrency?: number; webConcurrency?: number; prepareWeb?: boolean }
  watch?: { baselinePackage: string; checks: string[]; drift?: string; hostFiles?: { packageName: string; path: string; variable: string }[] }
}
export function runCiTask(name: string, args?: string[], project?: Project): Promise<unknown>
