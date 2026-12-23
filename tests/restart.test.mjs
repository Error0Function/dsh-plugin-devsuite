import test from 'node:test'
import assert from 'node:assert/strict'
import { restartView } from '../src/restart.mjs'

test('restart publishes only fresh evidence for a successful launch', async () => {
  const web = { stop() {}, configurationExport: true }
  const env = { A: true, B: false }
  const controller = new AbortController()
  const driver = { signal: controller.signal, config: (path, values) => values[path], launch() {} }
  const restart = (patchFile = 'A') => restartView(web, { patchFile, env }, driver)
  for (const [file, enabled] of [['B', false], [undefined, true], ['A', false], ['A', true]]) {
    env[file ?? 'A'] = enabled
    await restart(file)
    assert.equal(web.configurationExport, enabled)
  }
  driver.launch = () => { throw Error('failed launch') }
  await assert.rejects(restart(), /failed launch/)
  assert.equal(web.configurationExport, undefined)
  driver.launch = () => controller.abort()
  await assert.rejects(restart(), /abort/i)
  assert.equal(web.configurationExport, undefined)
})
