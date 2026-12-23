import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import test from 'node:test'
import { saveWebFailure } from '../src/web-failure.mjs'

const sanitize = text => text.replaceAll('SENSITIVE', '[redacted]')
async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'web-evidence-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  for (const key of ['CI', 'GITHUB_ACTIONS']) {
    const saved = process.env[key]
    delete process.env[key]
    t.after(() => {
      if (saved === undefined) delete process.env[key]
      else process.env[key] = saved
    })
  }
  return directory
}

test('saves sanitized details and masks editable fields on the synthetic viewport', async t => {
  const directory = await setup(t)
  const calls = []
  const page = {
    viewportSize: () => ({ width: 430, height: 844 }),
    isClosed: () => false,
    locator: selector => selector,
    screenshot: async options => { calls.push(options); return Buffer.from('mock PNG') },
  }
  const dir = await saveWebFailure({
    directory, page, sanitize, error: new TypeError('SENSITIVE'),
    details: { step: 'added', diagnostics: [{ line: 'SENSITIVE' }], count: 2, visible: false },
  })
  assert.ok(isAbsolute(dir))
  const raw = await readFile(join(dir, 'failure.json'), 'utf8')
  assert.doesNotMatch(raw, /SENSITIVE/)
  const report = JSON.parse(raw)
  assert.equal(new Date(report.capturedAt).toISOString(), report.capturedAt)
  assert.equal(report.error.name, 'TypeError')
  assert.equal(report.error.message, '[redacted]')
  assert.match(report.error.stack, /TypeError/)
  assert.deepEqual(report.viewport, page.viewportSize())
  assert.deepEqual(report.details, { step: 'added', diagnostics: [{ line: '[redacted]' }], count: 2, visible: false })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].fullPage, false)
  assert.ok(calls[0].timeout > 0 && calls[0].timeout <= 5000)
  for (const field of ['input', 'textarea', 'contenteditable']) assert.ok(calls[0].mask.join().includes(field))
  assert.equal(await readFile(join(dir, 'screenshot.png'), 'utf8'), 'mock PNG')
})

test('CI and Actions skip even explicit directories without touching the browser', async t => {
  const directory = await setup(t)
  let touched = false
  const page = { viewportSize() { touched = true } }
  for (const key of ['CI', 'GITHUB_ACTIONS']) {
    process.env[key] = 'true'
    assert.equal(await saveWebFailure({ directory, page, sanitize }), undefined)
    delete process.env[key]
  }
  assert.equal(touched, false)
  assert.deepEqual(await readdir(directory), [])
})

test('a missing page, disabled screenshot, closed page and screenshot failure keep separate reports', async t => {
  const directory = await setup(t)
  let calls = 0
  const page = {
    viewportSize: () => null, isClosed: () => false, locator: () => null,
    screenshot() { calls++; throw new Error('SENSITIVE') },
  }
  const probes = [{}, { page, screenshot: false }, { page: { ...page, isClosed: () => true } }, { page }]
  const dirs = await Promise.all(probes.map((probe, index) => saveWebFailure({
    directory, sanitize, error: `failure ${index}`, ...probe,
  })))
  assert.equal(new Set(dirs).size, probes.length)
  assert.equal(calls, 1)
  for (const [index, dir] of dirs.entries()) {
    assert.deepEqual(await readdir(dir), ['failure.json'])
    const report = JSON.parse(await readFile(join(dir, 'failure.json'), 'utf8'))
    assert.equal(report.error.message, `failure ${index}`)
  }
})

test('cannot write to the target or redact safely: no raw fallback, no exception', async t => {
  const directory = await setup(t)
  const error = new Error('SENSITIVE')
  for (const redact of [undefined, () => 42, () => { throw error }]) {
    assert.equal(await saveWebFailure({ directory, error, sanitize: redact }), undefined)
  }
  assert.deepEqual(await readdir(directory), [])
  const occupied = join(directory, 'file')
  await writeFile(occupied, 'original')
  assert.equal(await saveWebFailure({ directory: occupied, error, sanitize }), undefined)
  assert.equal(await readFile(occupied, 'utf8'), 'original')
})
