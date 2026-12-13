import assert from 'node:assert'
import {
  DEFAULT_STOCK_MARGIN_MM,
  WCS_XY_KEYS,
  mmToInch,
  inchToMm,
  computeStockBox,
  resolveWcsOrigin,
  setupToWcs,
  wcsToSetup,
  wcsToMcs,
  mcsToWcs,
  checkStockContainment,
  checkMachineEnvelope,
} from '../src/core/cnc_setup.js'

const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps

// 1. Default 2mm margins & independent margins
const meshBox = { min: [10, 20, 0], max: [50, 60, 15] }
const stockDefault = computeStockBox(meshBox)
assert.deepStrictEqual(stockDefault.min, [10 - DEFAULT_STOCK_MARGIN_MM, 20 - DEFAULT_STOCK_MARGIN_MM, -DEFAULT_STOCK_MARGIN_MM])
assert.deepStrictEqual(stockDefault.max, [50 + DEFAULT_STOCK_MARGIN_MM, 60 + DEFAULT_STOCK_MARGIN_MM, 15 + DEFAULT_STOCK_MARGIN_MM])

const stockCustom = computeStockBox(meshBox, { margins: { left: 5, right: 1, front: 3, back: 4, bottom: 0, top: 2 } })
assert.deepStrictEqual(stockCustom.min, [5, 17, 0])
assert.deepStrictEqual(stockCustom.max, [51, 64, 17])

// 2. All 9 XY choices on top and bottom faces
assert.strictEqual(WCS_XY_KEYS.length, 9)
for (const xy of WCS_XY_KEYS) {
  const topOrigin = resolveWcsOrigin(stockDefault, xy, 'top')
  const botOrigin = resolveWcsOrigin(stockDefault, xy, 'bottom')
  assert.ok(near(topOrigin.z, stockDefault.max[2]))
  assert.ok(near(botOrigin.z, stockDefault.min[2]))
  assert.strictEqual(topOrigin.x, botOrigin.x)
  assert.strictEqual(topOrigin.y, botOrigin.y)

  // Round-trip setup <-> WCS
  const pt = [25, 35, 10]
  const wcs = setupToWcs(pt, topOrigin)
  const back = wcsToSetup(wcs, topOrigin)
  assert.ok(near(back[0], pt[0]) && near(back[1], pt[1]) && near(back[2], pt[2]))
}

// 3. Translation invariance: moving model + stock together gives identical WCS coordinates
const shift = [100, -50, 12]
const movedMesh = { min: [meshBox.min[0] + shift[0], meshBox.min[1] + shift[1], meshBox.min[2] + shift[2]], max: [meshBox.max[0] + shift[0], meshBox.max[1] + shift[1], meshBox.max[2] + shift[2]] }
const movedStock = computeStockBox(movedMesh)
const origA = resolveWcsOrigin(stockDefault, 'center', 'top')
const origB = resolveWcsOrigin(movedStock, 'center', 'top')
const pA = setupToWcs([30, 40, 15], origA)
const pB = setupToWcs([30 + shift[0], 40 + shift[1], 15 + shift[2]], origB)
assert.ok(near(pA[0], pB[0]) && near(pA[1], pB[1]) && near(pA[2], pB[2]))

// 4. Inch display conversion
assert.ok(near(mmToInch(25.4), 1))
assert.ok(near(inchToMm(1), 25.4))

// 5. Stock containment
assert.strictEqual(checkStockContainment(meshBox, stockDefault).ok, true)
assert.strictEqual(checkStockContainment({ min: [0, 20, 0], max: [50, 60, 15] }, stockDefault).ok, false)

// 6. Known vs unknown WCS-to-MCS & out-of-travel swept paths
const travelMcs = { min: [0, 0, -100], max: [300, 300, 0] }
const sweptFit = { min: [-20, -20, -15], max: [20, 20, 5] }
const incomplete = checkMachineEnvelope(sweptFit, travelMcs, null)
assert.strictEqual(incomplete.status, 'incomplete')

const passed = checkMachineEnvelope(sweptFit, travelMcs, [100, 100, -20])
assert.strictEqual(passed.status, 'passed')
assert.deepStrictEqual(wcsToMcs([0, 0, 0], [100, 100, -20]), [100, 100, -20])
assert.deepStrictEqual(mcsToWcs([100, 100, -20], [100, 100, -20]), [0, 0, 0])

// Model fits inside travel, but swept clearance Z (+25 in WCS -> +5 in MCS > 0) exceeds Z travel
const sweptOut = { min: [-20, -20, -15], max: [20, 20, 25] }
const failed = checkMachineEnvelope(sweptOut, travelMcs, [100, 100, -20])
assert.strictEqual(failed.status, 'failed')
assert.deepStrictEqual(failed.outOfTravelAxes, ['Z'])

console.log('cnc_setup: ALL OK')
