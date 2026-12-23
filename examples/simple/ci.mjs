import { loadKit } from './kit.mjs'

export const project = { suite: { checks: ['test:code'] } }

if (import.meta.main) {
  const { runCiTask } = await loadKit('ci')
  const [task, ...args] = process.argv.slice(2)
  const result = await runCiTask(task, args, { ...project, env: { ...process.env, CI_SIMPLE: 'true' } })
  if (task === 'recheck' || task === 'recheck-web') console.log(JSON.stringify(result))
}
