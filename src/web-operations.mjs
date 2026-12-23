import { restartView } from './restart.mjs'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { sanitizeDiagnosticError, sanitizeDiagnosticText } from './commands.mjs'
import { createTraceReader, runTracedTurn, waitForCondition } from './trace.mjs'
import { startWebServer } from './web-host.mjs'
import { installedProfile } from './profile.mjs'
import { assertNativeConfigExport } from './checks.mjs'
export { createTraceReader, runTracedTurn, waitForCondition, startWebServer }

const composerNoticeDismissedKey = 'dsh.agent-preset.composer-notice-dismissed'
const sessionPanelDockingKey = 'dsh.sessionPanel.pinned'

function isTransientDomReadError(page, error) {
  if (page.isClosed()) return false
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error)
  return name === 'TimeoutError' || /not attached to the DOM|Element is not attached/i.test(message)
}

async function readIfPresent(page, locator, read) {
  if ((await locator.count()) === 0) return undefined
  try {
    return await read(locator.first(), { timeout: 1_000 })
  } catch (error) {
    if (isTransientDomReadError(page, error)) return undefined
    throw error
  }
}

export const readAttributeIfPresent = (page, locator, attr) =>
  readIfPresent(page, locator, (el, options) => el.getAttribute(attr, options))
export const readInputValueIfPresent = (page, locator) =>
  readIfPresent(page, locator, (el, options) => el.inputValue(options))
export const isEnabledIfPresent = async (page, locator) =>
  (await readIfPresent(page, locator, (el, options) => el.isEnabled(options))) ?? false
const readTextIfPresent = (page, locator) =>
  readIfPresent(page, locator, (el, options) => el.textContent(options))
const isDisabledIfPresent = (page, locator) =>
  readIfPresent(page, locator, (el, options) => el.isDisabled(options))

export function assertChromiumAvailable(chromium) {
  const executablePath = chromium.executablePath()
  if (!executablePath || !existsSync(executablePath)) {
    throw new Error(
      `Playwright Chromium executable was not found (${executablePath || 'empty path'}). ` +
      'Run `pnpm exec playwright install chromium` and retry.',
    )
  }
  return executablePath
}

export async function launchChromium(chromium) {
  assertChromiumAvailable(chromium)
  try {
    return await chromium.launch({ headless: true })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/error while loading shared libraries|missing dependencies|libnss3|libgbm1|libatk|host system/i.test(message)) {
      throw new Error(
        `Failed to launch Playwright Chromium due to missing system libraries. ` +
        `On Linux, install browser OS dependencies via Playwright's official installer (\`pnpm exec playwright install-deps chromium\`) and retry.\n` +
        sanitizeDiagnosticText(message),
      )
    }
    throw sanitizeDiagnosticError(error)
  }
}

export async function openTrackedPage(
  browser,
  url,
  {
    goto = (page, targetUrl) => page.goto(targetUrl, { waitUntil: 'domcontentloaded' }),
    locale = 'en-US',
    onNavigationFailure,
    viewport = { width: 1680, height: 960 },
  } = {},
) {
  const context = await browser.newContext({
    locale,
    timezoneId: 'Asia/Shanghai',
    viewport,
  })
  const page = await context.newPage()
  const pageErrors = []
  const consoleErrors = []

  page.on('pageerror', (error) => {
    pageErrors.push(sanitizeDiagnosticText(error?.stack || error?.message || String(error), [url]))
  })
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(sanitizeDiagnosticText(msg.text(), [url]))
    }
  })

  await page.addInitScript(([noticeKey, dockingKey]) => {
    try {
      if (localStorage.getItem(noticeKey) === null) localStorage.setItem(noticeKey, 'true')
      if (localStorage.getItem(dockingKey) === null) localStorage.setItem(dockingKey, 'false')
    } catch {
      // Ignore storage access failures before origin document loads.
    }
  }, [composerNoticeDismissedKey, sessionPanelDockingKey])

  const errorSummary = () => ({
    pageErrorCount: pageErrors.length,
    consoleErrorCount: consoleErrors.length,
    lastPageError: pageErrors.at(-1) ?? null,
    lastConsoleError: consoleErrors.at(-1) ?? null,
  })

  try {
    await goto(page, url)
    const pinned = await page.evaluate(key => localStorage.getItem(key), sessionPanelDockingKey)
    assert.equal(pinned, 'false', 'Expected the Session panel to start unpinned')
  } catch (error) {
    const failure = sanitizeDiagnosticError(error, [url])
    try {
      await onNavigationFailure?.(failure, { page, errorSummary })
    } catch {
      // Navigation owns the failure and the context even if diagnostics fail.
    }
    await context.close().catch(() => undefined)
    throw failure
  }

  return {
    context,
    page,
    errorSummary,
    assertClean() {
      assert.deepEqual(pageErrors, [], `Unexpected uncaught pageerror(s): ${pageErrors.join(' | ')}`)
      assert.deepEqual(consoleErrors, [], `Unexpected console.error(s): ${consoleErrors.join(' | ')}`)
    },
  }
}

// Match DSH controls in both English and Simplified Chinese (the escaped alternatives).
export async function dismissWelcomeIfVisible(page, { expectWelcome = false } = {}) {
  await page.locator('[data-slot="root"]').waitFor({ state: 'attached', timeout: 20_000 })
  const continueButton = page.getByRole('button', { name: /^(Continue|\u7ee7\u7eed)$/ })
  const composer = page.locator('[data-composer-input][contenteditable="true"]')
  if (expectWelcome) {
    await continueButton.waitFor({ state: 'visible', timeout: 15_000 })
  } else {
    await Promise.race([
      continueButton.waitFor({ state: 'visible', timeout: 15_000 }),
      composer.waitFor({ state: 'visible', timeout: 15_000 }),
    ])
  }
  if (await continueButton.isVisible().catch(() => false)) {
    await continueButton.click()
    await continueButton.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => undefined)
  }
}

export async function ensureSidebarOpen(page) {
  const openSidebar = page.getByRole('button', { name: /^(Open sidebar|\u6253\u5f00\u4fa7\u8fb9\u680f)$/ })
  if (await openSidebar.isVisible().catch(() => false)) {
    try {
      await openSidebar.click({ timeout: 5_000 })
    } catch (error) {
      if (!(await openSidebar.isVisible().catch(() => false))) return
      throw error
    }
  }
}

export async function ensureWorkspaceConnected(
  page,
  workspaceDir,
  { forceSwitch = false, scenario = 'workspace:connect', server, signal } = {},
) {
  const composer = page.locator('[data-composer-input][contenteditable="true"]')
  if (!forceSwitch && await composer.isVisible().catch(() => false)) return
  await ensureSidebarOpen(page)
  const addWorkspace = page.getByRole('button', { name: /^(Add workspace|\u6dfb\u52a0\u5de5\u4f5c\u533a)$/ })
  await addWorkspace.waitFor({ timeout: 15_000 })
  await addWorkspace.click()
  const dialog = page.getByRole('dialog', { name: /^(Select Workspace Directory|\u9009\u62e9\u5de5\u4f5c\u533a\u76ee\u5f55)$/ })
  await dialog.waitFor({ timeout: 10_000 })
  const openBtn = dialog.getByRole('button', { name: /^(Open|\u6253\u5f00)$/ })
  await waitForCondition(
    async () => (await isDisabledIfPresent(page, openBtn)) === false,
    {
      scenario,
      description: 'Select Workspace Directory initial listing',
      timeoutMs: 10_000,
      server,
      signal,
    },
  )
  const pathInput = dialog.locator('input[aria-label="Edit path"], input[aria-label="\u7f16\u8f91\u8def\u5f84"]')
  const expected = [basename(dirname(workspaceDir)), basename(workspaceDir)]
  const crumbs = dialog.getByRole('navigation').getByRole('button')
  for (let attempt = 0; attempt < 3; attempt++) {
    const editBtn = dialog.getByRole('button', { name: /^(Edit path|\u7f16\u8f91\u8def\u5f84)$/ })
    if (await editBtn.isVisible().catch(() => false)) {
      await editBtn.click()
    }
    try {
      await pathInput.waitFor({ state: 'visible', timeout: 3_000 })
      await pathInput.fill(workspaceDir, { timeout: 5_000 })
      await pathInput.press('Enter', { timeout: 5_000 })
      await pathInput.waitFor({ state: 'detached', timeout: 10_000 })
      // Losing focus also closes the editor. Never open the default home by accident.
      assert.deepEqual((await crumbs.allTextContents()).slice(-2), expected, 'Expected the isolated workspace in the directory picker')
      break
    } catch (error) {
      if (attempt === 2) throw error
    }
  }
  await openBtn.click()
  await dialog.waitFor({ state: 'hidden', timeout: 10_000 })
  await composer.waitFor({ timeout: 15_000 })
}

export async function openPluginSettings(page, packageName) {
  await page.locator('[data-slot="root"]').waitFor({ state: 'attached', timeout: 20_000 })
  const configRoot = page.locator(`[data-plugin-detail="${packageName}"] [data-plugin-config]`)
  if (await configRoot.isVisible().catch(() => false)) return configRoot
  await ensureSidebarOpen(page)
  await page.getByRole('button', { name: /^(Plugins|\u63d2\u4ef6)$/ }).click()
  const cardOpen = page.locator(`[data-plugin-package="${packageName}"] button:not([role="switch"])`)
  await cardOpen.waitFor({ timeout: 15_000 })
  await cardOpen.click()
  await configRoot.waitFor({ timeout: 15_000 })
  return configRoot
}

export async function returnToNewSession(page) {
  await ensureSidebarOpen(page)
  const newSession = page.locator('button[aria-label="New session"]:visible').last()
  await newSession.waitFor({ timeout: 10_000 })
  await newSession.click()
  const composer = page.locator('[data-composer-input][contenteditable="true"]')
  await composer.waitFor({ timeout: 15_000 })
}

export async function openSessionById(page, sessionId) {
  await ensureSidebarOpen(page)
  const row = page.locator(`[data-row-key="session:${sessionId}"]`)
  if (!(await row.isVisible().catch(() => false))) {
    const workspaces = page.locator('[data-row-key^="workspace:"]')
    const count = await workspaces.count()
    for (let i = 0; i < count; i++) {
      const ws = workspaces.nth(i)
      if ((await ws.getAttribute('aria-expanded')) === 'false') {
        await ws.click()
      }
    }
  }
  await row.waitFor({ state: 'visible', timeout: 10_000 })
  await row.click()
  await page.locator(`[data-conversation-session="${sessionId}"] [data-composer-input][contenteditable="true"]`).waitFor({ timeout: 15_000 })
}

function isWaitTimeout(error) {
  return error instanceof Error
    && (error.name === 'TimeoutError' || /Timed out waiting for/.test(error.message))
}

function composerPresetTrigger(page) {
  return page.locator('button[aria-haspopup="menu"][title*="preset" i]:visible').first()
}

// The preset menu closes itself when the settings mirror first lands
// (PresetPicker resets open state when the developer-tools preference changes).
// Retry only the open/click pair while the menu vanished and the trigger is
// still usable; missing options and real actionability failures propagate.
async function withPresetMenu(page, trigger, actionDescription, action, { scenario = 'composer:preset', server, signal } = {}) {
  const menu = page.locator('[role="menu"]')
  let lastError
  for (let attempt = 1; attempt <= 3; attempt++) {
    await waitForCondition(
      async () => {
        if (!(await trigger.isVisible())) return undefined
        return (await trigger.isEnabled()) ? true : undefined
      },
      {
        scenario,
        description: `enabled composer preset trigger before ${actionDescription} (attempt ${attempt})`,
        timeoutMs: 10_000,
        intervalMs: 100,
        server,
        signal,
      },
    )
    await trigger.click({ timeout: 5_000 })
    try {
      await waitForCondition(
        async () => (await menu.isVisible()) ? true : undefined,
        {
          scenario,
          description: `preset menu open for ${actionDescription} (attempt ${attempt})`,
          timeoutMs: 2_000,
          intervalMs: 50,
          server,
          signal,
        },
      )
    } catch (error) {
      if (!isWaitTimeout(error)) throw error
      lastError = error
      continue
    }
    try {
      return await action(menu)
    } catch (error) {
      const menuVisible = await menu.isVisible()
      const triggerUsable = (await trigger.isVisible()) && (await trigger.isEnabled())
      if (attempt < 3 && !menuVisible && triggerUsable) {
        lastError = error
        continue
      }
      throw error
    }
  }
  throw new Error(
    `[${scenario}] Could not open the preset menu to ${actionDescription} after 3 attempts: ${lastError?.message ?? 'menu never became visible'}`,
    lastError === undefined ? undefined : { cause: lastError },
  )
}

export async function selectComposerPreset(page, targetLabel, { scenario = 'composer:preset', server, signal } = {}) {
  const trigger = composerPresetTrigger(page)
  await withPresetMenu(page, trigger, `select ${targetLabel}`, async (menu) => {
    const option = menu.getByText(targetLabel, { exact: true })
    if ((await option.count()) === 0) {
      if (!(await menu.isVisible())) {
        throw new Error(`Preset menu closed before offering ${JSON.stringify(targetLabel)}`)
      }
      const observed = (await menu.innerText()).slice(0, 500)
      throw new Error(`[${scenario}] Preset menu does not offer ${JSON.stringify(targetLabel)} (observed: ${JSON.stringify(observed)})`)
    }
    await option.click({ timeout: 2_000 })
  }, { scenario, server, signal })
  await waitForCondition(
    async () => (await readTextIfPresent(page, trigger))?.includes(targetLabel),
    {
      scenario,
      description: `composer preset ${targetLabel}`,
      timeoutMs: 10_000,
      server,
      signal,
    },
  )
}

export async function verifyComposerPresetOptions(page, labels, { scenario = 'composer:preset', server, signal } = {}) {
  const trigger = composerPresetTrigger(page)
  const menu = page.locator('[role="menu"]')
  await withPresetMenu(page, trigger, 'verify preset options', async () => {
    for (const label of labels) {
      const option = menu.getByText(label, { exact: true })
      try {
        await option.waitFor({ state: 'visible', timeout: 3_000 })
      } catch (error) {
        if (!isWaitTimeout(error) || await menu.isVisible()) throw error
        throw new Error(`Preset menu closed while verifying option ${JSON.stringify(label)}`)
      }
    }
  }, { scenario, server, signal })
  await page.keyboard.press('Escape')
  await waitForCondition(
    async () => !(await menu.isVisible()),
    {
      scenario,
      description: 'preset menu to close after verification',
      timeoutMs: 5_000,
      server,
      signal,
    },
  )
}

/** Bind the next prompt to the session displayed by DSH, not a child or a stale prompt. */
export async function sendTurn({ page, traceReader, session, signal, server }, promptText, {
  scenario = 'web:turn', sessionId: expected, timeoutMs = 25_000, settled, interruptAt,
} = {}) {
  const composer = page.locator('[data-composer-input][contenteditable="true"]')
  const conversation = page.locator('[data-conversation-session]').filter({ has: composer })
  await composer.waitFor({ timeout: 15_000 })
  const turn = await runTracedTurn({
    scenario, description: interruptAt ? 'interruption point' : 'model request and session idle',
    trace: traceReader, timeoutMs, intervalMs: 100, signal, server,
    action: async () => {
      await composer.click()
      await page.keyboard.press('ControlOrMeta+A')
      await page.keyboard.type(promptText)
      await page.keyboard.press('Enter')
    },
    async matches(events) {
      const sessionId = await readAttributeIfPresent(page, conversation, 'data-conversation-session')
      if (!sessionId || (expected && expected !== sessionId)) return false
      const current = events.filter(e => e.sessionId === sessionId)
      const requests = current.filter(e => e.type === 'llm-request' && e.purpose === null)
      if (requests[0]?.userPrompts?.at(-1) !== promptText) return false
      const result = { sessionId, requests, events }
      if (interruptAt) return await interruptAt(result) && result
      const last = current.findLast(e => e.type === 'agent-status' || (e.type === 'llm-request' && e.purpose === null))
      if (last.type !== 'agent-status' || last.status !== 'idle') return false
      return (!settled || await settled(result)) && result
    },
    describeState: () => session && `browser=${JSON.stringify(session.errorSummary())}`,
  })
  await composer.waitFor({ timeout: 15_000 })
  return turn.matched
}

/** One installation, a fresh BrowserContext per view, and one owner for cleanup across restarts. */
export async function withInstalledWeb({
  bin, cwd, env, archive, name, patchFile, chromium, browser, traceFile, afterInstall, checkConfig,
  connect = true, onFailure, signal: externalSignal, timings = {},
}, run) {
  const controller = new AbortController()
  const signal = externalSignal ? AbortSignal.any([externalSignal, controller.signal]) : controller.signal
  const secrets = []
  const traceReader = traceFile && createTraceReader(traceFile)
  let server, session, profile, failed = false, stage = 'install'
  const ownsBrowser = !browser
  const cancel = sig => controller.abort(new Error(`Web test cancelled by ${sig}`))
  const stop = () => {
    void session?.context.close().catch(() => {})
    if (ownsBrowser) void browser?.close().catch(() => {})
    void server?.stop().catch(() => {})
  }
  const failure = async (error, view = session, screenshot = true) => {
    if (failed) return
    failed = true
    try { await onFailure?.({ error, session: view, screenshot, stage, server, traceReader, secrets }) }
    catch { /* Keep the original failure. */ }
  }
  const measure = async (key, action) => {
    signal.throwIfAborted()
    const start = Date.now()
    const value = await action()
    timings[key] = Date.now() - start
    return value
  }
  const config = async (file, variables) => {
    stage = 'configuration-export'
    const dump = await profile.config(file, variables)
    if (checkConfig) return checkConfig(dump, file)
    return assertNativeConfigExport(dump.stdout, { packageName: name, profile: 'web', parseEntries: dump.parseEntries })
  }
  async function closePage() {
    if (!session) return
    session.assertClean()
    await session.context.close()
    session = undefined
  }
  async function open(options = {}, initial = false) {
    await closePage()
    stage = 'navigation'
    session = await openTrackedPage(browser, server.entryUrl, {
      ...options, onNavigationFailure: (error, view) => failure(error, view, false),
    })
    stage = 'connect-workspace'
    await dismissWelcomeIfVisible(session.page, { expectWelcome: initial })
    if (connect) await ensureWorkspaceConnected(session.page, cwd, { forceSwitch: initial, server, signal })
    stage = 'scenario'
  }
  const web = {
    signal, timings, traceReader, secrets, open,
    get profile() { return profile }, get server() { return server },
    get session() { return session }, get page() { return session?.page },
    turn: (text, options) => sendTurn(web, text, options),
    async newSession(preset) {
      await returnToNewSession(session.page)
      if (preset) await selectComposerPreset(session.page, preset, { server, signal })
    },
    async stop() { await closePage(); return server.stop() },
    async restart({ patchFile: file = patchFile, env: next = env, openPage = true } = {}) {
      if (next.DSH_HOME !== env.DSH_HOME || next.DSH_AGENTS_HOME !== env.DSH_AGENTS_HOME) throw new Error('Restart requires the same isolated homes')
      await restartView(web, { patchFile: file, env: next }, {
        config, signal,
        async launch(options) {
          stage = 'restart-web'
          server = await measure('server2ColdRestartMs', () => server.restart(options))
          secrets.push(...server.secrets)
          if (openPage) await open()
        },
      })
    },
  }
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  signal.addEventListener('abort', stop, { once: true })
  try {
    signal.throwIfAborted()
    profile = await installedProfile({ bin, cwd, env })
    await measure('installMs', () => profile.add(archive))
    await afterInstall?.(profile)
    web.configurationExport = await config(patchFile)
    stage = 'launch-chromium'
    browser ??= await measure('browserLaunchMs', () => launchChromium(chromium))
    stage = 'start-web'
    server = await measure('server1StartMs', () => startWebServer(profile.web(patchFile, { signal })))
    secrets.push(...server.secrets)
    await open({}, true)
    const result = await run(web)
    signal.throwIfAborted()
    await closePage()
    return result
  } catch (error) {
    await failure(error)
    throw sanitizeDiagnosticError(error, secrets)
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
    signal.removeEventListener('abort', stop)
    const errors = []
    const collect = e => errors.push(sanitizeDiagnosticError(e, secrets))
    await session?.context.close().catch(collect)
    if (ownsBrowser) await browser?.close().catch(collect)
    await server?.stop().catch(collect)
    if (!failed && errors.length) throw new AggregateError(errors, 'Web cleanup failed')
  }
}
