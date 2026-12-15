// E2E + WebGL structural test for SLA resin slicing mode.
// Zero ternary operators per repository rules.

import assert from 'node:assert'
import { openSlicePage, uploadModel, screenshotCanvas, assertNoRuntimeErrors } from './helpers.mjs'
import { analyzeCanvasPng } from './webgl_metrics.mjs'

export async function runSlaE2e(browser, baseUrl) {
  const { context, page, pageErrors, consoleErrors } = await openSlicePage(browser, baseUrl, { dpr: 1 })
  try {
    await uploadModel(page)
    await page.locator('[data-testid="printer-tech"]').selectOption('SLA')
    await page.locator('[data-testid="slice-btn"]').click()
    await page.locator('[data-testid="resin-total"]').waitFor({ state: 'visible', timeout: 45000 })

    const png = await screenshotCanvas(page)
    const metrics = analyzeCanvasPng(png)
    assert.ok(metrics.fgRatio > 0.005, `SLA Preview rendered foreground pixels (${(metrics.fgRatio * 100).toFixed(2)}%)`)
    assertNoRuntimeErrors(pageErrors, consoleErrors, 'SLA')
  } finally {
    await context.close()
  }
  console.log('  ok: e2e_sla (SLA switch, resin slice, preview pixels)')
}
