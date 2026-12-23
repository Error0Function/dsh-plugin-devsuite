import { scriptedModel } from 'dsh-plugin-devsuite/host'
import { runCiTask } from 'dsh-plugin-devsuite/ci'
import { withInstalledWeb, assertChromiumAvailable, createTraceReader, openSessionById, selectComposerPreset } from 'dsh-plugin-devsuite/web-operations'
import type { WebProbe } from 'dsh-plugin-devsuite/web'
declare class Adapter { stream(request: { prompt: string }): unknown; resolveModel(): unknown }
scriptedModel({ LlmAdapter: Adapter, reply: request => request.prompt.toUpperCase() })
await runCiTask('test', [], { suite: { checks: ['test:code'] } })
// @ts-expect-error concurrency must be numeric
await runCiTask('test', [], { suite: { nativeConcurrency: 'two' } })
declare const browser: { newContext(): Promise<{ newPage(): Promise<{ title(): Promise<string> }> }>; close(): Promise<void> }
export const probe: WebProbe = async ({ archive, scratch, dshCliBin, manifest, version, env }) => {
  const actual = await withInstalledWeb({ archive, browser, env, name: manifest.name, bin: dshCliBin, cwd: scratch }, async web => {
    await web.restart()
    await web.open({ locale: 'en-US', viewport: { width: 880, height: 720 } })
    if (web.page) { await openSessionById(web.page, 'id'); await selectComposerPreset(web.page, 'mode') }
    await web.profile.remove(manifest.name)
    const removed: null = web.profile.inspect(manifest.name, null)
    // @ts-expect-error invalid prompt
    await web.turn(1)
    return web.page?.title()
  })
  return { ok: true, configurationExport: { profile: 'web', enabled: true, entryName: manifest.name, entryCount: 1 }, actualCliVersion: version, runtimeLoad: { ok: true }, cases: { title: { ok: true, actual } } }
}
const executable: string = assertChromiumAvailable({ executablePath: () => 'browser' })
const events = createTraceReader('trace').slice()
await withInstalledWeb({ browser, bin: 'cli', archive: 'kit', cwd: '.', env: {}, name: 'tool',
  checkConfig: (dump, file) => ({ file: file?.toUpperCase(), enabled: dump.rows.some(row => row.disabled === false) }),
}, web => web.configurationExport?.enabled)
