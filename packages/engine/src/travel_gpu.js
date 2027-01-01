// GPU-accelerated toolpath travel optimization (Morton Z-order + parallel 2-opt TSP + reversible chain flip).
//
// Operates on per-layer extrusion chains extracted from `slicer_core.js`'s stride-8 Float32Array `layer.paths`
//  ([x0, y0, z0, enc, x1, y1, z1, enc], role = enc & 15, tool = enc >>> 4, travel role = 0) or on generic
//  `{ startX, startY, endX, endY, reversible }` chain arrays.
//
// The module takes its GPUDevice from the caller and never decides whether to acquire one; when `device` is
//  null or raises an error, `optimizeToolpathTravel` falls back cleanly to the deterministic CPU reference.
import { TRAVEL_2OPT_SHADER, TRAVEL_MAX_SHARED_CHAINS } from './travel_gpu_shaders.js'

// Numeric WebGPU constants (named globals exist in browsers/workers, not on bare Node globalThis).
const BUFFER = { MAP_READ: 0x1, COPY_SRC: 0x4, COPY_DST: 0x8, UNIFORM: 0x40, STORAGE: 0x80 }
const SHADER_STAGE_COMPUTE = 0x4
const MAP_MODE_READ = 0x1
const MAX_WORKGROUPS_PER_DIMENSION = 65535

const STRIDE = 8
const ROLE_MASK = 15
const TOOL_SHIFT = 4
const ROLE_TRAVEL = 0

const CONTINUITY_EPS = 1e-3
const CLOSED_EPS = 1e-3
const DEFAULT_MAX_ITERATIONS = 256
const DEFAULT_IMPROVE_EPS = 1e-5
const FLIP_BIT = 0x80000000
const IDX_MASK = 0x7fffffff

function isTypedPathArray(paths) {
  return paths instanceof Float32Array || paths instanceof Float64Array
}

function normalizeGenericChain(chain, index) {
  const startX = Number(chain.startX)
  const startY = Number(chain.startY)
  const endX = Number(chain.endX)
  const endY = Number(chain.endY)
  const closed = Math.hypot(endX - startX, endY - startY) <= CLOSED_EPS
  let reversible = !closed
  if (chain.reversible !== undefined) {
    reversible = Boolean(chain.reversible)
  }
  return {
    index,
    startX,
    startY,
    endX,
    endY,
    reversible,
    closed,
    role: chain.role ?? 1,
    tool: chain.tool ?? 0,
  }
}

/**
 * Extract contiguous extrusion chains from a stride-8 Float32Array `layer.paths` (or normalize a generic chain array).
 * @param {Float32Array|Array<object>} paths
 * @param {{ continuityEps?: number }} [options]
 * @returns {Array<object>}
 */
export function extractLayerChains(paths, options = {}) {
  if (!paths || paths.length === 0) return []
  if (!isTypedPathArray(paths)) {
    const out = new Array(paths.length)
    for (let i = 0; i < paths.length; i++) out[i] = normalizeGenericChain(paths[i], i)
    return out
  }

  const eps = options.continuityEps ?? CONTINUITY_EPS
  const segCount = Math.floor(paths.length / STRIDE)
  const chains = []
  let current = null

  const finishCurrent = () => {
    if (!current) return
    const closed = Math.hypot(current.endX - current.startX, current.endY - current.startY) <= CLOSED_EPS
    current.closed = closed
    current.reversible = !closed
    chains.push(current)
    current = null
  }

  for (let s = 0; s < segCount; s++) {
    const k = s * STRIDE
    const enc = paths[k + 3]
    const role = enc & ROLE_MASK
    if (role === ROLE_TRAVEL) {
      finishCurrent()
      continue
    }
    const tool = enc >>> TOOL_SHIFT
    const x0 = paths[k]
    const y0 = paths[k + 1]
    const z0 = paths[k + 2]
    const x1 = paths[k + 4]
    const y1 = paths[k + 5]
    const z1 = paths[k + 6]

    let continues = false
    if (current && current.tool === tool && current.role === role) {
      const dxy = Math.hypot(x0 - current.endX, y0 - current.endY)
      const dz = Math.abs(z0 - current.endZ)
      if (dxy <= eps && dz <= eps) continues = true
    }

    if (continues) {
      current.endSeg = s + 1
      current.endX = x1
      current.endY = y1
      current.endZ = z1
    } else {
      finishCurrent()
      current = {
        index: chains.length,
        startSeg: s,
        endSeg: s + 1,
        startX: x0,
        startY: y0,
        startZ: z0,
        endX: x1,
        endY: y1,
        endZ: z1,
        role,
        tool,
        enc,
        closed: false,
        reversible: true,
      }
    }
  }
  finishCurrent()
  return chains
}

function chainEntry(chain, flipped) {
  if (flipped) return [chain.endX, chain.endY]
  return [chain.startX, chain.startY]
}

function chainExit(chain, flipped) {
  if (flipped) return [chain.startX, chain.startY]
  return [chain.endX, chain.endY]
}

/**
 * Exact Euclidean travel distance for an ordered (and optionally flipped) sequence of chains.
 * @param {Array<object>} chains
 * @param {ArrayLike<number>|null} [order]
 * @param {ArrayLike<number|boolean>|null} [flips]
 * @param {{ x: number, y: number }|null} [startPoint]
 * @returns {number}
 */
export function travelDistance(chains, order = null, flips = null, startPoint = null) {
  const n = chains.length
  if (n === 0) return 0
  let total = 0
  let hasCur = false
  let curX = 0
  let curY = 0
  if (startPoint) {
    hasCur = true
    curX = startPoint.x
    curY = startPoint.y
  }
  for (let p = 0; p < n; p++) {
    let idx = p
    if (order) idx = order[p]
    const chain = chains[idx]
    let flipped = false
    if (flips && flips[p] && chain.reversible) flipped = true
    const [ex, ey] = chainEntry(chain, flipped)
    if (hasCur) total += Math.hypot(ex - curX, ey - curY)
    const [ox, oy] = chainExit(chain, flipped)
    curX = ox
    curY = oy
    hasCur = true
  }
  return total
}

function spreadBits16(v) {
  let x = v & 0xffff
  x = (x | (x << 8)) & 0x00ff00ff
  x = (x | (x << 4)) & 0x0f0f0f0f
  x = (x | (x << 2)) & 0x33333333
  x = (x | (x << 1)) & 0x55555555
  return x >>> 0
}

/**
 * Morton (Z-order) spatial ordering of chains by their midpoint coordinates.
 * Deterministic tie-breaking by original chain index.
 * @param {Array<object>} chains
 * @returns {Uint32Array}
 */
export function mortonOrderChains(chains) {
  const n = chains.length
  const order = new Uint32Array(n)
  if (n <= 1) {
    if (n === 1) order[0] = 0
    return order
  }

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  const midX = new Float64Array(n)
  const midY = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const c = chains[i]
    const mx = 0.5 * (c.startX + c.endX)
    const my = 0.5 * (c.startY + c.endY)
    midX[i] = mx
    midY[i] = my
    if (mx < minX) minX = mx
    if (mx > maxX) maxX = mx
    if (my < minY) minY = my
    if (my > maxY) maxY = my
  }

  const spanX = maxX - minX
  const spanY = maxY - minY
  const codes = new Uint32Array(n)
  let sx = 0
  let sy = 0
  if (spanX > 1e-9) sx = 65535 / spanX
  if (spanY > 1e-9) sy = 65535 / spanY

  const indices = new Array(n)
  for (let i = 0; i < n; i++) {
    const ix = Math.min(65535, Math.max(0, Math.round((midX[i] - minX) * sx)))
    const iy = Math.min(65535, Math.max(0, Math.round((midY[i] - minY) * sy)))
    codes[i] = (spreadBits16(ix) | (spreadBits16(iy) << 1)) >>> 0
    indices[i] = i
  }

  indices.sort((a, b) => {
    if (codes[a] !== codes[b]) return codes[a] - codes[b]
    return a - b
  })
  for (let i = 0; i < n; i++) order[i] = indices[i]
  return order
}

function isBetterMove(dA, kA, iA, jA, dB, kB, iB, jB) {
  if (kA === 0) return false
  if (kB === 0) return true
  if (dA < dB - 1e-6) return true
  if (dB < dA - 1e-6) return false
  if (kA !== kB) return kA < kB
  if (iA !== iB) return iA < iB
  return jA < jB
}

function run2OptCpu(chains, initOrder, options = {}) {
  const n = chains.length
  let maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS
  let windowSize = n
  if (n > 256) {
    windowSize = 96
    if (maxIterations > 64) maxIterations = 64
  }
  const improveEps = options.improveEps ?? DEFAULT_IMPROVE_EPS
  const startPoint = options.startPoint ?? null

  const order = new Uint32Array(initOrder)
  const flips = new Uint8Array(n)

  let hasIrrevOpen = false
  for (let i = 0; i < n; i++) {
    const c = chains[i]
    if (!c.reversible) {
      const dx = c.endX - c.startX
      const dy = c.endY - c.startY
      if (dx * dx + dy * dy > 1e-8) {
        hasIrrevOpen = true
        break
      }
    }
  }

  const entryAt = (pos, flipOverride) => {
    const c = chains[order[pos]]
    let fl = flips[pos] !== 0
    if (flipOverride !== null) fl = flipOverride
    if (fl) return [c.endX, c.endY]
    return [c.startX, c.startY]
  }
  const exitAt = (pos, flipOverride) => {
    const c = chains[order[pos]]
    let fl = flips[pos] !== 0
    if (flipOverride !== null) fl = flipOverride
    if (fl) return [c.startX, c.startY]
    return [c.endX, c.endY]
  }
  const flippedFlag = (pos) => {
    const c = chains[order[pos]]
    if (c.reversible) return flips[pos] === 0
    return flips[pos] !== 0
  }

  const diffPrefix = new Float64Array(n)

  let iterations = 0
  for (let iter = 0; iter < maxIterations; iter++) {
    let bestDelta = 0
    let bestKind = 0
    let bestI = 0
    let bestJ = 0

    if (hasIrrevOpen) {
      diffPrefix[0] = 0
      for (let k = 0; k + 1 < n; k++) {
        const [oAX, oAY] = exitAt(k, null)
        const [oBX, oBY] = entryAt(k + 1, null)
        const fwdEdge = Math.hypot(oBX - oAX, oBY - oAY)
        const [nAX, nAY] = exitAt(k + 1, flippedFlag(k + 1))
        const [nBX, nBY] = entryAt(k, flippedFlag(k))
        const revEdge = Math.hypot(nBX - nAX, nBY - nAY)
        diffPrefix[k + 1] = diffPrefix[k] + (revEdge - fwdEdge)
      }
    }

    // 1. Single-chain flips (kind = 2)
    for (let i = 0; i < n; i++) {
      const c = chains[order[i]]
      if (!c.reversible) continue
      const [curEnX, curEnY] = entryAt(i, null)
      const [curExX, curExY] = exitAt(i, null)
      let before = 0
      let after = 0
      if (i > 0) {
        const [pExX, pExY] = exitAt(i - 1, null)
        before += Math.hypot(curEnX - pExX, curEnY - pExY)
        after += Math.hypot(curExX - pExX, curExY - pExY)
      } else if (startPoint) {
        before += Math.hypot(curEnX - startPoint.x, curEnY - startPoint.y)
        after += Math.hypot(curExX - startPoint.x, curExY - startPoint.y)
      }
      if (i + 1 < n) {
        const [nEnX, nEnY] = entryAt(i + 1, null)
        before += Math.hypot(nEnX - curExX, nEnY - curExY)
        after += Math.hypot(nEnX - curEnX, nEnY - curEnY)
      }
      const delta = after - before
      if (delta < -improveEps) {
        if (isBetterMove(delta, 2, i, i, bestDelta, bestKind, bestI, bestJ)) {
          bestDelta = delta
          bestKind = 2
          bestI = i
          bestJ = i
        }
      }
    }

    // 2. 2-opt reversals [i..j] (kind = 1)
    for (let i = 0; i + 1 < n; i++) {
      let jLimit = n
      if (i + 1 + windowSize < jLimit) jLimit = i + 1 + windowSize
      for (let j = i + 1; j < jLimit; j++) {
        const [enIX, enIY] = entryAt(i, null)
        const [exJX, exJY] = exitAt(j, null)
        const [newEnIX, newEnIY] = entryAt(j, flippedFlag(j))
        const [newExJX, newExJY] = exitAt(i, flippedFlag(i))

        let before = 0
        let after = 0
        if (i > 0) {
          const [pExX, pExY] = exitAt(i - 1, null)
          before += Math.hypot(enIX - pExX, enIY - pExY)
          after += Math.hypot(newEnIX - pExX, newEnIY - pExY)
        } else if (startPoint) {
          before += Math.hypot(enIX - startPoint.x, enIY - startPoint.y)
          after += Math.hypot(newEnIX - startPoint.x, newEnIY - startPoint.y)
        }
        if (j + 1 < n) {
          const [nEnX, nEnY] = entryAt(j + 1, null)
          before += Math.hypot(nEnX - exJX, nEnY - exJY)
          after += Math.hypot(nEnX - newExJX, nEnY - newExJY)
        }

        let delta = after - before
        if (hasIrrevOpen) {
          delta += diffPrefix[j] - diffPrefix[i]
        }
        if (delta < -improveEps) {
          if (isBetterMove(delta, 1, i, j, bestDelta, bestKind, bestI, bestJ)) {
            bestDelta = delta
            bestKind = 1
            bestI = i
            bestJ = j
          }
        }
      }
    }

    if (bestKind === 0 || bestDelta >= -improveEps) break
    iterations++

    if (bestKind === 2) {
      if (chains[order[bestI]].reversible) {
        flips[bestI] = flips[bestI] ^ 1
      }
    } else if (bestKind === 1) {
      let a = bestI
      let b = bestJ
      while (a <= b) {
        if (a === b) {
          if (chains[order[a]].reversible) flips[a] = flips[a] ^ 1
        } else {
          const oa = order[a]
          const ob = order[b]
          let fa = flips[a]
          let fb = flips[b]
          if (chains[oa].reversible) fa = fa ^ 1
          if (chains[ob].reversible) fb = fb ^ 1
          order[a] = ob
          order[b] = oa
          flips[a] = fb
          flips[b] = fa
        }
        a++
        b--
      }
    }
  }

  return { order, flips, iterations }
}

/**
 * Deterministic CPU reference optimizer: Morton Z-order initialization + steepest-descent 2-opt + reversible flips.
 * Guarantees `afterTravelMm <= beforeTravelMm`.
 * @param {Array<object>} chains
 * @param {{ maxIterations?: number, improveEps?: number, useMorton?: boolean, startPoint?: {x:number,y:number}|null }} [options]
 */
export function optimizeTravelCpu(chains, options = {}) {
  const n = chains.length
  const startPoint = options.startPoint ?? null
  if (n === 0) {
    return { order: new Uint32Array(0), flips: new Uint8Array(0), beforeTravelMm: 0, afterTravelMm: 0, iterations: 0 }
  }
  const beforeTravelMm = travelDistance(chains, null, null, startPoint)
  const identity = new Uint32Array(n)
  for (let i = 0; i < n; i++) identity[i] = i

  if (n === 1) {
    const flips = new Uint8Array(1)
    if (startPoint && chains[0].reversible) {
      const dFwd = Math.hypot(chains[0].startX - startPoint.x, chains[0].startY - startPoint.y)
      const dRev = Math.hypot(chains[0].endX - startPoint.x, chains[0].endY - startPoint.y)
      if (dRev < dFwd - (options.improveEps ?? DEFAULT_IMPROVE_EPS)) flips[0] = 1
    }
    const afterTravelMm = travelDistance(chains, identity, flips, startPoint)
    return { order: identity, flips, beforeTravelMm, afterTravelMm, iterations: 0 }
  }

  const useMorton = options.useMorton !== false
  let initOrder = identity
  if (useMorton && n > 2) initOrder = mortonOrderChains(chains)

  let best = run2OptCpu(chains, initOrder, options)
  let afterTravelMm = travelDistance(chains, best.order, best.flips, startPoint)

  // Never return a tour longer than the original input.
  if (afterTravelMm > beforeTravelMm + 1e-6) {
    const fromId = run2OptCpu(chains, identity, options)
    const idDist = travelDistance(chains, fromId.order, fromId.flips, startPoint)
    if (idDist <= beforeTravelMm + 1e-6) {
      best = fromId
      afterTravelMm = idDist
    } else {
      best = { order: identity, flips: new Uint8Array(n), iterations: 0 }
      afterTravelMm = beforeTravelMm
    }
  }

  return { order: best.order, flips: best.flips, beforeTravelMm, afterTravelMm, iterations: best.iterations }
}

function reorderTypedLayer(paths, widths, order, flips, chains) {
  const segCount = Math.floor(paths.length / STRIDE)
  const hasLeadingTravel = segCount > 0 && ((paths[3] & ROLE_MASK) === ROLE_TRAVEL)
  let leadingEnc = ROLE_TRAVEL
  let hasPrev = false
  let prevX = 0
  let prevY = 0
  let prevZ = 0
  let leadingWidth = 0
  if (hasLeadingTravel) {
    hasPrev = true
    prevX = paths[0]
    prevY = paths[1]
    prevZ = paths[2]
    leadingEnc = paths[3]
    if (widths && widths.length > 0) leadingWidth = widths[0]
  }

  // Count exact output segments: all extrusion segments + needed travel connectors.
  let extrSegs = 0
  for (let p = 0; p < order.length; p++) {
    const c = chains[order[p]]
    extrSegs += c.endSeg - c.startSeg
  }
  const maxSegs = extrSegs + order.length + 1
  const outPaths = new Float32Array(maxSegs * STRIDE)
  let outWidths = null
  if (widths) outWidths = new Float32Array(maxSegs)

  let outIdx = 0
  const emitTravel = (ax, ay, az, bx, by, bz, enc, w) => {
    const k = outIdx * STRIDE
    outPaths[k] = ax
    outPaths[k + 1] = ay
    outPaths[k + 2] = az
    outPaths[k + 3] = enc
    outPaths[k + 4] = bx
    outPaths[k + 5] = by
    outPaths[k + 6] = bz
    outPaths[k + 7] = enc
    if (outWidths) outWidths[outIdx] = w
    outIdx++
  }

  for (let p = 0; p < order.length; p++) {
    const c = chains[order[p]]
    const flip = Boolean(flips && flips[p]) && c.reversible
    let enX = c.startX
    let enY = c.startY
    let enZ = c.startZ
    let exX = c.endX
    let exY = c.endY
    let exZ = c.endZ
    if (flip) {
      enX = c.endX
      enY = c.endY
      enZ = c.endZ
      exX = c.startX
      exY = c.startY
      exZ = c.startZ
    }

    if (hasPrev) {
      const dist = Math.hypot(enX - prevX, enY - prevY)
      const dz = Math.abs(enZ - prevZ)
      if (dist > 1e-6 || dz > 1e-6) {
        let tEnc = ROLE_TRAVEL + (c.tool << TOOL_SHIFT)
        let tW = 0
        if (p === 0 && hasLeadingTravel) {
          tEnc = leadingEnc
          tW = leadingWidth
        }
        emitTravel(prevX, prevY, prevZ, enX, enY, enZ, tEnc, tW)
      }
    }

    if (!flip) {
      for (let s = c.startSeg; s < c.endSeg; s++) {
        const src = s * STRIDE
        const dst = outIdx * STRIDE
        for (let m = 0; m < STRIDE; m++) outPaths[dst + m] = paths[src + m]
        if (outWidths) outWidths[outIdx] = widths[s]
        outIdx++
      }
    } else {
      for (let s = c.endSeg - 1; s >= c.startSeg; s--) {
        const src = s * STRIDE
        const dst = outIdx * STRIDE
        outPaths[dst] = paths[src + 4]
        outPaths[dst + 1] = paths[src + 5]
        outPaths[dst + 2] = paths[src + 6]
        outPaths[dst + 3] = paths[src + 7]
        outPaths[dst + 4] = paths[src]
        outPaths[dst + 5] = paths[src + 1]
        outPaths[dst + 6] = paths[src + 2]
        outPaths[dst + 7] = paths[src + 3]
        if (outWidths) outWidths[outIdx] = widths[s]
        outIdx++
      }
    }

    hasPrev = true
    prevX = exX
    prevY = exY
    prevZ = exZ
  }

  const finalPaths = outPaths.subarray(0, outIdx * STRIDE).slice()
  let finalWidths = null
  if (outWidths) finalWidths = outWidths.subarray(0, outIdx).slice()
  return { paths: finalPaths, widths: finalWidths }
}

/**
 * Reorder a stride-8 Float32Array `layer.paths` (or a generic array of chain objects) according to `order` and `flips`.
 * @param {Float32Array|Array<object>} paths
 * @param {ArrayLike<number>} order
 * @param {ArrayLike<number|boolean>|null} [flips]
 * @param {{ chains?: Array<object> }} [options]
 * @returns {Float32Array|Array<object>}
 */
export function reorderLayerPaths(paths, order, flips = null, options = {}) {
  if (!paths || paths.length === 0) return paths
  if (!isTypedPathArray(paths)) {
    const out = new Array(order.length)
    for (let p = 0; p < order.length; p++) {
      const c = paths[order[p]]
      const flip = Boolean(flips && flips[p]) && Boolean(c.reversible)
      if (flip) {
        out[p] = { ...c, startX: c.endX, startY: c.endY, endX: c.startX, endY: c.startY }
      } else {
        out[p] = { ...c }
      }
    }
    return out
  }
  const chains = options.chains ?? extractLayerChains(paths)
  if (chains.length === 0) return new Float32Array(paths)
  return reorderTypedLayer(paths, null, order, flips, chains).paths
}

/**
 * Compile the WGSL 2-opt travel optimization pipeline on a WebGPU `GPUDevice`.
 * @param {GPUDevice} device
 * @returns {Promise<{ optimizeLayers(layersChains, options?): Promise<object>, dispose(): void }>}
 */
export async function makeTravelGpu(device) {
  if (!device) throw new Error('makeTravelGpu requires a WebGPU device')

  const module = device.createShaderModule({ code: TRAVEL_2OPT_SHADER })
  if (typeof module.getCompilationInfo === 'function') {
    const info = await module.getCompilationInfo()
    const failure = info.messages.find(message => message.type === 'error')
    if (failure) {
      throw new Error(`travel GPU shader: line ${failure.lineNum}: ${failure.message}`)
    }
  }

  const bindGroupLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'storage' } },
    ],
  })
  const pipeline = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] }),
    compute: { module, entryPoint: 'optimizeTravel' },
  })

  const optimizeLayers = async (layersChains, options = {}) => {
    const maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS
    const improveEps = options.improveEps ?? DEFAULT_IMPROVE_EPS
    const useMorton = options.useMorton !== false
    const startPoints = options.startPoints ?? null

    const layerCount = layersChains.length
    const results = new Array(layerCount)
    const gpuJobs = []
    const chunkedLayers = new Map()
    let totalGpuChains = 0
    const GPU_CHUNK_SIZE = 512

    for (let l = 0; l < layerCount; l++) {
      const chains = layersChains[l]
      let sp = null
      if (startPoints) sp = startPoints[l] ?? null
      if (!chains || chains.length <= 1) {
        results[l] = optimizeTravelCpu(chains ?? [], { maxIterations, improveEps, useMorton, startPoint: sp })
      } else if (chains.length > TRAVEL_MAX_SHARED_CHAINS) {
        // Large layers (>1024 chains): Morton-order once and split into 512-chain GPU chunks so every
        // chunk runs in parallel on the GPU instead of falling back to an O(N^2) CPU loop.
        const mOrder = mortonOrderChains(chains)
        const jobSlots = []
        for (let start = 0; start < mOrder.length; start += GPU_CHUNK_SIZE) {
          const end = Math.min(mOrder.length, start + GPU_CHUNK_SIZE)
          const subLen = end - start
          const subChains = new Array(subLen)
          const subMap = new Uint32Array(subLen)
          for (let k = 0; k < subLen; k++) {
            const origIdx = mOrder[start + k]
            subMap[k] = origIdx
            subChains[k] = chains[origIdx]
          }
          let chunkSp = null
          if (start === 0) chunkSp = sp
          jobSlots.push(gpuJobs.length)
          gpuJobs.push({ layerIdx: l, chains: subChains, indexMap: subMap, startPoint: chunkSp })
          totalGpuChains += subLen
        }
        chunkedLayers.set(l, { chains, sp, jobSlots })
      } else {
        gpuJobs.push({ layerIdx: l, chains, indexMap: null, startPoint: sp })
        totalGpuChains += chains.length
      }
    }

    if (gpuJobs.length === 0) {
      return { results, gpuMs: 0 }
    }

    const gpuLayerCount = gpuJobs.length
    const rangesBytes = gpuLayerCount * 32
    const chainsBytes = totalGpuChains * 32
    const tourBytes = Math.max(4, totalGpuChains * 4)
    const stagingBytes = Math.ceil(tourBytes / 16) * 16

    const rangesAB = new ArrayBuffer(rangesBytes)
    const rangesU32 = new Uint32Array(rangesAB)
    const rangesF32 = new Float32Array(rangesAB)

    const chainsAB = new ArrayBuffer(chainsBytes)
    const chainsU32 = new Uint32Array(chainsAB)
    const chainsF32 = new Float32Array(chainsAB)

    const tourInit = new Uint32Array(totalGpuChains)
    const beforeDistances = new Float64Array(gpuLayerCount)
    const offsets = new Uint32Array(gpuLayerCount)

    let cursor = 0
    for (let g = 0; g < gpuLayerCount; g++) {
      const job = gpuJobs[g]
      const chains = job.chains
      const n = chains.length
      const sp = job.startPoint

      offsets[g] = cursor
      if (job.indexMap === null) beforeDistances[g] = travelDistance(chains, null, null, sp)

      const rBase = g * 8
      rangesU32[rBase] = cursor
      rangesU32[rBase + 1] = n
      if (sp) {
        rangesU32[rBase + 2] = 1
        rangesF32[rBase + 4] = sp.x
        rangesF32[rBase + 5] = sp.y
      } else {
        rangesU32[rBase + 2] = 0
        rangesF32[rBase + 4] = 0
        rangesF32[rBase + 5] = 0
      }

      for (let i = 0; i < n; i++) {
        const c = chains[i]
        const cBase = (cursor + i) * 8
        chainsF32[cBase] = c.startX
        chainsF32[cBase + 1] = c.startY
        chainsF32[cBase + 2] = c.endX
        chainsF32[cBase + 3] = c.endY
        if (c.reversible) chainsU32[cBase + 4] = 1
        else chainsU32[cBase + 4] = 0
      }

      let initOrder = null
      if (useMorton && n > 2) {
        initOrder = mortonOrderChains(chains)
      }
      for (let i = 0; i < n; i++) {
        if (initOrder) tourInit[cursor + i] = initOrder[i] & IDX_MASK
        else tourInit[cursor + i] = i & IDX_MASK
      }
      cursor += n
    }

    const paramsAB = new ArrayBuffer(16)
    const paramsU32 = new Uint32Array(paramsAB)
    const paramsF32 = new Float32Array(paramsAB)
    paramsU32[0] = gpuLayerCount
    paramsU32[1] = maxIterations
    paramsF32[2] = improveEps
    paramsU32[3] = 0

    let paramsBuf = null
    let rangesBuf = null
    let chainsBuf = null
    let tourBuf = null
    let stagingBuf = null
    const started = performance.now()

    try {
      paramsBuf = device.createBuffer({ size: 16, usage: BUFFER.UNIFORM | BUFFER.COPY_DST })
      rangesBuf = device.createBuffer({ size: rangesBytes, usage: BUFFER.STORAGE | BUFFER.COPY_DST })
      chainsBuf = device.createBuffer({ size: chainsBytes, usage: BUFFER.STORAGE | BUFFER.COPY_DST })
      tourBuf = device.createBuffer({ size: stagingBytes, usage: BUFFER.STORAGE | BUFFER.COPY_DST | BUFFER.COPY_SRC })
      stagingBuf = device.createBuffer({ size: stagingBytes, usage: BUFFER.MAP_READ | BUFFER.COPY_DST })

      device.queue.writeBuffer(paramsBuf, 0, paramsAB)
      device.queue.writeBuffer(rangesBuf, 0, rangesAB)
      device.queue.writeBuffer(chainsBuf, 0, chainsAB)
      device.queue.writeBuffer(tourBuf, 0, tourInit)

      const bindGroup = device.createBindGroup({
        layout: bindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: paramsBuf } },
          { binding: 1, resource: { buffer: rangesBuf } },
          { binding: 2, resource: { buffer: chainsBuf } },
          { binding: 3, resource: { buffer: tourBuf } },
        ],
      })

      let groupsX = gpuLayerCount
      let groupsY = 1
      if (groupsX > MAX_WORKGROUPS_PER_DIMENSION) {
        groupsY = Math.ceil(groupsX / MAX_WORKGROUPS_PER_DIMENSION)
        groupsX = MAX_WORKGROUPS_PER_DIMENSION
      }

      const encoder = device.createCommandEncoder()
      const pass = encoder.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, bindGroup)
      pass.dispatchWorkgroups(groupsX, groupsY, 1)
      pass.end()
      encoder.copyBufferToBuffer(tourBuf, 0, stagingBuf, 0, tourBytes)
      device.queue.submit([encoder.finish()])

      await stagingBuf.mapAsync(MAP_MODE_READ)
      const mapped = new Uint32Array(stagingBuf.getMappedRange(), 0, totalGpuChains)
      const readback = new Uint32Array(mapped)
      stagingBuf.unmap()

      const gpuMs = performance.now() - started

      for (let g = 0; g < gpuLayerCount; g++) {
        const job = gpuJobs[g]
        if (job.indexMap !== null) continue
        const l = job.layerIdx
        const chains = job.chains
        const n = chains.length
        const base = offsets[g]
        const sp = job.startPoint

        const order = new Uint32Array(n)
        const flips = new Uint8Array(n)
        for (let i = 0; i < n; i++) {
          const packed = readback[base + i]
          order[i] = packed & IDX_MASK
          if ((packed & FLIP_BIT) !== 0) flips[i] = 1
          else flips[i] = 0
        }

        const beforeTravelMm = beforeDistances[g]
        let afterTravelMm = travelDistance(chains, order, flips, sp)

        // Monotonicity guard: never return a tour worse than the input order.
        if (afterTravelMm > beforeTravelMm + 1e-6) {
          const identity = new Uint32Array(n)
          for (let i = 0; i < n; i++) identity[i] = i
          results[l] = {
            order: identity,
            flips: new Uint8Array(n),
            beforeTravelMm,
            afterTravelMm: beforeTravelMm,
          }
        } else {
          results[l] = { order, flips, beforeTravelMm, afterTravelMm }
        }
      }

      for (const [l, info] of chunkedLayers.entries()) {
        const chains = info.chains
        const n = chains.length
        const order = new Uint32Array(n)
        const flips = new Uint8Array(n)
        let writeAt = 0
        for (const g of info.jobSlots) {
          const job = gpuJobs[g]
          const base = offsets[g]
          const subLen = job.chains.length
          for (let i = 0; i < subLen; i++) {
            const packed = readback[base + i]
            const localIdx = packed & IDX_MASK
            order[writeAt] = job.indexMap[localIdx]
            if ((packed & FLIP_BIT) !== 0) flips[writeAt] = 1
            else flips[writeAt] = 0
            writeAt++
          }
        }
        const beforeTravelMm = travelDistance(chains, null, null, info.sp)
        const afterTravelMm = travelDistance(chains, order, flips, info.sp)
        if (afterTravelMm > beforeTravelMm + 1e-6) {
          const identity = new Uint32Array(n)
          for (let i = 0; i < n; i++) identity[i] = i
          results[l] = {
            order: identity,
            flips: new Uint8Array(n),
            beforeTravelMm,
            afterTravelMm: beforeTravelMm,
          }
        } else {
          results[l] = { order, flips, beforeTravelMm, afterTravelMm }
        }
      }

      return { results, gpuMs }
    } finally {
      if (paramsBuf) paramsBuf.destroy()
      if (rangesBuf) rangesBuf.destroy()
      if (chainsBuf) chainsBuf.destroy()
      if (tourBuf) tourBuf.destroy()
      if (stagingBuf) stagingBuf.destroy()
    }
  }

  const dispose = () => {}
  return { optimizeLayers, dispose }
}

function splitToolRuns(chains, preserveRoles = false) {
  if (chains.length === 0) return []
  const runs = []
  let start = 0
  let curTool = chains[0].tool ?? 0
  let curRole = chains[0].role ?? 1
  for (let i = 1; i < chains.length; i++) {
    const t = chains[i].tool ?? 0
    const r = chains[i].role ?? 1
    const changed = t !== curTool || (preserveRoles && r !== curRole)
    if (changed) {
      runs.push({ start, chains: chains.slice(start, i) })
      start = i
      curTool = t
      curRole = r
    }
  }
  runs.push({ start, chains: chains.slice(start) })
  return runs
}

/**
 * Optimize travel moves across all layers using WebGPU when `device` is available, falling back cleanly to CPU.
 * Supports slicer `{ z, paths: Float32Array, widths?: Float32Array }` layers or generic `{ chains }` / chain arrays.
 * @param {{ layers: Array<object>, device?: GPUDevice|null, options?: object }} args
 * @returns {Promise<{ layers: Array<object>, stats: { engine: string, reason: string|null, beforeTravelMm: number, afterTravelMm: number, savedMm: number, savedPct: number, gpuMs: number } }>}
 */
export async function optimizeToolpathTravel({ layers, device = null, options = {} }) {
  if (!layers || layers.length === 0) {
    let reason = 'no WebGPU device'
    if (device) reason = null
    return {
      layers: [],
      stats: { engine: 'cpu', reason, beforeTravelMm: 0, afterTravelMm: 0, savedMm: 0, savedPct: 0, gpuMs: 0 },
    }
  }

  // Extract chains and split multi-tool layers into contiguous same-tool runs so tool changes never increase.
  const layerMeta = new Array(layers.length)
  const batchChains = []
  const batchStartPoints = []

  for (let l = 0; l < layers.length; l++) {
    const layer = layers[l]
    const isTyped = Boolean(layer && isTypedPathArray(layer.paths))
    let rawChains = []
    let leadingStart = null

    if (isTyped) {
      rawChains = extractLayerChains(layer.paths, options)
      if (layer.paths.length >= STRIDE && ((layer.paths[3] & ROLE_MASK) === ROLE_TRAVEL)) {
        leadingStart = { x: layer.paths[0], y: layer.paths[1] }
      }
    } else if (Array.isArray(layer)) {
      rawChains = extractLayerChains(layer, options)
    } else if (layer && Array.isArray(layer.chains)) {
      rawChains = extractLayerChains(layer.chains, options)
      if (layer.startPoint) leadingStart = layer.startPoint
    }

    const runs = splitToolRuns(rawChains, Boolean(options.preserveRoles))
    const runBatchIndices = []
    for (let r = 0; r < runs.length; r++) {
      runBatchIndices.push(batchChains.length)
      batchChains.push(runs[r].chains)
      if (r === 0) batchStartPoints.push(leadingStart)
      else batchStartPoints.push(null)
    }
    layerMeta[l] = { isTyped, rawChains, leadingStart, runs, runBatchIndices }
  }

  let engine = 'cpu'
  let reason = 'no WebGPU device'
  let gpuMs = 0
  let batchResults = null

  if (device || options.travelGpu) {
    try {
      let travelGpu = options.travelGpu ?? null
      let owned = false
      if (!travelGpu) {
        travelGpu = await makeTravelGpu(device)
        owned = true
      }
      const gpuOut = await travelGpu.optimizeLayers(batchChains, { ...options, startPoints: batchStartPoints })
      batchResults = gpuOut.results
      gpuMs = gpuOut.gpuMs
      engine = 'gpu'
      reason = null
      if (owned) travelGpu.dispose()
    } catch (err) {
      engine = 'cpu'
      reason = err?.message ?? String(err)
      gpuMs = 0
      batchResults = null
    }
  }

  if (!batchResults) {
    batchResults = new Array(batchChains.length)
    for (let b = 0; b < batchChains.length; b++) {
      batchResults[b] = optimizeTravelCpu(batchChains[b], { ...options, startPoint: batchStartPoints[b] })
    }
  }

  let beforeTravelMm = 0
  let afterTravelMm = 0
  const outLayers = new Array(layers.length)

  for (let l = 0; l < layers.length; l++) {
    const layer = layers[l]
    const meta = layerMeta[l]
    const n = meta.rawChains.length
    if (n === 0) {
      if (Array.isArray(layer)) outLayers[l] = []
      else outLayers[l] = { ...layer }
      continue
    }

    const layerBefore = travelDistance(meta.rawChains, null, null, meta.leadingStart)
    const combinedOrder = new Uint32Array(n)
    const combinedFlips = new Uint8Array(n)
    for (let r = 0; r < meta.runs.length; r++) {
      const run = meta.runs[r]
      const res = batchResults[meta.runBatchIndices[r]]
      for (let i = 0; i < run.chains.length; i++) {
        combinedOrder[run.start + i] = run.start + res.order[i]
        combinedFlips[run.start + i] = res.flips[i]
      }
    }

    const layerAfter = travelDistance(meta.rawChains, combinedOrder, combinedFlips, meta.leadingStart)
    beforeTravelMm += layerBefore

    if (layerAfter > layerBefore + 1e-6) {
      afterTravelMm += layerBefore
      if (Array.isArray(layer)) outLayers[l] = layer.map(c => ({ ...c }))
      else outLayers[l] = { ...layer }
      continue
    }

    afterTravelMm += layerAfter

    if (meta.isTyped) {
      const rebuilt = reorderTypedLayer(layer.paths, layer.widths ?? null, combinedOrder, combinedFlips, meta.rawChains)
      const nextLayer = { ...layer, paths: rebuilt.paths }
      if (layer.widths) nextLayer.widths = rebuilt.widths
      outLayers[l] = nextLayer
    } else if (Array.isArray(layer)) {
      outLayers[l] = reorderLayerPaths(layer, combinedOrder, combinedFlips)
    } else {
      outLayers[l] = { ...layer, chains: reorderLayerPaths(layer.chains, combinedOrder, combinedFlips) }
    }
  }

  const savedMm = Math.max(0, beforeTravelMm - afterTravelMm)
  let savedPct = 0
  if (beforeTravelMm > 1e-9) savedPct = (savedMm / beforeTravelMm) * 100

  return {
    layers: outLayers,
    stats: { engine, reason, beforeTravelMm, afterTravelMm, savedMm, savedPct, gpuMs },
  }
}

// ── G-code travel synchronization (M83 relative-E, planar G0/G1 layers) ──────────────────────────

const LAYER_HEADER_RE = /^;\s*(?:LAYER\s+\d+|LAYER_CHANGE\b)/i
const TYPE_COMMENT_RE = /^;\s*TYPE\s*:\s*(.+)$/i
const MOVE_CMD_RE = /^(G0?0|G0?1)\b(.*)$/i
const AXIS_TOKEN_RE = /([XYZEF])([-+]?(?:\d+\.?\d*|\.\d+))/gi

function stripGcodeComment(line) {
  const idx = line.indexOf(';')
  if (idx < 0) return line.trim()
  return line.slice(0, idx).trim()
}

function commentPartOf(line) {
  const idx = line.indexOf(';')
  if (idx < 0) return ''
  return line.slice(idx)
}

function inspectGcodeSafety(lines) {
  let firstLayerLine = -1
  for (let i = 0; i < lines.length; i++) {
    if (LAYER_HEADER_RE.test(lines[i])) {
      firstLayerLine = i
      break
    }
  }
  if (firstLayerLine < 0) {
    return { ok: false, reason: 'no layer headers found in G-code', firstLayerLine: -1 }
  }

  let hasM83 = false
  for (let i = 0; i < lines.length; i++) {
    const code = stripGcodeComment(lines[i])
    if (code.length === 0) continue
    if (/^M83\b/i.test(code)) {
      if (i < firstLayerLine) hasM83 = true
    } else if (/^M82\b/i.test(code)) {
      return { ok: false, reason: 'absolute extrusion (M82) is not supported for G-code travel reordering', firstLayerLine }
    } else if (/^G0?[23]\b/i.test(code)) {
      return { ok: false, reason: 'arc moves (G2/G3) are not supported for G-code travel reordering', firstLayerLine }
    } else if (/^G91\b/i.test(code)) {
      return { ok: false, reason: 'relative XYZ (G91) is not supported for G-code travel reordering', firstLayerLine }
    } else if (i >= firstLayerLine && /^G92\b/i.test(code)) {
      return { ok: false, reason: 'coordinate reset (G92) inside layers is not supported for G-code travel reordering', firstLayerLine }
    } else if (i >= firstLayerLine && /^T\d+\b/i.test(code)) {
      return { ok: false, reason: 'tool changes inside layers are not supported for G-code travel reordering', firstLayerLine }
    } else if (i >= firstLayerLine && MOVE_CMD_RE.test(code)) {
      const m = MOVE_CMD_RE.exec(code)
      const rest = m ? m[2] : ''
      const hasX = /\bX[-+]?\d/i.test(rest)
      const hasY = /\bY[-+]?\d/i.test(rest)
      if ((hasX && !hasY) || (!hasX && hasY)) {
        return { ok: false, reason: 'single-axis XY moves (modal omitted coordinate) are not supported for G-code travel reordering', firstLayerLine }
      }
    }
  }
  if (!hasM83) {
    return { ok: false, reason: 'relative extrusion (M83) not found in G-code header', firstLayerLine }
  }
  return { ok: true, reason: null, firstLayerLine }
}

function parseGcodeMove(line) {
  const code = stripGcodeComment(line)
  const m = MOVE_CMD_RE.exec(code)
  if (!m) return null
  const cmd = m[1].toUpperCase()
  const rest = m[2]
  let x = null
  let y = null
  let z = null
  let e = null
  let eStr = null
  let f = null
  let fStr = null
  let hasUnknownParam = false

  // Ensure no unexpected words (like I/J/K/R) exist on the move line
  const cleaned = rest.replace(AXIS_TOKEN_RE, '').trim()
  if (cleaned.length > 0) hasUnknownParam = true

  AXIS_TOKEN_RE.lastIndex = 0
  let tok = AXIS_TOKEN_RE.exec(rest)
  while (tok !== null) {
    const axis = tok[1].toUpperCase()
    const raw = tok[2]
    const val = Number(raw)
    if (axis === 'X') x = val
    else if (axis === 'Y') y = val
    else if (axis === 'Z') z = val
    else if (axis === 'E') { e = val; eStr = raw }
    else if (axis === 'F') { f = val; fStr = raw }
    tok = AXIS_TOKEN_RE.exec(rest)
  }

  let isG0 = false
  if (cmd === 'G0' || cmd === 'G00') isG0 = true
  return { line, cmd, isG0, x, y, z, e, eStr, f, fStr, hasUnknownParam, comment: commentPartOf(line) }
}

function formatCoord(v) {
  return Number(v).toFixed(3)
}

function formatTravelMoveLine(travelMove, newX, newY) {
  let out = `${travelMove.cmd} X${formatCoord(newX)} Y${formatCoord(newY)}`
  if (travelMove.z !== null) out += ` Z${formatCoord(travelMove.z)}`
  if (travelMove.fStr !== null) out += ` F${travelMove.fStr}`
  if (travelMove.comment.length > 0) out += ` ${travelMove.comment}`
  return out
}

function formatExtrusionLine(x, y, eStr, fStr, emitF, comment) {
  let out = `G1 X${formatCoord(x)} Y${formatCoord(y)} E${eStr}`
  if (emitF && fStr !== null) out += ` F${fStr}`
  if (comment && comment.length > 0) out += ` ${comment}`
  return out
}

function emitGcodeChain(chain, flip, outLines) {
  for (let i = 0; i < chain.preTravel.length; i++) outLines.push(chain.preTravel[i])
  if (chain.travelMove) {
    if (!flip) {
      outLines.push(chain.travelMove.line)
    } else {
      outLines.push(formatTravelMoveLine(chain.travelMove, chain.endX, chain.endY))
    }
  }
  for (let i = 0; i < chain.postTravel.length; i++) outLines.push(chain.postTravel[i])

  const segs = chain.segments
  if (!flip) {
    let lastF = null
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]
      if (i === 0) {
        // Always ensure the chain's first extrusion sets its modal feedrate when reordered.
        if (seg.move.fStr !== null) {
          outLines.push(seg.move.line)
        } else {
          outLines.push(formatExtrusionLine(seg.x, seg.y, seg.eStr, seg.modalFStr, true, seg.move.comment))
        }
        lastF = seg.modalFStr
      } else {
        let needF = false
        if (seg.modalFStr !== null && seg.modalFStr !== lastF) needF = true
        if (!needF && seg.move.fStr === null) {
          outLines.push(seg.move.line)
        } else if (seg.move.fStr !== null) {
          outLines.push(seg.move.line)
          lastF = seg.modalFStr
        } else {
          outLines.push(formatExtrusionLine(seg.x, seg.y, seg.eStr, seg.modalFStr, true, seg.move.comment))
          lastF = seg.modalFStr
        }
      }
    }
  } else {
    let lastF = null
    for (let i = segs.length - 1; i >= 0; i--) {
      const seg = segs[i]
      let targetX = chain.startX
      let targetY = chain.startY
      if (i > 0) {
        targetX = segs[i - 1].x
        targetY = segs[i - 1].y
      }
      let emitF = false
      if (i === segs.length - 1) emitF = true
      else if (seg.modalFStr !== null && seg.modalFStr !== lastF) emitF = true
      outLines.push(formatExtrusionLine(targetX, targetY, seg.eStr, seg.modalFStr, emitF, seg.move.comment))
      if (seg.modalFStr !== null) lastF = seg.modalFStr
    }
  }
}

function parseLayerGcodeItems(layerLines, cursorState) {
  const items = []
  let activeGroup = null
  let currentChain = null
  let preTravel = []
  let travelMove = null
  let postTravel = []
  let hasTypeTag = false
  let typeRoleId = 1
  const typeMap = new Map()

  const pushBarrier = (line) => {
    const last = items[items.length - 1]
    if (last && last.kind === 'barrier') {
      last.lines.push(line)
    } else {
      items.push({ kind: 'barrier', lines: [line] })
    }
  }

  const flushPrefixToBarrier = () => {
    for (let i = 0; i < preTravel.length; i++) pushBarrier(preTravel[i])
    if (travelMove) pushBarrier(travelMove.line)
    for (let i = 0; i < postTravel.length; i++) pushBarrier(postTravel[i])
    preTravel = []
    travelMove = null
    postTravel = []
  }

  const finishChain = () => {
    if (!currentChain) return
    const lastSeg = currentChain.segments[currentChain.segments.length - 1]
    currentChain.endX = lastSeg.x
    currentChain.endY = lastSeg.y
    const closed = Math.hypot(currentChain.endX - currentChain.startX, currentChain.endY - currentChain.startY) <= CLOSED_EPS
    currentChain.closed = closed
    currentChain.reversible = !closed && currentChain.travelMove !== null
    if (hasTypeTag) {
      currentChain.role = typeRoleId
    } else if (closed) {
      currentChain.role = 1
    } else {
      currentChain.role = 2
    }
    if (!activeGroup) {
      let sp = null
      if (cursorState.hasPos) sp = { x: cursorState.groupStartX, y: cursorState.groupStartY }
      activeGroup = { kind: 'group', chains: [], startPoint: sp }
      items.push(activeGroup)
    }
    activeGroup.chains.push(currentChain)
    currentChain = null
  }

  const closeGroupAndPrefix = () => {
    finishChain()
    flushPrefixToBarrier()
    activeGroup = null
  }

  for (let i = 0; i < layerLines.length; i++) {
    const line = layerLines[i]
    const trimmed = line.trim()
    if (trimmed.length === 0) {
      closeGroupAndPrefix()
      pushBarrier(line)
      continue
    }

    const typeMatch = TYPE_COMMENT_RE.exec(trimmed)
    if (typeMatch) {
      closeGroupAndPrefix()
      pushBarrier(line)
      hasTypeTag = true
      const key = typeMatch[1].trim().toLowerCase()
      if (!typeMap.has(key)) typeMap.set(key, typeMap.size + 1)
      typeRoleId = typeMap.get(key)
      continue
    }

    const move = parseGcodeMove(line)
    if (!move || move.hasUnknownParam) {
      closeGroupAndPrefix()
      pushBarrier(line)
      continue
    }

    if (move.fStr !== null) cursorState.modalFStr = move.fStr

    const hasXY = move.x !== null || move.y !== null
    const hasPosE = move.e !== null && move.e > 0
    const hasNegE = move.e !== null && move.e < 0

    // 1. Extrusion move (planar XY with positive E, no Z change)
    if (hasXY && hasPosE && move.z === null && !move.isG0) {
      const nextX = move.x ?? cursorState.x
      const nextY = move.y ?? cursorState.y
      if (!currentChain) {
        if (!activeGroup) {
          cursorState.groupStartX = cursorState.beforeTravelX
          cursorState.groupStartY = cursorState.beforeTravelY
        }
        currentChain = {
          index: 0,
          startX: cursorState.x,
          startY: cursorState.y,
          endX: nextX,
          endY: nextY,
          preTravel,
          travelMove,
          postTravel,
          segments: [],
          closed: false,
          reversible: false,
          role: 1,
          tool: 0,
        }
        preTravel = []
        travelMove = null
        postTravel = []
      }
      currentChain.segments.push({
        x: nextX,
        y: nextY,
        e: move.e,
        eStr: move.eStr,
        modalFStr: cursorState.modalFStr,
        move,
      })
      cursorState.x = nextX
      cursorState.y = nextY
      cursorState.hasPos = true
      continue
    }

    // 2. Non-extrusion moves finish any active extrusion chain first.
    finishChain()

    // 3. XY travel move (G0 or non-extruding G1 with XY and no Z ramp)
    if (hasXY && !hasPosE && !hasNegE && move.z === null) {
      if (travelMove !== null) {
        // Two consecutive XY travels (e.g. obstacle detour): close the active group and flush as a barrier
        // so the intermediate detour move is never reordered past.
        closeGroupAndPrefix()
      }
      if (preTravel.length === 0) {
        cursorState.beforeTravelX = cursorState.x
        cursorState.beforeTravelY = cursorState.y
      }
      const nextX = move.x ?? cursorState.x
      const nextY = move.y ?? cursorState.y
      travelMove = move
      cursorState.x = nextX
      cursorState.y = nextY
      cursorState.hasPos = true
      continue
    }

    // 4. Retract (negative E, no XY) -> starts preTravel for next chain
    if (!hasXY && hasNegE && move.z === null) {
      if (travelMove !== null) {
        closeGroupAndPrefix()
        pushBarrier(line)
      } else {
        if (preTravel.length === 0) {
          cursorState.beforeTravelX = cursorState.x
          cursorState.beforeTravelY = cursorState.y
        }
        preTravel.push(line)
      }
      continue
    }

    // 5. Unretract (positive E, no XY) -> belongs in postTravel after XY travel
    if (!hasXY && hasPosE && move.z === null) {
      if (travelMove !== null) {
        postTravel.push(line)
      } else {
        closeGroupAndPrefix()
        pushBarrier(line)
      }
      continue
    }

    // 6. Z-only move: layer Z setup if before any group/retract, Z-hop up if in preTravel/between chains, Z-hop down if after travel
    if (!hasXY && move.z !== null && move.e === null) {
      if (travelMove !== null) {
        postTravel.push(line)
      } else if (preTravel.length > 0 || activeGroup !== null) {
        if (preTravel.length === 0) {
          cursorState.beforeTravelX = cursorState.x
          cursorState.beforeTravelY = cursorState.y
        }
        preTravel.push(line)
      } else {
        pushBarrier(line)
      }
      continue
    }

    // 7. Any other move (e.g., 3D Z+XY move or wipe with E<0) acts as a barrier.
    closeGroupAndPrefix()
    pushBarrier(line)
    if (move.x !== null) { cursorState.x = move.x; cursorState.hasPos = true }
    if (move.y !== null) { cursorState.y = move.y; cursorState.hasPos = true }
  }

  finishChain()
  flushPrefixToBarrier()
  return items
}

function findEpilogueStart(lines, lastLayerStart) {
  for (let i = lastLayerStart + 1; i < lines.length; i++) {
    if (/^;\s*end\b/i.test(lines[i].trim())) return i
  }
  let end = lines.length
  while (end > lastLayerStart + 1) {
    const line = lines[end - 1].trim()
    if (line.length === 0 || line.startsWith(';')) {
      end--
      continue
    }
    const move = parseGcodeMove(line)
    if (move) break
    end--
  }
  return end
}

/**
 * Synchronize GPU/CPU 2-opt travel optimization directly onto relative-extrusion (`M83`) G-code text.
 * Safely returns the original `gcode` untouched if `M82`, `G2/G3` arcs, `G91`, or in-layer tool changes are present.
 * Preserves total extruded `E` identically and keeps preamble, epilogue, and non-move commands verbatim.
 * @param {{ gcode: string, device?: GPUDevice|null, options?: object }} args
 * @returns {Promise<{ gcode: string, stats: { engine: string, reason: string|null, beforeTravelMm: number, afterTravelMm: number, savedMm: number, savedPct: number, gpuMs: number } }>}
 */
export async function optimizeGcodeTravel({ gcode, device = null, options = {} }) {
  if (typeof gcode !== 'string' || gcode.length === 0) {
    return {
      gcode: gcode ?? '',
      stats: { engine: 'skipped', reason: 'empty G-code', beforeTravelMm: 0, afterTravelMm: 0, savedMm: 0, savedPct: 0, gpuMs: 0 },
    }
  }

  const lines = gcode.split('\n')
  const safety = inspectGcodeSafety(lines)
  if (!safety.ok) {
    return {
      gcode,
      stats: { engine: 'skipped', reason: safety.reason, beforeTravelMm: 0, afterTravelMm: 0, savedMm: 0, savedPct: 0, gpuMs: 0 },
    }
  }

  const layerStarts = []
  for (let i = safety.firstLayerLine; i < lines.length; i++) {
    if (LAYER_HEADER_RE.test(lines[i])) layerStarts.push(i)
  }
  const epilogueStart = findEpilogueStart(lines, layerStarts[layerStarts.length - 1])
  const preamble = lines.slice(0, safety.firstLayerLine)
  const epilogue = lines.slice(epilogueStart)

  const preserveRoles = Boolean(options.preserveRoles)
  const cursorState = { x: 0, y: 0, beforeTravelX: 0, beforeTravelY: 0, groupStartX: 0, groupStartY: 0, hasPos: false, modalFStr: null }

  const parsedLayers = new Array(layerStarts.length)
  const batchChains = []
  const batchStartPoints = []

  for (let l = 0; l < layerStarts.length; l++) {
    const startIdx = layerStarts[l]
    let endIdx = epilogueStart
    if (l + 1 < layerStarts.length) endIdx = layerStarts[l + 1]
    const items = parseLayerGcodeItems(lines.slice(startIdx, endIdx), cursorState)
    for (let k = 0; k < items.length; k++) {
      const item = items[k]
      if (item.kind !== 'group') continue
      for (let c = 0; c < item.chains.length; c++) item.chains[c].index = c
      const runs = splitToolRuns(item.chains, preserveRoles)
      const runBatchIndices = []
      for (let r = 0; r < runs.length; r++) {
        runBatchIndices.push(batchChains.length)
        batchChains.push(runs[r].chains)
        if (r === 0) batchStartPoints.push(item.startPoint)
        else batchStartPoints.push(null)
      }
      item.runs = runs
      item.runBatchIndices = runBatchIndices
    }
    parsedLayers[l] = items
  }

  let engine = 'cpu'
  let reason = 'no WebGPU device'
  let gpuMs = 0
  let batchResults = null

  if (device || options.travelGpu) {
    try {
      let travelGpu = options.travelGpu ?? null
      let owned = false
      if (!travelGpu) {
        travelGpu = await makeTravelGpu(device)
        owned = true
      }
      const gpuOut = await travelGpu.optimizeLayers(batchChains, { ...options, startPoints: batchStartPoints })
      batchResults = gpuOut.results
      gpuMs = gpuOut.gpuMs
      engine = 'gpu'
      reason = null
      if (owned) travelGpu.dispose()
    } catch (err) {
      engine = 'cpu'
      reason = err?.message ?? String(err)
      gpuMs = 0
      batchResults = null
    }
  }

  if (!batchResults) {
    batchResults = new Array(batchChains.length)
    for (let b = 0; b < batchChains.length; b++) {
      batchResults[b] = optimizeTravelCpu(batchChains[b], { ...options, startPoint: batchStartPoints[b] })
    }
  }

  const outLines = preamble.slice()
  let beforeTravelMm = 0
  let afterTravelMm = 0

  for (let l = 0; l < parsedLayers.length; l++) {
    const items = parsedLayers[l]
    for (let k = 0; k < items.length; k++) {
      const item = items[k]
      if (item.kind === 'barrier') {
        for (let b = 0; b < item.lines.length; b++) outLines.push(item.lines[b])
        continue
      }

      const n = item.chains.length
      const groupBefore = travelDistance(item.chains, null, null, item.startPoint)
      const combinedOrder = new Uint32Array(n)
      const combinedFlips = new Uint8Array(n)
      for (let r = 0; r < item.runs.length; r++) {
        const run = item.runs[r]
        const res = batchResults[item.runBatchIndices[r]]
        for (let i = 0; i < run.chains.length; i++) {
          combinedOrder[run.start + i] = run.start + res.order[i]
          combinedFlips[run.start + i] = res.flips[i]
        }
      }

      const groupAfter = travelDistance(item.chains, combinedOrder, combinedFlips, item.startPoint)
      beforeTravelMm += groupBefore

      if (groupAfter > groupBefore + 1e-6) {
        afterTravelMm += groupBefore
        for (let i = 0; i < n; i++) emitGcodeChain(item.chains[i], false, outLines)
      } else {
        afterTravelMm += groupAfter
        for (let i = 0; i < n; i++) {
          const chain = item.chains[combinedOrder[i]]
          const flip = combinedFlips[i] !== 0 && chain.reversible
          emitGcodeChain(chain, flip, outLines)
        }
      }
    }
  }

  for (let i = 0; i < epilogue.length; i++) outLines.push(epilogue[i])

  const savedMm = Math.max(0, beforeTravelMm - afterTravelMm)
  let savedPct = 0
  if (beforeTravelMm > 1e-9) savedPct = (savedMm / beforeTravelMm) * 100

  return {
    gcode: outLines.join('\n'),
    stats: { engine, reason, beforeTravelMm, afterTravelMm, savedMm, savedPct, gpuMs },
  }
}
