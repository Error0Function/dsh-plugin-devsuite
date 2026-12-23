import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import {
  compareSemver,
  isOlderRelease,
  parseSemver,
  readCiOptions,
  readDshEndpoints,
  readMinimumDshVersion,
  readTargetDshVersion,
  releaseVersion,
  resolveDshSelection,
  resolveDshVersionRange,
  sortUniqueSemver,
  validateVersionInventory,
} from '../src/dsh-versions.mjs'
import { fetchPublishedDshVersions, fetchPublishedDshVersionsFromRegistry } from '../src/dsh-inventory.mjs'
import { assetsDir, createTempWorkspace, installFakePnpm } from './helpers.mjs'

// commands.mjs resolves pnpm on Windows from the first case-insensitive PATH entry. Inheriting
// process.env and adding PATH beside the native Path would leave the real pnpm reachable, so keep
// only the OS variables child processes need and exactly one path entry pointing at the fixture.
function fixtureCommandEnv(pathDir) {
  const env = {}
  const preserved = process.platform === 'win32'
    ? ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE']
    : ['HOME', 'TMPDIR', 'USER']
  const wanted = new Set(preserved.map((key) => key.toLowerCase()))
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && wanted.has(key.toLowerCase())) env[key] = value
  }
  env[process.platform === 'win32' ? 'Path' : 'PATH'] = pathDir
  return env
}

test('SemVer parsing and precedence handle prereleases and reject invalid tags', () => {
  const ordered = [
    '0.2.3-alpha.1',
    '0.2.3-alpha.beta',
    '0.2.3-1',
    '0.2.3-beta',
    '0.2.3-beta.2',
    '0.2.3-beta.11',
    '0.2.3-rc.1',
    '0.2.3',
  ]
  assert.deepEqual(sortUniqueSemver([...ordered].reverse().concat(['0.2.3-rc.1'])), [
    '0.2.3-1',
    '0.2.3-alpha.1',
    '0.2.3-alpha.beta',
    '0.2.3-beta',
    '0.2.3-beta.2',
    '0.2.3-beta.11',
    '0.2.3-rc.1',
    '0.2.3',
  ])
  assert.equal(compareSemver('0.2.3-rc.9', '0.2.3'), -1)
  assert.equal(isOlderRelease('0.2.3-rc.1', '0.2.3-rc.2'), true)
  assert.equal(isOlderRelease('0.2.3', '0.2.3-rc.9'), false)
  assert.equal(parseSemver('0.2.3-rc.1').prerelease.join('.'), 'rc.1')

  for (const invalid of ['v0.2.3', '0.2.3+build.1', '0.2.3-rc.01', '01.2.3', '0.2']) {
    assert.throws(() => releaseVersion(invalid))
  }
})

test('readCiOptions keeps single-version CLI default and rejects unknown or mistyped keys', () => {
  assert.deepEqual(readCiOptions({ name: 'pkg', version: '0.1.0' }), { dshRange: false, web: false })
  assert.deepEqual(readCiOptions({ dsh: {} }), { dshRange: false, web: false })
  assert.deepEqual(readCiOptions({ dsh: { ci: { dshRange: true } } }), { dshRange: true, web: false })
  assert.deepEqual(readCiOptions({ dsh: { ci: { web: true } } }), { dshRange: false, web: true })
  assert.deepEqual(readCiOptions({ dsh: { ci: { dshRange: true, web: true } } }), { dshRange: true, web: true })

  assert.throws(() => readCiOptions({ dsh: { ci: { dshRange: 'yes' } } }), /expected a boolean/)
  assert.throws(() => readCiOptions({ dsh: { ci: { web: 1 } } }), /expected a boolean/)
  assert.throws(() => readCiOptions({ dsh: { ci: { unknownFlag: true } } }), /Unsupported dsh\.ci key/)
  assert.throws(() => readCiOptions({ dsh: { ci: [] } }), /expected an object/)
  assert.throws(() => readCiOptions({ dsh: 'invalid' }), /expected an object/)
})

test('endpoint parsing validates exact @deepseek-ai/dsh* devDependencies and >=minimum engines.dsh', () => {
  const validManifest = {
    name: '@scope/plugin',
    version: '0.1.0',
    engines: { dsh: '>=0.2.2-rc.1' },
    devDependencies: {
      '@deepseek-ai/dsh': '0.2.3',
      '@deepseek-ai/dsh-kit': '0.2.3',
    },
  }
  assert.equal(readTargetDshVersion(validManifest), '0.2.3')
  assert.deepEqual(readMinimumDshVersion(validManifest), { min: '0.2.2-rc.1', range: '>=0.2.2-rc.1' })
  assert.deepEqual(readDshEndpoints(validManifest), { min: '0.2.2-rc.1', target: '0.2.3', range: '>=0.2.2-rc.1' })

  assert.throws(() => readTargetDshVersion({ devDependencies: {} }), /Missing @deepseek-ai\/dsh\*/)
  assert.throws(() => readTargetDshVersion({
    devDependencies: { '@deepseek-ai/dsh': '0.2.3', '@deepseek-ai/dsh-kit': '0.2.2' },
  }), /must share one exact version/)
  assert.throws(() => readTargetDshVersion({ devDependencies: { '@deepseek-ai/dsh': '^0.2.3' } }))
  assert.throws(() => readMinimumDshVersion({ engines: {} }), /Missing engines\.dsh/)
  assert.throws(() => readMinimumDshVersion({ engines: { dsh: '>=0.2.2-rc.1 <0.3.0-0' } }), /Unsupported engines\.dsh/)
  assert.throws(() => readDshEndpoints({
    engines: { dsh: '>=0.2.4' },
    devDependencies: { '@deepseek-ai/dsh': '0.2.3' },
  }), /minimum 0\.2\.4 exceeds target 0\.2\.3/)
})

test('resolveDshSelection keeps existing non-range engines.dsh working when dshRange is false', async () => {
  const manifest = {
    name: 'legacy-plugin',
    version: '0.1.0',
    engines: { dsh: '>=0.2.2-rc.1 <0.3.0-0' },
    devDependencies: { '@deepseek-ai/dsh': '0.2.3' },
  }
  const selection = await resolveDshSelection({
    manifest,
    fetchPublished: async () => {
      throw new Error('Registry should not be queried when dsh.ci.dshRange is false')
    },
  })
  assert.deepEqual(selection, {
    dshRange: false,
    web: false,
    min: '0.2.3',
    target: '0.2.3',
    range: '>=0.2.2-rc.1 <0.3.0-0',
    source: 'single-target',
    versions: ['0.2.3'],
  })
})

test('resolveDshSelection with dshRange resolves closed [min, target] including prereleases and deduplicates', async () => {
  const manifest = {
    name: 'range-plugin',
    version: '0.1.0',
    dsh: { ci: { dshRange: true, web: true } },
    engines: { dsh: '>=0.2.2-rc.1' },
    devDependencies: { '@deepseek-ai/dsh': '0.2.3' },
  }
  const selection = await resolveDshSelection({
    manifest,
    published: [
      '0.2.1',
      '0.2.3',
      '0.2.2-rc.1',
      '0.2.3-rc.2',
      '0.2.2',
      '0.2.3-rc.1',
      '0.2.2',
      '0.2.4-rc.1',
      '0.2.4',
    ],
  })
  assert.deepEqual(selection, {
    dshRange: true,
    web: true,
    min: '0.2.2-rc.1',
    target: '0.2.3',
    range: '>=0.2.2-rc.1',
    source: 'injected',
    versions: ['0.2.2-rc.1', '0.2.2', '0.2.3-rc.1', '0.2.3-rc.2', '0.2.3'],
  })

  // Missing endpoints fail even when min === target if fetchPublished is active.
  await assert.rejects(() => resolveDshVersionRange({
    min: '0.2.3',
    target: '0.2.3',
    fetchPublished: async () => ['0.2.2'],
  }), /Missing lower endpoint 0\.2\.3/)
  await assert.rejects(() => resolveDshVersionRange({
    min: '0.2.2',
    target: '0.2.3',
    published: ['0.2.3'],
  }), /Missing lower endpoint 0\.2\.2/)
  await assert.rejects(() => resolveDshVersionRange({
    min: '0.2.2',
    target: '0.2.3',
    published: ['0.2.2'],
  }), /Missing target endpoint 0\.2\.3/)
})

test('validateVersionInventory rejects gaps, duplicates, unsorted lists, unpublished, and out-of-range versions', async () => {
  const manifest = {
    engines: { dsh: '>=0.2.2-rc.1' },
    devDependencies: { '@deepseek-ai/dsh': '0.2.3' },
  }
  const published = ['0.2.1', '0.2.2-rc.1', '0.2.2', '0.2.3-rc.1', '0.2.3', '0.2.4']

  const ok = await validateVersionInventory({
    manifest,
    published,
    versions: ['0.2.2-rc.1', '0.2.2', '0.2.3-rc.1', '0.2.3'],
  })
  assert.deepEqual(ok.versions, ['0.2.2-rc.1', '0.2.2', '0.2.3-rc.1', '0.2.3'])

  await assert.rejects(() => validateVersionInventory({
    manifest,
    published,
    versions: ['0.2.2-rc.1', '0.2.2', '0.2.3'],
  }), /Missing intermediate versions.*0\.2\.3-rc\.1/)

  await assert.rejects(() => validateVersionInventory({
    manifest,
    published,
    versions: ['0.2.2-rc.1', '0.2.2', '0.2.2', '0.2.3-rc.1', '0.2.3'],
  }), /Duplicate versions/)

  await assert.rejects(() => validateVersionInventory({
    manifest,
    published,
    versions: ['0.2.2', '0.2.2-rc.1', '0.2.3-rc.1', '0.2.3'],
  }), /not sorted/)

  await assert.rejects(() => validateVersionInventory({
    manifest,
    published,
    versions: ['0.2.1', '0.2.2-rc.1', '0.2.2', '0.2.3-rc.1', '0.2.3'],
  }), /Out-of-range versions/)

  await assert.rejects(() => validateVersionInventory({
    manifest,
    published,
    versions: ['0.2.2-rc.1', '0.2.2', '0.2.3-rc.1', '0.2.3-rc.99', '0.2.3'],
  }), /Unpublished or unexpected versions.*0\.2\.3-rc\.99/)
})

test('fetchPublishedDshVersions supports pnpm view and falls back to registry HTTP when pnpm is absent', async (t) => {
  const dir = createTempWorkspace(t)
  const binDir = join(dir, 'bin')
  installFakePnpm(binDir, { publishedVersions: ['0.2.2-rc.1', '0.2.2', '0.2.3'] })

  const pnpmEnv = fixtureCommandEnv(binDir)
  assert.deepEqual(
    Object.entries(pnpmEnv).filter(([key]) => key.toLowerCase() === 'path'),
    [[process.platform === 'win32' ? 'Path' : 'PATH', binDir]],
  )

  const realFetch = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error('Unexpected real HTTP request from fetchPublishedDshVersions test')
  }
  t.after(() => { globalThis.fetch = realFetch })

  const viaPnpm = await fetchPublishedDshVersions({
    cwd: dir,
    env: pnpmEnv,
    fetchImpl: async () => {
      throw new Error('registry HTTP must not be used when the fixture pnpm is available')
    },
  })
  assert.deepEqual(viaPnpm, ['0.2.2-rc.1', '0.2.2', '0.2.3'])

  const emptyBin = join(dir, 'empty-bin')
  mkdirSync(emptyBin, { recursive: true })
  let registryRequests = 0
  const viaHttp = await fetchPublishedDshVersions({
    cwd: dir,
    env: fixtureCommandEnv(emptyBin),
    fetchImpl: async (url) => {
      registryRequests += 1
      assert.equal(url, 'https://registry.npmjs.org/%40deepseek-ai%2Fdsh')
      return new Response(JSON.stringify({ versions: { '0.2.2': {}, '0.2.3': {} } }), { status: 200 })
    },
  })
  assert.deepEqual(viaHttp, ['0.2.2', '0.2.3'])
  assert.equal(registryRequests, 1)

  await assert.rejects(() => fetchPublishedDshVersionsFromRegistry({
    fetchImpl: async () => new Response('down', { status: 503 }),
  }), /HTTP 503/)
})

test('ci.mjs versions refuses --published override', (t) => {
  const dir = createTempWorkspace(t)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'test-plugin',
    version: '0.1.0',
    devDependencies: { '@deepseek-ai/dsh': '0.2.3' },
  }))
  const res = spawnSync(process.execPath, [join(assetsDir, 'ci.mjs'), 'versions', '--published', '["0.2.3"]'], {
    cwd: dir,
    encoding: 'utf8',
  })
  assert.notEqual(res.status, 0)
  assert.match(res.stderr + res.stdout, /does not accept --published/)
})
