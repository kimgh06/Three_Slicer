// Kernel layer stream -> the GPU attribute buffers the toolpath shader reads, plus the queries the UI makes
// about them.
//
// Written from viewer/TOOLPATH_SPEC.md §2-3 and §6.
//
// Two passes on purpose. A slice of a large model is millions of segments, so the buffers are typed arrays
// sized exactly once: pass 1 counts extrusions, travels and moves per layer, pass 2 fills. Growing JS arrays
// and converting at the end would hold both representations at peak.
//
// The role field is packed: enc = role + tool * 16 (see the spec). Everything downstream reads the DECODED
// role and tool out of meta, never the raw enc — that decode happens here, once.
import { TYPE_COLOR, TYPE_LABEL, packColor } from './toolpath_palette.js'
import { DEFAULT_LAYER_HEIGHT, DEFAULT_LINE_WIDTH } from './viewer_defaults.js'
import {
  STRIDE, ROLE, roleOf, toolOf,
  MAX_CNC_OP_INDEX, TOOLPATH_FORMAT_FFF, TOOLPATH_FORMAT_CNC,
} from './toolpath_encoding.js'


const packedTypeColor = {}
for (const role of Object.keys(TYPE_COLOR)) packedTypeColor[role] = packColor(TYPE_COLOR[role])

/** Layer heights from the z ladder: each layer's height is its rise over the one below. The first layer has
 *  nothing below it, so it takes its own z — a raft or a lifted first layer would otherwise report a bead
 *  taller than it prints. A non-positive result falls back rather than producing a zero-height bead. */
function layerHeights(layers) {
  const out = new Float32Array(layers.length)
  for (let i = 0; i < layers.length; i++) {
    const z = Number(layers[i]?.z) || 0
    const below = i > 0 ? (Number(layers[i - 1]?.z) || 0) : 0
    const h = i > 0 ? z - below : z
    out[i] = h > 1e-6 ? h : DEFAULT_LAYER_HEIGHT
  }
  return out
}

const pathsOf = (layer) => (layer?.paths?.length ? layer.paths : null)
const segCountOf = (layer) => { const p = pathsOf(layer); return p ? Math.floor(p.length / STRIDE) : 0 }

const samePoint = (position, a, b) =>
  position[a] === position[b] && position[a + 1] === position[b + 1] && position[a + 2] === position[b + 2]

/** Each endpoint's `hwa[+2]` becomes the heading of the extrusion it joins there: the previous one at a start,
 *  the next one at an end, wrapping round a closed loop. An endpoint with nothing joined keeps its own segment's
 *  heading. The shader puts the bead's side corners on the bisector of the two headings, so consecutive beads
 *  meet instead of leaving a wedge on the outside of every turn and a corner sticking out of every short
 *  segment. Joined means consecutive in the stream, in one layer, sharing the exact endpoint (both values come
 *  from the same stream float, so equality is exact), and neither zero-length (it has no heading). */
function linkJoins(position, hwa, vLayer, nSeg, heading, planarLength) {
  const join = (s, t) => {
    hwa[s * 8 + 4 + 2] = heading[t]
    hwa[t * 8 + 2] = heading[s]
  }
  const joinable = (s, t) =>
    vLayer[s * 2] === vLayer[t * 2] && samePoint(position, s * 8 + 4, t * 8)
    && planarLength[s] > 0 && planarLength[t] > 0
  let runFirst = 0
  for (let s = 0; s < nSeg; s++) {
    if (s + 1 < nSeg && joinable(s, s + 1)) { join(s, s + 1); continue }
    if (runFirst < s && joinable(s, runFirst)) join(s, runFirst)
    runFirst = s + 1
  }
}

/**
 * layers[{z, paths(stride 8), widths[]}] -> SegmentData.
 *
 * `defaultLineWidth` stands in wherever the stream carries no usable width — G-code without a `;WIDTH:`
 * comment, or a kernel result whose widths array is short. A zero-width bead is invisible, so "unknown"
 * must resolve to something drawable rather than to nothing.
 */
const CNC_LINE_SIZE = 0.35

export function buildSegmentData(layers, defaultLineWidth, opts = {}) {
  const src = Array.isArray(layers) ? layers : []
  const isCnc = Boolean(opts.cnc || opts.formatVersion === TOOLPATH_FORMAT_CNC)
  const showRibbon = Boolean(opts.toolRibbon)
  let formatVersion = TOOLPATH_FORMAT_FFF
  if (isCnc) formatVersion = TOOLPATH_FORMAT_CNC
  const layerCount = src.length
  let fallbackWidth = DEFAULT_LINE_WIDTH
  if (Number(defaultLineWidth) > 0) fallbackWidth = Number(defaultLineWidth)
  const heights = layerHeights(src)

  // ---- pass 1: counts, so every buffer is allocated once at its final size
  const layerSegPrefix = new Uint32Array(layerCount + 1)
  const travelPrefix = new Uint32Array(layerCount + 1)
  const movePrefix = new Uint32Array(layerCount + 1)
  let nSeg = 0, nTrav = 0, nMove = 0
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

  const nV = nSeg * 2                      // one vertex per segment endpoint; the shader expands the bead
  const position = new Float32Array(nV * 4)   // [x, y, z - h/2, 0] — vec4 keeps the attribute 16-byte aligned
  const hwa = new Float32Array(nV * 4)        // [height, width, joined heading (linkJoins), packed feature colour]
  const segIndex = new Uint32Array(nV * 2)    // [segment index, layer index]
  const vType = new Uint8Array(nV)
  let vTool
  if (isCnc) vTool = new Uint16Array(nV)
  else vTool = new Uint8Array(nV)
  const vWidth = new Float32Array(nV)
  const vHeight = new Float32Array(nV)
  const vLayer = new Int32Array(nV)
  const travelPos = new Float32Array(nTrav * 6)
  const movePos = new Float32Array(nMove * 3)   // the move endpoint at its TRUE path z, for the scrub cursor
  const moveKind = new Uint8Array(nMove)        // 0 = travel, 1 = extrusion
  const typeLengths = new Float64Array(16)
  // Each extrusion's heading and length in the plane, kept for linkJoins: it read both back from `position` with an
  //  atan2 and up to four hypot calls per segment (measured on a 28-plate project: 1.9 s of the main thread).
  const heading = new Float64Array(nSeg)
  const planarLength = new Float64Array(nSeg)

  let hasNaN = false, maxAbs = 0, encodingOverflow = false
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity

  // ---- pass 2: fill
  let vi = 0, si = 0, ti = 0, mi = 0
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

    // One endpoint of the extrusion being filled (segment `si`, role, tool, width, angle and colour below).
    //  The path z is the NOZZLE, and plastic is laid below it — so the bead centre sits half a layer height down,
    //  and the shader expands +/- halfHeight around it.
    let role = 0, tool = 0, width = 0, angle = 0, colour = 0
    const putVertex = (px, py, pz) => {
      const p = vi * 4, cz = pz - halfHeight
      position[p] = px; position[p + 1] = py; position[p + 2] = cz; position[p + 3] = 0
      hwa[p] = height; hwa[p + 1] = width; hwa[p + 2] = angle; hwa[p + 3] = colour
      segIndex[vi * 2] = si; segIndex[vi * 2 + 1] = li
      vType[vi] = role; vTool[vi] = tool
      vWidth[vi] = width; vHeight[vi] = height; vLayer[vi] = li
      vi++
      if (px < minX) minX = px
      if (px > maxX) maxX = px
      if (py < minY) minY = py
      if (py > maxY) maxY = py
      if (cz < minZ) minZ = cz
      if (cz > maxZ) maxZ = cz
      const reach = Math.max(Math.abs(px), Math.abs(py), Math.abs(cz))
      if (reach > maxAbs) maxAbs = reach
    }

    for (let s = 0; s < count; s++) {
      const o = s * STRIDE
      const x0 = paths[o], y0 = paths[o + 1], z0 = paths[o + 2]
      const x1 = paths[o + 4], y1 = paths[o + 5], z1 = paths[o + 6]
      const enc = paths[o + 3] | 0
      role = roleOf(enc)
      tool = toolOf(enc)
      if (isCnc && tool > MAX_CNC_OP_INDEX) {
        encodingOverflow = true
        tool = MAX_CNC_OP_INDEX
      }

      if (!Number.isFinite(x0 + y0 + z0 + x1 + y1 + z1)) hasNaN = true

      // The move list is the PERFORMED order — extrusions and travels interleaved as the machine does them.
      //  It is the only record of that order once the two go to separate buffers, and moveCursor needs it.
      moveKind[mi] = role === ROLE.TRAVEL ? 0 : 1
      movePos[mi * 3] = x1; movePos[mi * 3 + 1] = y1; movePos[mi * 3 + 2] = z1
      mi++

      if (role === ROLE.TRAVEL) {
        const t = ti * 6
        travelPos[t] = x0; travelPos[t + 1] = y0; travelPos[t + 2] = z0
        travelPos[t + 3] = x1; travelPos[t + 4] = y1; travelPos[t + 5] = z1
        ti++
        continue
      }

      const rawWidth = widths ? Number(widths[s]) : NaN
      if (isCnc && !showRibbon) {
        width = CNC_LINE_SIZE
      } else {
        width = fallbackWidth
        if (Number.isFinite(rawWidth) && rawWidth > 0) width = rawWidth
      }
      const dx = x1 - x0, dy = y1 - y0
      angle = Math.atan2(dy, dx)
      const length = Math.hypot(dx, dy, z1 - z0)
      if (Number.isFinite(length)) typeLengths[role] += length

      colour = packedTypeColor[role] ?? packedTypeColor[1]
      heading[si] = angle
      planarLength[si] = Math.hypot(dx, dy)
      putVertex(x0, y0, z0)
      putVertex(x1, y1, z1)
      si++
    }
  }

  linkJoins(position, hwa, vLayer, nSeg, heading, planarLength)

  const bbox = nV > 0 && Number.isFinite(minX)
    ? { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] }
    : null

  return {
    position, hwa, segIndex, nV, nSeg,
    layerSegPrefix, travelPos, travelPrefix, nTrav,
    movePos, moveKind, movePrefix,
    layerCount, maxAbs, hasNaN, encodingOverflow, formatVersion, typeLengths, bbox,
    cnc: isCnc,
    meta: { vType, vTool, vWidth, vHeight, vLayer },
  }
}

/** Extruded length share per role, descending, summing to 100. The kernel reports no per-role TIME, so
 *  length stands in for it — which is why this is a share and never a duration. */
export function roleRatios(typeLengths) {
  const lengths = typeLengths ?? []
  let total = 0
  for (let i = 0; i < 16; i++) total += Number(lengths[i]) || 0
  if (total <= 0) return []
  const out = []
  for (let i = 0; i < 16; i++) {
    const v = Number(lengths[i]) || 0
    if (v <= 0) continue
    out.push({ type: i, label: TYPE_LABEL[i] ?? String(i), pct: v / total * 100, color: TYPE_COLOR[i] ?? TYPE_COLOR[1] })
  }
  return out.sort((a, b) => b.pct - a.pct)
}

const movesIn = (data, layer) =>
  (layer >= 0 && layer < data.layerCount) ? data.movePrefix[layer + 1] - data.movePrefix[layer] : 0

/** Moves in one layer — extrusions and travels together, because that is what the scrub bar walks. */
export function layerMoveCount(data, layer) {
  return movesIn(data, layer)
}

/** The topmost layer in [lo, hi] that actually has moves, or lo when none does. The scrub bar follows the
 *  layer slider's upper thumb, and a layer with no moves would leave it with nothing to walk. */
export function topMoveLayer(data, lo, hi) {
  const top = Math.min(hi, data.layerCount - 1)
  for (let l = top; l >= lo; l--) if (movesIn(data, l) > 0) return l
  return lo
}

/**
 * Where the nozzle is after `at` moves into `layer`, and how much of each draw list that accounts for.
 *
 * `segCount + travCount === at` always (clamped to the layer's move count): the two lists partition the
 * performed order, which is the property the scrub bar depends on to draw a partial layer.
 */
export function moveCursor(data, layer, at) {
  const total = movesIn(data, layer)
  const k = Math.max(0, Math.min(Number(at) || 0, total))
  const base = (layer >= 0 && layer < data.layerCount) ? data.movePrefix[layer] : 0

  let segCount = 0, travCount = 0
  for (let i = 0; i < k; i++) {
    if (data.moveKind[base + i] === 0) travCount++
    else segCount++
  }
  if (k === 0) return { point: null, segCount: 0, travCount: 0, onTravel: false }

  const m = base + k - 1
  return {
    point: [data.movePos[m * 3], data.movePos[m * 3 + 1], data.movePos[m * 3 + 2]],
    segCount, travCount,
    onTravel: data.moveKind[m] === 0,
  }
}
