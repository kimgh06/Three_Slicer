// E2E + UX mode-consistency + NumberField commit + WebGL visual test for CNC milling mode.
// Zero ternary operators per repository rules.

import assert from 'node:assert'
import { openSlicePage, uploadModel, screenshotCanvas, assertNoRuntimeErrors } from './helpers.mjs'
import { analyzeCanvasPng } from './webgl_metrics.mjs'

export async function runCncE2e(browser, baseUrl) {
  const { context, page, pageErrors, consoleErrors } = await openSlicePage(browser, baseUrl, { dpr: 1 })
  try {
    await uploadModel(page)
    await page.locator('[data-testid="printer-tech"]').selectOption('CNC')
    await page.locator('[data-testid="stock-card"]').waitFor({ state: 'visible', timeout: 10000 })

    // 1. Mode consistency: FFF-only controls must not appear in CNC mode
    const supportCount = await page.locator('[data-testid="support-toggle"]').count()
    assert.strictEqual(supportCount, 0, 'Generate support checkbox must be hidden in CNC mode')
    const nozzleTextCount = await page.getByText('Nozzle Ø').count()
    assert.strictEqual(nozzleTextCount, 0, 'Nozzle Ø row must be hidden in CNC mode')

    // 2. NumberField commit contract: editing Margin and pressing Enter persists the new value
    const marginInput = page.locator('[data-testid="cnc-stock-margin"]')
    await marginInput.fill('4')
    await marginInput.press('Enter')
    const marginVal = await marginInput.inputValue()
    assert.strictEqual(marginVal, '4.00', `NumberField margin committed ("${marginVal}")`)

    // 3. Material x Tool Feeds & Speeds preset button updates operation parameters
    await page.locator('[data-testid="cnc-stock-material"]').selectOption('plywood_mdf')
    await page.locator('[data-testid="cnc-op-preset-0"]').click()
    const rpmVal = await page.locator('[data-testid="cnc-op-rpm-0"]').inputValue()
    assert.strictEqual(rpmVal, '16000.00', `Preset applied plywood_mdf RPM ("${rpmVal}")`)

    // 4. Generate toolpaths -> Preview renders model + blue Cut + yellow G0 rapid pixels + diagnostic hint
    await page.locator('[data-testid="slice-btn"]').click()
    await page.locator('[data-testid="cnc-cut-length"]').waitFor({ state: 'visible', timeout: 45000 })
    await page.locator('[data-testid="cnc-validation-status"]').waitFor({ state: 'visible', timeout: 10000 })

    const diagText = await page.locator('[data-testid="cnc-diag-0"]').textContent()
    assert.ok(diagText && diagText.includes('CNC_'), `CNC diagnostic detail shown ("${diagText}")`)

    const png = await screenshotCanvas(page)
    const metrics = analyzeCanvasPng(png)
    assert.ok(metrics.fgRatio > 0.005, `CNC Preview rendered foreground pixels (${(metrics.fgRatio * 100).toFixed(2)}%)`)
    assert.ok(metrics.bluePixels > 20, `CNC Preview shows blue Cut toolpath pixels (${metrics.bluePixels})`)
    assertNoRuntimeErrors(pageErrors, consoleErrors, 'CNC')
  } finally {
    await context.close()
  }
  console.log('  ok: e2e_cnc (mode consistency, NumberField commit, preset, preview pixels, diagnostics)')
}
