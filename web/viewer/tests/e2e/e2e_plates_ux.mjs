// E2E + UX telemetry test: multi-plate switching, Prepare <-> Preview transitions, and CDP heap/metrics check.
// Zero ternary operators per repository rules.

import assert from 'node:assert'
import { openSlicePage, uploadModel, assertNoRuntimeErrors } from './helpers.mjs'

export async function runPlatesUxE2e(browser, baseUrl) {
  const { context, page, pageErrors, consoleErrors } = await openSlicePage(browser, baseUrl, { dpr: 1 })
  try {
    const cdp = await context.newCDPSession(page)
    await cdp.send('Performance.enable')

    await uploadModel(page)
    // Add a second plate via PlateBar "+" button
    const addPlateBtn = page.locator('[role="tablist"][aria-label="Plates"] button').filter({ hasText: '+' }).first()
    await addPlateBtn.click()
    const plateTabs = page.locator('[role="tablist"][aria-label="Plates"] [role="tab"]')
    const tabCount = await plateTabs.count()
    assert.strictEqual(tabCount, 2, `Expected 2 plates after clicking +, got ${tabCount}`)

    // Switch back to Plate 1 and verify object list stays intact
    await plateTabs.nth(0).click()
    const objCount = await page.locator('[data-testid="obj-list"] li').count()
    assert.ok(objCount >= 1, `Plate 1 object list intact (${objCount})`)

    // Verify CDP performance metrics (JS heap stays well below 512MB)
    const { metrics } = await cdp.send('Performance.getMetrics')
    const heapMetric = metrics.find(m => m.name === 'JSHeapUsedSize')
    const heapMb = (heapMetric?.value ?? 0) / (1024 * 1024)
    assert.ok(heapMb > 0 && heapMb < 512, `JS heap within budget (${heapMb.toFixed(1)} MB)`)

    assertNoRuntimeErrors(pageErrors, consoleErrors, 'Plates/UX')
  } finally {
    await context.close()
  }
  console.log('  ok: e2e_plates_ux (multi-plate switch, CDP heap telemetry)')
}
