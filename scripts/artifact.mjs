import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { releaseVersion } from '../src/dsh-versions.mjs'

export const archivePath = 'dist/kit.tgz', digestPath = 'dist/SHA256'

export function verifyPreview(report, { manifest, bytes }) {
  const preview = report[manifest.name]
  assert.equal(preview?.id, `${manifest.name}@${manifest.version}`, 'npm publish target')
  assert.equal(preview.integrity, `sha512-${hash('sha512', bytes, 'base64')}`, 'npm publish archive')
}

export function artifact(env, previewPath) {
  const manifest = JSON.parse(readFileSync('package.json'))
  const { name, version } = manifest
  const bytes = readFileSync(archivePath)
  const sha256 = hash('sha256', bytes)
  const tar = args => execFileSync('tar', args, { input: bytes, encoding: 'utf8' })
  const packed = JSON.parse(tar(['-xzOf', '-', 'package/package.json']))
  for (const key of ['name', 'version', 'license', 'repository', 'exports', 'bin', 'engines']) assert.deepEqual(packed[key], manifest[key], key)
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies']) assert.deepEqual(Object.keys(packed[key] ?? {}), [])
  const entries = tar(['-tzf', '-']).trim().split(/\r?\n/)
  assert.equal(new Set(entries).size, entries.length, 'Duplicate file in archive')
  assert.ok(entries.includes('package/LICENSE'), 'Missing LICENSE')
  assert.ok(execFileSync('tar', ['-xzOf', '-', 'package/LICENSE'], { input: bytes }).equals(readFileSync('LICENSE')), 'LICENSE')
  for (const file of entries) {
    assert.match(file, /^package\/(?:package\.json|LICENSE|src\/[\w.-]+\.(?:mjs|d\.mts)|examples\/(?:simple\/)?[\w.-]+\.(?:mjs|yml))$/)
  }
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  assert.equal(commit, env.GITHUB_SHA)
  const tag = env.GITHUB_REF_TYPE === 'tag' ? env.GITHUB_REF_NAME : null
  if (tag !== null) { releaseVersion(tag); assert.equal(tag, version) }
  assert.ok(env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID)
  const identity = { name, version, repository: env.GITHUB_REPOSITORY, commit, tag, run: env.GITHUB_RUN_ID, sha256 }
  const checksum = Buffer.from(sha256 + '\n')
  if (previewPath) {
    verifyPreview(JSON.parse(readFileSync(previewPath)), { manifest, bytes })
    writeFileSync('dist/candidate.json', JSON.stringify(identity, null, 2) + '\n')
    writeFileSync(digestPath, checksum)
  } else {
    assert.deepEqual(JSON.parse(readFileSync('dist/candidate.json')), identity)
    assert.ok(readFileSync(digestPath).equals(checksum))
    assert.equal(sha256, env.EXPECTED_SHA256)
  }
  return { identity, manifest, bytes, checksum, archivePath, digestPath, tag }
}

function consume({ bytes, manifest }) {
  const cwd = mkdtempSync(join(tmpdir(), 'kit-consumer-'))
  try {
    const pkg = join(cwd, 'node_modules', manifest.name)
    mkdirSync(pkg, { recursive: true })
    execFileSync('tar', ['-xzf', '-', '-C', pkg, '--strip-components=1'], { input: bytes })
    const devDependencies = { '@deepseek-ai/dsh': '0.3.0-rc.3', [manifest.name]: manifest.version }
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'consumer', version: '1.2.0', devDependencies }))
    const node = args => execFileSync(process.execPath, args, { cwd, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: '' } })
    const specifiers = Object.keys(manifest.exports).map(key => manifest.name + key.slice(1))
    const inspect = `for (const key of ${JSON.stringify(specifiers)}) console.log(key, Object.keys(await import(key)).join(','))`
    console.log(node(['--input-type=module', '-e', inspect]))
    assert.match(node([join(pkg, manifest.bin['dsh-plugin-devsuite']), 'platforms']), /target_dsh=0\.3\.0-rc\.3/)
    if (process.env.TSC_PATH) {
      copyFileSync('tests/author.mts', join(cwd, 'author.mts'))
      node([process.env.TSC_PATH, '--strict', '--module', 'nodenext', '--target', 'es2023', '--noEmit', 'author.mts'])
      console.log('Strict consumer passed')
    }
  } finally { rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }) }
}

if (import.meta.main) {
  const record = process.argv[2] === 'record'
  if (record) assert.ok(process.argv[3], 'Expected the npm dry-run JSON file')
  const candidate = artifact(process.env, record ? process.argv[3] : undefined)
  console.log(candidate.identity)
  if (!record) consume(candidate)
}
