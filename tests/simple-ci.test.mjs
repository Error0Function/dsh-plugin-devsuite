import { strict as assert } from 'node:assert'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { planForEvent, reportRunChecks } from '../src/checks.mjs'
import { runCiTask } from '../src/ci.mjs'
import { createTempWorkspace, defaultCommit, writeCandidateFixture } from './helpers.mjs'

const version = '0.3.0-rc.3'
const manifest = { name: 'sample', version: '1.0.0', engines: { dsh: '^' + version }, devDependencies: { '@deepseek-ai/dsh': version } }
const repo = 'author/sample'

test('simple jobs retain all checks across private and public events without placeholder jobs', async t => {
  const cwd = createTempWorkspace(t)
  writeFileSync(join(cwd, 'package.json'), JSON.stringify(manifest))
  for (const [event, type, visibility, native] of [
    ['push', 'branch', 'true', 2], ['pull_request', 'branch', 'true', 2],
    ['workflow_dispatch', 'branch', 'true', 6], ['push', 'tag', 'true', 6], ['push', 'branch', 'false', 6],
  ]) {
    const file = join(cwd, event + type + visibility)
    const env = { CI_SIMPLE: 'true', CI_REPOSITORY_PRIVATE: visibility, GITHUB_EVENT_NAME: event, GITHUB_REF_TYPE: type, GITHUB_OUTPUT: file }
    await runCiTask('platforms', [], { cwd, env })
    const rows = JSON.parse(readFileSync(file, 'utf8').match(/^check_matrix=(.+)$/m)[1])
    assert.equal(rows.length, native + 4)
    for (const cmd of ['test', 'source']) {
      assert.deepEqual(rows.filter(row => row.command === cmd).map(row => row.runner), ['ubuntu-26.04', 'windows-2025'])
    }
    assert.equal(new Set(rows.filter(row => row.command === 'consume').map(row => row.runner)).size, native)
    assert.ok(rows.every(row => row.dshVersion === version && row.arch && row.platform))
  }
})

test('simple workflow rejects promises it cannot test', () => {
  const selection = { min: version, target: version, versions: [version] }
  const env = { CI_SIMPLE: 'true' }
  for (const flag of [{ web: true }, { dshRange: true }]) {
    assert.throws(() => planForEvent({ ...selection, ...flag }, env), /full workflow/)
  }
  assert.throws(() => planForEvent(selection, { ...env, BASELINE_REQUIRED: 'true' }), /full workflow/)
})

test('an aggregate success still requires every real platform job and no placeholders', async t => {
  const cwd = createTempWorkspace(t)
  const fixture = writeCandidateFixture(cwd, { manifest })
  const env = { CI_SIMPLE: 'true', CANDIDATE: 'success', CHECKS: 'success', GITHUB_RUN_ID: '22', GITHUB_REPOSITORY: repo, GITHUB_SHA: defaultCommit }
  const runs = ['ubuntu-26.04', 'windows-2025']
  const names = [['Candidate archive', runs[0]], ['Required checks', runs[0]],
    ...runs.flatMap(r => [[`Full tests (${r})`, r], [`Git source (${r})`, r]]),
    ...[...runs, 'ubuntu-26.04-arm', 'windows-11-arm', 'macos-26-intel', 'macos-26'].map(r => [`Archive probe (${r}, DSH ${version})`, r])]
  const good = names.map(([name, runner], id) => ({ id: id + 1, name, labels: [runner], status: 'completed', conclusion: 'success' }))
  const check = (jobs, extra = {}) => reportRunChecks({ cwd, ...fixture, manifestFile: manifest, env: { ...env, ...extra }, writeSummary() {},
    githubApi: async path => path.includes('/jobs') ? { total_count: jobs.length, jobs } : {
      path: '.github/workflows/ci.yml', head_sha: defaultCommit, head_repository: { full_name: repo }, status: 'in_progress', event: 'push',
    },
  })
  await check(good)
  await assert.rejects(check(good, { CHECKS: 'failure' }), /upstream/)
  await assert.rejects(check(good.slice(0, -1)), /Missing required/)
  await assert.rejects(check([...good, { ...good[0], id: 99, name: 'Web E2E (, DSH )', conclusion: 'skipped' }]), /Unexpected/)
})
