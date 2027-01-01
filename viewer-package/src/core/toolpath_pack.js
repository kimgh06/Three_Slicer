// Pure TypedArray packer for the instanced toolpath mesh and its LOD levels.
// Zero THREE.js / DOM dependency so both the main thread and toolpath_build.worker.js run the exact same code.
import { packJoin } from './toolpath_shaders.js'
import { LOD_LEVELS, baseLayerTop, typicalLayerHeight } from './toolpath_lod.js'
import { TYPE_COLOR, packColor } from './toolpath_palette.js'
import { DEFAULT_LAYER_HEIGHT, DEFAULT_LINE_WIDTH } from './viewer_defaults.js'
import {
  STRIDE, ROLE, roleOf, toolOf,
  MAX_CNC_OP_INDEX, TOOLPATH_FORMAT_FFF, TOOLPATH_FORMAT_CNC,
} from './toolpath_encoding.js'

const CNC_LINE_SIZE = 0.35
const PACKED_TYPE_COLOR = {}
for (const role of Object.keys(TYPE_COLOR)) PACKED_TYPE_COLOR[role] = packColor(TYPE_COLOR[role])

function layerHeights(layers) {
  const out = new Float32Array(layers.length)
  for (let i = 0; i < layers.length; i++) {
    const z = Number(layers[i]?.z) || 0
    let below = 0
    if (i > 0) below = Number(layers[i - 1]?.z) || 0
    let h = z
    if (i > 0) h = z - below
    if (h > 1e-6) out[i] = h
    else out[i] = DEFAULT_LAYER_HEIGHT
  }
  return out
}

const pathsOf = (layer) => {
  if (layer?.paths?.length) return layer.paths
  return null
}

const segCountOf = (layer) => {
  const p = pathsOf(layer)
  if (!p) return 0
  return Math.floor(p.length / STRIDE)
}

const sameEndToStart = (iEnd, iStart, s, t) => {
  const a = s * 3
  const b = t * 3
  return iEnd[a] === iStart[b] && iEnd[a + 1] === iStart[b + 1] && iEnd[a + 2] === iStart[b + 2]
}

function buildLodLevelsFromPrefix(iStart, iEnd, iHW, iColor, iLayer, iJoin, iTool, layerSegPrefix, layerCount, baseTop) {
  let top = 0
  for (let l = layerCount - 1; l >= 0; l--) {
    if (layerSegPrefix[l + 1] > layerSegPrefix[l]) {
      top = l
      break
    }
  }
  return LOD_LEVELS.map((k) => {
    const keptLayers = []
    let kept = 0
    for (let l = 0; l < layerCount; l++) {
      const start = layerSegPrefix[l]
      const end = layerSegPrefix[l + 1]
      if (end <= start) continue
      if (l > baseTop && (top - l) % k !== 0) continue
      let span = 1
      if (l > baseTop) span = Math.min(k, l - baseTop)
      keptLayers.push({ start, end, span })
      kept += end - start
    }
    const source = new Uint32Array(kept)
    const lStart = new Float32Array(kept * 3)
    const lEnd = new Float32Array(kept * 3)
    const lHW = new Float32Array(kept * 2)
    const lColor = new Float32Array(kept)
    const lLayer = new Float32Array(kept)
    const lJoin = new Float32Array(kept)
    const lTool = new Float32Array(kept)
    let j = 0
    for (let r = 0; r < keptLayers.length; r++) {
      const { start, end, span } = keptLayers[r]
      const len = end - start
      lColor.set(iColor.subarray(start, end), j)
      lLayer.set(iLayer.subarray(start, end), j)
      lJoin.set(iJoin.subarray(start, end), j)
      lTool.set(iTool.subarray(start, end), j)
      for (let s = start; s < end; s++) source[j + (s - start)] = s
      if (span === 1) {
        lStart.set(iStart.subarray(start * 3, end * 3), j * 3)
        lEnd.set(iEnd.subarray(start * 3, end * 3), j * 3)
        lHW.set(iHW.subarray(start * 2, end * 2), j * 2)
      } else {
        const dropFactor = (span - 1) * 0.5
        for (let s = start; s < end; s++) {
          const dst = j + (s - start)
          const dst3 = dst * 3
          const dst2 = dst * 2
          const s3 = s * 3
          const s2 = s * 2
          const height = iHW[s2]
          const drop = height * dropFactor
          lStart[dst3] = iStart[s3]
          lStart[dst3 + 1] = iStart[s3 + 1]
          lStart[dst3 + 2] = iStart[s3 + 2] - drop
          lEnd[dst3] = iEnd[s3]
          lEnd[dst3 + 1] = iEnd[s3 + 1]
          lEnd[dst3 + 2] = iEnd[s3 + 2] - drop
          lHW[dst2] = height * span
          lHW[dst2 + 1] = iHW[s2 + 1]
        }
      }
      j += len
    }
    return { k, source, lStart, lEnd, lHW, lColor, lLayer, lJoin, lTool }
  })
}

function measureHeightsAndWidth(iHW, nSeg) {
  const layerHeight = typicalLayerHeight(s => iHW[s * 2], nSeg)
  let widest = 0
  for (let s = 0; s < nSeg; s++) {
    widest = Math.max(widest, iHW[s * 2], iHW[s * 2 + 1])
  }
  return { layerHeight, widest }
}

/**
 * Packs a buildSegmentData() result into the per-instance TypedArrays consumed by makeToolpath(),
 * plus all coarse LOD levels. Used as fallback when callers pass an already-built SegmentData.
 */
export function packToolpathBuffers(data) {
  const { nSeg, position, hwa, meta } = data
  const iStart = new Float32Array(nSeg * 3)
  const iEnd = new Float32Array(nSeg * 3)
  const iHW = new Float32Array(nSeg * 2)
  const iColor = new Float32Array(nSeg)
  const iLayer = new Float32Array(nSeg)
  const iJoin = new Float32Array(nSeg)
  const iTool = new Float32Array(nSeg)
  const vTool = meta?.vTool
  let maxTool = 0

  for (let s = 0; s < nSeg; s++) {
    const a = (s * 2) * 4
    const b = (s * 2 + 1) * 4
    iStart[s * 3] = position[a]
    iStart[s * 3 + 1] = position[a + 1]
    iStart[s * 3 + 2] = position[a + 2]
    iEnd[s * 3] = position[b]
    iEnd[s * 3 + 1] = position[b + 1]
    iEnd[s * 3 + 2] = position[b + 2]
    iHW[s * 2] = hwa[a]
    iHW[s * 2 + 1] = hwa[a + 1]
    iColor[s] = hwa[a + 3]
    iLayer[s] = meta.vLayer[s * 2]
    iJoin[s] = packJoin(hwa[a + 2], hwa[b + 2])
    let tool = 0
    if (vTool) tool = vTool[s * 2]
    iTool[s] = tool
    if (tool > maxTool) maxTool = tool
  }

  const lodLevels = buildLodLevelsFromPrefix(
    iStart, iEnd, iHW, iColor, iLayer, iJoin, iTool,
    data.layerSegPrefix, data.layerCount, baseLayerTop(meta.vType, meta.vLayer),
  )
  const { layerHeight, widest } = measureHeightsAndWidth(iHW, nSeg)
  return {
    iStart, iEnd, iHW, iColor, iLayer, iJoin, iTool,
    maxTool, layerHeight, widest, lodLevels,
  }
}

/**
 * Builds SegmentData (without position/hwa/segIndex) AND packed GPU/LOD arrays directly from a layer stream,
 * skipping the 80 B/segment temporary vertex buffers and copy pass.
 */
export function buildToolpathPayload(layers, defaultLineWidth, opts = {}) {
  let src = []
  if (Array.isArray(layers)) src = layers
  const isCnc = Boolean(opts.cnc || opts.formatVersion === TOOLPATH_FORMAT_CNC)
  const showRibbon = Boolean(opts.toolRibbon)
  let formatVersion = TOOLPATH_FORMAT_FFF
  if (isCnc) formatVersion = TOOLPATH_FORMAT_CNC
  const layerCount = src.length
  let fallbackWidth = DEFAULT_LINE_WIDTH
  if (Number(defaultLineWidth) > 0) fallbackWidth = Number(defaultLineWidth)
  const heights = layerHeights(src)

  // ---- pass 1: exact buffer sizes
  const layerSegPrefix = new Uint32Array(layerCount + 1)
  const travelPrefix = new Uint32Array(layerCount + 1)
  const movePrefix = new Uint32Array(layerCount + 1)
  let nSeg = 0
  let nTrav = 0
  let nMove = 0
  for (let li = 0; li < layerCount; li++) {
    const paths = pathsOf(src[li])
    const count = segCountOf(src[li])
    for (let s = 0; s < count; s++) {
      if (roleOf(paths[s * STRIDE + 3]) === ROLE.TRAVEL) nTrav++
      else nSeg++
    }
    nMove += count
    layerSegPrefix[li + 1] = nSeg
    travelPrefix[li + 1] = nTrav
    movePrefix[li + 1] = nMove
  }

  const nV = nSeg * 2
  const iStart = new Float32Array(nSeg * 3)
  const iEnd = new Float32Array(nSeg * 3)
  const iHW = new Float32Array(nSeg * 2)
  const iColor = new Float32Array(nSeg)
  const iLayer = new Float32Array(nSeg)
  const iJoin = new Float32Array(nSeg)
  const iTool = new Float32Array(nSeg)

  const vType = new Uint8Array(nV)
  let vTool = new Uint8Array(nV)
  if (isCnc) vTool = new Uint16Array(nV)
  const vWidth = new Float32Array(nV)
  const vHeight = new Float32Array(nV)
  const vLayer = new Int32Array(nV)

  const travelPos = new Float32Array(nTrav * 6)
  const movePos = new Float32Array(nMove * 3)
  const moveKind = new Uint8Array(nMove)
  const typeLengths = new Float64Array(16)
  const heading = new Float64Array(nSeg)
  const hasPlanar = new Uint8Array(nSeg)

  let hasNaN = false
  let maxAbs = 0
  let encodingOverflow = false
  let maxTool = 0
  let widest = 0
  let baseTop = 0
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity

  const expandBounds = (px, py, cz) => {
    if (px < minX) minX = px
    if (px > maxX) maxX = px
    if (py < minY) minY = py
    if (py > maxY) maxY = py
    if (cz < minZ) minZ = cz
    if (cz > maxZ) maxZ = cz
    const reach = Math.max(Math.abs(px), Math.abs(py), Math.abs(cz))
    if (reach > maxAbs) maxAbs = reach
  }

  // ---- pass 2: write directly into instanced GPU arrays + compact metadata
  let si = 0
  let ti = 0
  let mi = 0
  for (let li = 0; li < layerCount; li++) {
    const layer = src[li]
    const paths = pathsOf(layer)
    const count = segCountOf(layer)
    const widths = layer?.widths
    let height = heights[li]
    let halfHeight = height / 2
    if (isCnc) {
      height = CNC_LINE_SIZE
      halfHeight = 0
    }

    for (let s = 0; s < count; s++) {
      const o = s * STRIDE
      const x0 = paths[o]
      const y0 = paths[o + 1]
      const z0 = paths[o + 2]
      const x1 = paths[o + 4]
      const y1 = paths[o + 5]
      const z1 = paths[o + 6]
      const enc = paths[o + 3] | 0
      const role = roleOf(enc)
      let tool = toolOf(enc)
      if (isCnc && tool > MAX_CNC_OP_INDEX) {
        encodingOverflow = true
        tool = MAX_CNC_OP_INDEX
      }

      if (!Number.isFinite(x0 + y0 + z0 + x1 + y1 + z1)) hasNaN = true

      if (role === ROLE.TRAVEL) moveKind[mi] = 0
      else moveKind[mi] = 1
      movePos[mi * 3] = x1
      movePos[mi * 3 + 1] = y1
      movePos[mi * 3 + 2] = z1
      mi++

      if (role === ROLE.TRAVEL) {
        const t = ti * 6
        travelPos[t] = x0
        travelPos[t + 1] = y0
        travelPos[t + 2] = z0
        travelPos[t + 3] = x1
        travelPos[t + 4] = y1
        travelPos[t + 5] = z1
        ti++
        continue
      }

      let width = fallbackWidth
      if (isCnc && !showRibbon) {
        width = CNC_LINE_SIZE
      } else {
        const rawWidth = Number(widths ? widths[s] : NaN)
        if (Number.isFinite(rawWidth) && rawWidth > 0) width = rawWidth
      }

      const dx = x1 - x0
      const dy = y1 - y0
      const dz = z1 - z0
      const planarSq = dx * dx + dy * dy
      const angle = Math.atan2(dy, dx)
      const length = Math.sqrt(planarSq + dz * dz)
      if (Number.isFinite(length)) typeLengths[role] += length
      if (height > widest) widest = height
      if (width > widest) widest = width
      if ((role === ROLE.RAFT || role === ROLE.SKIRT) && li > baseTop) baseTop = li

      const cz0 = z0 - halfHeight
      const cz1 = z1 - halfHeight
      const p3 = si * 3
      const p2 = si * 2
      iStart[p3] = x0
      iStart[p3 + 1] = y0
      iStart[p3 + 2] = cz0
      iEnd[p3] = x1
      iEnd[p3 + 1] = y1
      iEnd[p3 + 2] = cz1
      iHW[p2] = height
      iHW[p2 + 1] = width
      iColor[si] = PACKED_TYPE_COLOR[role] ?? PACKED_TYPE_COLOR[1]
      iLayer[si] = li
      iTool[si] = tool
      if (tool > maxTool) maxTool = tool

      vType[p2] = role
      vType[p2 + 1] = role
      vTool[p2] = tool
      vTool[p2 + 1] = tool
      vWidth[p2] = width
      vWidth[p2 + 1] = width
      vHeight[p2] = height
      vHeight[p2 + 1] = height
      vLayer[p2] = li
      vLayer[p2 + 1] = li

      heading[si] = angle
      if (planarSq > 0) hasPlanar[si] = 1
      expandBounds(x0, y0, cz0)
      expandBounds(x1, y1, cz1)
      si++
    }
  }

  // Link consecutive bead headings directly into packed iJoin (zero joinStart/joinEnd temporaries)
  const joinable = (s, t) =>
    iLayer[s] === iLayer[t] && sameEndToStart(iEnd, iStart, s, t)
    && hasPlanar[s] === 1 && hasPlanar[t] === 1
  let runFirst = 0
  for (let s = 0; s < nSeg; s++) {
    if (s + 1 < nSeg && joinable(s, s + 1)) continue
    const closed = runFirst < s && joinable(s, runFirst)
    for (let k = runFirst; k <= s; k++) {
      let startH = heading[k]
      if (k > runFirst) startH = heading[k - 1]
      else if (closed) startH = heading[s]
      let endH = heading[k]
      if (k < s) endH = heading[k + 1]
      else if (closed) endH = heading[runFirst]
      iJoin[k] = packJoin(startH, endH)
    }
    runFirst = s + 1
  }

  let bbox = null
  if (nV > 0 && Number.isFinite(minX)) {
    bbox = { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] }
  }

  const lodLevels = buildLodLevelsFromPrefix(
    iStart, iEnd, iHW, iColor, iLayer, iJoin, iTool,
    layerSegPrefix, layerCount, baseTop,
  )
  const layerHeight = typicalLayerHeight(s => iHW[s * 2], nSeg)

  return {
    seg: {
      position: null, hwa: null, segIndex: null, nV, nSeg,
      layerSegPrefix, travelPos, travelPrefix, nTrav,
      movePos, moveKind, movePrefix,
      layerCount, maxAbs, hasNaN, encodingOverflow, formatVersion, typeLengths, bbox,
      cnc: isCnc,
      meta: { vType, vTool, vWidth, vHeight, vLayer },
    },
    packed: {
      iStart, iEnd, iHW, iColor, iLayer, iJoin, iTool,
      maxTool, layerHeight, widest, lodLevels,
    },
  }
}

/**
 * Collects unique ArrayBuffers inside a buildToolpathPayload() result for zero-copy Worker transfer.
 */
export function collectToolpathTransferables(payload) {
  const seen = new Set()
  const add = (typed) => {
    if (typed && typed.buffer instanceof ArrayBuffer) seen.add(typed.buffer)
  }
  const { seg, packed } = payload
  add(seg.layerSegPrefix)
  add(seg.travelPos)
  add(seg.travelPrefix)
  add(seg.movePos)
  add(seg.moveKind)
  add(seg.movePrefix)
  add(seg.typeLengths)
  if (seg.meta) {
    add(seg.meta.vType)
    add(seg.meta.vTool)
    add(seg.meta.vWidth)
    add(seg.meta.vHeight)
    add(seg.meta.vLayer)
  }
  add(packed.iStart)
  add(packed.iEnd)
  add(packed.iHW)
  add(packed.iColor)
  add(packed.iLayer)
  add(packed.iJoin)
  add(packed.iTool)
  for (const level of packed.lodLevels) {
    add(level.source)
    add(level.lStart)
    add(level.lEnd)
    add(level.lHW)
    add(level.lColor)
    add(level.lLayer)
    add(level.lJoin)
    add(level.lTool)
  }
  return Array.from(seen)
}
