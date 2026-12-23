import { AsyncLocalStorage } from 'node:async_hooks'

const step = new AsyncLocalStorage()

export function withStepBudget(action, budgetMs) {
  return step.run(Date.now() + budgetMs, action)
}

export function stepDeadline() {
  return step.getStore()
}
