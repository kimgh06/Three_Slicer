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

    // 4. Vc / fz Calculator expands in ToolCard & set Bottom Z to -5 so 20mm flute is valid and G-code emits
    await page.locator('[data-testid="cnc-calc-toggle"]').click()
    await page.locator('[data-testid="cnc-calc-body"]').waitFor({ state: 'visible', timeout: 5000 })
    const calcResultText = await page.locator('[data-testid="cnc-calc-result"]').textContent()
    assert.ok(calcResultText && calcResultText.includes('RPM'), `Calculator result shown ("${calcResultText}")`)
    await page.locator('[data-testid="operations-card"] button[title*="Auto full depth"]').click()

    // 5. Generate toolpaths -> Preview renders model + blue Cut + yellow G0 rapid pixels + diagnostic hint
    await page.locator('[data-testid="slice-btn"]').click()
    await page.locator('[data-testid="cnc-cut-length"]').waitFor({ state: 'visible', timeout: 45000 })
    await page.locator('[data-testid="cnc-validation-status"]').waitFor({ state: 'visible', timeout: 10000 })

    const diagText = await page.locator('[data-testid="cnc-diag-0"]').textContent()
    assert.ok(diagText && diagText.includes('CNC_'), `CNC diagnostic detail shown ("${diagText}")`)

    const png = await screenshotCanvas(page)
    const metrics = analyzeCanvasPng(png)
    assert.ok(metrics.fgRatio > 0.005, `CNC Preview rendered foreground pixels (${(metrics.fgRatio * 100).toFixed(2)}%)`)
    assert.ok(metrics.bluePixels > 20, `CNC Preview shows blue Cut toolpath pixels (${metrics.bluePixels})`)

    // 6. G-code preview modal opens with G-code lines and closes cleanly
    await page.locator('[data-testid="cnc-preview-gcode"]').click()
    const gcodeModal = page.locator('[data-testid="cnc-gcode-modal"]')
    await gcodeModal.waitFor({ state: 'visible', timeout: 5000 })
    const gcodePreText = await gcodeModal.locator('pre.cnc-gcode-preview').textContent()
    assert.ok(gcodePreText && gcodePreText.includes('G'), 'G-code preview modal displays G-code lines')
    await gcodeModal.getByRole('button', { name: 'Close' }).click()
    await gcodeModal.waitFor({ state: 'hidden', timeout: 5000 })

    // 7. Simulate tab: carved heightfield canvas + seek to 50%
    await page.locator('[data-testid="mode-simulate"]').click()
    await page.locator('[data-testid="cnc-sim-bar"]').waitFor({ state: 'visible', timeout: 10000 })
    await page.locator('[data-testid="cnc-sim-panel"]').waitFor({ state: 'visible', timeout: 10000 })

    const simPng = await screenshotCanvas(page)
    const simMetrics = analyzeCanvasPng(simPng)
    assert.ok(simMetrics.fgRatio > 0.005, `CNC Simulate rendered carved heightfield pixels (${(simMetrics.fgRatio * 100).toFixed(2)}%)`)

    const progressInput = page.locator('[data-testid="cnc-sim-progress"]')
    await progressInput.fill('0.5')
    const progressVal = await progressInput.inputValue()
    assert.strictEqual(progressVal, '0.5', `Simulation seek committed 0.5 ("${progressVal}")`)

    assertNoRuntimeErrors(pageErrors, consoleErrors, 'CNC')
  } finally {
    await context.close()
  }
  console.log('  ok: e2e_cnc (mode consistency, NumberField commit, preset, Vc/fz calc, preview pixels, G-code modal, simulate)')
}
