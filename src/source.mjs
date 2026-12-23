import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { log, run, scratchDir } from './commands.mjs'
import { defaultRoot } from './dsh-versions.mjs'
import { repoPaths, git, head, ghRepo, isTagPush, expectedCommit, dshTarget, summaryText } from './project.mjs'
import { nativeProbe } from './probes.mjs'

async function gitSource({ cwd = defaultRoot, env = process.env } = {}) {
  const { manifest, probeFile, probePatch } = repoPaths(cwd)
  const token = env.SOURCE_TOKEN
  const runEnv = { ...env }
  delete runEnv.SOURCE_TOKEN
  if (env === process.env) delete process.env.SOURCE_TOKEN

  const commit = await head(cwd)
  if (expectedCommit(runEnv) && commit !== expectedCommit(runEnv)) throw new Error('Source checkout is not the CI commit')
  const tree = await git(cwd, 'check for a prebuilt lib', ['ls-tree', '--name-only', commit, 'lib'])
  if (tree) throw new Error('Git source already contains lib')
  const ref = isTagPush(runEnv) ? `refs/tags/${runEnv.GITHUB_REF_NAME}` : runEnv.GITHUB_REF === 'refs/heads/main' && ['push', 'workflow_dispatch'].includes(runEnv.GITHUB_EVENT_NAME) ? 'refs/heads/main' : undefined
  const remote = ref && runEnv.GITHUB_SERVER_URL && ghRepo(runEnv) ? `${runEnv.GITHUB_SERVER_URL}/${ghRepo(runEnv)}.git` : undefined
  const scratch = scratchDir('dsh-source-')
  try {
    let url, revision
    if (remote) {
      const args = ['ls-remote', '--exit-code', remote, ref, `${ref}^{}`]
      const anonymous = await run('resolve the public Git source', 'git', args, {
        cwd,
        capture: true,
        echo: false,
        allowFailure: true,
        env: {
          ...runEnv,
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_GLOBAL: runEnv.GITHUB_ACTIONS ? (process.platform === 'win32' ? 'NUL' : '/dev/null') : (runEnv.GIT_CONFIG_GLOBAL ?? ''),
        },
      })
      let refs = anonymous.stdout.trim()
      if (anonymous.code !== 0 && token && new URL(remote).origin === 'https://github.com') {
        const auth = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`
        const baseConfigCount = Number.parseInt(runEnv.GIT_CONFIG_COUNT || '0', 10) || 0
        refs = await git(cwd, 'resolve the authenticated Git source', args, {
          env: {
            ...runEnv,
            GIT_TERMINAL_PROMPT: '0',
            GIT_CONFIG_COUNT: String(baseConfigCount + 1),
            [`GIT_CONFIG_KEY_${baseConfigCount}`]: 'http.https://github.com/.extraheader',
            [`GIT_CONFIG_VALUE_${baseConfigCount}`]: auth,
          },
        })
      } else if (anonymous.code !== 0) throw new Error(`Cannot resolve ${ref} at the Git source`)
      const rows = new Map(refs.split(/\r?\n/).map((line) => line.split('\t').reverse()))
      const resolved = rows.get(`${ref}^{}`) ?? rows.get(ref)
      if (resolved !== commit) {
        if (isTagPush(runEnv) || runEnv.CI_REPOSITORY_PRIVATE === 'false') throw new Error(`Git ref ${ref} resolves to ${resolved}, not ${commit}`)
        log(`main moved to ${resolved}; probe the exact CI commit from a Git fixture instead`)
      } else if (anonymous.code === 0) {
        url = `git+${remote}`
        revision = isTagPush(runEnv) ? `#${runEnv.GITHUB_REF_NAME}` : ''
      }
    }
    if (!url && ref && runEnv.CI_REPOSITORY_PRIVATE === 'false') {
      throw new Error(`Public installation requires an anonymous Git URL for ${ref} at ${commit}`)
    }
    if (!url) {
      const mirror = join(scratch, 'source.git')
      await git(cwd, 'initialize the Git source fixture', ['init', '--bare', mirror])
      await git(cwd, 'populate the fixture from the exact CI commit', ['-C', mirror, 'fetch', '--no-tags', cwd, `${commit}:refs/heads/main`])
      await git(cwd, 'set the fixture default branch', ['-C', mirror, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
      if (isTagPush(runEnv)) await git(cwd, 'record the tag in the Git fixture', ['-C', mirror, 'update-ref', ref, commit])
      url = `git+${pathToFileURL(mirror).href}`
      revision = isTagPush(runEnv) ? `#${runEnv.GITHUB_REF_NAME}` : ''
      log(`Git source fixture for ${ref ?? 'the checkout'}: ${commit}`)
    } else log(`Public Git source ${ref}: ${commit}`)
    summaryText(`- Git installation input: ${url === `git+${remote}` ? 'public URL' : 'local fixture'}, ${ref ?? 'checkout'} at ${commit}`, runEnv)
    // pnpm fetches a public GitHub repository as a codeload tarball and keys its build approval and lockfile entry by that URL.
    const sources = [`${url}#${commit}`]
    if (url === `git+${remote}` && new URL(remote).origin === 'https://github.com') sources.push(`https://codeload.github.com/${ghRepo(runEnv)}/tar.gz/${commit}`)
    await nativeProbe(dshTarget(manifest, runEnv), async (cli, { env: probeEnv }) => {
      const profile = join(probeEnv.DSH_HOME, 'profiles', 'headless')
      const args = ['plugin', '--profile', 'headless', 'add', url + revision]
      const first = await cli('install Git source without script approval', args, { capture: true, allowFailure: true })
      if (first.code !== 0) {
        const blocked = first.lines.join('\n').match(/ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED[\s\S]*?^\s*allowBuilds:\s*\r?\n([\s\S]*?):\s+true\b/m)?.[1]?.replace(/\s+/g, '').replace(/^['"]|['"]$/g, '')
        if (!sources.some((source) => blocked === `${manifest.name}@${source}`)) throw new Error('Git installation failed without the exact source build approval for this package and commit')
        // Keep the DSH linker and peer settings; otherwise pnpm can install a second Host in the profile.
        const workspace = join(profile, 'pnpm-workspace.yaml')
        const settings = readFileSync(workspace, 'utf8').replace(/^allowBuilds:.*(?:\r?\n[ \t].*)*\r?\n?/m, '')
        writeFileSync(workspace, `${settings.trimEnd()}\n\nallowBuilds:\n  ${JSON.stringify(blocked)}: true\n`)
        await cli('install Git source with its exact build approval', args)
      }
      const lock = readFileSync(join(profile, 'pnpm-lock.yaml'), 'utf8')
      if (!sources.some((source) => lock.includes(source))) throw new Error('The Git source lockfile did not resolve the expected commit')
    }, { cwd, probeFilePath: probeFile, patchFilePath: probePatch, env: runEnv })
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}

export { gitSource }
