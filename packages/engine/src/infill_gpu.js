// GPU-accelerated parallel scanline infill line-polygon clipping across all layers.
//
// Operates on closed boundary polygons extracted from `slicer_core.js`'s stride-8 Float32Array
//  `layer.paths` ([x0, y0, z0, enc, x1, y1, z1, enc], role = enc & 15, wall role = 1) or on generic
//  `Array<Array<[x, y]>>` polygon lists.
//
// Supports rectilinear (0°/90° alternating by layer), grid (0° + 90°), and triangles (0°/60°/120°).
// Takes its GPUDevice from the caller and falls back cleanly to the deterministic CPU reference
//  when `device` is null or raises an error.
import { INFILL_CLIP_SHADER, INFILL_WORKGROUP_SIZE } from './infill_gpu_shaders.js'

// Numeric WebGPU constants (named globals exist in browsers/workers, not on bare Node globalThis).
const BUFFER = { MAP_READ: 0x1, COPY_SRC: 0x4, COPY_DST: 0x8, UNIFORM: 0x40, STORAGE: 0x80 }
const SHADER_STAGE_COMPUTE = 0x4
const MAP_MODE_READ = 0x1
const MAX_WORKGROUPS_PER_DIMENSION = 65535

const STRIDE = 8
const ROLE_MASK = 15
const ROLE_WALL = 1
const CONTINUITY_EPS = 1e-3
const CLOSED_EPS = 1e-3
const MIN_AREA_EPS = 1e-6

const DEFAULT_DENSITY = 0.15
const DEFAULT_LINE_WIDTH = 0.42
const DEFAULT_PATTERN = 'rectilinear'
const DEFAULT_MIN_SEG_LEN = 1e-4

const SCAN_TASK_BYTES = 32
const EDGE_BYTES = 16
const OUT_SEGMENT_BYTES = 32
const COUNTERS_BYTES = 16
const PARAMS_BYTES = 16

const PATTERN_CONFIG = Object.freeze({
  rectilinear: { familyCount: 1 },
  grid: { familyCount: 2 },
  triangles: { familyCount: 3 },
})

function isTypedPathArray(paths) {
  return paths instanceof Float32Array || paths instanceof Float64Array
}

function signedArea(poly) {
  let sum = 0
  const n = poly.length
  for (let i = 0; i < n; i++) {
    const a = poly[i]
    const b = poly[(i + 1) % n]
    sum += a[0] * b[1] - b[0] * a[1]
  }
  return 0.5 * sum
}

function pointInPolygon(px, py, poly) {
  let inside = false
  const n = poly.length
  for (let i = 0, j = n - 1; i < n; j = i, i++) {
    const xi = poly[i][0]
    const yi = poly[i][1]
    const xj = poly[j][0]
    const yj = poly[j][1]
    const crosses = ((yi <= py) && (yj > py)) || ((yj <= py) && (yi > py))
    if (crosses) {
      const xHit = xi + ((py - yi) / (yj - yi)) * (xj - xi)
      if (px < xHit) inside = !inside
    }
  }
  return inside
}

function normalizeGenericPolygons(rawPolys) {
  const result = []
  for (let p = 0; p < rawPolys.length; p++) {
    const raw = rawPolys[p]
    if (!raw || raw.length < 3) continue
    const pts = []
    for (let i = 0; i < raw.length; i++) {
      const pt = raw[i]
      if (Array.isArray(pt)) {
        pts.push([Number(pt[0]), Number(pt[1])])
      } else {
        pts.push([Number(pt.x), Number(pt.y)])
      }
    }
    if (pts.length >= 2) {
      const first = pts[0]
      const last = pts[pts.length - 1]
      if (Math.hypot(last[0] - first[0], last[1] - first[1]) <= CLOSED_EPS) {
        pts.pop()
      }
    }
    if (pts.length >= 3) result.push(pts)
  }
  return result
}

// Keep the infill-bounding perimeter from concentric wall stacks:
//   - For outer wall stacks (positive/CCW signed area): keep only the innermost positive loop
//     (no direct positive child), which is the perimeter directly enclosing the infill region.
//   - For hole wall stacks (negative/CW signed area): keep only the outermost negative loop
//     (parent is not negative), which is the hole perimeter directly bounding the infill region.
function filterConcentricWallLoops(loops) {
  if (loops.length <= 1) return loops
  const items = []
  for (let i = 0; i < loops.length; i++) {
    const area = signedArea(loops[i])
    if (Math.abs(area) < MIN_AREA_EPS) continue
    items.push({ poly: loops[i], area, absArea: Math.abs(area), parent: -1, hasPositiveChild: false })
  }
  if (items.length <= 1) return items.map(it => it.poly)

  // Largest area first so every containing parent has a smaller index than its children
  items.sort((a, b) => b.absArea - a.absArea)

  for (let i = 1; i < items.length; i++) {
    const probe = items[i].poly[0]
    // Walk backwards from i - 1 (smallest area >= items[i]) to find immediate containing parent
    for (let p = i - 1; p >= 0; p--) {
      if (pointInPolygon(probe[0], probe[1], items[p].poly)) {
        items[i].parent = p
        if (items[i].area > 0) items[p].hasPositiveChild = true
        break
      }
    }
  }

  const kept = []
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (it.area > 0) {
      if (!it.hasPositiveChild) kept.push(it.poly)
    } else {
      const parentIsNeg = it.parent >= 0 && items[it.parent].area < 0
      if (!parentIsNeg) kept.push(it.poly)
    }
  }
  return kept
}

/**
 * Extract closed boundary polygons from a stride-8 Float32Array `layer.paths` (or normalize generic polygons).
 * @param {Float32Array|Float64Array|Array<Array<[number, number]>>} paths
 * @returns {Array<Array<[number, number]>>}
 */
export function extractInfillRegionsFromPaths(paths) {
  if (!paths || paths.length === 0) return []
  if (!isTypedPathArray(paths)) {
    return normalizeGenericPolygons(paths)
  }

  const segCount = Math.floor(paths.length / STRIDE)
  const loops = []
  let current = null

  const finishLoop = () => {
    if (!current) return
    const pts = current.pts
    if (pts.length >= 3) {
      const first = pts[0]
      const endX = current.endX
      const endY = current.endY
      if (Math.hypot(endX - first[0], endY - first[1]) <= CLOSED_EPS) {
        loops.push(pts)
      }
    }
    current = null
  }

  for (let s = 0; s < segCount; s++) {
    const k = s * STRIDE
    const role = paths[k + 3] & ROLE_MASK
    if (role !== ROLE_WALL) {
      finishLoop()
      continue
    }
    const x0 = paths[k]
    const y0 = paths[k + 1]
    const x1 = paths[k + 4]
    const y1 = paths[k + 5]

    let continues = false
    if (current) {
      if (Math.hypot(x0 - current.endX, y0 - current.endY) <= CONTINUITY_EPS) {
        continues = true
      }
    }

    if (continues) {
      current.pts.push([x0, y0])
      current.endX = x1
      current.endY = y1
    } else {
      finishLoop()
      current = {
        pts: [[x0, y0]],
        endX: x1,
        endY: y1,
      }
    }
  }
  finishLoop()
  return filterConcentricWallLoops(loops)
}

function normalizeOptions(options = {}) {
  const density = options.density ?? DEFAULT_DENSITY
  const lineWidth = options.lineWidth ?? DEFAULT_LINE_WIDTH
  const pattern = options.pattern ?? DEFAULT_PATTERN
  const minSegLen = options.minSegLen ?? DEFAULT_MIN_SEG_LEN
  const layerIndex = options.layerIndex ?? 0
  if (!PATTERN_CONFIG[pattern]) {
    throw new Error(`unknown infill pattern: ${pattern}`)
  }
  return { density, lineWidth, pattern, minSegLen, layerIndex }
}

function patternAnglesForLayer(pattern, layerIndex) {
  if (pattern === 'rectilinear') {
    if (layerIndex % 2 === 0) return [0]
    return [Math.PI / 2]
  }
  if (pattern === 'grid') {
    return [0, Math.PI / 2]
  }
  return [0, Math.PI / 3, (2 * Math.PI) / 3]
}

function patternSpacing(pattern, density, lineWidth) {
  if (density <= 0 || lineWidth <= 0) return 0
  const clampedDensity = Math.min(1, density)
  const familyCount = PATTERN_CONFIG[pattern].familyCount
  return (familyCount * lineWidth) / clampedDensity
}

function extractEdges(polygons) {
  const edges = []
  for (let p = 0; p < polygons.length; p++) {
    const poly = polygons[p]
    const n = poly.length
    if (n < 3) continue
    for (let i = 0; i < n; i++) {
      const a = poly[i]
      const b = poly[(i + 1) % n]
      edges.push(a[0], a[1], b[0], b[1])
    }
  }
  return edges
}

function scanlinePositions(edges, cosT, sinT, spacing) {
  if (edges.length === 0 || spacing <= 0) return []
  let vMin = Infinity
  let vMax = -Infinity
  for (let i = 0; i < edges.length; i += 4) {
    const ax = edges[i]
    const ay = edges[i + 1]
    const v = -ax * sinT + ay * cosT
    if (v < vMin) vMin = v
    if (v > vMax) vMax = v
  }
  if (!Number.isFinite(vMin) || vMax <= vMin) return []
  const kStart = Math.ceil(vMin / spacing - 0.5)
  const kEnd = Math.floor(vMax / spacing - 0.5)
  const positions = []
  for (let k = kStart; k <= kEnd; k++) {
    const v = (k + 0.5) * spacing
    if (v > vMin && v < vMax) {
      positions.push(v)
    }
  }
  return positions
}

/**
 * Exact CPU reference scanline infill clipper for one layer's polygons.
 * @param {Array<Array<[number, number]>>} layerPolygons
 * @param {{ density?: number, lineWidth?: number, pattern?: 'rectilinear'|'grid'|'triangles', layerIndex?: number, minSegLen?: number }} [options]
 * @returns {Array<{ x0: number, y0: number, x1: number, y1: number }>}
 */
export function clipInfillCpu(layerPolygons, options = {}) {
  const opts = normalizeOptions(options)
  if (!layerPolygons || layerPolygons.length === 0) return []
  const spacing = patternSpacing(opts.pattern, opts.density, opts.lineWidth)
  if (spacing <= 0) return []

  const edges = extractEdges(layerPolygons)
  if (edges.length === 0) return []

  const angles = patternAnglesForLayer(opts.pattern, opts.layerIndex)
  const segments = []
  const hits = []

  for (let a = 0; a < angles.length; a++) {
    const theta = angles[a]
    const cosT = Math.cos(theta)
    const sinT = Math.sin(theta)
    const lines = scanlinePositions(edges, cosT, sinT, spacing)

    for (let li = 0; li < lines.length; li++) {
      const lineV = lines[li]
      hits.length = 0

      for (let e = 0; e < edges.length; e += 4) {
        const ax = edges[e]
        const ay = edges[e + 1]
        const bx = edges[e + 2]
        const by = edges[e + 3]
        const va = -ax * sinT + ay * cosT
        const vb = -bx * sinT + by * cosT
        const crossesUp = va <= lineV && vb > lineV
        const crossesDown = vb <= lineV && va > lineV
        if (crossesUp || crossesDown) {
          const ua = ax * cosT + ay * sinT
          const ub = bx * cosT + by * sinT
          const t = (lineV - va) / (vb - va)
          hits.push(ua + t * (ub - ua))
        }
      }

      if (hits.length < 2) continue
      // Insertion sort matching GPU shader
      for (let i = 1; i < hits.length; i++) {
        const key = hits[i]
        let j = i
        while (j > 0 && hits[j - 1] > key) {
          hits[j] = hits[j - 1]
          j--
        }
        hits[j] = key
      }

      const pairCount = Math.floor(hits.length / 2)
      for (let p = 0; p < pairCount; p++) {
        const u0 = hits[p * 2]
        const u1 = hits[p * 2 + 1]
        if (u1 - u0 > opts.minSegLen) {
          segments.push({
            x0: u0 * cosT - lineV * sinT,
            y0: u0 * sinT + lineV * cosT,
            x1: u1 * cosT - lineV * sinT,
            y1: u1 * sinT + lineV * cosT,
          })
        }
      }
    }
  }
  return segments
}

function segmentsLength(segments) {
  let total = 0
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i]
    total += Math.hypot(s.x1 - s.x0, s.y1 - s.y0)
  }
  return total
}

function buildGpuBatch(layerPolygonsList, opts) {
  const spacing = patternSpacing(opts.pattern, opts.density, opts.lineWidth)
  const edgeFloats = []
  const tasks = []

  for (let layerIdx = 0; layerIdx < layerPolygonsList.length; layerIdx++) {
    const polys = layerPolygonsList[layerIdx]
    if (!polys || polys.length === 0 || spacing <= 0) continue
    const layerEdges = extractEdges(polys)
    if (layerEdges.length === 0) continue

    const edgeStart = edgeFloats.length / 4
    const edgeCount = layerEdges.length / 4
    for (let i = 0; i < layerEdges.length; i++) {
      edgeFloats.push(layerEdges[i])
    }

    const angles = patternAnglesForLayer(opts.pattern, layerIdx)
    for (let a = 0; a < angles.length; a++) {
      const theta = angles[a]
      const cosT = Math.cos(theta)
      const sinT = Math.sin(theta)
      const lines = scanlinePositions(layerEdges, cosT, sinT, spacing)
      for (let li = 0; li < lines.length; li++) {
        tasks.push({ layerIdx, edgeStart, edgeCount, lineV: lines[li], cosT, sinT })
      }
    }
  }

  return { edgeFloats, tasks }
}

function packTasksBuffer(tasks) {
  const buf = new ArrayBuffer(Math.max(1, tasks.length) * SCAN_TASK_BYTES)
  const u32 = new Uint32Array(buf)
  const f32 = new Float32Array(buf)
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i]
    const base = i * 8
    u32[base] = t.layerIdx
    u32[base + 1] = t.edgeStart
    u32[base + 2] = t.edgeCount
    u32[base + 3] = 0
    f32[base + 4] = t.lineV
    f32[base + 5] = t.cosT
    f32[base + 6] = t.sinT
    f32[base + 7] = 0
  }
  return buf
}

function packParamsBuffer(taskCount, maxSegments, strideX, minSegLen) {
  const buf = new ArrayBuffer(PARAMS_BYTES)
  const u32 = new Uint32Array(buf)
  const f32 = new Float32Array(buf)
  u32[0] = taskCount
  u32[1] = maxSegments
  u32[2] = strideX
  f32[3] = minSegLen
  return buf
}

/**
 * Compile the WGSL scanline infill clipping shader on `device` and return a reusable runner.
 * @param {GPUDevice} device
 * @returns {Promise<{ clipLayers(layerPolygonsList: Array<Array<Array<[number, number]>>>, options?: object): Promise<object>, dispose(): void }>}
 */
export async function makeInfillGpu(device) {
  const module = device.createShaderModule({ code: INFILL_CLIP_SHADER })
  const info = await module.getCompilationInfo()
  const failure = info.messages.find(message => message.type === 'error')
  if (failure) {
    throw new Error(`infill GPU shader: line ${failure.lineNum}: ${failure.message}`)
  }

  const BINDING_TYPE = { u: 'uniform', r: 'read-only-storage', w: 'storage' }
  const layout = device.createBindGroupLayout({
    entries: [...'urrww'].map((kind, binding) => ({
      binding,
      visibility: SHADER_STAGE_COMPUTE,
      buffer: { type: BINDING_TYPE[kind] },
    })),
  })
  const pipeline = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    compute: { module, entryPoint: 'clipInfill' },
  })

  const runPass = async (edgeData, taskData, taskCount, maxSegments, minSegLen) => {
    const outBytes = Math.max(OUT_SEGMENT_BYTES, maxSegments * OUT_SEGMENT_BYTES)
    const maxBinding = device.limits?.maxStorageBufferBindingSize ?? (128 * 1024 * 1024)
    const maxBuf = device.limits?.maxBufferSize ?? (256 * 1024 * 1024)
    if (outBytes > maxBinding || outBytes > maxBuf) {
      return { ok: false, reason: `output buffer (${outBytes} bytes) exceeds device limit` }
    }

    let groupsX = Math.ceil(taskCount / INFILL_WORKGROUP_SIZE)
    let groupsY = 1
    if (groupsX > MAX_WORKGROUPS_PER_DIMENSION) {
      groupsY = Math.ceil(groupsX / MAX_WORKGROUPS_PER_DIMENSION)
      groupsX = MAX_WORKGROUPS_PER_DIMENSION
    }
    const strideX = groupsX * INFILL_WORKGROUP_SIZE

    const toDestroy = []
    const createBuf = (size, usage) => {
      const aligned = Math.max(16, Math.ceil(size / 16) * 16)
      const buf = device.createBuffer({ size: aligned, usage })
      toDestroy.push(buf)
      return buf
    }

    try {
      const paramsBuf = createBuf(PARAMS_BYTES, BUFFER.UNIFORM | BUFFER.COPY_DST)
      const tasksBuf = createBuf(taskData.byteLength, BUFFER.STORAGE | BUFFER.COPY_DST)
      const edgesBuf = createBuf(Math.max(EDGE_BYTES, edgeData.byteLength), BUFFER.STORAGE | BUFFER.COPY_DST)
      const countersBuf = createBuf(COUNTERS_BYTES, BUFFER.STORAGE | BUFFER.COPY_SRC | BUFFER.COPY_DST)
      const outBuf = createBuf(outBytes, BUFFER.STORAGE | BUFFER.COPY_SRC)
      const countersStaging = createBuf(COUNTERS_BYTES, BUFFER.MAP_READ | BUFFER.COPY_DST)

      device.queue.writeBuffer(paramsBuf, 0, packParamsBuffer(taskCount, maxSegments, strideX, minSegLen))
      device.queue.writeBuffer(tasksBuf, 0, taskData)
      device.queue.writeBuffer(edgesBuf, 0, edgeData)
      device.queue.writeBuffer(countersBuf, 0, new Uint32Array(4))

      const bindGroup = device.createBindGroup({
        layout,
        entries: [
          { binding: 0, resource: { buffer: paramsBuf } },
          { binding: 1, resource: { buffer: tasksBuf } },
          { binding: 2, resource: { buffer: edgesBuf } },
          { binding: 3, resource: { buffer: countersBuf } },
          { binding: 4, resource: { buffer: outBuf } },
        ],
      })

      const encoder = device.createCommandEncoder()
      const pass = encoder.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, bindGroup)
      pass.dispatchWorkgroups(groupsX, groupsY)
      pass.end()
      encoder.copyBufferToBuffer(countersBuf, 0, countersStaging, 0, COUNTERS_BYTES)
      device.queue.submit([encoder.finish()])
      await device.queue.onSubmittedWorkDone()

      await countersStaging.mapAsync(MAP_MODE_READ)
      const counterWords = new Uint32Array(countersStaging.getMappedRange(), 0, 4)
      const segmentCount = counterWords[0]
      const segOverflow = counterWords[1]
      const hitOverflow = counterWords[2]
      countersStaging.unmap()

      if (hitOverflow > 0) {
        return { ok: false, overflow: 'hits', reason: 'scanline exceeded GPU max intersections (64)' }
      }
      if (segOverflow > 0) {
        return { ok: false, overflow: 'segments', neededSegments: segmentCount, reason: `output buffer overflow (${segmentCount} > ${maxSegments})` }
      }
      if (segmentCount === 0) {
        return { ok: true, rawSegments: null, segmentCount: 0 }
      }

      const readBytes = segmentCount * OUT_SEGMENT_BYTES
      const outStaging = createBuf(readBytes, BUFFER.MAP_READ | BUFFER.COPY_DST)
      const readEncoder = device.createCommandEncoder()
      readEncoder.copyBufferToBuffer(outBuf, 0, outStaging, 0, readBytes)
      device.queue.submit([readEncoder.finish()])
      await outStaging.mapAsync(MAP_MODE_READ)
      const mapped = outStaging.getMappedRange(0, readBytes)
      const copyBuf = mapped.slice(0)
      outStaging.unmap()

      return { ok: true, rawSegments: copyBuf, segmentCount }
    } finally {
      for (const buf of toDestroy) buf.destroy()
    }
  }

  const clipLayers = async (layerPolygonsList, options = {}) => {
    const opts = normalizeOptions(options)
    const layerCount = layerPolygonsList.length
    const emptyResult = () => {
      const segmentsByLayer = new Array(layerCount)
      for (let i = 0; i < layerCount; i++) segmentsByLayer[i] = []
      return { ok: true, segmentsByLayer, totalSegments: 0, gpuMs: 0 }
    }
    if (layerCount === 0) return emptyResult()

    const { edgeFloats, tasks } = buildGpuBatch(layerPolygonsList, opts)
    if (tasks.length === 0 || edgeFloats.length === 0) return emptyResult()

    const edgeData = new Float32Array(edgeFloats)
    const taskData = packTasksBuffer(tasks)
    const initialMaxSegments = Math.max(256, tasks.length * 4)

    const started = performance.now()
    let passRes = await runPass(edgeData, taskData, tasks.length, initialMaxSegments, opts.minSegLen)
    if (!passRes.ok && passRes.overflow === 'segments' && passRes.neededSegments > 0) {
      passRes = await runPass(edgeData, taskData, tasks.length, passRes.neededSegments, opts.minSegLen)
    }
    const gpuMs = performance.now() - started

    if (!passRes.ok) {
      return { ok: false, reason: passRes.reason, gpuMs }
    }

    const perLayerRaw = new Array(layerCount)
    for (let i = 0; i < layerCount; i++) perLayerRaw[i] = []

    if (passRes.segmentCount > 0 && passRes.rawSegments) {
      const f32 = new Float32Array(passRes.rawSegments)
      const u32 = new Uint32Array(passRes.rawSegments)
      for (let i = 0; i < passRes.segmentCount; i++) {
        const base = i * 8
        const layerIdx = u32[base + 4]
        const taskIdx = u32[base + 5]
        const pairIdx = u32[base + 6]
        if (layerIdx < layerCount) {
          perLayerRaw[layerIdx].push({
            x0: f32[base],
            y0: f32[base + 1],
            x1: f32[base + 2],
            y1: f32[base + 3],
            taskIdx,
            pairIdx,
          })
        }
      }
    }

    const segmentsByLayer = new Array(layerCount)
    for (let l = 0; l < layerCount; l++) {
      const list = perLayerRaw[l]
      list.sort((a, b) => {
        if (a.taskIdx !== b.taskIdx) return a.taskIdx - b.taskIdx
        return a.pairIdx - b.pairIdx
      })
      const clean = new Array(list.length)
      for (let i = 0; i < list.length; i++) {
        const s = list[i]
        clean[i] = { x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1 }
      }
      segmentsByLayer[l] = clean
    }

    return { ok: true, segmentsByLayer, totalSegments: passRes.segmentCount, gpuMs }
  }

  const dispose = () => {
    // All per-dispatch GPU buffers are destroyed in runPass's finally block.
  }

  return { clipLayers, dispose }
}

function normalizeInputLayers(layers) {
  const polygonsByLayer = new Array(layers.length)
  const zByLayer = new Array(layers.length)
  for (let i = 0; i < layers.length; i++) {
    const item = layers[i]
    if (Array.isArray(item)) {
      polygonsByLayer[i] = extractInfillRegionsFromPaths(item)
      zByLayer[i] = null
    } else if (item && item.polygons) {
      polygonsByLayer[i] = extractInfillRegionsFromPaths(item.polygons)
      zByLayer[i] = item.z ?? null
    } else if (item && item.paths) {
      polygonsByLayer[i] = extractInfillRegionsFromPaths(item.paths)
      zByLayer[i] = item.z ?? null
    } else {
      polygonsByLayer[i] = []
      zByLayer[i] = null
    }
  }
  return { polygonsByLayer, zByLayer }
}

function packageResult(segmentsByLayer, zByLayer, engine, reason, gpuMs) {
  const outLayers = new Array(segmentsByLayer.length)
  let totalSegments = 0
  let totalLengthMm = 0
  for (let i = 0; i < segmentsByLayer.length; i++) {
    const segments = segmentsByLayer[i]
    const len = segmentsLength(segments)
    totalSegments += segments.length
    totalLengthMm += len
    outLayers[i] = {
      layerIndex: i,
      z: zByLayer[i],
      segments,
      totalLengthMm: len,
    }
  }
  return {
    layers: outLayers,
    stats: {
      engine,
      reason,
      totalSegments,
      totalLengthMm,
      gpuMs,
    },
  }
}

/**
 * Generate clipped infill segments for all layers on GPU when `device` is supplied,
 * falling back cleanly to the deterministic CPU reference on absence or error.
 * @param {{ layers: Array<object|Array>, device?: GPUDevice|null, options?: object }} request
 * @returns {Promise<{ layers: Array<object>, stats: { engine: string, reason: string|null, totalSegments: number, totalLengthMm: number, gpuMs: number } }>}
 */
export async function generateInfill({ layers = [], device = null, options = {} }) {
  const opts = normalizeOptions(options)
  const { polygonsByLayer, zByLayer } = normalizeInputLayers(layers)

  const runCpu = (reason) => {
    const segmentsByLayer = new Array(polygonsByLayer.length)
    for (let i = 0; i < polygonsByLayer.length; i++) {
      segmentsByLayer[i] = clipInfillCpu(polygonsByLayer[i], {
        density: opts.density,
        lineWidth: opts.lineWidth,
        pattern: opts.pattern,
        minSegLen: opts.minSegLen,
        layerIndex: i,
      })
    }
    return packageResult(segmentsByLayer, zByLayer, 'cpu', reason, 0)
  }

  if (!device) {
    return runCpu('no WebGPU device supplied')
  }

  let localGpu = null
  try {
    let runner = options.infillGpu ?? null
    if (!runner) {
      localGpu = await makeInfillGpu(device)
      runner = localGpu
    }
    const gpuRes = await runner.clipLayers(polygonsByLayer, opts)
    if (!gpuRes.ok) {
      return runCpu(gpuRes.reason ?? 'GPU infill clipping failed')
    }
    return packageResult(gpuRes.segmentsByLayer, zByLayer, 'gpu', null, gpuRes.gpuMs)
  } catch (err) {
    const msg = err?.message ?? String(err)
    return runCpu(msg)
  } finally {
    if (localGpu) localGpu.dispose()
  }
}
