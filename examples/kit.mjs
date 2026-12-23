import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const json = path => JSON.parse(readFileSync(path, 'utf8'))
let standalone

function versionPin(spec) {
  if (typeof spec !== 'string' || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.test(spec)) {
    throw new Error('dsh-plugin-devsuite must use an exact pinned version; ranges and tags are unsupported')
  }
  return spec
}

function installedKit(spec) {
  if (typeof spec !== 'string' || spec.startsWith('file:')) return false
  const manifestPath = join(root, 'node_modules', 'dsh-plugin-devsuite', 'package.json')
  if (!existsSync(manifestPath)) return false
  const manifest = json(manifestPath)
  if (manifest.name !== 'dsh-plugin-devsuite' || manifest.version !== versionPin(spec)) {
    throw new Error(`Installed kit identity ${manifest.name}@${manifest.version} does not match pin ${spec}`)
  }
  return true
}

function unpack(spec) {
  const configured = spec.startsWith('file:') ? spec.slice(5) : process.env.DSH_KIT_ARCHIVE || 'vendor/kit.tgz'
  const path = resolve(root, configured)
  const bytes = readFileSync(path)
  const digestFile = path + '.sha256'
  const expected = process.env.DSH_KIT_SHA256 ?? (existsSync(digestFile) ? readFileSync(digestFile, 'utf8').trim() : '')
  if (!/^[a-f0-9]{64}$/.test(expected) || hash('sha256', bytes) !== expected) throw new Error('Kit archive SHA-256 does not match its trusted digest')
  const manifestText = execFileSync('tar', ['-xzOf', '-', 'package/package.json'], { input: bytes, encoding: 'utf8' })
  const manifest = JSON.parse(manifestText)
  if (manifest.name !== 'dsh-plugin-devsuite') throw new Error(`Unexpected kit package identity: ${manifest.name}`)
  const expectedVersion = (typeof spec === 'string' && !spec.startsWith('file:') ? versionPin(spec) : undefined)
  if (expectedVersion && manifest.version !== expectedVersion) throw new Error(`Kit archive version ${manifest.version} does not match pin ${expectedVersion}`)
  const dir = mkdtempSync(join(tmpdir(), 'dsh-kit-'))
  process.once('exit', () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  execFileSync('tar', ['-xzf', '-', '-C', dir], { input: bytes })
  return { pkg: join(dir, 'package'), exports: manifest.exports }
}

export async function loadKit(name) {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`Invalid kit entry: ${name}`)
  const spec = json(join(root, 'package.json')).devDependencies?.['dsh-plugin-devsuite']
  if (!spec?.startsWith('file:')) versionPin(spec)
  if (installedKit(spec)) return import(`dsh-plugin-devsuite/${name}`)
  standalone ??= unpack(spec)
  const target = standalone.exports[`./${name}`]
  if (typeof target !== 'string' || !target.startsWith('./')) throw new Error(`Kit archive has no public string export for ${name}`)
  return import(pathToFileURL(join(standalone.pkg, target)).href)
}
