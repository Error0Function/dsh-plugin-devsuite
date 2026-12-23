import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

// Only pass a page from an isolated test with synthetic data. The mask cannot redact arbitrary pixels.
export async function saveWebFailure({ directory, page, screenshot = true, error, details = {}, sanitize } = {}) {
  if (process.env.CI || process.env.GITHUB_ACTIONS || !directory?.trim()) return
  try {
    const capturedAt = new Date().toISOString()
    const failure = {
      schemaVersion: 1,
      capturedAt,
      error: {
        name: error?.name ?? 'Error',
        message: error?.message ?? String(error),
        stack: error?.stack ?? '',
      },
      viewport: page?.viewportSize() ?? null,
      details,
    }
    // Sanitize each value before JSON escaping, including nested diagnostics.
    const json = JSON.stringify(failure, (_key, value) => {
      if (typeof value !== 'string') return value
      const clean = sanitize(value)
      if (typeof clean !== 'string') throw new TypeError('Expected sanitized text')
      return clean
    }, 2)
    const parent = resolve(directory)
    await mkdir(parent, { recursive: true, mode: 0o700 })
    const dir = await mkdtemp(join(parent, `web-failure-${capturedAt.replace(/[:.]/g, '-')}-`))
    await writeFile(join(dir, 'failure.json'), json + '\n', { mode: 0o600 })
    if (page && screenshot) await saveViewport(page, dir)
    return dir
  } catch {
    // Diagnostics must not replace the test failure, even if the redactor or disk fails.
    return undefined
  }
}

async function saveViewport(page, dir) {
  try {
    if (page.isClosed()) return
    const image = await page.screenshot({
      type: 'png', fullPage: false, timeout: 5_000,
      mask: [page.locator('input, textarea, [contenteditable]:not([contenteditable="false"])')],
    })
    await writeFile(join(dir, 'screenshot.png'), image, { mode: 0o600 })
  } catch {
    // Keep the JSON if the browser closed or masking/capture failed.
  }
}
