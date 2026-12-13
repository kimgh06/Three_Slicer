// Shared Playwright helpers for Three Slicer UI, WebGL, and UX feel tests.
// Zero ternary operators per repository rules.

import assert from 'node:assert'
import path from 'node:path'

export const BENCHY_PATH = path.resolve('web/viewer/public/benchy.stl')

export async function openSlicePage(browser, baseUrl, { dpr = 1, width = 1280, height = 800 } = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: dpr,
  })
  const page = await context.newPage()
  const pageErrors = []
  const consoleErrors = []
  page.on('pageerror', err => pageErrors.push(String(err?.message ?? err)))
  page.on('console', msg => {
    if (msg.type() === 'error') {
      const text = msg.text()
      if (!text.includes('favicon')) consoleErrors.push(text)
    }
  })
  await page.goto(`${baseUrl}/slice`, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-testid="printer-tech"]').waitFor({ state: 'visible', timeout: 30000 })
  return { context, page, pageErrors, consoleErrors }
}

export async function uploadModel(page, modelPath = BENCHY_PATH) {
  await page.locator('[data-testid="stl-input"]').setInputFiles(modelPath)
  await page.locator('[data-testid="obj-list"] li').first().waitFor({ state: 'visible', timeout: 20000 })
  // Allow one animation frame for Three.js scene upload
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
}

export async function screenshotCanvas(page) {
  const canvas = page.locator('canvas').first()
  await canvas.waitFor({ state: 'visible', timeout: 10000 })
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
  return await canvas.screenshot({ type: 'png' })
}

export async function measureOrbitFps(page) {
  const canvas = page.locator('canvas').first()
  const box = await canvas.boundingBox()
  assert.ok(box && box.width > 100 && box.height > 100, 'canvas has non-zero layout bounds')

  const cx = box.x + box.width * 0.5
  const cy = box.y + box.height * 0.5

  const rafPromise = page.evaluate(() => new Promise(resolve => {
    const stamps = []
    let start = null
    function tick(now) {
      if (start === null) start = now
      stamps.push(now)
      if ((now - start < 550 || stamps.length < 5) && now - start < 3000) {
        requestAnimationFrame(tick)
      } else {
        resolve(stamps)
      }
    }
    requestAnimationFrame(tick)
  }))

  await page.mouse.move(cx - 80, cy)
  await page.mouse.down()
  await page.mouse.move(cx + 80, cy - 30, { steps: 10 })
  await page.mouse.up()

  const stamps = await rafPromise
  const deltas = []
  for (let i = 1; i < stamps.length; i++) {
    deltas.push(stamps[i] - stamps[i - 1])
  }
  deltas.sort((a, b) => a - b)
  let p95Ms = 0
  if (deltas.length > 0) {
    p95Ms = deltas[Math.min(deltas.length - 1, Math.floor(deltas.length * 0.95))]
  }
  let avgFps = 0
  if (stamps.length >= 2) {
    avgFps = ((stamps.length - 1) * 1000) / Math.max(1, stamps[stamps.length - 1] - stamps[0])
  }
  return { frames: stamps.length, avgFps, p95Ms }
}

export function assertNoRuntimeErrors(pageErrors, consoleErrors, label) {
  assert.deepStrictEqual(pageErrors, [], `${label}: unexpected pageerror(s): ${pageErrors.join(' | ')}`)
  assert.deepStrictEqual(consoleErrors, [], `${label}: unexpected console.error(s): ${consoleErrors.join(' | ')}`)
}
