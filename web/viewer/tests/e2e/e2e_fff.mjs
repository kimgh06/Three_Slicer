// E2E + WebGL structural + DPR parity + UX orbit smoothness test for FFF mode.
// Zero ternary operators per repository rules.

import assert from 'node:assert'
import { openSlicePage, uploadModel, screenshotCanvas, measureOrbitFps, assertNoRuntimeErrors } from './helpers.mjs'
import { analyzeCanvasPng } from './webgl_metrics.mjs'

export async function runFffE2e(browser, baseUrl) {
  // 1. DPR = 1 full FFF workflow
  const s1 = await openSlicePage(browser, baseUrl, { dpr: 1 })
  let m1 = null
  try {
    await uploadModel(s1.page)
    await s1.page.locator('[data-testid="slice-btn"]').click()
    await s1.page.locator('[data-testid="print-time"]').waitFor({ state: 'visible', timeout: 45000 })

    const png1 = await screenshotCanvas(s1.page)
    m1 = analyzeCanvasPng(png1)
    assert.ok(m1.fgRatio > 0.005, `FFF Preview rendered foreground pixels (${(m1.fgRatio * 100).toFixed(2)}%)`)
    assert.ok(m1.orangePixels > 20, `FFF Preview shows outer wall pixels (${m1.orangePixels})`)

    const perf = await measureOrbitFps(s1.page)
    assert.ok(perf.frames >= 4, `Orbit drag produced animation frames (${perf.frames}, avg ${perf.avgFps.toFixed(1)} fps)`)
    assertNoRuntimeErrors(s1.pageErrors, s1.consoleErrors, 'FFF DPR=1')
  } finally {
    await s1.context.close()
  }

  // 2. DPR = 2 (Retina) parity check — catches Retina impostor / viewport offset regressions
  const s2 = await openSlicePage(browser, baseUrl, { dpr: 2 })
  try {
    await uploadModel(s2.page)
    await s2.page.locator('[data-testid="slice-btn"]').click()
    await s2.page.locator('[data-testid="print-time"]').waitFor({ state: 'visible', timeout: 45000 })

    const png2 = await screenshotCanvas(s2.page)
    const m2 = analyzeCanvasPng(png2)
    assert.ok(m2.fgRatio > 0.005, `FFF DPR=2 Preview rendered foreground pixels (${(m2.fgRatio * 100).toFixed(2)}%)`)
    const dx = Math.abs(m1.centroidX - m2.centroidX)
    const dy = Math.abs(m1.centroidY - m2.centroidY)
    assert.ok(dx < 0.04 && dy < 0.04, `DPR=1 vs DPR=2 centroid parity (dx=${dx.toFixed(4)}, dy=${dy.toFixed(4)})`)
    assertNoRuntimeErrors(s2.pageErrors, s2.consoleErrors, 'FFF DPR=2')
  } finally {
    await s2.context.close()
  }

  console.log('  ok: e2e_fff (slice, preview pixels, orbit FPS, DPR=1 vs DPR=2 parity)')
}
