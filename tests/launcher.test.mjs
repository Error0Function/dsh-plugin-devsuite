import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { hash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { createTempWorkspace } from './helpers.mjs'

test('copied launchers check vendored bytes and installed or standalone exact pins', t => {
  const root = createTempWorkspace(t)
  const pkg = join(root, 'package')
  cpSync('src', join(pkg, 'src'), { recursive: true })
  const manifest = JSON.parse(readFileSync('package.json'))
  const archive = join(root, 'kit.tgz')
  for (const name of [manifest.name, 'other-kit']) {
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ ...manifest, name }))
    execFileSync('tar', ['-czf', archive, '-C', root, 'package'])
    const digest = hash('sha256', readFileSync(archive))
    for (const example of ['simple/', '']) for (const installed of [false, true]) {
      const cwd = join(root, name, example || 'full', String(installed))
      mkdirSync(join(cwd, 'scripts'), { recursive: true })
      if (installed) cpSync(pkg, join(cwd, 'node_modules', manifest.name), { recursive: true })
      for (const file of ['ci.mjs', 'kit.mjs']) copyFileSync(join('examples', file === 'ci.mjs' ? example : '', file), join(cwd, 'scripts', file))
      const file = 'file:' + archive
      for (const [spec, error] of [[file], [manifest.version], ['^1', /exact/], ['9.1.1', /pin/], [file, /digest/]]) {
        const env = { ...process.env, DSH_KIT_ARCHIVE: archive, DSH_KIT_SHA256: error?.source === 'digest' ? '0'.repeat(64) : digest }
        delete env.GITHUB_OUTPUT
        const devDependencies = { [manifest.name]: spec, '@deepseek-ai/dsh': '0.3.0-rc.3' }
        writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'plugin', version: '1.2.0', devDependencies }))
        const r = spawnSync(process.execPath, ['scripts/ci.mjs', 'platforms'], { cwd, env, encoding: 'utf8' })
        if (error || name !== manifest.name) {
          assert.notEqual(r.status, 0)
          assert.match(r.stderr, name === manifest.name ? error : /identity|exact|digest/)
        } else {
          assert.equal(r.status, 0, r.stderr)
          assert.match(r.stdout, example ? /check_matrix=/ : /native_matrix=/)
        }
      }
    }
  }
})
