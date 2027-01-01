// GPU-accelerated 2D Polygon Offsetting & Distance Field / Voronoi (JFA+1) engine.
//
// Targets the #1 slicing bottleneck (pass1 perimeter offsetting / Arachne medial-axis distance field).
// Computes a batched 2D signed distance field via Jump Flooding Algorithm (JFA+1, Rong & Tan 2006/2007),
// extracts multiple inward perimeter offset rings (wall_loops at w/2, 3w/2, ...) via Marching Squares,
// and identifies medial-axis / Voronoi ridge cells (Arachne skeleton precursor).
//
// The module takes its GPUDevice from the caller and never decides whether to acquire one; when `device`
// is null or raises an error, `generateOffsets` falls back cleanly to the deterministic CPU reference.
import {
  OFFSET_WORKGROUP_SIZE,
  OFFSET_INVALID_SEG,
  OFFSET_INIT_SHADER,
  OFFSET_JFA_SHADER,
  OFFSET_SDF_SHADER,
  OFFSET_MS_SHADER,
} from './offset_gpu_shaders.js'

// Numeric WebGPU constants (named globals exist in browsers/workers, not on bare Node globalThis).
const BUFFER = { MAP_READ: 0x1, COPY_SRC: 0x4, COPY_DST: 0x8, UNIFORM: 0x40, STORAGE: 0x80 }
const SHADER_STAGE_COMPUTE = 0x4
const MAP_MODE_READ = 0x1

const STRIDE = 8
const ROLE_MASK = 15
const ROLE_TRAVEL = 0
const ROLE_WALL = 1

const CONTINUITY_EPS = 1e-2
const CLOSED_EPS = 5e-2
const DEFAULT_WALL_LOOPS = 2
const DEFAULT_LINE_WIDTH = 0.42
const DEFAULT_CELL_SIZE = 0.08
const DEFAULT_MAX_GRID_DIM = 512
const DEFAULT_MIN_GRID_DIM = 32
const DEFAULT_PAD_CELLS = 4
const DEFAULT_RIDGE_COS_MAX = 0.25
const DEFAULT_MAX_BATCH_CELLS = 4_000_000

const PARAMS_BYTES = 48 // 12 x 4 bytes (OffsetParams)
const LAYER_META_BYTES = 16
const SEGMENT_BYTES = 16
const JFA_CELL_BYTES = 16
const SDF_CELL_BYTES = 16
const MS_SEGMENT_BYTES = 32
const VORONOI_CELL_BYTES = 16
const MS_COUNTERS_BYTES = 16

function isTypedPathArray(paths) {
  return paths instanceof Float32Array || paths instanceof Float64Array
}

function normalizePolygon(poly) {
  if (!Array.isArray(poly) || poly.length < 3) return null
  const out = []
  for (let i = 0; i < poly.length; i++) {
    const pt = poly[i]
    if (!pt || pt.length < 2) continue
    const x = Number(pt[0])
    const y = Number(pt[1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    if (out.length > 0) {
      const prev = out[out.length - 1]
      if (Math.hypot(x - prev[0], y - prev[1]) <= 1e-6) continue
    }
    out.push([x, y])
  }
  if (out.length >= 2) {
    const first = out[0]
    const last = out[out.length - 1]
    if (Math.hypot(last[0] - first[0], last[1] - first[1]) <= 1e-5) {
      out.pop()
    }
  }
  if (out.length < 3) return null
  return out
}

function extractClosedLoopsFromTypedPaths(paths, targetRole) {
  const segCount = Math.floor(paths.length / STRIDE)
  const loops = []
  let current = null

  const finish = () => {
    if (!current || current.length < 3) {
      current = null
      return
    }
    const first = current[0]
    const last = current[current.length - 1]
    const gap = Math.hypot(last[0] - first[0], last[1] - first[1])
    if (gap <= CLOSED_EPS) {
      const norm = normalizePolygon(current)
      if (norm) loops.push(norm)
    }
    current = null
  }

  for (let s = 0; s < segCount; s++) {
    const k = s * STRIDE
    const role = paths[k + 3] & ROLE_MASK
    let accept = false
    if (targetRole === null) {
      accept = role !== ROLE_TRAVEL
    } else {
      accept = role === targetRole
    }
    if (!accept) {
      finish()
      continue
    }
    const x0 = paths[k]
    const y0 = paths[k + 1]
    const x1 = paths[k + 4]
    const y1 = paths[k + 5]
    if (Math.hypot(x1 - x0, y1 - y0) <= 1e-6) continue

    if (current) {
      const tail = current[current.length - 1]
      if (Math.hypot(x0 - tail[0], y0 - tail[1]) <= CONTINUITY_EPS) {
        current.push([x1, y1])
        continue
      }
      finish()
    }
    current = [[x0, y0], [x1, y1]]
  }
  finish()
  return loops
}

function signedArea(poly) {
  let sum = 0
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]
    const b = poly[(i + 1) % poly.length]
    sum += a[0] * b[1] - b[0] * a[1]
  }
  return 0.5 * sum
}

function pointInPolygon(px, py, poly) {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0]
    const yi = poly[i][1]
    const xj = poly[j][0]
    const yj = poly[j][1]
    const aboveI = yi > py
    const aboveJ = yj > py
    if (aboveI !== aboveJ) {
      const ix = xj + ((py - yj) / (yi - yj)) * (xi - xj)
      if (ix > px) inside = !inside
    }
  }
  return inside
}

// Keep only the outermost wall of each CCW island and innermost wall of each CW hole,
// dropping concentric inner wall loops emitted under the same role === 1 by slicer_core.
function filterOuterWallLoops(loops) {
  if (loops.length <= 1) return loops
  const areas = loops.map(signedArea)
  const absAreas = areas.map(Math.abs)
  const drop = new Uint8Array(loops.length)

  for (let i = 0; i < loops.length; i++) {
    const pt = loops[i][0]
    // Find immediate enclosing parent (smallest |area| strictly larger than i that contains i)
    let parentIdx = -1
    let parentAbs = Infinity
    for (let j = 0; j < loops.length; j++) {
      if (j === i) continue
      if (absAreas[j] <= absAreas[i] + 1e-6) continue
      if (absAreas[j] < parentAbs && pointInPolygon(pt[0], pt[1], loops[j])) {
        parentAbs = absAreas[j]
        parentIdx = j
      }
    }
    if (parentIdx !== -1) {
      const sameSign = (areas[i] > 0 && areas[parentIdx] > 0) || (areas[i] < 0 && areas[parentIdx] < 0)
      if (sameSign) {
        if (areas[i] > 0) {
          // Concentric inner wall of a CCW island -> drop inner
          drop[i] = 1
        } else {
          // Concentric outer wall around a CW hole -> drop outer
          drop[parentIdx] = 1
        }
      }
    }
  }

  const kept = []
  for (let i = 0; i < loops.length; i++) {
    if (drop[i] === 0) kept.push(loops[i])
  }
  return kept
}

/**
 * Extract closed outer perimeter loops (`role === 1` or closed loops) from stride-8 `Float32Array`
 * `layer.paths`, or normalize generic `Array<Array<[x, y]>>` polygons.
 * @param {Float32Array|Float64Array|Array<Array<[number, number]>>} paths
 * @returns {Array<Array<[number, number]>>}
 */
export function extractOuterContoursFromPaths(paths) {
  if (!paths || paths.length === 0) return []
  if (isTypedPathArray(paths)) {
    const wallLoops = extractClosedLoopsFromTypedPaths(paths, ROLE_WALL)
    if (wallLoops.length > 0) return filterOuterWallLoops(wallLoops)
    return filterOuterWallLoops(extractClosedLoopsFromTypedPaths(paths, null))
  }
  if (!Array.isArray(paths)) return []
  const out = []
  for (let i = 0; i < paths.length; i++) {
    const norm = normalizePolygon(paths[i])
    if (norm) out.push(norm)
  }
  return out
}

function normalizeOptions(options = {}) {
  const wallLoops = Math.max(0, Math.floor(options.wallLoops ?? DEFAULT_WALL_LOOPS))
  const lineWidth = Number(options.lineWidth ?? DEFAULT_LINE_WIDTH)
  const firstOffset = Number(options.firstOffset ?? lineWidth * 0.5)
  const stepOffset = Number(options.stepOffset ?? lineWidth)
  const requestedCellSize = Number(options.cellSize ?? DEFAULT_CELL_SIZE)
  const maxGridDim = Math.max(DEFAULT_MIN_GRID_DIM, Math.floor(options.maxGridDim ?? DEFAULT_MAX_GRID_DIM))
  const padCells = Math.max(2, Math.floor(options.padCells ?? DEFAULT_PAD_CELLS))
  const ridgeCosMax = Number(options.ridgeCosMax ?? DEFAULT_RIDGE_COS_MAX)
  const simplifyTol = options.simplifyTol
  return {
    wallLoops,
    lineWidth,
    firstOffset,
    stepOffset,
    requestedCellSize,
    maxGridDim,
    padCells,
    ridgeCosMax,
    simplifyTol,
  }
}

function computeLayerBounds(polygons) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let segCount = 0
  for (let p = 0; p < polygons.length; p++) {
    const poly = polygons[p]
    if (!poly || poly.length < 3) continue
    segCount += poly.length
    for (let i = 0; i < poly.length; i++) {
      const x = poly[i][0]
      const y = poly[i][1]
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
    }
  }
  if (segCount === 0 || !Number.isFinite(minX)) {
    return { empty: true, minX: 0, minY: 0, maxX: 0, maxY: 0, spanX: 0, spanY: 0, segCount: 0 }
  }
  return {
    empty: false,
    minX,
    minY,
    maxX,
    maxY,
    spanX: maxX - minX,
    spanY: maxY - minY,
    segCount,
  }
}

function buildGridPlan(layerPolygons, cfg) {
  const layerBounds = new Array(layerPolygons.length)
  let maxSpanX = 0
  let maxSpanY = 0
  let totalSegments = 0

  for (let l = 0; l < layerPolygons.length; l++) {
    const b = computeLayerBounds(layerPolygons[l])
    layerBounds[l] = b
    if (!b.empty) {
      if (b.spanX > maxSpanX) maxSpanX = b.spanX
      if (b.spanY > maxSpanY) maxSpanY = b.spanY
      totalSegments += b.segCount
    }
  }

  const maxSpan = Math.max(maxSpanX, maxSpanY, 1.0)
  const usableCells = Math.max(16, cfg.maxGridDim - 2 * cfg.padCells)
  let cellSize = cfg.requestedCellSize
  if (cellSize <= 0 || !Number.isFinite(cellSize)) cellSize = DEFAULT_CELL_SIZE
  const minCellForLimit = maxSpan / usableCells
  if (cellSize < minCellForLimit) cellSize = minCellForLimit

  const margin = Math.max(cfg.padCells * cellSize, cfg.lineWidth * 1.5)
  const gridW = Math.min(cfg.maxGridDim, Math.max(DEFAULT_MIN_GRID_DIM, Math.ceil((maxSpanX + 2 * margin) / cellSize) + 2))
  const gridH = Math.min(cfg.maxGridDim, Math.max(DEFAULT_MIN_GRID_DIM, Math.ceil((maxSpanY + 2 * margin) / cellSize) + 2))

  const origins = new Array(layerPolygons.length)
  for (let l = 0; l < layerPolygons.length; l++) {
    const b = layerBounds[l]
    if (b.empty) {
      origins[l] = [0, 0]
    } else {
      const cx = 0.5 * (b.minX + b.maxX)
      const cy = 0.5 * (b.minY + b.maxY)
      origins[l] = [cx - 0.5 * gridW * cellSize, cy - 0.5 * gridH * cellSize]
    }
  }

  return {
    gridW,
    gridH,
    cellSize,
    seedRadius: cellSize * 1.5,
    ridgeMinDist: cellSize * 3.0,
    layerBounds,
    origins,
    totalSegments,
  }
}

function jfaStepSequence(gridW, gridH) {
  const maxDim = Math.max(gridW, gridH)
  let step = 1
  while (step * 2 < maxDim) step *= 2
  const steps = []
  while (step >= 1) {
    steps.push(step)
    step = step >> 1
  }
  // JFA+1: extra step=1 error-reduction pass (Rong & Tan 2007)
  steps.push(1)
  return steps
}

function closestPointOnSegment(px, py, x0, y0, x1, y1) {
  const dx = x1 - x0
  const dy = y1 - y0
  const lenSq = dx * dx + dy * dy
  let t = 0
  if (lenSq > 1e-12) {
    t = ((px - x0) * dx + (py - y0) * dy) / lenSq
    if (t < 0) t = 0
    if (t > 1) t = 1
  }
  const cx = x0 + t * dx
  const cy = y0 + t * dy
  const ex = px - cx
  const ey = py - cy
  return [cx, cy, ex * ex + ey * ey]
}

function polylineLength(pts) {
  let len = 0
  for (let i = 0; i < pts.length - 1; i++) {
    len += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1])
  }
  return len
}

// Gentle Ramer-Douglas-Peucker simplification for closed polylines (preserves corners, removes collinear grid points)
function simplifyClosedPolyline(pts, tol) {
  if (tol <= 0 || pts.length <= 5) return pts
  // Work on open ring without duplicated closing vertex
  const ring = pts.slice(0, pts.length - 1)
  const n = ring.length
  if (n <= 4) return pts

  // Pick two anchor indices farthest apart so closed ring splits cleanly
  let a = 0
  let b = Math.floor(n / 2)
  let bestD = -1
  for (let i = 1; i < n; i++) {
    const d = Math.hypot(ring[i][0] - ring[0][0], ring[i][1] - ring[0][1])
    if (d > bestD) {
      bestD = d
      b = i
    }
  }

  const rdp = (arr) => {
    if (arr.length <= 2) return arr
    const p0 = arr[0]
    const p1 = arr[arr.length - 1]
    const dx = p1[0] - p0[0]
    const dy = p1[1] - p0[1]
    const lenSq = dx * dx + dy * dy
    let maxDist = -1
    let maxIdx = 0
    for (let i = 1; i < arr.length - 1; i++) {
      let dist = 0
      if (lenSq <= 1e-12) {
        dist = Math.hypot(arr[i][0] - p0[0], arr[i][1] - p0[1])
      } else {
        const cross = Math.abs((arr[i][0] - p0[0]) * dy - (arr[i][1] - p0[1]) * dx)
        dist = cross / Math.sqrt(lenSq)
      }
      if (dist > maxDist) {
        maxDist = dist
        maxIdx = i
      }
    }
    if (maxDist > tol) {
      const left = rdp(arr.slice(0, maxIdx + 1))
      const right = rdp(arr.slice(maxIdx))
      return left.slice(0, left.length - 1).concat(right)
    }
    return [p0, p1]
  }

  const half1 = ring.slice(a, b + 1)
  const half2 = ring.slice(b).concat([ring[a]])
  const s1 = rdp(half1)
  const s2 = rdp(half2)
  const merged = s1.slice(0, s1.length - 1).concat(s2)
  if (merged.length < 4) return pts
  return merged
}

function chainEdgesToPolylines(nextEdge, edgePoint, cellSize, simplifyTol) {
  const visited = new Set()
  const polylines = []

  for (const startKey of nextEdge.keys()) {
    if (visited.has(startKey)) continue
    const loop = []
    let curr = startKey
    let closed = false
    while (curr !== undefined && !visited.has(curr)) {
      visited.add(curr)
      const pt = edgePoint.get(curr)
      if (pt) loop.push(pt)
      const nxt = nextEdge.get(curr)
      if (nxt === startKey) {
        closed = true
        break
      }
      curr = nxt
    }
    if (closed && loop.length >= 3) {
      loop.push([loop[0][0], loop[0][1]])
      const cleaned = simplifyClosedPolyline(loop, simplifyTol)
      if (cleaned.length >= 4 && polylineLength(cleaned) > cellSize * 0.5) {
        polylines.push(cleaned)
      }
    }
  }

  return polylines
}

// Marching Squares iso-contour extraction for sdf(x, y) == -offsetMm (i.e. f = sdf + offsetMm == 0).
// Every interior-crossing edge has a unique integer key, guaranteeing exact O(N) closed-loop chaining.
function extractIsoContours(sdfField, gridW, gridH, cellSize, originX, originY, offsetMm, simplifyTol) {
  const nextEdge = new Map()
  const edgePoint = new Map()

  const horizKey = (gx, gy) => 2 * (gy * gridW + gx)
  const vertKey = (gx, gy) => 2 * (gy * gridW + gx) + 1

  const interp = (a, b, va, vb) => {
    const denom = va - vb
    let t = 0.5
    if (Math.abs(denom) > 1e-12) {
      t = va / denom
      if (t < 0) t = 0
      if (t > 1) t = 1
    }
    return a + t * (b - a)
  }

  const addSegment = (fromKey, toKey, fromPt, toPt) => {
    edgePoint.set(fromKey, fromPt)
    edgePoint.set(toKey, toPt)
    nextEdge.set(fromKey, toKey)
  }

  // Case table for non-saddle masks: pairs of [fromEdge, toEdge] keeping f < 0 on the LEFT.
  const CASE_TABLE = {
    1: [[0, 3]],
    2: [[1, 0]],
    3: [[1, 3]],
    4: [[2, 1]],
    6: [[2, 0]],
    7: [[2, 3]],
    8: [[3, 2]],
    9: [[0, 2]],
    11: [[1, 2]],
    12: [[3, 1]],
    13: [[0, 1]],
    14: [[3, 0]],
  }

  for (let gy = 0; gy < gridH - 1; gy++) {
    const row0 = gy * gridW
    const row1 = (gy + 1) * gridW
    const y0 = originY + (gy + 0.5) * cellSize
    const y1 = originY + (gy + 1.5) * cellSize

    for (let gx = 0; gx < gridW - 1; gx++) {
      const v0 = sdfField[row0 + gx] + offsetMm
      const v1 = sdfField[row0 + gx + 1] + offsetMm
      const v2 = sdfField[row1 + gx + 1] + offsetMm
      const v3 = sdfField[row1 + gx] + offsetMm

      let mask = 0
      if (v0 < 0) mask |= 1
      if (v1 < 0) mask |= 2
      if (v2 < 0) mask |= 4
      if (v3 < 0) mask |= 8
      if (mask === 0 || mask === 15) continue

      let pairs = CASE_TABLE[mask]
      if (!pairs) {
        const vc = 0.25 * (v0 + v1 + v2 + v3)
        if (mask === 5) {
          if (vc < 0) {
            pairs = [[0, 1], [2, 3]]
          } else {
            pairs = [[0, 3], [2, 1]]
          }
        } else {
          // mask === 10
          if (vc < 0) {
            pairs = [[1, 2], [3, 0]]
          } else {
            pairs = [[1, 0], [3, 2]]
          }
        }
      }

      const x0 = originX + (gx + 0.5) * cellSize
      const x1 = originX + (gx + 1.5) * cellSize

      const getEdge = (e) => {
        if (e === 0) return [horizKey(gx, gy), [interp(x0, x1, v0, v1), y0]]
        if (e === 1) return [vertKey(gx + 1, gy), [x1, interp(y0, y1, v1, v2)]]
        if (e === 2) return [horizKey(gx, gy + 1), [interp(x1, x0, v2, v3), y1]]
        return [vertKey(gx, gy), [x0, interp(y1, y0, v3, v0)]]
      }

      for (let p = 0; p < pairs.length; p++) {
        const [eFrom, eTo] = pairs[p]
        const [kFrom, ptFrom] = getEdge(eFrom)
        const [kTo, ptTo] = getEdge(eTo)
        addSegment(kFrom, kTo, ptFrom, ptTo)
      }
    }
  }

  return chainEdgesToPolylines(nextEdge, edgePoint, cellSize, simplifyTol)
}

function buildLayerOutputFromSdf(sdfField, voronoiFlags, gridW, gridH, cellSize, originX, originY, cfg) {
  let minSdf = Infinity
  let maxSdf = -Infinity
  let interiorCells = 0
  const voronoiCells = []
  const totalCells = gridW * gridH

  for (let gy = 0; gy < gridH; gy++) {
    const row = gy * gridW
    const cy = originY + (gy + 0.5) * cellSize
    for (let gx = 0; gx < gridW; gx++) {
      const idx = row + gx
      const v = sdfField[idx]
      if (v < minSdf) minSdf = v
      if (v > maxSdf) maxSdf = v
      if (v < 0) interiorCells++
      if (voronoiFlags[idx] !== 0) {
        const cx = originX + (gx + 0.5) * cellSize
        voronoiCells.push({ x: cx, y: cy, radius: Math.abs(v) })
      }
    }
  }
  if (totalCells === 0 || !Number.isFinite(minSdf)) {
    minSdf = 0
    maxSdf = 0
  }

  let simplifyTol = cellSize * 0.1
  if (cfg.simplifyTol !== undefined) simplifyTol = Number(cfg.simplifyTol)

  const rings = []
  const polylines = []
  for (let w = 0; w < cfg.wallLoops; w++) {
    const offsetMm = cfg.firstOffset + w * cfg.stepOffset
    const ringLoops = extractIsoContours(sdfField, gridW, gridH, cellSize, originX, originY, offsetMm, simplifyTol)
    rings.push({ loopIndex: w, offsetMm, polylines: ringLoops })
    for (let i = 0; i < ringLoops.length; i++) polylines.push(ringLoops[i])
  }

  return {
    rings,
    polylines,
    voronoiCells,
    grid: { width: gridW, height: gridH, cellSize, originX, originY },
    sdfStats: {
      minSdf,
      maxSdf,
      interiorCells,
      voronoiCount: voronoiCells.length,
    },
  }
}

function summarizeResults(layers, engine, reason, gpuMs, cpuMs) {
  let totalPolylines = 0
  let totalLengthMm = 0
  let totalVoronoiCells = 0
  for (let l = 0; l < layers.length; l++) {
    const ly = layers[l]
    totalPolylines += ly.polylines.length
    totalVoronoiCells += ly.voronoiCells.length
    for (let i = 0; i < ly.polylines.length; i++) {
      totalLengthMm += polylineLength(ly.polylines[i])
    }
  }
  return {
    layers,
    stats: {
      engine,
      reason,
      layerCount: layers.length,
      totalPolylines,
      totalLengthMm,
      totalVoronoiCells,
      gpuMs,
      cpuMs,
    },
  }
}

function packLayerSegments(polygons) {
  const segs = []
  for (let p = 0; p < polygons.length; p++) {
    const poly = polygons[p]
    if (!poly || poly.length < 3) continue
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i]
      const b = poly[(i + 1) % poly.length]
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) <= 1e-6) continue
      segs.push(a[0], a[1], b[0], b[1])
    }
  }
  return new Float32Array(segs)
}

function runCpuSingleLayer(polygons, gridW, gridH, cellSize, originX, originY, seedRadius, ridgeMinDist, cfg) {
  const cellCount = gridW * gridH
  const segs = packLayerSegments(polygons)
  const segCount = segs.length / 4

  if (segCount === 0) {
    const sdf = new Float32Array(cellCount)
    sdf.fill(1e9)
    const vor = new Uint8Array(cellCount)
    return buildLayerOutputFromSdf(sdf, vor, gridW, gridH, cellSize, originX, originY, cfg)
  }

  // 1. Seed & Interior Init (scanline parity + AABB-culled boundary seeding — exact match to OFFSET_INIT_SHADER)
  const inside = new Uint8Array(cellCount)
  const seedX = new Float32Array(cellCount)
  const seedY = new Float32Array(cellCount)
  const seedSeg = new Uint32Array(cellCount)
  const bestDistSq = new Float32Array(cellCount)
  seedSeg.fill(OFFSET_INVALID_SEG)
  bestDistSq.fill(1e30)

  // Scanline parity (identical to +X ray-cast at each cell center)
  const rowCrossings = []
  for (let gy = 0; gy < gridH; gy++) {
    const cy = originY + (gy + 0.5) * cellSize
    rowCrossings.length = 0
    for (let s = 0; s < segCount; s++) {
      const o = s * 4
      const y0 = segs[o + 1]
      const y1 = segs[o + 3]
      const above0 = y0 > cy
      const above1 = y1 > cy
      if (above0 !== above1) {
        const x0 = segs[o]
        const x1 = segs[o + 2]
        const t = (cy - y0) / (y1 - y0)
        rowCrossings.push(x0 + t * (x1 - x0))
      }
    }
    if (rowCrossings.length === 0) continue
    rowCrossings.sort((a, b) => a - b)
    const rowBase = gy * gridW
    let ptr = 0
    const k = rowCrossings.length
    for (let gx = 0; gx < gridW; gx++) {
      const cx = originX + (gx + 0.5) * cellSize
      while (ptr < k && rowCrossings[ptr] <= cx) ptr++
      if (((k - ptr) & 1) === 1) inside[rowBase + gx] = 1
    }
  }

  // Boundary seeding within seedRadius of each segment
  const rSq = seedRadius * seedRadius
  for (let s = 0; s < segCount; s++) {
    const o = s * 4
    const x0 = segs[o]
    const y0 = segs[o + 1]
    const x1 = segs[o + 2]
    const y1 = segs[o + 3]
    const minGx = Math.max(0, Math.floor((Math.min(x0, x1) - seedRadius - originX) / cellSize))
    const maxGx = Math.min(gridW - 1, Math.ceil((Math.max(x0, x1) + seedRadius - originX) / cellSize))
    const minGy = Math.max(0, Math.floor((Math.min(y0, y1) - seedRadius - originY) / cellSize))
    const maxGy = Math.min(gridH - 1, Math.ceil((Math.max(y0, y1) + seedRadius - originY) / cellSize))

    for (let gy = minGy; gy <= maxGy; gy++) {
      const cy = originY + (gy + 0.5) * cellSize
      const rowBase = gy * gridW
      for (let gx = minGx; gx <= maxGx; gx++) {
        const cx = originX + (gx + 0.5) * cellSize
        const [px, py, dSq] = closestPointOnSegment(cx, cy, x0, y0, x1, y1)
        const idx = rowBase + gx
        if (dSq <= rSq && dSq < bestDistSq[idx]) {
          bestDistSq[idx] = dSq
          seedX[idx] = px
          seedY[idx] = py
          seedSeg[idx] = s
        }
      }
    }
  }

  // 2. JFA+1 ping-pong passes
  let inX = seedX
  let inY = seedY
  let inSeg = seedSeg
  let outX = new Float32Array(cellCount)
  let outY = new Float32Array(cellCount)
  let outSeg = new Uint32Array(cellCount)

  const steps = jfaStepSequence(gridW, gridH)
  for (let pass = 0; pass < steps.length; pass++) {
    const step = steps[pass]
    for (let gy = 0; gy < gridH; gy++) {
      const cy = originY + (gy + 0.5) * cellSize
      const rowBase = gy * gridW
      for (let gx = 0; gx < gridW; gx++) {
        const idx = rowBase + gx
        let bSeg = inSeg[idx]
        let bX = inX[idx]
        let bY = inY[idx]
        let bDistSq = 1e30
        if (bSeg !== OFFSET_INVALID_SEG) {
          const ex = cxAt(originX, gx, cellSize) - bX
          const ey = cy - bY
          bDistSq = ex * ex + ey * ey
        }
        const cx = originX + (gx + 0.5) * cellSize

        for (let dy = -1; dy <= 1; dy++) {
          const ny = gy + dy * step
          if (ny < 0 || ny >= gridH) continue
          const nRow = ny * gridW
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue
            const nx = gx + dx * step
            if (nx < 0 || nx >= gridW) continue
            const nSeg = inSeg[nRow + nx]
            if (nSeg === OFFSET_INVALID_SEG) continue
            const o = nSeg * 4
            const [px, py, dSq] = closestPointOnSegment(cx, cy, segs[o], segs[o + 1], segs[o + 2], segs[o + 3])
            if (dSq < bDistSq) {
              bDistSq = dSq
              bX = px
              bY = py
              bSeg = nSeg
            }
          }
        }

        outX[idx] = bX
        outY[idx] = bY
        outSeg[idx] = bSeg
      }
    }
    const tmpX = inX; inX = outX; outX = tmpX
    const tmpY = inY; inY = outY; outY = tmpY
    const tmpS = inSeg; inSeg = outSeg; outSeg = tmpS
  }

  // 3. SDF & Voronoi ridge pass
  const sdfField = new Float32Array(cellCount)
  const voronoiFlags = new Uint8Array(cellCount)
  const neighbors = [[1, 0], [-1, 0], [0, 1], [0, -1]]

  for (let gy = 0; gy < gridH; gy++) {
    const cy = originY + (gy + 0.5) * cellSize
    const rowBase = gy * gridW
    for (let gx = 0; gx < gridW; gx++) {
      const idx = rowBase + gx
      const seg = inSeg[idx]
      if (seg === OFFSET_INVALID_SEG) {
        sdfField[idx] = 1e9
        continue
      }
      const cx = originX + (gx + 0.5) * cellSize
      const dx = inX[idx] - cx
      const dy = inY[idx] - cy
      const dist = Math.hypot(dx, dy)
      if (inside[idx] === 1) {
        sdfField[idx] = -dist
      } else {
        sdfField[idx] = dist
      }

      if (inside[idx] === 1 && dist > cellSize * 0.5) {
        const invD = 1 / Math.max(dist, 1e-6)
        const vx = dx * invD
        const vy = dy * invD
        const minSep = Math.max(ridgeMinDist, dist * 0.75)

        for (let k = 0; k < 4; k++) {
          const nx = gx + neighbors[k][0]
          const ny = gy + neighbors[k][1]
          if (nx < 0 || nx >= gridW || ny < 0 || ny >= gridH) continue
          const nIdx = ny * gridW + nx
          if (inside[nIdx] !== 1) continue
          const nSeg = inSeg[nIdx]
          if (nSeg === OFFSET_INVALID_SEG || nSeg === seg) continue
          const sep = Math.hypot(inX[idx] - inX[nIdx], inY[idx] - inY[nIdx])
          if (sep < minSep) continue
          const ncx = originX + (nx + 0.5) * cellSize
          const ncy = originY + (ny + 0.5) * cellSize
          const ndx = inX[nIdx] - ncx
          const ndy = inY[nIdx] - ncy
          const nDist = Math.hypot(ndx, ndy)
          if (nDist > 1e-6) {
            const cosAngle = vx * (ndx / nDist) + vy * (ndy / nDist)
            if (cosAngle <= cfg.ridgeCosMax) {
              voronoiFlags[idx] = 1
              break
            }
          }
        }
      }
    }
  }

  return buildLayerOutputFromSdf(sdfField, voronoiFlags, gridW, gridH, cellSize, originX, originY, cfg)
}

function cxAt(originX, gx, cellSize) {
  return originX + (gx + 0.5) * cellSize
}

/**
 * Deterministic CPU reference implementing JFA+1 SDF + Voronoi ridge detection + Marching Squares
 * contour extraction for all requested `wallLoops`.
 * @param {Array<Array<Array<[number, number]>>>} layerPolygons
 * @param {object} [options]
 */
export function offsetLayersCpu(layerPolygons, options = {}) {
  const started = performance.now()
  const cfg = normalizeOptions(options)
  if (!layerPolygons || layerPolygons.length === 0) {
    return summarizeResults([], 'cpu', null, 0, performance.now() - started)
  }

  const plan = buildGridPlan(layerPolygons, cfg)
  const outLayers = new Array(layerPolygons.length)
  for (let l = 0; l < layerPolygons.length; l++) {
    const [originX, originY] = plan.origins[l]
    outLayers[l] = runCpuSingleLayer(
      layerPolygons[l],
      plan.gridW,
      plan.gridH,
      plan.cellSize,
      originX,
      originY,
      plan.seedRadius,
      plan.ridgeMinDist,
      cfg,
    )
  }
  return summarizeResults(outLayers, 'cpu', null, 0, performance.now() - started)
}

function writeParamsUniform(buffer, gridW, gridH, layerCount, stepSize, plan, cfg) {
  const u32 = new Uint32Array(12)
  const f32 = new Float32Array(u32.buffer)
  u32[0] = gridW
  u32[1] = gridH
  u32[2] = layerCount
  u32[3] = stepSize
  f32[4] = plan.cellSize
  f32[5] = plan.seedRadius
  f32[6] = plan.ridgeMinDist
  f32[7] = cfg.ridgeCosMax
  u32[8] = cfg.wallLoops
  f32[9] = cfg.lineWidth
  f32[10] = cfg.firstOffset
  f32[11] = cfg.stepOffset
  return u32
}

/**
 * Compile WGSL compute shaders on `device` and expose batched GPU polygon offsetting + Voronoi SDF.
 * @param {GPUDevice} device
 */
export async function makeOffsetGpu(device) {
  const compile = async (code, name) => {
    const module = device.createShaderModule({ code })
    const info = await module.getCompilationInfo()
    const failure = info.messages.find(message => message.type === 'error')
    if (failure) {
      throw new Error(`offset GPU shader ${name}: line ${failure.lineNum}: ${failure.message}`)
    }
    return module
  }

  const BINDING_TYPE = { u: 'uniform', r: 'read-only-storage', w: 'storage' }
  const layoutOf = (kinds) => device.createBindGroupLayout({
    entries: [...kinds].map((kind, binding) => ({
      binding,
      visibility: SHADER_STAGE_COMPUTE,
      buffer: { type: BINDING_TYPE[kind] },
    })),
  })
  const pipelineOf = (module, layout, entryPoint) => device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    compute: { module, entryPoint },
  })

  const initModule = await compile(OFFSET_INIT_SHADER, 'init')
  const jfaModule = await compile(OFFSET_JFA_SHADER, 'jfa')
  const sdfModule = await compile(OFFSET_SDF_SHADER, 'sdf')
  const msModule = await compile(OFFSET_MS_SHADER, 'ms')

  const initLayout = layoutOf('urrw')
  const jfaLayout = layoutOf('urrrw')
  const sdfLayout = layoutOf('urrw')
  const msLayout = layoutOf('urrwww')

  const initPipeline = pipelineOf(initModule, initLayout, 'init')
  const jfaPipeline = pipelineOf(jfaModule, jfaLayout, 'jfa')
  const sdfPipeline = pipelineOf(sdfModule, sdfLayout, 'sdfPass')
  const msPipeline = pipelineOf(msModule, msLayout, 'msPass')

  const runBatch = async (batchPolygons, batchOrigins, plan, cfg) => {
    const layerCount = batchPolygons.length
    const gridW = plan.gridW
    const gridH = plan.gridH
    const totalCells = layerCount * gridW * gridH
    const steps = jfaStepSequence(gridW, gridH)

    // Pack LayerMeta and Segments for this batch
    const metaBytes = new ArrayBuffer(layerCount * LAYER_META_BYTES)
    const metaF32 = new Float32Array(metaBytes)
    const metaU32 = new Uint32Array(metaBytes)
    const allSegs = []
    let segCursor = 0

    for (let l = 0; l < layerCount; l++) {
      const segs = packLayerSegments(batchPolygons[l])
      const count = segs.length / 4
      metaF32[l * 4] = batchOrigins[l][0]
      metaF32[l * 4 + 1] = batchOrigins[l][1]
      metaU32[l * 4 + 2] = segCursor
      metaU32[l * 4 + 3] = segCursor + count
      for (let i = 0; i < segs.length; i++) allSegs.push(segs[i])
      segCursor += count
    }

    const segFloatCount = Math.max(4, allSegs.length)
    const segArray = new Float32Array(segFloatCount)
    for (let i = 0; i < allSegs.length; i++) segArray[i] = allSegs[i]

    const createdBuffers = []
    const makeBuffer = (size, usage) => {
      const aligned = Math.max(16, Math.ceil(size / 16) * 16)
      const buf = device.createBuffer({ size: aligned, usage })
      createdBuffers.push(buf)
      return buf
    }

    const maxBindingBytes = device.limits?.maxStorageBufferBindingSize ?? 134_217_728
    const maxBufferBytes = device.limits?.maxBufferSize ?? 268_435_456
    const maxBufLimit = Math.min(maxBindingBytes, maxBufferBytes)
    const maxSegsByDevice = Math.max(1, Math.floor(maxBufLimit / MS_SEGMENT_BYTES))
    const maxVorByDevice = Math.max(1, Math.floor(maxBufLimit / VORONOI_CELL_BYTES))

    const wallCount = Math.max(1, cfg.wallLoops)
    const initialSegCap = Math.min(
      maxSegsByDevice,
      Math.max(4096, layerCount * (gridW + gridH) * wallCount * 4),
    )
    const vorCap = Math.min(
      maxVorByDevice,
      Math.max(4096, Math.min(262144, layerCount * (gridW + gridH) * 2)),
    )

    const gpuStart = performance.now()
    try {
      const layersBuf = makeBuffer(metaBytes.byteLength, BUFFER.STORAGE | BUFFER.COPY_DST)
      const segmentsBuf = makeBuffer(segArray.byteLength, BUFFER.STORAGE | BUFFER.COPY_DST)
      const jfaBufA = makeBuffer(totalCells * JFA_CELL_BYTES, BUFFER.STORAGE)
      const jfaBufB = makeBuffer(totalCells * JFA_CELL_BYTES, BUFFER.STORAGE)
      const sdfBuf = makeBuffer(totalCells * SDF_CELL_BYTES, BUFFER.STORAGE)
      const countersBuf = makeBuffer(MS_COUNTERS_BYTES, BUFFER.STORAGE | BUFFER.COPY_SRC | BUFFER.COPY_DST)
      const countersStaging = makeBuffer(MS_COUNTERS_BYTES, BUFFER.MAP_READ | BUFFER.COPY_DST)
      let msSegBuf = makeBuffer(initialSegCap * MS_SEGMENT_BYTES, BUFFER.STORAGE | BUFFER.COPY_SRC)
      const voronoiBuf = makeBuffer(vorCap * VORONOI_CELL_BYTES, BUFFER.STORAGE | BUFFER.COPY_SRC)

      device.queue.writeBuffer(layersBuf, 0, metaBytes)
      device.queue.writeBuffer(segmentsBuf, 0, segArray)

      const makeUniformBuf = (stepSize) => {
        const buf = makeBuffer(PARAMS_BYTES, BUFFER.UNIFORM | BUFFER.COPY_DST)
        const words = writeParamsUniform(buf, gridW, gridH, layerCount, stepSize, plan, cfg)
        device.queue.writeBuffer(buf, 0, words)
        return buf
      }

      const initParamsBuf = makeUniformBuf(0)
      const stepUniforms = steps.map(step => makeUniformBuf(step))

      const groupsX = Math.ceil(gridW / OFFSET_WORKGROUP_SIZE)
      const groupsY = Math.ceil(gridH / OFFSET_WORKGROUP_SIZE)
      const msGroupsX = Math.ceil(Math.max(1, gridW - 1) / OFFSET_WORKGROUP_SIZE)
      const msGroupsY = Math.ceil(Math.max(1, gridH - 1) / OFFSET_WORKGROUP_SIZE)

      const encodeMsPass = (enc, targetSegBuf) => {
        enc.clearBuffer(countersBuf)
        const bg = device.createBindGroup({
          layout: msLayout,
          entries: [
            { binding: 0, resource: { buffer: initParamsBuf } },
            { binding: 1, resource: { buffer: layersBuf } },
            { binding: 2, resource: { buffer: sdfBuf } },
            { binding: 3, resource: { buffer: countersBuf } },
            { binding: 4, resource: { buffer: targetSegBuf } },
            { binding: 5, resource: { buffer: voronoiBuf } },
          ],
        })
        const pass = enc.beginComputePass()
        pass.setPipeline(msPipeline)
        pass.setBindGroup(0, bg)
        pass.dispatchWorkgroups(msGroupsX, msGroupsY, layerCount)
        pass.end()
        enc.copyBufferToBuffer(countersBuf, 0, countersStaging, 0, MS_COUNTERS_BYTES)
      }

      const encoder = device.createCommandEncoder()

      // Pass 1: Seed & Interior Init
      {
        const bg = device.createBindGroup({
          layout: initLayout,
          entries: [
            { binding: 0, resource: { buffer: initParamsBuf } },
            { binding: 1, resource: { buffer: layersBuf } },
            { binding: 2, resource: { buffer: segmentsBuf } },
            { binding: 3, resource: { buffer: jfaBufA } },
          ],
        })
        const pass = encoder.beginComputePass()
        pass.setPipeline(initPipeline)
        pass.setBindGroup(0, bg)
        pass.dispatchWorkgroups(groupsX, groupsY, layerCount)
        pass.end()
      }

      // Pass 2: JFA+1 Ping-Pong
      let readBuf = jfaBufA
      let writeBuf = jfaBufB
      for (let i = 0; i < steps.length; i++) {
        const bg = device.createBindGroup({
          layout: jfaLayout,
          entries: [
            { binding: 0, resource: { buffer: stepUniforms[i] } },
            { binding: 1, resource: { buffer: layersBuf } },
            { binding: 2, resource: { buffer: segmentsBuf } },
            { binding: 3, resource: { buffer: readBuf } },
            { binding: 4, resource: { buffer: writeBuf } },
          ],
        })
        const pass = encoder.beginComputePass()
        pass.setPipeline(jfaPipeline)
        pass.setBindGroup(0, bg)
        pass.dispatchWorkgroups(groupsX, groupsY, layerCount)
        pass.end()
        const tmp = readBuf
        readBuf = writeBuf
        writeBuf = tmp
      }

      // Pass 3: SDF + Offset Mask + Voronoi Ridge
      {
        const bg = device.createBindGroup({
          layout: sdfLayout,
          entries: [
            { binding: 0, resource: { buffer: initParamsBuf } },
            { binding: 1, resource: { buffer: layersBuf } },
            { binding: 2, resource: { buffer: readBuf } },
            { binding: 3, resource: { buffer: sdfBuf } },
          ],
        })
        const pass = encoder.beginComputePass()
        pass.setPipeline(sdfPipeline)
        pass.setBindGroup(0, bg)
        pass.dispatchWorkgroups(groupsX, groupsY, layerCount)
        pass.end()
      }

      // Pass 4: GPU Marching Squares + Compacted Segment & Voronoi Output
      encodeMsPass(encoder, msSegBuf)
      device.queue.submit([encoder.finish()])
      await device.queue.onSubmittedWorkDone()

      await countersStaging.mapAsync(MAP_MODE_READ)
      let cWords = new Uint32Array(countersStaging.getMappedRange(0, MS_COUNTERS_BYTES))
      let segCount = cWords[0]
      let overflow = cWords[1]
      let voronoiCount = cWords[2]
      countersStaging.unmap()

      // Auto-retry ONLY msPass once with exact segCount if initial segment buffer overflowed
      if (overflow !== 0 && segCount > initialSegCap) {
        const retryCap = Math.min(maxSegsByDevice, segCount)
        msSegBuf = makeBuffer(retryCap * MS_SEGMENT_BYTES, BUFFER.STORAGE | BUFFER.COPY_SRC)
        const retryEnc = device.createCommandEncoder()
        encodeMsPass(retryEnc, msSegBuf)
        device.queue.submit([retryEnc.finish()])
        await device.queue.onSubmittedWorkDone()

        await countersStaging.mapAsync(MAP_MODE_READ)
        cWords = new Uint32Array(countersStaging.getMappedRange(0, MS_COUNTERS_BYTES))
        segCount = Math.min(cWords[0], retryCap)
        overflow = cWords[1]
        voronoiCount = cWords[2]
        countersStaging.unmap()
      }

      const readSegCount = Math.min(segCount, maxSegsByDevice)
      const readVorCount = Math.min(voronoiCount, vorCap)

      let segStaging = null
      let vorStaging = null
      if (readSegCount > 0 || readVorCount > 0) {
        const readEnc = device.createCommandEncoder()
        if (readSegCount > 0) {
          const bytes = readSegCount * MS_SEGMENT_BYTES
          segStaging = makeBuffer(bytes, BUFFER.MAP_READ | BUFFER.COPY_DST)
          readEnc.copyBufferToBuffer(msSegBuf, 0, segStaging, 0, bytes)
        }
        if (readVorCount > 0) {
          const bytes = readVorCount * VORONOI_CELL_BYTES
          vorStaging = makeBuffer(bytes, BUFFER.MAP_READ | BUFFER.COPY_DST)
          readEnc.copyBufferToBuffer(voronoiBuf, 0, vorStaging, 0, bytes)
        }
        device.queue.submit([readEnc.finish()])
        await device.queue.onSubmittedWorkDone()
      }

      // Per-(layer, wallLoop) edge maps for O(N) exact closed-loop chaining
      const layerMaps = new Array(layerCount)
      const layerVoronoi = new Array(layerCount)
      for (let l = 0; l < layerCount; l++) {
        const ringMaps = new Array(cfg.wallLoops)
        for (let w = 0; w < cfg.wallLoops; w++) {
          ringMaps[w] = { nextEdge: new Map(), edgePoint: new Map() }
        }
        layerMaps[l] = ringMaps
        layerVoronoi[l] = []
      }

      if (segStaging) {
        const bytes = readSegCount * MS_SEGMENT_BYTES
        await segStaging.mapAsync(MAP_MODE_READ)
        const mapped = segStaging.getMappedRange(0, bytes)
        const f32 = new Float32Array(mapped)
        const u32 = new Uint32Array(mapped)
        for (let i = 0; i < readSegCount; i++) {
          const o = i * 8
          const l = u32[o + 4]
          const w = u32[o + 5]
          if (l >= layerCount || w >= cfg.wallLoops) continue
          const kFrom = u32[o + 6]
          const kTo = u32[o + 7]
          const rm = layerMaps[l][w]
          rm.edgePoint.set(kFrom, [f32[o], f32[o + 1]])
          rm.edgePoint.set(kTo, [f32[o + 2], f32[o + 3]])
          rm.nextEdge.set(kFrom, kTo)
        }
        segStaging.unmap()
      }

      if (vorStaging) {
        const bytes = readVorCount * VORONOI_CELL_BYTES
        await vorStaging.mapAsync(MAP_MODE_READ)
        const mapped = vorStaging.getMappedRange(0, bytes)
        const f32 = new Float32Array(mapped)
        const u32 = new Uint32Array(mapped)
        for (let i = 0; i < readVorCount; i++) {
          const o = i * 4
          const l = u32[o + 3]
          if (l >= layerCount) continue
          layerVoronoi[l].push({ x: f32[o], y: f32[o + 1], radius: f32[o + 2] })
        }
        vorStaging.unmap()
      }

      const gpuMs = performance.now() - gpuStart

      let simplifyTol = plan.cellSize * 0.1
      if (cfg.simplifyTol !== undefined) simplifyTol = Number(cfg.simplifyTol)

      const batchOut = new Array(layerCount)
      for (let l = 0; l < layerCount; l++) {
        const rings = []
        const polylines = []
        for (let w = 0; w < cfg.wallLoops; w++) {
          const offsetMm = cfg.firstOffset + w * cfg.stepOffset
          const rm = layerMaps[l][w]
          const ringLoops = chainEdgesToPolylines(rm.nextEdge, rm.edgePoint, plan.cellSize, simplifyTol)
          rings.push({ loopIndex: w, offsetMm, polylines: ringLoops })
          for (let i = 0; i < ringLoops.length; i++) polylines.push(ringLoops[i])
        }
        const vCells = layerVoronoi[l]
        batchOut[l] = {
          rings,
          polylines,
          voronoiCells: vCells,
          grid: {
            width: gridW,
            height: gridH,
            cellSize: plan.cellSize,
            originX: batchOrigins[l][0],
            originY: batchOrigins[l][1],
          },
          sdfStats: {
            minSdf: 0,
            maxSdf: 0,
            interiorCells: 0,
            voronoiCount: vCells.length,
          },
        }
      }

      return { batchOut, gpuMs }
    } finally {
      for (let i = 0; i < createdBuffers.length; i++) {
        createdBuffers[i].destroy()
      }
    }
  }

  const offsetLayers = async (layerPolygons, options = {}) => {
    const started = performance.now()
    const cfg = normalizeOptions(options)
    if (!layerPolygons || layerPolygons.length === 0) {
      return summarizeResults([], 'gpu', null, 0, 0)
    }

    const plan = buildGridPlan(layerPolygons, cfg)
    const planeCells = plan.gridW * plan.gridH
    const maxBindingBytes = device.limits?.maxStorageBufferBindingSize ?? 134_217_728
    const maxBufferBytes = device.limits?.maxBufferSize ?? 268_435_456
    const maxCellsByDevice = Math.floor(Math.min(maxBindingBytes, maxBufferBytes) / SDF_CELL_BYTES)
    const maxBatchCells = Math.min(DEFAULT_MAX_BATCH_CELLS, maxCellsByDevice)
    const layersPerBatch = Math.max(1, Math.min(65535, Math.floor(maxBatchCells / Math.max(1, planeCells))))

    const allOut = []
    let totalGpuMs = 0
    for (let start = 0; start < layerPolygons.length; start += layersPerBatch) {
      const end = Math.min(layerPolygons.length, start + layersPerBatch)
      const batchPolys = layerPolygons.slice(start, end)
      const batchOrigins = plan.origins.slice(start, end)
      const { batchOut, gpuMs } = await runBatch(batchPolys, batchOrigins, plan, cfg)
      totalGpuMs += gpuMs
      for (let i = 0; i < batchOut.length; i++) allOut.push(batchOut[i])
    }

    const totalMs = performance.now() - started
    return summarizeResults(allOut, 'gpu', null, totalGpuMs, Math.max(0, totalMs - totalGpuMs))
  }

  const dispose = () => {}
  return { offsetLayers, dispose }
}

function normalizeInputLayers(layers) {
  if (!Array.isArray(layers)) return { layerPolygons: [], layerZ: [] }
  const layerPolygons = new Array(layers.length)
  const layerZ = new Array(layers.length)
  for (let i = 0; i < layers.length; i++) {
    const entry = layers[i]
    if (Array.isArray(entry)) {
      layerPolygons[i] = extractOuterContoursFromPaths(entry)
      layerZ[i] = null
    } else if (entry && entry.polygons) {
      layerPolygons[i] = extractOuterContoursFromPaths(entry.polygons)
      layerZ[i] = entry.z ?? null
    } else if (entry && entry.paths) {
      layerPolygons[i] = extractOuterContoursFromPaths(entry.paths)
      layerZ[i] = entry.z ?? null
    } else {
      layerPolygons[i] = []
      layerZ[i] = null
    }
  }
  return { layerPolygons, layerZ }
}

function attachLayerZ(result, layerZ) {
  for (let i = 0; i < result.layers.length; i++) {
    if (layerZ[i] !== null && layerZ[i] !== undefined) {
      result.layers[i].z = layerZ[i]
    }
  }
  return result
}

/**
 * Generate perimeter offsets & Voronoi SDF for a list of layers.
 * Uses WebGPU when `device` is supplied, and falls back cleanly to CPU on absence or error.
 * @param {{ layers: Array<object|Array>, device?: GPUDevice|null, options?: object }} args
 */
export async function generateOffsets({ layers, device = null, options = {} }) {
  const { layerPolygons, layerZ } = normalizeInputLayers(layers)

  if (!device && !options.offsetGpu) {
    const cpuRes = offsetLayersCpu(layerPolygons, options)
    cpuRes.stats.reason = 'no WebGPU device supplied'
    return attachLayerZ(cpuRes, layerZ)
  }

  try {
    let gpuEngine = options.offsetGpu ?? null
    let owned = false
    if (!gpuEngine) {
      gpuEngine = await makeOffsetGpu(device)
      owned = true
    }
    try {
      const gpuRes = await gpuEngine.offsetLayers(layerPolygons, options)
      return attachLayerZ(gpuRes, layerZ)
    } finally {
      if (owned) gpuEngine.dispose()
    }
  } catch (err) {
    const reason = err?.message ?? String(err)
    const cpuRes = offsetLayersCpu(layerPolygons, options)
    cpuRes.stats.reason = `GPU offset failed (${reason}); fell back to CPU`
    return attachLayerZ(cpuRes, layerZ)
  }
}
