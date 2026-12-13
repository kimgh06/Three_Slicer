// CNC setup, rectangular stock, WCS/MCS coordinate transforms, and machine-envelope validation.
// Pure core module: runs in Node and browser without DOM or React dependencies.

export const DEFAULT_STOCK_MARGIN_MM = 2
export const MM_PER_INCH = 25.4

export const WCS_XY_KEYS = Object.freeze([
  'front-left', 'front-center', 'front-right',
  'center-left', 'center', 'center-right',
  'back-left', 'back-center', 'back-right',
])

export const WCS_Z_FACES = Object.freeze(['top', 'bottom'])

const XY_FRACTIONS = {
  'front-left':   [0, 0],
  'front-center': [0.5, 0],
  'front-right':  [1, 0],
  'center-left':  [0, 0.5],
  'center':       [0.5, 0.5],
  'center-right': [1, 0.5],
  'back-left':    [0, 1],
  'back-center':  [0.5, 1],
  'back-right':   [1, 1],
}

export function mmToInch(mm) {
  return Number(mm) / MM_PER_INCH
}

export function inchToMm(inch) {
  return Number(inch) * MM_PER_INCH
}

/**
 * Compute rectangular stock bounds in setup coordinates from either an explicit box
 * or a transformed mesh bounding box + independent margins (default 2 mm per side).
 */
export function computeStockBox(meshBbox, stockSpec = {}) {
  if (stockSpec.mode === 'explicit' && stockSpec.box) {
    const b = stockSpec.box
    return {
      min: [Number(b.min[0]), Number(b.min[1]), Number(b.min[2])],
      max: [Number(b.max[0]), Number(b.max[1]), Number(b.max[2])],
    }
  }
  const m = stockSpec.margins ?? {}
  const def = Number.isFinite(Number(stockSpec.margin)) ? Number(stockSpec.margin) : DEFAULT_STOCK_MARGIN_MM
  const left = Number.isFinite(Number(m.left)) ? Number(m.left) : def
  const right = Number.isFinite(Number(m.right)) ? Number(m.right) : def
  const front = Number.isFinite(Number(m.front)) ? Number(m.front) : def
  const back = Number.isFinite(Number(m.back)) ? Number(m.back) : def
  const bottom = Number.isFinite(Number(m.bottom)) ? Number(m.bottom) : def
  const top = Number.isFinite(Number(m.top)) ? Number(m.top) : def

  if (!meshBbox || !meshBbox.min || !meshBbox.max) {
    return {
      min: [-left, -front, 0],
      max: [right, back, top + bottom],
    }
  }
  return {
    min: [meshBbox.min[0] - left, meshBbox.min[1] - front, meshBbox.min[2] - bottom],
    max: [meshBbox.max[0] + right, meshBbox.max[1] + back, meshBbox.max[2] + top],
  }
}

/**
 * Resolve the WCS origin in setup coordinates from a stock box and one of 9 XY positions
 * on either the 'top' or 'bottom' face.
 */
export function resolveWcsOrigin(stockBox, xyKey = 'front-left', zFace = 'top') {
  const frac = XY_FRACTIONS[xyKey] ?? XY_FRACTIONS['front-left']
  const x = stockBox.min[0] + (stockBox.max[0] - stockBox.min[0]) * frac[0]
  const y = stockBox.min[1] + (stockBox.max[1] - stockBox.min[1]) * frac[1]
  let z = stockBox.max[2]
  if (zFace === 'bottom') z = stockBox.min[2]
  return { x, y, z }
}

/** Convert a point [x, y, z] from setup coordinates to Work Coordinates (WCS). */
export function setupToWcs(pt, wcsOrigin) {
  return [pt[0] - wcsOrigin.x, pt[1] - wcsOrigin.y, pt[2] - wcsOrigin.z]
}

/** Convert a point [x, y, z] from Work Coordinates (WCS) to setup coordinates. */
export function wcsToSetup(pt, wcsOrigin) {
  return [pt[0] + wcsOrigin.x, pt[1] + wcsOrigin.y, pt[2] + wcsOrigin.z]
}

/** Convert a bounding box from setup coordinates to Work Coordinates (WCS). */
export function boxSetupToWcs(box, wcsOrigin) {
  return {
    min: setupToWcs(box.min, wcsOrigin),
    max: setupToWcs(box.max, wcsOrigin),
  }
}

/** Convert a point [x, y, z] from WCS to Machine Coordinates (MCS) given wcsMcsOffset. */
export function wcsToMcs(pt, wcsMcsOffset) {
  if (!wcsMcsOffset) return null
  return [pt[0] + wcsMcsOffset[0], pt[1] + wcsMcsOffset[1], pt[2] + wcsMcsOffset[2]]
}

/** Convert a point [x, y, z] from MCS to WCS given wcsMcsOffset. */
export function mcsToWcs(pt, wcsMcsOffset) {
  if (!wcsMcsOffset) return null
  return [pt[0] - wcsMcsOffset[0], pt[1] - wcsMcsOffset[1], pt[2] - wcsMcsOffset[2]]
}

/**
 * Verify that the stock box completely contains the transformed mesh bounding box.
 */
export function checkStockContainment(meshBbox, stockBox, eps = 1e-6) {
  if (!meshBbox || !stockBox) return { ok: false, reason: 'Missing mesh or stock bounds' }
  const axes = ['X', 'Y', 'Z']
  const violations = []
  for (let i = 0; i < 3; i++) {
    if (meshBbox.min[i] < stockBox.min[i] - eps) {
      violations.push(`${axes[i]} min (${meshBbox.min[i].toFixed(3)} < ${stockBox.min[i].toFixed(3)})`)
    }
    if (meshBbox.max[i] > stockBox.max[i] + eps) {
      violations.push(`${axes[i]} max (${meshBbox.max[i].toFixed(3)} > ${stockBox.max[i].toFixed(3)})`)
    }
  }
  return { ok: violations.length === 0, violations }
}

/**
 * Validate complete swept motion bounds (in WCS) against machine-coordinate travel limits.
 * When `wcsMcsOffset` is unknown, reports `status: 'incomplete'` rather than passing.
 */
export function checkMachineEnvelope(sweptBoundsWcs, travelMcs, wcsMcsOffset) {
  if (!sweptBoundsWcs || !travelMcs) {
    return { status: 'incomplete', outOfTravelAxes: [], mcsBounds: null, reason: 'Missing swept motion or machine travel limits' }
  }
  if (!Array.isArray(wcsMcsOffset) || wcsMcsOffset.length < 3 || !wcsMcsOffset.every(Number.isFinite)) {
    return {
      status: 'incomplete',
      outOfTravelAxes: [],
      mcsBounds: null,
      reason: 'WCS-to-MCS physical offset is not configured; operator must confirm setup before export.',
    }
  }
  const mcsMin = wcsToMcs(sweptBoundsWcs.min, wcsMcsOffset)
  const mcsMax = wcsToMcs(sweptBoundsWcs.max, wcsMcsOffset)
  const mcsBounds = { min: mcsMin, max: mcsMax }
  const axes = ['X', 'Y', 'Z']
  const outOfTravelAxes = []
  for (let i = 0; i < 3; i++) {
    if (mcsMin[i] < travelMcs.min[i] - 1e-6 || mcsMax[i] > travelMcs.max[i] + 1e-6) {
      outOfTravelAxes.push(axes[i])
    }
  }
  let status = 'passed'
  if (outOfTravelAxes.length > 0) status = 'failed'
  return { status, outOfTravelAxes, mcsBounds }
}
