// GPU-accelerated CNC 3D Drop-Cutter (finishRaster / rough3d heightfield).
//
// Inspired by GridSpace Raster Path (MIT WebGPU Compute).
// Computes the maximum safe cutter tip Z across a 2D toolpath grid for flat, ball, and bull-nose
// endmills using a host-built 8x8 spatial tile index and exact triangle-cutter drop math.
// Falls back cleanly to the deterministic CPU reference when `device` is null or raises an error.
import {
  CNC_DROP_CUTTER_SHADER,
  CNC_DROP_TILE_SIZE,
  CNC_DROP_WORKGROUP_X,
  CNC_DROP_WORKGROUP_Y,
  TOOL_TYPE_BALL,
  TOOL_TYPE_BULL,
  TOOL_TYPE_FLAT,
} from './cnc_dropcutter_gpu_shaders.js'

// Numeric WebGPU constants (named globals exist in browsers/workers, not on bare Node globalThis).
const BUFFER = { MAP_READ: 0x1, COPY_SRC: 0x4, COPY_DST: 0x8, UNIFORM: 0x40, STORAGE: 0x80 }
const SHADER_STAGE_COMPUTE = 0x4
const MAP_MODE_READ = 0x1

const PARAMS_BYTES = 48
const TRIANGLE_STRIDE_FLOATS = 16
const TRIANGLE_BYTES = 64

const EPS_DET = 1e-12
const EPS_NZ = 1e-7
const EPS_BARY = 1e-6
const INV_PHI = 0.61803398875

const DEFAULT_TOOL_TYPE = 'ball'
const DEFAULT_TOOL_RADIUS = 3.0
const DEFAULT_CORNER_RADIUS = 0.0
const DEFAULT_STEP = 0.5

const TOOL_TYPE_MAP = Object.freeze({
  flat: TOOL_TYPE_FLAT,
  ball: TOOL_TYPE_BALL,
  bull: TOOL_TYPE_BULL,
  0: TOOL_TYPE_FLAT,
  1: TOOL_TYPE_BALL,
  2: TOOL_TYPE_BULL,
})

function computeMeshBounds(positions, triCount) {
  if (triCount === 0) {
    return { minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0 }
  }
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  const totalVerts = triCount * 3
  for (let i = 0; i < totalVerts; i++) {
    const k = i * 3
    const x = positions[k]
    const y = positions[k + 1]
    const z = positions[k + 2]
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  return { minX, maxX, minY, maxY, minZ, maxZ }
}

function normalizeOptions(positions, options = {}) {
  const triCount = Math.floor((positions?.length ?? 0) / 9)
  const rawType = options.toolType ?? DEFAULT_TOOL_TYPE
  const toolTypeCode = TOOL_TYPE_MAP[rawType]
  if (toolTypeCode === undefined) {
    throw new Error(`unknown CNC toolType: ${rawType}`)
  }

  const toolRadius = Number(options.toolRadius ?? options.radius ?? DEFAULT_TOOL_RADIUS)
  if (!Number.isFinite(toolRadius) || toolRadius <= 0) {
    throw new Error(`invalid toolRadius: ${toolRadius}`)
  }

  let cornerRadius = Number(options.cornerRadius ?? DEFAULT_CORNER_RADIUS)
  if (!Number.isFinite(cornerRadius) || cornerRadius < 0) {
    throw new Error(`invalid cornerRadius: ${cornerRadius}`)
  }
  if (toolTypeCode === TOOL_TYPE_BULL && cornerRadius > toolRadius) {
    cornerRadius = toolRadius
  }

  const stepBase = Number(options.step ?? DEFAULT_STEP)
  const stepX = Number(options.stepX ?? stepBase)
  const stepY = Number(options.stepY ?? stepBase)
  if (!Number.isFinite(stepX) || stepX <= 0 || !Number.isFinite(stepY) || stepY <= 0) {
    throw new Error(`invalid grid step: (${stepX}, ${stepY})`)
  }

  const meshBounds = computeMeshBounds(positions, triCount)
  const margin = Number(options.margin ?? 0)

  let originX = options.originX
  let originY = options.originY
  let gridW = options.gridW
  let gridH = options.gridH

  if (originX === undefined || originX === null) {
    originX = meshBounds.minX - margin
  }
  if (originY === undefined || originY === null) {
    originY = meshBounds.minY - margin
  }
  if (gridW === undefined || gridW === null) {
    const spanX = Math.max(0, (meshBounds.maxX + margin) - originX)
    gridW = Math.max(1, Math.floor(spanX / stepX) + 1)
  }
  if (gridH === undefined || gridH === null) {
    const spanY = Math.max(0, (meshBounds.maxY + margin) - originY)
    gridH = Math.max(1, Math.floor(spanY / stepY) + 1)
  }

  gridW = Math.max(1, Math.floor(Number(gridW)))
  gridH = Math.max(1, Math.floor(Number(gridH)))

  let zFloor = options.zFloor ?? options.floorZ
  if (zFloor === undefined || zFloor === null) {
    zFloor = meshBounds.minZ
  }
  zFloor = Number(zFloor)

  return {
    triCount,
    toolTypeCode,
    toolRadius,
    cornerRadius,
    stepX,
    stepY,
    originX: Number(originX),
    originY: Number(originY),
    gridW,
    gridH,
    zFloor,
  }
}

/**
 * Pack triangle vertex positions and precomputed 2D AABB + maxZ into a 64-byte-per-triangle Float32Array,
 * and build a 2D CSR spatial tile index matching the 8x8 workgroup tile size.
 */
function buildPackedTrianglesAndTiles(positions, cfg) {
  const { triCount, toolRadius, originX, originY, stepX, stepY, gridW, gridH } = cfg
  const tilesX = Math.ceil(gridW / CNC_DROP_TILE_SIZE)
  const tilesY = Math.ceil(gridH / CNC_DROP_TILE_SIZE)
  const tileCount = tilesX * tilesY

  const packed = new Float32Array(Math.max(1, triCount) * TRIANGLE_STRIDE_FLOATS)
  const tileCounts = new Uint32Array(tileCount)
  const triTileBounds = new Int32Array(triCount * 4)

  const invStepX = 1 / stepX
  const invStepY = 1 / stepY

  for (let t = 0; t < triCount; t++) {
    const p = t * 9
    const x0 = positions[p]
    const y0 = positions[p + 1]
    const z0 = positions[p + 2]
    const x1 = positions[p + 3]
    const y1 = positions[p + 4]
    const z1 = positions[p + 5]
    const x2 = positions[p + 6]
    const y2 = positions[p + 7]
    const z2 = positions[p + 8]

    let minX = x0
    if (x1 < minX) minX = x1
    if (x2 < minX) minX = x2
    let maxX = x0
    if (x1 > maxX) maxX = x1
    if (x2 > maxX) maxX = x2

    let minY = y0
    if (y1 < minY) minY = y1
    if (y2 < minY) minY = y2
    let maxY = y0
    if (y1 > maxY) maxY = y1
    if (y2 > maxY) maxY = y2

    let maxZ = z0
    if (z1 > maxZ) maxZ = z1
    if (z2 > maxZ) maxZ = z2

    const dst = t * TRIANGLE_STRIDE_FLOATS
    packed[dst] = x0
    packed[dst + 1] = y0
    packed[dst + 2] = z0
    packed[dst + 3] = minX
    packed[dst + 4] = x1
    packed[dst + 5] = y1
    packed[dst + 6] = z1
    packed[dst + 7] = maxX
    packed[dst + 8] = x2
    packed[dst + 9] = y2
    packed[dst + 10] = z2
    packed[dst + 11] = minY
    packed[dst + 12] = maxY
    packed[dst + 13] = maxZ
    packed[dst + 14] = 0
    packed[dst + 15] = 0

    const gx0 = Math.max(0, Math.floor((minX - toolRadius - originX) * invStepX))
    const gx1 = Math.min(gridW - 1, Math.ceil((maxX + toolRadius - originX) * invStepX))
    const gy0 = Math.max(0, Math.floor((minY - toolRadius - originY) * invStepY))
    const gy1 = Math.min(gridH - 1, Math.ceil((maxY + toolRadius - originY) * invStepY))

    const tb = t * 4
    if (gx0 > gx1 || gy0 > gy1) {
      triTileBounds[tb] = -1
      triTileBounds[tb + 1] = -2
      triTileBounds[tb + 2] = -1
      triTileBounds[tb + 3] = -2
      continue
    }

    const tx0 = Math.floor(gx0 / CNC_DROP_TILE_SIZE)
    const tx1 = Math.floor(gx1 / CNC_DROP_TILE_SIZE)
    const ty0 = Math.floor(gy0 / CNC_DROP_TILE_SIZE)
    const ty1 = Math.floor(gy1 / CNC_DROP_TILE_SIZE)

    triTileBounds[tb] = tx0
    triTileBounds[tb + 1] = tx1
    triTileBounds[tb + 2] = ty0
    triTileBounds[tb + 3] = ty1

    for (let ty = ty0; ty <= ty1; ty++) {
      const row = ty * tilesX
      for (let tx = tx0; tx <= tx1; tx++) {
        tileCounts[row + tx]++
      }
    }
  }

  const tileOffsets = new Uint32Array(tileCount + 1)
  let totalRefs = 0
  for (let i = 0; i < tileCount; i++) {
    tileOffsets[i] = totalRefs
    totalRefs += tileCounts[i]
  }
  tileOffsets[tileCount] = totalRefs

  const tileTriIndices = new Uint32Array(Math.max(1, totalRefs))
  const cursors = new Uint32Array(tileOffsets.subarray(0, tileCount))

  for (let t = 0; t < triCount; t++) {
    const tb = t * 4
    const tx0 = triTileBounds[tb]
    const tx1 = triTileBounds[tb + 1]
    if (tx0 > tx1) continue
    const ty0 = triTileBounds[tb + 2]
    const ty1 = triTileBounds[tb + 3]
    for (let ty = ty0; ty <= ty1; ty++) {
      const row = ty * tilesX
      for (let tx = tx0; tx <= tx1; tx++) {
        const idx = row + tx
        tileTriIndices[cursors[idx]] = t
        cursors[idx]++
      }
    }
  }

  return { packed, tileOffsets, tileTriIndices, tilesX, tilesY, totalRefs }
}

// ── Exact CPU Drop-Cutter Primitives (matching WGSL shader) ──────────────────────────────────────

function evalPlaneIfInsideCpu(qx, qy, x0, y0, z0, x1, y1, z1, x2, y2, z2, det, bestIn) {
  const e0x = x1 - x0
  const e0y = y1 - y0
  const e1x = x2 - x0
  const e1y = y2 - y0
  const dx = qx - x0
  const dy = qy - y0
  const u = (dx * e1y - dy * e1x) / det
  const v = (e0x * dy - e0y * dx) / det
  if (u >= -EPS_BARY && v >= -EPS_BARY && u + v <= 1.0 + EPS_BARY) {
    const z = z0 + u * (z1 - z0) + v * (z2 - z0)
    if (z > bestIn) return z
  }
  return bestIn
}

function evalPlaneZIfInsideCpu(qx, qy, x0, y0, z0, x1, y1, z1, x2, y2, z2, det) {
  const e0x = x1 - x0
  const e0y = y1 - y0
  const e1x = x2 - x0
  const e1y = y2 - y0
  const dx = qx - x0
  const dy = qy - y0
  const u = (dx * e1y - dy * e1x) / det
  const v = (e0x * dy - e0y * dx) / det
  if (u >= -EPS_BARY && v >= -EPS_BARY && u + v <= 1.0 + EPS_BARY) {
    return z0 + u * (z1 - z0) + v * (z2 - z0)
  }
  return null
}

function flatEdgeDropCpu(ax, ay, az, bx, by, bz, px, py, radSq, bestIn) {
  let best = bestIn
  const dx = bx - ax
  const dy = by - ay
  const dz = bz - az
  const a = dx * dx + dy * dy
  if (a <= EPS_DET) return best
  const u0 = ax - px
  const v0 = ay - py
  const b = u0 * dx + v0 * dy
  const c = u0 * u0 + v0 * v0 - radSq
  const disc = b * b - a * c
  if (disc < 0) return best
  const s = Math.sqrt(disc)
  const t1 = (-b - s) / a
  const t2 = (-b + s) / a
  if (t1 >= 0 && t1 <= 1) {
    const z1 = az + t1 * dz
    if (z1 > best) best = z1
  }
  if (t2 >= 0 && t2 <= 1) {
    const z2 = az + t2 * dz
    if (z2 > best) best = z2
  }
  return best
}

function dropFlatTriangleCpu(x0, y0, z0, x1, y1, z1, x2, y2, z2, px, py, rad, bestIn) {
  let best = bestIn
  const radSq = rad * rad

  const d0 = (x0 - px) * (x0 - px) + (y0 - py) * (y0 - py)
  if (d0 <= radSq && z0 > best) best = z0
  const d1 = (x1 - px) * (x1 - px) + (y1 - py) * (y1 - py)
  if (d1 <= radSq && z1 > best) best = z1
  const d2 = (x2 - px) * (x2 - px) + (y2 - py) * (y2 - py)
  if (d2 <= radSq && z2 > best) best = z2

  best = flatEdgeDropCpu(x0, y0, z0, x1, y1, z1, px, py, radSq, best)
  best = flatEdgeDropCpu(x1, y1, z1, x2, y2, z2, px, py, radSq, best)
  best = flatEdgeDropCpu(x2, y2, z2, x0, y0, z0, px, py, radSq, best)

  const e0x = x1 - x0
  const e0y = y1 - y0
  const e0z = z1 - z0
  const e1x = x2 - x0
  const e1y = y2 - y0
  const e1z = z2 - z0
  const det = e0x * e1y - e0y * e1x
  if (Math.abs(det) > EPS_DET) {
    best = evalPlaneIfInsideCpu(px, py, x0, y0, z0, x1, y1, z1, x2, y2, z2, det, best)
    let nx = e0y * e1z - e0z * e1y
    let ny = e0z * e1x - e0x * e1z
    let nz = det
    const nLen = Math.hypot(nx, ny, nz)
    if (nLen > EPS_DET) {
      nx /= nLen
      ny /= nLen
      nz /= nLen
      if (nz < 0) {
        nx = -nx
        ny = -ny
        nz = -nz
      }
      if (nz > EPS_NZ) {
        const hLen = Math.hypot(nx, ny)
        if (hLen > EPS_NZ && rad > 0) {
          const hx = px - rad * (nx / hLen)
          const hy = py - rad * (ny / hLen)
          best = evalPlaneIfInsideCpu(hx, hy, x0, y0, z0, x1, y1, z1, x2, y2, z2, det, best)
        }
      }
    }
  }
  return best
}

function ballVertexDropCpu(vx, vy, vz, px, py, rad, radSq, bestIn) {
  const dx = vx - px
  const dy = vy - py
  const d2 = dx * dx + dy * dy
  if (d2 <= radSq) {
    const z = vz + Math.sqrt(Math.max(0, radSq - d2)) - rad
    if (z > bestIn) return z
  }
  return bestIn
}

function ballEdgeDropCpu(ax, ay, az, bx, by, bz, px, py, rad, radSq, bestIn) {
  const dx = bx - ax
  const dy = by - ay
  const dz = bz - az
  const a = dx * dx + dy * dy
  if (a <= EPS_DET) return bestIn
  const u0 = ax - px
  const v0 = ay - py
  const b = u0 * dx + v0 * dy
  const c = u0 * u0 + v0 * v0
  const dPerpSq = c - (b * b) / a
  if (dPerpSq >= radSq) return bestIn
  const w = dz * Math.sqrt((a * Math.max(0, radSq - dPerpSq)) / (a + dz * dz))
  const tOpt = (w - b) / a
  if (tOpt > 0 && tOpt < 1) {
    const ux = u0 + tOpt * dx
    const vy = v0 + tOpt * dy
    const d2 = ux * ux + vy * vy
    if (d2 <= radSq) {
      const z = (az + tOpt * dz) + Math.sqrt(Math.max(0, radSq - d2)) - rad
      if (z > bestIn) return z
    }
  }
  return bestIn
}

function dropBallTriangleCpu(x0, y0, z0, x1, y1, z1, x2, y2, z2, px, py, rad, bestIn) {
  let best = bestIn
  const radSq = rad * rad

  best = ballVertexDropCpu(x0, y0, z0, px, py, rad, radSq, best)
  best = ballVertexDropCpu(x1, y1, z1, px, py, rad, radSq, best)
  best = ballVertexDropCpu(x2, y2, z2, px, py, rad, radSq, best)

  best = ballEdgeDropCpu(x0, y0, z0, x1, y1, z1, px, py, rad, radSq, best)
  best = ballEdgeDropCpu(x1, y1, z1, x2, y2, z2, px, py, rad, radSq, best)
  best = ballEdgeDropCpu(x2, y2, z2, x0, y0, z0, px, py, rad, radSq, best)

  const e0x = x1 - x0
  const e0y = y1 - y0
  const e0z = z1 - z0
  const e1x = x2 - x0
  const e1y = y2 - y0
  const e1z = z2 - z0
  const det = e0x * e1y - e0y * e1x
  if (Math.abs(det) > EPS_DET) {
    let nx = e0y * e1z - e0z * e1y
    let ny = e0z * e1x - e0x * e1z
    let nz = det
    const nLen = Math.hypot(nx, ny, nz)
    if (nLen > EPS_DET) {
      nx /= nLen
      ny /= nLen
      nz /= nLen
      if (nz < 0) {
        nx = -nx
        ny = -ny
        nz = -nz
      }
      if (nz > EPS_NZ) {
        const cxPt = px - rad * nx
        const cyPt = py - rad * ny
        const planeZ = evalPlaneZIfInsideCpu(cxPt, cyPt, x0, y0, z0, x1, y1, z1, x2, y2, z2, det)
        if (planeZ !== null) {
          const tipZ = planeZ + rad * (nz - 1.0)
          if (tipZ > best) best = tipZ
        }
      }
    }
  }
  return best
}

function bullPointZCpu(x, y, z, px, py, rFlat, rCorner, rad, bestIn) {
  const d = Math.hypot(x - px, y - py)
  if (d <= rFlat) {
    if (z > bestIn) return z
    return bestIn
  }
  if (d <= rad) {
    const dr = d - rFlat
    const tipZ = z + Math.sqrt(Math.max(0, rCorner * rCorner - dr * dr)) - rCorner
    if (tipZ > bestIn) return tipZ
  }
  return bestIn
}

function bullEdgeDropCpu(ax, ay, az, bx, by, bz, px, py, rFlat, rCorner, rad, bestIn) {
  let best = bestIn
  const dx = bx - ax
  const dy = by - ay
  const dz = bz - az
  const a = dx * dx + dy * dy
  if (a <= EPS_DET) return best
  const u0 = ax - px
  const v0 = ay - py
  const b = u0 * dx + v0 * dy
  const c = u0 * u0 + v0 * v0 - rad * rad
  const disc = b * b - a * c
  if (disc < 0) return best
  const s = Math.sqrt(disc)
  const tMin = Math.max(0, (-b - s) / a)
  const tMax = Math.min(1, (-b + s) / a)
  if (tMin >= tMax) return best

  const span = tMax - tMin
  let bestT = tMin
  let bestVal = -1e30
  for (let i = 0; i <= 8; i++) {
    const ti = tMin + span * (i / 8)
    const zi = bullPointZCpu(ax + ti * dx, ay + ti * dy, az + ti * dz, px, py, rFlat, rCorner, rad, -1e30)
    if (zi > bestVal) {
      bestVal = zi
      bestT = ti
    }
  }
  if (bestVal > best) best = bestVal

  const stepT = span / 8
  let lo = Math.max(tMin, bestT - stepT)
  let hi = Math.min(tMax, bestT + stepT)
  let x1 = hi - INV_PHI * (hi - lo)
  let x2 = lo + INV_PHI * (hi - lo)
  let f1 = bullPointZCpu(ax + x1 * dx, ay + x1 * dy, az + x1 * dz, px, py, rFlat, rCorner, rad, -1e30)
  let f2 = bullPointZCpu(ax + x2 * dx, ay + x2 * dy, az + x2 * dz, px, py, rFlat, rCorner, rad, -1e30)
  for (let iter = 0; iter < 5; iter++) {
    if (f1 < f2) {
      lo = x1
      x1 = x2
      f1 = f2
      x2 = lo + INV_PHI * (hi - lo)
      f2 = bullPointZCpu(ax + x2 * dx, ay + x2 * dy, az + x2 * dz, px, py, rFlat, rCorner, rad, -1e30)
    } else {
      hi = x2
      x2 = x1
      f2 = f1
      x1 = hi - INV_PHI * (hi - lo)
      f1 = bullPointZCpu(ax + x1 * dx, ay + x1 * dy, az + x1 * dz, px, py, rFlat, rCorner, rad, -1e30)
    }
  }
  if (f1 > best) best = f1
  if (f2 > best) best = f2
  return best
}

function dropBullTriangleCpu(x0, y0, z0, x1, y1, z1, x2, y2, z2, px, py, rad, rCorner, bestIn) {
  if (rCorner <= 1e-6) {
    return dropFlatTriangleCpu(x0, y0, z0, x1, y1, z1, x2, y2, z2, px, py, rad, bestIn)
  }
  if (rCorner >= rad - 1e-6) {
    return dropBallTriangleCpu(x0, y0, z0, x1, y1, z1, x2, y2, z2, px, py, rad, bestIn)
  }
  const rFlat = rad - rCorner
  let best = dropFlatTriangleCpu(x0, y0, z0, x1, y1, z1, x2, y2, z2, px, py, rFlat, bestIn)

  best = bullPointZCpu(x0, y0, z0, px, py, rFlat, rCorner, rad, best)
  best = bullPointZCpu(x1, y1, z1, px, py, rFlat, rCorner, rad, best)
  best = bullPointZCpu(x2, y2, z2, px, py, rFlat, rCorner, rad, best)

  best = bullEdgeDropCpu(x0, y0, z0, x1, y1, z1, px, py, rFlat, rCorner, rad, best)
  best = bullEdgeDropCpu(x1, y1, z1, x2, y2, z2, px, py, rFlat, rCorner, rad, best)
  best = bullEdgeDropCpu(x2, y2, z2, x0, y0, z0, px, py, rFlat, rCorner, rad, best)

  const e0x = x1 - x0
  const e0y = y1 - y0
  const e0z = z1 - z0
  const e1x = x2 - x0
  const e1y = y2 - y0
  const e1z = z2 - z0
  const det = e0x * e1y - e0y * e1x
  if (Math.abs(det) > EPS_DET) {
    let nx = e0y * e1z - e0z * e1y
    let ny = e0z * e1x - e0x * e1z
    let nz = det
    const nLen = Math.hypot(nx, ny, nz)
    if (nLen > EPS_DET) {
      nx /= nLen
      ny /= nLen
      nz /= nLen
      if (nz < 0) {
        nx = -nx
        ny = -ny
        nz = -nz
      }
      if (nz > EPS_NZ) {
        const hLen = Math.hypot(nx, ny)
        if (hLen > EPS_NZ) {
          const offset = rFlat + rCorner * hLen
          const cxPt = px - offset * (nx / hLen)
          const cyPt = py - offset * (ny / hLen)
          const planeZ = evalPlaneZIfInsideCpu(cxPt, cyPt, x0, y0, z0, x1, y1, z1, x2, y2, z2, det)
          if (planeZ !== null) {
            const tipZ = planeZ + rCorner * (nz - 1.0)
            if (tipZ > best) best = tipZ
          }
        }
      }
    }
  }
  return best
}

/**
 * Exact CPU reference 3D drop-cutter heightfield using the same 8x8 spatial tile index as GPU.
 * @param {Float32Array|Float64Array|number[]} positions Flat triangle vertices [x0,y0,z0, x1,y1,z1, x2,y2,z2, ...]
 * @param {object} [options]
 * @returns {{ zGrid: Float32Array, gridW: number, gridH: number, originX: number, originY: number, stepX: number, stepY: number }}
 */
export function dropCutterCpu(positions, options = {}) {
  const cfg = normalizeOptions(positions, options)
  const { gridW, gridH, originX, originY, stepX, stepY, toolRadius, cornerRadius, toolTypeCode, zFloor } = cfg
  const zGrid = new Float32Array(gridW * gridH)
  if (cfg.triCount === 0) {
    zGrid.fill(zFloor)
    return { zGrid, gridW, gridH, originX, originY, stepX, stepY }
  }

  const { packed, tileOffsets, tileTriIndices, tilesX } = buildPackedTrianglesAndTiles(positions, cfg)

  for (let gy = 0; gy < gridH; gy++) {
    const py = originY + gy * stepY
    const ty = Math.floor(gy / CNC_DROP_TILE_SIZE)
    const rowOut = gy * gridW
    const tileRow = ty * tilesX
    for (let gx = 0; gx < gridW; gx++) {
      const px = originX + gx * stepX
      const tx = Math.floor(gx / CNC_DROP_TILE_SIZE)
      const tileIdx = tileRow + tx
      const triStart = tileOffsets[tileIdx]
      const triEnd = tileOffsets[tileIdx + 1]

      let bestZ = zFloor
      for (let i = triStart; i < triEnd; i++) {
        const base = tileTriIndices[i] * TRIANGLE_STRIDE_FLOATS
        const triMaxZ = packed[base + 13]
        if (triMaxZ <= bestZ) continue

        const triMinX = packed[base + 3]
        const triMaxX = packed[base + 7]
        const triMinY = packed[base + 11]
        const triMaxY = packed[base + 12]
        if (px + toolRadius < triMinX || px - toolRadius > triMaxX || py + toolRadius < triMinY || py - toolRadius > triMaxY) {
          continue
        }

        const x0 = packed[base]
        const y0 = packed[base + 1]
        const z0 = packed[base + 2]
        const x1 = packed[base + 4]
        const y1 = packed[base + 5]
        const z1 = packed[base + 6]
        const x2 = packed[base + 8]
        const y2 = packed[base + 9]
        const z2 = packed[base + 10]

        if (toolTypeCode === TOOL_TYPE_FLAT) {
          bestZ = dropFlatTriangleCpu(x0, y0, z0, x1, y1, z1, x2, y2, z2, px, py, toolRadius, bestZ)
        } else if (toolTypeCode === TOOL_TYPE_BALL) {
          bestZ = dropBallTriangleCpu(x0, y0, z0, x1, y1, z1, x2, y2, z2, px, py, toolRadius, bestZ)
        } else {
          bestZ = dropBullTriangleCpu(x0, y0, z0, x1, y1, z1, x2, y2, z2, px, py, toolRadius, cornerRadius, bestZ)
        }
      }
      zGrid[rowOut + gx] = bestZ
    }
  }

  return { zGrid, gridW, gridH, originX, originY, stepX, stepY }
}

function packDropParamsBuffer(cfg, tilesX) {
  const buf = new ArrayBuffer(PARAMS_BYTES)
  const u32 = new Uint32Array(buf)
  const f32 = new Float32Array(buf)
  u32[0] = cfg.gridW
  u32[1] = cfg.gridH
  u32[2] = tilesX
  u32[3] = cfg.toolTypeCode
  f32[4] = cfg.originX
  f32[5] = cfg.originY
  f32[6] = cfg.stepX
  f32[7] = cfg.stepY
  f32[8] = cfg.toolRadius
  f32[9] = cfg.cornerRadius
  f32[10] = cfg.zFloor
  f32[11] = 0
  return buf
}

/**
 * Compile the WGSL CNC 3D Drop-Cutter pipeline on `device` and return a reusable runner.
 * @param {GPUDevice} device
 * @returns {Promise<{ computeHeightfield(positions: Float32Array|Float64Array|number[], options?: object): Promise<object>, dispose(): void }>}
 */
export async function makeCncDropCutterGpu(device) {
  const module = device.createShaderModule({ code: CNC_DROP_CUTTER_SHADER })
  const info = await module.getCompilationInfo()
  const failure = info.messages.find(message => message.type === 'error')
  if (failure) {
    throw new Error(`CNC drop-cutter GPU shader: line ${failure.lineNum}: ${failure.message}`)
  }

  const BINDING_TYPE = { u: 'uniform', r: 'read-only-storage', w: 'storage' }
  const layout = device.createBindGroupLayout({
    entries: [...'urrrw'].map((kind, binding) => ({
      binding,
      visibility: SHADER_STAGE_COMPUTE,
      buffer: { type: BINDING_TYPE[kind] },
    })),
  })
  const pipeline = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    compute: { module, entryPoint: 'dropCutter' },
  })

  const computeHeightfield = async (positions, options = {}) => {
    const cfg = normalizeOptions(positions, options)
    const { gridW, gridH, originX, originY, stepX, stepY, zFloor, triCount } = cfg
    const samples = gridW * gridH
    if (triCount === 0) {
      const zGrid = new Float32Array(samples)
      zGrid.fill(zFloor)
      return { ok: true, zGrid, gridW, gridH, originX, originY, stepX, stepY, triCount, samples, gpuMs: 0 }
    }

    const { packed, tileOffsets, tileTriIndices, tilesX } = buildPackedTrianglesAndTiles(positions, cfg)

    const outBytes = samples * 4
    const maxBinding = device.limits?.maxStorageBufferBindingSize ?? (128 * 1024 * 1024)
    const maxBuf = device.limits?.maxBufferSize ?? (256 * 1024 * 1024)
    const largestBytes = Math.max(packed.byteLength, tileOffsets.byteLength, tileTriIndices.byteLength, outBytes)
    if (largestBytes > maxBinding || largestBytes > maxBuf) {
      return { ok: false, reason: `GPU buffer (${largestBytes} bytes) exceeds device limit` }
    }

    const groupsX = Math.ceil(gridW / CNC_DROP_WORKGROUP_X)
    const groupsY = Math.ceil(gridH / CNC_DROP_WORKGROUP_Y)

    const toDestroy = []
    const createBuf = (size, usage) => {
      const aligned = Math.max(16, Math.ceil(size / 16) * 16)
      const buf = device.createBuffer({ size: aligned, usage })
      toDestroy.push(buf)
      return buf
    }

    const started = performance.now()
    try {
      const paramsBuf = createBuf(PARAMS_BYTES, BUFFER.UNIFORM | BUFFER.COPY_DST)
      const trisBuf = createBuf(Math.max(TRIANGLE_BYTES, packed.byteLength), BUFFER.STORAGE | BUFFER.COPY_DST)
      const offsetsBuf = createBuf(tileOffsets.byteLength, BUFFER.STORAGE | BUFFER.COPY_DST)
      const indicesBuf = createBuf(tileTriIndices.byteLength, BUFFER.STORAGE | BUFFER.COPY_DST)
      const outBuf = createBuf(outBytes, BUFFER.STORAGE | BUFFER.COPY_SRC)
      const stagingBuf = createBuf(outBytes, BUFFER.MAP_READ | BUFFER.COPY_DST)

      device.queue.writeBuffer(paramsBuf, 0, packDropParamsBuffer(cfg, tilesX))
      device.queue.writeBuffer(trisBuf, 0, packed)
      device.queue.writeBuffer(offsetsBuf, 0, tileOffsets)
      device.queue.writeBuffer(indicesBuf, 0, tileTriIndices)

      const bindGroup = device.createBindGroup({
        layout,
        entries: [
          { binding: 0, resource: { buffer: paramsBuf } },
          { binding: 1, resource: { buffer: trisBuf } },
          { binding: 2, resource: { buffer: offsetsBuf } },
          { binding: 3, resource: { buffer: indicesBuf } },
          { binding: 4, resource: { buffer: outBuf } },
        ],
      })

      const encoder = device.createCommandEncoder()
      const pass = encoder.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, bindGroup)
      pass.dispatchWorkgroups(groupsX, groupsY, 1)
      pass.end()
      encoder.copyBufferToBuffer(outBuf, 0, stagingBuf, 0, outBytes)
      device.queue.submit([encoder.finish()])
      await device.queue.onSubmittedWorkDone()

      await stagingBuf.mapAsync(MAP_MODE_READ)
      const mapped = stagingBuf.getMappedRange(0, outBytes)
      const zGrid = new Float32Array(mapped.slice(0))
      stagingBuf.unmap()

      const gpuMs = performance.now() - started
      return { ok: true, zGrid, gridW, gridH, originX, originY, stepX, stepY, triCount, samples, gpuMs }
    } finally {
      for (const buf of toDestroy) buf.destroy()
    }
  }

  const dispose = () => {
    // All per-dispatch GPU buffers are destroyed in computeHeightfield's finally block.
  }

  return { computeHeightfield, dispose }
}

/**
 * Compute a CNC 3D Drop-Cutter heightfield on WebGPU when `device` or `dropCutterGpu` is provided,
 * falling back cleanly to the exact CPU reference on absence or error.
 * @param {{ positions: Float32Array|Float64Array|number[], options?: object, device?: GPUDevice|null, dropCutterGpu?: object|null }} request
 * @returns {Promise<{ zGrid: Float32Array, gridW: number, gridH: number, originX: number, originY: number, stepX: number, stepY: number, stats: { engine: string, reason: string|null, triCount: number, samples: number, gpuMs: number } }>}
 */
export async function generateCncHeightfield({ positions, options = {}, device = null, dropCutterGpu = null }) {
  const triCount = Math.floor((positions?.length ?? 0) / 9)

  const runCpu = (reason) => {
    const res = dropCutterCpu(positions, options)
    return {
      zGrid: res.zGrid,
      gridW: res.gridW,
      gridH: res.gridH,
      originX: res.originX,
      originY: res.originY,
      stepX: res.stepX,
      stepY: res.stepY,
      stats: {
        engine: 'cpu',
        reason,
        triCount,
        samples: res.gridW * res.gridH,
        gpuMs: 0,
      },
    }
  }

  const suppliedRunner = dropCutterGpu ?? options?.dropCutterGpu ?? null
  if (!device && !suppliedRunner) {
    return runCpu('no WebGPU device supplied')
  }

  let localGpu = null
  try {
    let runner = suppliedRunner
    if (!runner) {
      localGpu = await makeCncDropCutterGpu(device)
      runner = localGpu
    }
    const gpuRes = await runner.computeHeightfield(positions, options)
    if (!gpuRes.ok) {
      return runCpu(gpuRes.reason ?? 'GPU drop-cutter failed')
    }
    return {
      zGrid: gpuRes.zGrid,
      gridW: gpuRes.gridW,
      gridH: gpuRes.gridH,
      originX: gpuRes.originX,
      originY: gpuRes.originY,
      stepX: gpuRes.stepX,
      stepY: gpuRes.stepY,
      stats: {
        engine: 'gpu',
        reason: null,
        triCount: gpuRes.triCount,
        samples: gpuRes.samples,
        gpuMs: gpuRes.gpuMs,
      },
    }
  } catch (err) {
    const msg = err?.message ?? String(err)
    return runCpu(msg)
  } finally {
    if (localGpu) localGpu.dispose()
  }
}
