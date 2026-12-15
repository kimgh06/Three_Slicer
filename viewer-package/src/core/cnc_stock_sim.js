// 2.5D heightfield stock simulation for CNC toolpaths.
// Pure JS (zero Three.js, DOM, or React) so it runs in Node and workers.
// Zero ternary operators per repository rules.

import { STRIDE, roleOf, toolOf, ROLE } from './toolpath_encoding.js'

const DEFAULT_COLOR_ON_SPEC = [0.18, 0.78, 0.35]
const DEFAULT_COLOR_EXCESS = [0.22, 0.52, 0.92]
const DEFAULT_COLOR_GOUGE = [0.92, 0.22, 0.22]
const DEFAULT_COLOR_RAW = [0.56, 0.66, 0.58]

/**
 * Create a 2.5D heightfield covering `stockBox` (`{ min: [x,y,z], max: [x,y,z] }`).
 */
export function createStockHeightfield(stockBox, maxDim = 140) {
  const minX = Number(stockBox?.min?.[0] ?? 0)
  const minY = Number(stockBox?.min?.[1] ?? 0)
  const minZ = Number(stockBox?.min?.[2] ?? 0)
  const maxX = Math.max(minX + 1e-3, Number(stockBox?.max?.[0] ?? minX + 10))
  const maxY = Math.max(minY + 1e-3, Number(stockBox?.max?.[1] ?? minY + 10))
  const maxZ = Math.max(minZ + 1e-3, Number(stockBox?.max?.[2] ?? minZ + 10))

  const sizeX = maxX - minX
  const sizeY = maxY - minY
  const dim = Math.max(4, Math.round(Number(maxDim) || 140))

  let nx = dim
  let ny = dim
  if (sizeX >= sizeY) {
    nx = dim
    ny = Math.max(4, Math.round(dim * (sizeY / sizeX)))
  } else {
    ny = dim
    nx = Math.max(4, Math.round(dim * (sizeX / sizeY)))
  }

  const stepX = sizeX / (nx - 1)
  const stepY = sizeY / (ny - 1)
  const count = nx * ny
  const zGrid = new Float32Array(count)
  const modelZ = new Float32Array(count)
  const touched = new Uint8Array(count)

  zGrid.fill(maxZ)
  modelZ.fill(minZ)

  return {
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
    nx,
    ny,
    stepX,
    stepY,
    zGrid,
    modelZ,
    touched,
  }
}

/**
 * Reset stock heightfield to raw stock top (`maxZ`) and untouched state while keeping `modelZ`.
 */
export function resetStockHeightfield(hf) {
  if (!hf) return
  hf.zGrid.fill(hf.maxZ)
  hf.touched.fill(0)
}

/**
 * Rasterize a flat triangle soup `[x0,y0,z0, x1,y1,z1, x2,y2,z2, ...]` (kernel Z-up) into `hf.modelZ`.
 */
export function rasterizeTrianglesToHeightfield(hf, verts) {
  if (!hf || !verts || verts.length < 9) return
  const { minX, minY, nx, ny, stepX, stepY, modelZ } = hf
  const eps = 1e-5

  for (let i = 0; i + 8 < verts.length; i += 9) {
    const ax = verts[i]
    const ay = verts[i + 1]
    const az = verts[i + 2]
    const bx = verts[i + 3]
    const by = verts[i + 4]
    const bz = verts[i + 5]
    const cx = verts[i + 6]
    const cy = verts[i + 7]
    const cz = verts[i + 8]

    const denom = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy)
    if (Math.abs(denom) < 1e-12) continue

    const triMinX = Math.min(ax, bx, cx)
    const triMaxX = Math.max(ax, bx, cx)
    const triMinY = Math.min(ay, by, cy)
    const triMaxY = Math.max(ay, by, cy)

    const ix0 = Math.max(0, Math.floor((triMinX - minX) / stepX))
    const ix1 = Math.min(nx - 1, Math.ceil((triMaxX - minX) / stepX))
    const iy0 = Math.max(0, Math.floor((triMinY - minY) / stepY))
    const iy1 = Math.min(ny - 1, Math.ceil((triMaxY - minY) / stepY))

    if (ix0 > ix1 || iy0 > iy1) continue

    const invDenom = 1 / denom
    for (let iy = iy0; iy <= iy1; iy++) {
      const py = minY + iy * stepY
      const rowOff = iy * nx
      for (let ix = ix0; ix <= ix1; ix++) {
        const px = minX + ix * stepX
        const w0 = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) * invDenom
        const w1 = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) * invDenom
        const w2 = 1 - w0 - w1
        if (w0 >= -eps && w1 >= -eps && w2 >= -eps) {
          const z = w0 * az + w1 * bz + w2 * cz
          const idx = rowOff + ix
          if (z > modelZ[idx]) {
            modelZ[idx] = z
          }
        }
      }
    }
  }
}

/**
 * Return the vertical offset `dz >= 0` above the tool tip at radial distance `d >= 0` from the tool axis.
 * Returns `Infinity` when `d` is outside the cutting radius.
 */
export function toolProfileOffsetZ(tool, d) {
  const r = Math.max(0.05, (Number(tool?.diameter) || 6) / 2)
  if (d > r + 1e-6) return Infinity
  const dc = Math.max(0, Math.min(r, d))
  const type = tool?.type ?? 'flat'

  if (type === 'flat') {
    return 0
  }
  if (type === 'ball') {
    return r - Math.sqrt(Math.max(0, r * r - dc * dc))
  }
  if (type === 'bull') {
    const cr = Math.max(0, Math.min(r, Number(tool?.cornerRadius) || 0))
    const flatR = r - cr
    if (dc <= flatR) return 0
    const dr = dc - flatR
    return cr - Math.sqrt(Math.max(0, cr * cr - dr * dr))
  }
  if (type === 'vbit') {
    const angleDeg = Math.max(1, Math.min(179, Number(tool?.vAngle) || 90))
    const halfRad = (angleDeg * Math.PI) / 360
    return dc / Math.tan(halfRad)
  }
  if (type === 'drill') {
    const angleDeg = Math.max(1, Math.min(179, Number(tool?.vAngle) || 118))
    const halfRad = (angleDeg * Math.PI) / 360
    return dc / Math.tan(halfRad)
  }
  return 0
}

/**
 * Sweep a single linear move (skipping `ROLE.TRAVEL`) up to `tEnd` in `[0, 1]`, updating `zGrid` and `touched`.
 */
export function carveMove(hf, move, tEnd = 1) {
  if (!hf || !move) return
  if (move.role === ROLE.TRAVEL) return
  const tMax = Math.max(0, Math.min(1, tEnd))
  if (tMax <= 0) return

  const x0 = move.x0
  const y0 = move.y0
  const z0 = move.z0
  const ex = x0 + (move.x1 - x0) * tMax
  const ey = y0 + (move.y1 - y0) * tMax
  const ez = z0 + (move.z1 - z0) * tMax

  const r = Math.max(0.05, (Number(move.tool?.diameter) || 6) / 2)
  const { minX, minY, minZ, nx, ny, stepX, stepY, zGrid, touched } = hf

  const ix0 = Math.max(0, Math.floor((Math.min(x0, ex) - r - minX) / stepX))
  const ix1 = Math.min(nx - 1, Math.ceil((Math.max(x0, ex) + r - minX) / stepX))
  const iy0 = Math.max(0, Math.floor((Math.min(y0, ey) - r - minY) / stepY))
  const iy1 = Math.min(ny - 1, Math.ceil((Math.max(y0, ey) + r - minY) / stepY))

  if (ix0 > ix1 || iy0 > iy1) return

  const dx = ex - x0
  const dy = ey - y0
  const dz = ez - z0
  const lenSq = dx * dx + dy * dy
  const rSq = r * r
  const isFlat = (move.tool?.type ?? 'flat') === 'flat'
  const hasSlope = Math.abs(dz) > 1e-6

  for (let iy = iy0; iy <= iy1; iy++) {
    const py = minY + iy * stepY
    const rowOff = iy * nx
    for (let ix = ix0; ix <= ix1; ix++) {
      const px = minX + ix * stepX
      let cutZ = Infinity

      if (lenSq < 1e-12) {
        const d = Math.hypot(px - x0, py - y0)
        if (d <= r + 1e-6) {
          cutZ = Math.min(z0, ez) + toolProfileOffsetZ(move.tool, d)
        }
      } else {
        const fx = x0 - px
        const fy = y0 - py
        const u = -(fx * dx + fy * dy) / lenSq
        const uClamped = Math.max(0, Math.min(1, u))
        const dClosest = Math.hypot(fx + dx * uClamped, fy + dy * uClamped)

        if (dClosest <= r + 1e-6) {
          if (isFlat && !hasSlope) {
            cutZ = z0
          } else {
            const b = 2 * (fx * dx + fy * dy)
            const c = fx * fx + fy * fy - rSq
            const disc = b * b - 4 * lenSq * c
            if (disc >= 0) {
              const sqrtD = Math.sqrt(disc)
              const tLo = Math.max(0, (-b - sqrtD) / (2 * lenSq))
              const tHi = Math.min(1, (-b + sqrtD) / (2 * lenSq))
              if (tLo <= tHi) {
                if (isFlat) {
                  let tBest = tLo
                  if (dz < 0) tBest = tHi
                  cutZ = z0 + dz * tBest
                } else {
                  const samples = 4
                  for (let s = 0; s <= samples; s++) {
                    const ts = tLo + ((tHi - tLo) * s) / samples
                    const ds = Math.hypot(fx + dx * ts, fy + dy * ts)
                    const zCand = z0 + dz * ts + toolProfileOffsetZ(move.tool, ds)
                    if (zCand < cutZ) cutZ = zCand
                  }
                  const zClosest = z0 + dz * uClamped + toolProfileOffsetZ(move.tool, dClosest)
                  if (zClosest < cutZ) cutZ = zClosest
                }
              }
            } else {
              cutZ = z0 + dz * uClamped + toolProfileOffsetZ(move.tool, dClosest)
            }
          }
        }
      }

      if (cutZ < Infinity) {
        const idx = rowOff + ix
        const clamped = Math.max(minZ, cutZ)
        if (clamped < zGrid[idx]) {
          zGrid[idx] = clamped
          touched[idx] = 1
        }
      }
    }
  }
}

function resolveMoveTool(idx, tools, ops) {
  if (Array.isArray(ops) && ops[idx]) {
    const op = ops[idx]
    if (op.tool && typeof op.tool === 'object') return op.tool
    if (op.toolId != null && Array.isArray(tools)) {
      const byId = tools.find(t => t && t.id === op.toolId)
      if (byId) return byId
    }
    if (op.toolNumber != null && Array.isArray(tools)) {
      const byNum = tools.find(t => t && t.number === op.toolNumber)
      if (byNum) return byNum
    }
  }
  if (Array.isArray(tools)) {
    if (tools[idx]) return tools[idx]
    const byNum = tools.find(t => t && t.number === idx)
    if (byNum) return byNum
    if (tools[0]) return tools[0]
  }
  return null
}

/**
 * Flatten `layers` (`STRIDE=8` segments `[x0,y0,z0,enc, x1,y1,z1,enc]`) into `{ moves, totalLength }`.
 */
export function extractCncMoves(layers, tools = [], ops = []) {
  const moves = []
  let totalLength = 0
  if (!Array.isArray(layers)) return { moves, totalLength }

  for (let li = 0; li < layers.length; li++) {
    const layer = layers[li]
    const paths = layer?.paths
    if (!paths || paths.length < STRIDE) continue

    for (let i = 0; i + STRIDE - 1 < paths.length; i += STRIDE) {
      const x0 = paths[i]
      const y0 = paths[i + 1]
      const z0 = paths[i + 2]
      const enc = paths[i + 3]
      const x1 = paths[i + 4]
      const y1 = paths[i + 5]
      const z1 = paths[i + 6]

      const role = roleOf(enc)
      const toolIndex = toolOf(enc)
      const tool = resolveMoveTool(toolIndex, tools, ops)
      const length = Math.hypot(x1 - x0, y1 - y0, z1 - z0)
      const cumStart = totalLength
      const cumEnd = cumStart + length
      totalLength = cumEnd

      moves.push({
        x0,
        y0,
        z0,
        x1,
        y1,
        z1,
        role,
        toolIndex,
        tool,
        length,
        cumStart,
        cumEnd,
        layerIndex: li,
      })
    }
  }

  return { moves, totalLength }
}

/**
 * Binary search `extracted.moves` at cumulative distance `dist`.
 * Returns `{ moveIndex, t, point: [x,y,z], tool, role }`, or `null` if `moves` is empty.
 */
export function sampleMoveAtDistance(extracted, dist) {
  const moves = extracted?.moves
  if (!Array.isArray(moves) || moves.length === 0) return null

  const totalLength = Number(extracted.totalLength) || 0
  const d = Math.max(0, Math.min(totalLength, Number(dist) || 0))

  if (d <= 0) {
    const first = moves[0]
    return {
      moveIndex: 0,
      t: 0,
      point: [first.x0, first.y0, first.z0],
      tool: first.tool ?? null,
      role: first.role,
    }
  }
  if (d >= totalLength) {
    const lastIdx = moves.length - 1
    const last = moves[lastIdx]
    return {
      moveIndex: lastIdx,
      t: 1,
      point: [last.x1, last.y1, last.z1],
      tool: last.tool ?? null,
      role: last.role,
    }
  }

  let lo = 0
  let hi = moves.length - 1
  let found = 0
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const m = moves[mid]
    if (d < m.cumStart) {
      hi = mid - 1
    } else if (d > m.cumEnd) {
      lo = mid + 1
    } else {
      found = mid
      break
    }
  }

  const m = moves[found]
  let t = 1
  if (m.length > 1e-12) {
    t = Math.max(0, Math.min(1, (d - m.cumStart) / m.length))
  }
  return {
    moveIndex: found,
    t,
    point: [
      m.x0 + (m.x1 - m.x0) * t,
      m.y0 + (m.y1 - m.y0) * t,
      m.z0 + (m.z1 - m.z0) * t,
    ],
    tool: m.tool ?? null,
    role: m.role,
  }
}

/**
 * Compute per-vertex RGB comparison colors (`Float32Array(nx * ny * 3)`):
 * - Red: gouge (`z < modelZ - tolerance`)
 * - Green: on-spec (`|z - modelZ| <= tolerance`)
 * - Blue: excess stock (`z > modelZ + tolerance`, machined/touched)
 * - Soft sage: untouched raw stock (`z > modelZ + tolerance`, untouched)
 */
export function computeComparisonColors(hf, tolerance = 0.25) {
  const count = hf.nx * hf.ny
  const colors = new Float32Array(count * 3)
  const { zGrid, modelZ, touched } = hf

  for (let i = 0; i < count; i++) {
    const z = zGrid[i]
    const mz = modelZ[i]
    const cOff = i * 3
    let rgb = DEFAULT_COLOR_RAW

    if (z < mz - tolerance) {
      rgb = DEFAULT_COLOR_GOUGE
    } else if (z <= mz + tolerance) {
      rgb = DEFAULT_COLOR_ON_SPEC
    } else if (touched[i]) {
      rgb = DEFAULT_COLOR_EXCESS
    } else {
      rgb = DEFAULT_COLOR_RAW
    }

    colors[cOff] = rgb[0]
    colors[cOff + 1] = rgb[1]
    colors[cOff + 2] = rgb[2]
  }

  return colors
}

/**
 * Compute volume and verification statistics from the heightfield.
 */
export function computeSimStats(hf, tolerance = 0.25) {
  const sizeX = Math.max(1e-6, hf.maxX - hf.minX)
  const sizeY = Math.max(1e-6, hf.maxY - hf.minY)
  const count = hf.nx * hf.ny
  const cellArea = (sizeX * sizeY) / count
  const stockHeight = Math.max(0, hf.maxZ - hf.minZ)
  const initialVolumeMm3 = count * cellArea * stockHeight

  let remainingVolumeMm3 = 0
  let gougeCells = 0
  let maxGougeMm = 0
  let maxExcessMm = 0

  for (let i = 0; i < count; i++) {
    const z = hf.zGrid[i]
    const mz = hf.modelZ[i]
    const h = Math.max(0, z - hf.minZ)
    remainingVolumeMm3 += h * cellArea

    const diff = z - mz
    if (diff < -tolerance) {
      gougeCells += 1
      const gougeAmt = -diff
      if (gougeAmt > maxGougeMm) maxGougeMm = gougeAmt
    } else if (diff > tolerance) {
      if (diff > maxExcessMm) maxExcessMm = diff
    }
  }

  const removedVolumeMm3 = Math.max(0, initialVolumeMm3 - remainingVolumeMm3)
  let removedPct = 0
  let remainingPct = 100
  if (initialVolumeMm3 > 0) {
    removedPct = (removedVolumeMm3 / initialVolumeMm3) * 100
    remainingPct = (remainingVolumeMm3 / initialVolumeMm3) * 100
  }

  return {
    initialVolumeMm3,
    remainingVolumeMm3,
    removedVolumeMm3,
    removedPct,
    remainingPct,
    gougeCells,
    maxGougeMm,
    maxExcessMm,
  }
}
