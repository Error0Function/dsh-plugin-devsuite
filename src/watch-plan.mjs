import { hash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { assertManifestsMatch, digest, isolatedProbeEnv, json, probeArchive, readPackedManifest, shaPattern } from './checks.mjs'
import { fetchDsh, run } from './commands.mjs'
import { readCiOptions, readTargetDshVersion, releaseVersion } from './dsh-versions.mjs'
import { driftGroup, host } from './watch-evidence.mjs'

const registry = 'https://registry.npmjs.org'
const sourceGroup = 'Source rebuild'
const original = 'Original public npm package'
const dshDependency = name => /^@deepseek-ai\/dsh(?:-|$)/.test(name)

export function simpleBaseline(manifest) {
  const { dshRange, web } = readCiOptions(manifest)
  readTargetDshVersion(manifest)
  const names = Object.keys(manifest.devDependencies).filter(dshDependency)
  if (names.length !== 1 || web || dshRange) throw new Error('Default watch requires one DSH development dependency without Web or a range')
  return names[0]
}

async function retry(operation) {
  for (let attempt = 0; ; attempt++) {
    try { return await operation() } catch (error) {
      const transient = error.status === 408 || error.status === 429 || error.status >= 500 ||
        /timed?\s*out|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed/i.test(error.message)
      if (!transient || attempt >= 2) throw error
      await delay(200 * (attempt + 1))
    }
  }
}

async function download(name, version, archive, fetch) {
  async function get(url) {
    if (new URL(url).origin !== registry) throw new Error('Unexpected npm tarball origin')
    return retry(async () => {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: 'error' })
      if (!response.ok) throw Object.assign(new Error(`npm returned HTTP ${response.status}`), { status: response.status })
      return Buffer.from(await response.arrayBuffer())
    })
  }
  const meta = JSON.parse(await get(`${registry}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`))
  if (meta.name !== name || meta.version !== version) throw new Error('Wrong npm package or version')
  const bytes = await get(meta.dist.tarball)
  if (meta.dist.integrity !== 'sha512-' + hash('sha512', bytes, 'base64')) throw new Error('Wrong npm integrity')
  writeFileSync(archive, bytes, { flag: 'wx' })
  const packed = await readPackedManifest(archive)
  if (packed.name !== name || packed.version !== version) throw new Error('Wrong npm archive identity')
  return archive
}

async function hostFile({ packageName, path, variable }, { bin, version, scratch, env, exec, fetch }) {
  if (!dshDependency(packageName) || !/^@deepseek-ai\/[\w-]+$/.test(packageName) ||
      !/^[\w./-]+$/.test(path) || path.split('/').some(part => !part || part === '..')) throw new Error('Invalid Host file')
  const local = join(dirname(realpathSync(bin)), '..', '..', packageName.split('/')[1])
  const installed = join(local, path)
  if (existsSync(installed) && json(join(local, 'package.json')).version === version) {
    env[variable] = installed
    return
  }
  const dir = mkdtempSync(join(scratch, 'host-file-'))
  const archive = await download(packageName, version, join(dir, 'host.tgz'), fetch)
  await exec('extract Host file', 'tar', ['-xf', archive, '-C', dir, `package/${path}`], { cwd: dir, env })
  const file = join(dir, 'package', path)
  if (!existsSync(file)) throw new Error('Missing Host file')
  env[variable] = file
}

async function checkout({ cwd, scratch, commit, version, packageName, packageVersion }, { env, exec, simple, baselinePackage }) {
  if (!shaPattern.test(commit)) throw new Error('Expected a full Git commit SHA')
  releaseVersion(version)
  const copy = join(scratch, 'source')
  const tar = join(scratch, 'source.tar')
  mkdirSync(copy)
  await exec('archive the source commit', 'git', ['archive', '--format=tar', `--output=${tar}`, commit], { cwd, env })
  await exec('extract the source archive', 'tar', ['-xf', tar, '-C', copy], { cwd: scratch, env })
  const file = join(copy, 'package.json')
  const manifest = json(file)
  if (manifest.name !== packageName || manifest.version !== packageVersion ||
      manifest.devDependencies?.[baselinePackage] !== readTargetDshVersion(manifest)) throw new Error('Unexpected source identity')
  if (simple && (simpleBaseline(manifest) !== baselinePackage || !existsSync(join(copy, 'tests/native/cases.mjs')) ||
      existsSync(join(copy, 'tests/native/probe.mjs')))) throw new Error('Default watch requires built-in tool cases')
  for (const name of Object.keys(manifest.devDependencies).filter(dshDependency)) manifest.devDependencies[name] = version
  writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n')
  return { cwd: copy, env, manifest }
}

function verifyTap({ code, lines }) {
  const checks = lines.filter(line => /^(?:not )?ok \d+ - /.test(line))
  if (code !== 0 || !checks.length || checks.some(line => /^not ok|#\s*(?:SKIP|TODO)/i.test(line))) {
    throw new Error('Expected passing TAP checks without skips')
  }
  return `${checks.length} passed`
}

// One plan drives execution, artifact checks and history. Only tags carry an original archive.
export function watchPlan(manifest, policy, { cwd = process.cwd(), env: base = process.env, fetch = globalThis.fetch,
  run: exec = run, probeArchive: probe = probeArchive, ensureCli = fetchDsh } = {}) {
  const simple = policy === undefined
  const { markerName, baselinePackage, hostFiles = [], checks, drift } = policy ?? {
    baselinePackage: simpleBaseline(manifest),
    checks: [...(manifest.scripts?.typecheck ? ['typecheck'] : []), 'test:code'],
  }
  if (!Array.isArray(checks) || !checks.length || checks.some(name => !manifest.scripts?.[name]) ||
      (drift && !manifest.scripts?.[drift])) throw new Error('Missing watch scripts')
  const expectedGroups = source => ({
    ...(!simple && { [host]: ['CLI version', 'Configuration export', ...hostFiles.map(file => file.path)] }),
    [sourceGroup]: ['Checkout', 'Install', ...checks, 'Pack', 'Native probe'],
    ...(source !== 'main' && { [original]: ['Verify npm archive', 'Native probe'] }),
    ...(drift && { [driftGroup]: [drift] }),
  })
  async function checkCandidate(input) {
    const { version, commit, source, packageName, packageVersion } = input
    releaseVersion(version)
    if (source !== 'main' && source !== packageVersion) throw new Error('Watch tag must match package version')
    if (source !== 'main') releaseVersion(source)
    mkdirSync(input.scratch, { recursive: true })
    const scratch = mkdtempSync(join(resolve(input.scratch), 'watch-'))
    const env = isolatedProbeEnv(base, scratch)
    delete env.WATCH_TOKEN
    const groups = Object.entries(expectedGroups(source)).map(([title, names]) => ({
      title, checks: names.map(name => ({ name, status: 'not_run', detail: 'Prerequisite failed' })),
    }))
    const channels = { source: { commit } }
    if (!simple) channels.host = {}
    if (drift) channels.drift = {}
    if (source !== 'main') channels.published = { packageName, requestedVersion: packageVersion, version: packageVersion }
    const failures = { [host]: 'host_blocked', [driftGroup]: 'drift' }
    const groupChecks = title => groups.find(group => group.title === title).checks
    async function check(title, name, fn) {
      const row = groupChecks(title).find(row => row.name === name)
      try {
        const detail = await fn()
        row.detail = typeof detail === 'string' ? detail : 'Passed'
        row.status = 'passed'
        return true
      } catch (error) {
        row.status = failures[title] ?? 'plugin_failed'
        row.detail = `${name} failed; see job log`
        console.error(row.detail, error.message)
        return false
      }
    }
    let bin
    if (!simple) {
      const ready = await check(host, 'CLI version', async () => {
        bin = await retry(() => ensureCli(version, { env }))
        const result = await exec('check CLI', process.execPath, [bin, '--version'], { cwd: scratch, env, capture: true })
        if (result.stdout.trim() !== version) throw new Error(`Expected DSH ${version}`)
        return version
      })
      if (ready) {
        await check(host, 'Configuration export', async () => {
          const dump = await exec('dump config', process.execPath, [bin, '--profile', 'headless', '--dump-config'], {
            cwd: scratch, env: isolatedProbeEnv(env, join(scratch, 'host')), capture: true, echo: false,
          })
          if (!dump.stdout.trim()) throw new Error('Empty configuration export')
        })
        for (const file of hostFiles) await check(host, file.path, () => hostFile(file, { bin, version, env, scratch, fetch, exec }))
      }
    }
    const archive = join(scratch, 'source.tgz')
    let copy
    async function native(title, channel, file) {
      channel.sha256 = digest(file)
      await check(title, 'Native probe', async () => {
        await probe(file, version, { cwd: copy.cwd, env, ...(bin && { fetchDsh: async () => bin }) })
        return `DSH ${version}, SHA-256 ${channel.sha256}`
      })
    }
    if (simple || groupChecks(host).every(row => row.status === 'passed')) {
      await check(sourceGroup, 'Checkout', async () => {
        copy = await checkout({ ...input, cwd, scratch }, { env, exec, simple, baselinePackage })
      })
      if (channels.published) {
        const file = join(scratch, 'published.tgz')
        const verified = await check(original, 'Verify npm archive', async () => {
          await download(packageName, packageVersion, file, fetch)
          return `${packageName}@${packageVersion}`
        })
        if (verified && copy) await native(original, channels.published, file)
      }
      const pnpm = (name, args, options) => exec(name, 'pnpm', args, { cwd: copy.cwd, env, ...options })
      if (copy && await check(sourceGroup, 'Install', () => pnpm('install dependencies', [
        'install', '--no-frozen-lockfile', '--config.virtual-store-dir-max-length=48', '--config.minimum-release-age=0',
      ]))) {
        for (const name of checks) await check(sourceGroup, name, () => pnpm(name, ['run', name]))
        const packed = await check(sourceGroup, 'Pack', async () => {
          await pnpm('pack source', ['pack', '--out', archive])
          assertManifestsMatch(copy.manifest, await readPackedManifest(archive))
        })
        if (packed) await native(sourceGroup, channels.source, archive)
        if (drift) await check(driftGroup, drift, async () => verifyTap(await pnpm(drift, ['run', drift], { capture: true, allowFailure: true })))
      }
    }
    for (const [key, title] of Object.entries({ host, published: original, source: sourceGroup, drift: driftGroup })) {
      if (!channels[key]) continue
      const statuses = groupChecks(title).map(row => row.status)
      const status = statuses.find(value => value !== 'passed' && value !== 'not_run') ?? (statuses.includes('not_run') ? 'not_run' : 'passed')
      Object.assign(channels[key], { status, passed: status === 'passed' })
    }
    return { passed: Object.values(channels).every(channel => channel.passed), channels, groups }
  }
  return { baselinePackage, markerName, expectedGroups, checkCandidate }
}
