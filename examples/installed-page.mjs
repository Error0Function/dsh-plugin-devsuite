import assert from 'node:assert/strict'
import { withInstalledWeb } from 'dsh-plugin-devsuite/web-operations'

/** With no model, inspect the plugin card without connecting a workspace. */
export async function checkInstalledPage({ bin, cwd, env, archive, name, browser }) {
  return withInstalledWeb({ bin, cwd, env, archive, name, browser, connect: false }, async web => {
    for (const phase of ['install', 'restart']) {
      if (phase === 'restart') await web.restart()
      const { page } = web
      const login = page.getByRole('dialog', { name: 'Get started' })
      await page.addLocatorHandler(login, () => page.keyboard.press('Escape'))
      await page.getByRole('button', { name: 'Plugins', exact: true }).click()
      const card = page.locator(`[data-plugin-package="${name}"]`)
      await card.waitFor()
      assert.equal(await card.count(), 1, phase)
    }
    await web.stop()
    await web.profile.remove(name)
    assert.equal(web.profile.inspect(name, null), null)
    return web.configurationExport
  })
}
