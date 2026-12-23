import { hash } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { log, read } from './commands.mjs'
import { defaultRoot, readTargetDshVersion } from './dsh-versions.mjs'

const defaultBaseline = false

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const digest = (file) => hash('sha256', readFileSync(file)).toUpperCase()
const json = (file) => JSON.parse(readFileSync(file, 'utf8'))
const shaPattern = /^[0-9a-f]{40}$/

function repoPaths(cwd = defaultRoot, manifestFile) {
  const manifest = manifestFile ?? json(join(cwd, 'package.json'))
  const archiveName = manifest.name.replace(/^@/, '').replace('/', '-') + '.tgz'
  return {
    root: cwd,
    manifest,
    archive: join(cwd, 'dist', archiveName),
    digestFile: join(cwd, 'dist', 'SHA256'),
    identityFile: join(cwd, 'dist', 'candidate.json'),
    probeFile: join(cwd, 'tests', 'native', 'probe.mjs'),
    probePatch: join(cwd, 'tests', 'native', 'patch.mjs'),
    webProbeFile: join(cwd, 'tests', 'web', 'probe.mjs'),
  }
}

const dshVersion = (manifest) => {
  try {
    return readTargetDshVersion(manifest)
  } catch {
    throw new Error('The @deepseek-ai/dsh* devDependencies must share one exact version; otherwise pass --version')
  }
}

const git = (cwd, name, args, options) => read(name, 'git', args, { cwd, ...options })
const head = (cwd = defaultRoot) => git(cwd, 'resolve checkout commit', ['rev-parse', 'HEAD'])
const ghRepo = (env = process.env) => env.GITHUB_REPOSITORY
const isTagPush = (env = process.env) => env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF_TYPE === 'tag'
const expectedCommit = (env = process.env) => env.GITHUB_SHA
const dshTarget = (manifest, env = process.env) => env.CI_DSH_VERSION || dshVersion(manifest)
function baselineRequiredFromEnv(env = process.env) {
  const value = env.BASELINE_REQUIRED
  if (value === undefined || value === '') return defaultBaseline
  if (value === 'true') return true
  if (value === 'false') return false
  throw new Error(`Invalid BASELINE_REQUIRED value: ${value} (expected true or false)`)
}
const summaryText = (text, env = process.env) => {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text + '\n')
  console.log(text)
}

export { defaultBaseline, isPlainObject, digest, json, shaPattern, repoPaths, dshVersion, git, head, ghRepo, isTagPush, expectedCommit, dshTarget, baselineRequiredFromEnv, summaryText }
