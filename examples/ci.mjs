import { loadKit } from './kit.mjs'

export const project = {
  suite: { checks: ['test:code'] },
  watch: { baselinePackage: '@deepseek-ai/dsh', checks: ['test:code'] },
}

if (import.meta.main) {
  const { runCiTask } = await loadKit('ci')
  const [task, ...args] = process.argv.slice(2)
  const result = await runCiTask(task, args, project)
  if (task === 'recheck' || task === 'recheck-web') console.log(JSON.stringify(result))
}
