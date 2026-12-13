// CNC G-code parser with explicit modal state -> toolpath stream for the viewer.
// Runs in Node and browser workers without DOM or React dependencies.

import {
  ROLE, STRIDE, MAX_CNC_OP_INDEX, TOOLPATH_FORMAT_CNC, encodeRole,
} from './toolpath_encoding.js'

const EPS = 1e-6
const INITIAL_SEGMENTS = 256
const INCH_TO_MM = 25.4
const DEFAULT_TOOL_WIDTH = 3.175
const ARC_CHORD_MM = 0.3
const MAX_ARC_SEGMENTS = 360

const UNSUPPORTED_CODES = new Set([
  'G41', 'G41.1', 'G42', 'G42.1', 'G51', 'G52', 'G68', 'G69',
  'G73', 'G74', 'G76', 'G82', 'G84', 'G85', 'G86', 'G87', 'G88', 'G89',
  'G95', 'G96', 'G97', 'M98', 'M99',
])

const PLANE_AXES = {
  G17: { u: 'X', v: 'Y', w: 'Z', i: 'I', j: 'J', cwSign: -1 },
  G18: { u: 'Z', v: 'X', w: 'Y', i: 'K', j: 'I', cwSign: -1 },
  G19: { u: 'Y', v: 'Z', w: 'X', i: 'J', j: 'K', cwSign: -1 },
}

const WCS_CODES = new Set(['G54', 'G55', 'G56', 'G57', 'G58', 'G59'])

/**
 * Strip inline parenthetical comments `( ... )` and `; ...` comments, returning
 * `{ code, comment }` without altering string tokens inside comments.
 */
function splitGcodeLine(rawLine) {
  let code = ''
  const comments = []
  let inParen = false
  let parenBuf = ''
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i]
    if (inParen) {
      if (ch === ')') {
        inParen = false
        comments.push(parenBuf.trim())
        parenBuf = ''
      } else {
        parenBuf += ch
      }
      continue
    }
    if (ch === '(') {
      inParen = true
      continue
    }
    if (ch === ';') {
      comments.push(rawLine.slice(i + 1).trim())
      break
    }
    code += ch
  }
  return { code: code.trim(), comment: comments.join(' ').trim() }
}

/**
 * Tokenize a stripped G-code command line into uppercase letter+number words.
 * Handles compact words like `G1X10Y20` as well as space-separated words.
 */
function tokenizeWords(code) {
  const words = []
  const upper = code.toUpperCase()
  let i = 0
  while (i < upper.length) {
    const ch = upper[i]
    if (ch <= ' ') {
      i++
      continue
    }
    if (ch === '%' || ch === 'N') {
      if (ch === '%') {
        i++
        continue
      }
      // Skip N-line numbers at the start of a block
      if (words.length === 0) {
        i++
        while (i < upper.length && upper[i] >= '0' && upper[i] <= '9') i++
        continue
      }
    }
    if (ch === '#' || ch === 'O') {
      words.push(upper.slice(i).trim())
      break
    }
    if (ch >= 'A' && ch <= 'Z') {
      let j = i + 1
      while (j < upper.length) {
        const c = upper[j]
        const isNumChar = (c >= '0' && c <= '9') || c === '.' || c === '-' || c === '+'
        if (!isNumChar) break
        j++
      }
      words.push(upper.slice(i, j))
      i = j
      continue
    }
    i++
  }
  return words
}

/**
 * Detect whether G-code text is CNC or FFF by inspecting extension and command tokens
 * (never comment substrings).
 */
export function detectGcodeDialect(text, opts = {}) {
  if (opts.dialect === 'cnc' || opts.technology === 'cnc') return 'cnc'
  if (opts.dialect === 'fff' || opts.technology === 'fff' || opts.technology === 'sla') return 'fff'
  if (typeof opts.filename === 'string') {
    const lower = opts.filename.toLowerCase()
    if (lower.endsWith('.nc') || lower.endsWith('.tap')) return 'cnc'
  }
  const src = String(text ?? '')
  const limit = Math.min(src.length, 65536)
  let hasEWord = false
  let hasSpindle = false
  let lineStart = 0
  while (lineStart < limit) {
    let lineEnd = src.indexOf('\n', lineStart)
    if (lineEnd < 0 || lineEnd > limit) lineEnd = limit
    const { code } = splitGcodeLine(src.slice(lineStart, lineEnd))
    lineStart = lineEnd + 1
    if (!code) continue
    const words = tokenizeWords(code)
    for (const w of words) {
      if (w[0] === 'E' && w.length > 1) hasEWord = true
      if (w === 'M3' || w === 'M03' || w === 'M4' || w === 'M04') hasSpindle = true
    }
    if (hasEWord) return 'fff'
  }
  if (hasSpindle) return 'cnc'
  return 'fff'
}

function normalizeGCode(word) {
  if (word[0] !== 'G' && word[0] !== 'M') return word
  const numStr = word.slice(1)
  if (!numStr) return word
  const dot = numStr.indexOf('.')
  if (dot >= 0) {
    const intPart = String(parseInt(numStr.slice(0, dot), 10))
    const fracPart = numStr.slice(dot)
    if (intPart === 'NaN') return word
    return word[0] + intPart + fracPart
  }
  const num = parseInt(numStr, 10)
  if (Number.isNaN(num)) return word
  return word[0] + String(num)
}

/**
 * Parse a CNC G-code program with full modal state into viewer-ready operation layers,
 * diagnostics, and time-estimate breakdown.
 */
export function parseCncGcode(text, opts = {}) {
  const src = String(text ?? '')
  const wcsOffsets = opts.wcsOffsets ?? {}
  const toolLengths = opts.toolLengths ?? {}
  let rapidRate = 0
  if (Number(opts.rapidRate) > 0) rapidRate = Number(opts.rapidRate)
  let toolChangeSeconds = null
  if (opts.toolChangeSeconds !== null && opts.toolChangeSeconds !== undefined && Number(opts.toolChangeSeconds) >= 0) {
    toolChangeSeconds = Number(opts.toolChangeSeconds)
  }
  const supportG93 = opts.supportG93 !== false
  let defaultWidth = DEFAULT_TOOL_WIDTH
  if (Number(opts.defaultWidth) > 0) defaultWidth = Number(opts.defaultWidth)

  // Modal state (in mm internally)
  const pos = { X: 0, Y: 0, Z: 0 }
  const g92Offset = { X: 0, Y: 0, Z: 0 }
  let motionMode = 0
  let unitsScale = 1
  let absXYZ = true
  let absIJK = false
  let plane = 'G17'
  let feedMode = 'G94'
  let feedRate = 0
  let wcs = 'G54'
  let tool = 0
  let spindleRpm = 0
  let spindleState = 'M5'
  let activeRole = ROLE.CUT
  let toolLengthOffset = 0
  let cannedCycle = null
  let cannedRetractMode = 'G98'
  let cannedInitialZ = 0
  let cannedR = 0
  let cannedZ = 0
  let cannedQ = 0

  const diagnostics = []
  const warnedOffsets = new Set()
  let incompletePreview = false
  let hasExplicitOpMarkers = false

  const operations = []
  const layerBuckets = []
  let currentOpIndex = -1
  let currentOp = null

  const toolsUsed = new Set()
  let toolChanges = 0
  let rapidLength = 0
  let cutLength = 0
  let feedSeconds = 0
  let rapidSeconds = 0
  let dwellSeconds = 0
  let hasUnknownFeed = false
  let nSeg = 0
  let nTravel = 0

  const addDiag = (line, code, type, message) => {
    incompletePreview = true
    diagnostics.push({ line, code, type, message })
  }

  const ensureOp = (index, name, toolId) => {
    if (index > MAX_CNC_OP_INDEX) {
      addDiag(0, 'OP', 'CNC_ENCODING_OVERFLOW', `Operation index ${index} exceeds max ${MAX_CNC_OP_INDEX}`)
      return currentOp
    }
    if (currentOp && currentOp.index === index) return currentOp
    const existing = operations.find(op => op.index === index)
    if (existing) {
      currentOpIndex = index
      currentOp = existing
      return existing
    }
    const op = {
      index,
      name: name || `Operation ${index + 1}`,
      tool: toolId,
      z: 0,
      hasZ: false,
    }
    operations.push(op)
    layerBuckets.push({
      z: 0,
      p: new Float32Array(INITIAL_SEGMENTS * STRIDE),
      w: new Float32Array(INITIAL_SEGMENTS),
      segments: 0,
    })
    currentOpIndex = index
    currentOp = op
    return op
  }

  const getActiveBucket = () => {
    if (currentOpIndex < 0) ensureOp(0, 'Program', tool)
    const idx = operations.indexOf(currentOp)
    return layerBuckets[idx]
  }

  const appendSegment = (x0, y0, z0, x1, y1, z1, role, width) => {
    const dist = Math.hypot(x1 - x0, y1 - y0, z1 - z0)
    if (dist < EPS) return 0
    const bucket = getActiveBucket()
    if (bucket.segments === bucket.w.length) {
      const nextP = new Float32Array(bucket.p.length * 2)
      const nextW = new Float32Array(bucket.w.length * 2)
      nextP.set(bucket.p)
      nextW.set(bucket.w)
      bucket.p = nextP
      bucket.w = nextW
    }
    const enc = encodeRole(role, currentOpIndex)
    const at = bucket.segments * STRIDE
    bucket.p[at] = x0
    bucket.p[at + 1] = y0
    bucket.p[at + 2] = z0
    bucket.p[at + 3] = enc
    bucket.p[at + 4] = x1
    bucket.p[at + 5] = y1
    bucket.p[at + 6] = z1
    bucket.p[at + 7] = enc
    bucket.w[bucket.segments] = width
    bucket.segments++
    if (!currentOp.hasZ || z1 < currentOp.z) {
      currentOp.z = z1
      currentOp.hasZ = true
      bucket.z = z1
    }
    if (role === ROLE.TRAVEL) {
      nTravel++
      rapidLength += dist
      if (rapidRate > 0) rapidSeconds += dist / (rapidRate / 60)
    } else {
      nSeg++
      cutLength += dist
    }
    return dist
  }

  const currentOffset = (useG53, lineNum) => {
    if (useG53) {
      if (!wcsOffsets.G53 && !opts.machineOffset && !warnedOffsets.has('G53')) {
        warnedOffsets.add('G53')
        addDiag(lineNum, 'G53', 'unknown_offset', 'G53 machine offset is not configured')
      }
      return opts.machineOffset ?? wcsOffsets.G53 ?? [0, 0, 0]
    }
    if (wcs !== 'G54' && !wcsOffsets[wcs] && !warnedOffsets.has(wcs)) {
      warnedOffsets.add(wcs)
      addDiag(lineNum, wcs, 'unknown_offset', `Work coordinate offset ${wcs} is not configured`)
    }
    const base = wcsOffsets[wcs] ?? [0, 0, 0]
    return [
      base[0] + g92Offset.X,
      base[1] + g92Offset.Y,
      base[2] + g92Offset.Z,
    ]
  }

  const toPreviewCoords = (p, offset) => ({
    X: p.X + offset[0],
    Y: p.Y + offset[1],
    Z: p.Z + offset[2] + toolLengthOffset,
  })

  const classifyFeedRole = (p0, p1) => {
    if (activeRole === ROLE.LEAD) return ROLE.LEAD
    const dx = Math.abs(p1.X - p0.X)
    const dy = Math.abs(p1.Y - p0.Y)
    const dz = p1.Z - p0.Z
    if (dx < EPS && dy < EPS && dz < -EPS) return ROLE.PLUNGE
    return ROLE.CUT
  }

  const addFeedTime = (dist, lineNum) => {
    if (dist < EPS) return
    if (feedMode === 'G93') {
      if (feedRate > 0) feedSeconds += 60 / feedRate
      else hasUnknownFeed = true
      return
    }
    if (feedRate > 0) {
      feedSeconds += dist / (feedRate / 60)
    } else {
      hasUnknownFeed = true
    }
  }

  const emitLinear = (target, isRapid, offset, lineNum, forcedRole = null) => {
    const p0 = toPreviewCoords(pos, offset)
    const p1 = toPreviewCoords(target, offset)
    let role = forcedRole
    if (role === null) {
      if (isRapid) role = ROLE.TRAVEL
      else role = classifyFeedRole(p0, p1)
    }
    let segWidth = defaultWidth
    if (isRapid) segWidth = 0
    const dist = appendSegment(p0.X, p0.Y, p0.Z, p1.X, p1.Y, p1.Z, role, segWidth)
    if (!isRapid) addFeedTime(dist, lineNum)
    pos.X = target.X
    pos.Y = target.Y
    pos.Z = target.Z
  }

  const emitArc = (target, arcMode, ijk, rVal, offset, lineNum) => {
    const spec = PLANE_AXES[plane]
    const p0 = toPreviewCoords(pos, offset)
    const p1 = toPreviewCoords(target, offset)
    const u0 = p0[spec.u]
    const v0 = p0[spec.v]
    const w0 = p0[spec.w]
    const u1 = p1[spec.u]
    const v1 = p1[spec.v]
    const w1 = p1[spec.w]

    let cu = 0
    let cv = 0
    let radius = 0
    if (!Number.isNaN(rVal)) {
      radius = Math.abs(rVal)
      const du = u1 - u0
      const dv = v1 - v0
      const chord = Math.hypot(du, dv)
      if (chord < EPS) {
        addDiag(lineNum, `G${arcMode}`, 'invalid_arc', 'R-form arc cannot represent a full circle')
        return
      }
      if (chord > 2 * radius + 1e-4) {
        addDiag(lineNum, `G${arcMode}`, 'invalid_arc', 'Arc chord exceeds 2*R')
        return
      }
      const hSq = Math.max(0, radius * radius - (chord * chord) / 4)
      const h = Math.sqrt(hSq)
      const mu = (u0 + u1) / 2
      const mv = (v0 + v1) / 2
      const nu = -dv / chord
      const nv = du / chord
      const ccw = arcMode === 3
      const wantLeft = (ccw && rVal > 0) || (!ccw && rVal < 0)
      let sign = -1
      if (wantLeft) sign = 1
      cu = mu + sign * h * nu
      cv = mv + sign * h * nv
    } else {
      const iOffset = ijk[spec.i]
      const jOffset = ijk[spec.j]
      if (absIJK) {
        cu = iOffset + offset[0]
        cv = jOffset + offset[1]
        if (plane === 'G18') {
          cu = iOffset + offset[2]
          cv = jOffset + offset[0]
        } else if (plane === 'G19') {
          cu = iOffset + offset[1]
          cv = jOffset + offset[2]
        }
      } else {
        cu = u0 + iOffset
        cv = v0 + jOffset
      }
      radius = Math.hypot(u0 - cu, v0 - cv)
    }

    if (radius < EPS) {
      emitLinear(target, false, offset, lineNum)
      return
    }

    const a0 = Math.atan2(v0 - cv, u0 - cu)
    let a1 = Math.atan2(v1 - cv, u1 - cu)
    const ccw = arcMode === 3
    if (ccw && a1 <= a0 + EPS) a1 += 2 * Math.PI
    if (!ccw && a1 >= a0 - EPS) a1 -= 2 * Math.PI

    const sweep = Math.abs(a1 - a0)
    const steps = Math.max(1, Math.min(MAX_ARC_SEGMENTS, Math.ceil((sweep * radius) / ARC_CHORD_MM)))
    let prevU = u0
    let prevV = v0
    let prevW = w0
    let totalArcDist = 0
    let role = ROLE.CUT
    if (activeRole === ROLE.LEAD) role = ROLE.LEAD
    for (let s = 1; s <= steps; s++) {
      const frac = s / steps
      const a = a0 + (a1 - a0) * frac
      let nextU = cu + radius * Math.cos(a)
      let nextV = cv + radius * Math.sin(a)
      if (s === steps) {
        nextU = u1
        nextV = v1
      }
      const nextW = w0 + (w1 - w0) * frac
      const segA = { [spec.u]: prevU, [spec.v]: prevV, [spec.w]: prevW }
      const segB = { [spec.u]: nextU, [spec.v]: nextV, [spec.w]: nextW }
      totalArcDist += appendSegment(segA.X, segA.Y, segA.Z, segB.X, segB.Y, segB.Z, role, defaultWidth)
      prevU = nextU
      prevV = nextV
      prevW = nextW
    }
    addFeedTime(totalArcDist, lineNum)
    pos.X = target.X
    pos.Y = target.Y
    pos.Z = target.Z
  }

  const runCannedDrill = (targetXY, rPlane, zBottom, qPeck, repeats, offset, lineNum) => {
    let safeRetractZ = rPlane
    if (cannedRetractMode === 'G98') safeRetractZ = Math.max(cannedInitialZ, rPlane)
    for (let rep = 0; rep < repeats; rep++) {
      const curTarget = { X: targetXY.X, Y: targetXY.Y, Z: pos.Z }
      emitLinear(curTarget, true, offset, lineNum, ROLE.TRAVEL)
      emitLinear({ X: targetXY.X, Y: targetXY.Y, Z: rPlane }, true, offset, lineNum, ROLE.TRAVEL)
      if (cannedCycle === 'G83' && qPeck > EPS) {
        let depth = rPlane
        while (depth > zBottom + EPS) {
          const nextDepth = Math.max(zBottom, depth - qPeck)
          emitLinear({ X: targetXY.X, Y: targetXY.Y, Z: nextDepth }, false, offset, lineNum, ROLE.PLUNGE)
          emitLinear({ X: targetXY.X, Y: targetXY.Y, Z: rPlane }, true, offset, lineNum, ROLE.TRAVEL)
          depth = nextDepth
        }
      } else {
        emitLinear({ X: targetXY.X, Y: targetXY.Y, Z: zBottom }, false, offset, lineNum, ROLE.PLUNGE)
      }
      emitLinear({ X: targetXY.X, Y: targetXY.Y, Z: safeRetractZ }, true, offset, lineNum, ROLE.TRAVEL)
    }
  }

  const textLen = src.length
  let lineStart = 0
  let lineNum = 0
  while (lineStart <= textLen) {
    let lineEnd = src.indexOf('\n', lineStart)
    if (lineEnd < 0) lineEnd = textLen
    const rawLine = src.slice(lineStart, lineEnd)
    lineStart = lineEnd + 1
    lineNum++

    const { code, comment } = splitGcodeLine(rawLine)
    if (comment) {
      const opMatch = /^OP\s+(\d+)\s*(.*)$/i.exec(comment)
      if (opMatch) {
        hasExplicitOpMarkers = true
        ensureOp(parseInt(opMatch[1], 10), opMatch[2].trim(), tool)
      } else if (/^ROLE\s*:\s*LEAD$/i.test(comment)) {
        activeRole = ROLE.LEAD
      } else if (/^ROLE\s*:\s*CUT$/i.test(comment)) {
        activeRole = ROLE.CUT
      } else if (/^ROLE\s*:\s*PLUNGE$/i.test(comment)) {
        activeRole = ROLE.PLUNGE
      }
    }
    if (!code) continue

    const words = tokenizeWords(code)
    if (words.length === 0) continue

    let lineUseG53 = false
    let lineG4 = false
    let lineG92 = false
    let lineG92_1 = false
    let lineMotion = null
    let hasAxisWord = false
    let repeatCount = 1
    let pVal = NaN
    let hVal = NaN
    let rVal = NaN
    let qVal = NaN
    const axisRaw = { X: NaN, Y: NaN, Z: NaN }
    const ijkRaw = { I: 0, J: 0, K: 0 }
    let sawIJK = false

    for (const rawWord of words) {
      if (rawWord[0] === '#' || rawWord[0] === 'O') {
        addDiag(lineNum, rawWord, 'unsupported_command', `Unsupported macro/subprogram: ${rawWord}`)
        continue
      }
      const norm = normalizeGCode(rawWord)
      const letter = norm[0]
      const val = parseFloat(norm.slice(1))

      if (letter === 'G') {
        if (norm === 'G0') { motionMode = 0; lineMotion = 0; cannedCycle = null }
        else if (norm === 'G1') { motionMode = 1; lineMotion = 1; cannedCycle = null }
        else if (norm === 'G2') { motionMode = 2; lineMotion = 2; cannedCycle = null }
        else if (norm === 'G3') { motionMode = 3; lineMotion = 3; cannedCycle = null }
        else if (norm === 'G4') { lineG4 = true }
        else if (norm === 'G17' || norm === 'G18' || norm === 'G19') { plane = norm }
        else if (norm === 'G20') { unitsScale = INCH_TO_MM }
        else if (norm === 'G21') { unitsScale = 1 }
        else if (norm === 'G43') {
          if (!Number.isNaN(hVal) && toolLengths[hVal] !== undefined) toolLengthOffset = toolLengths[hVal]
          else if (toolLengths[tool] !== undefined) toolLengthOffset = toolLengths[tool]
        }
        else if (norm === 'G49') { toolLengthOffset = 0 }
        else if (norm === 'G53') { lineUseG53 = true }
        else if (WCS_CODES.has(norm)) { wcs = norm }
        else if (norm === 'G80') { cannedCycle = null }
        else if (norm === 'G81' || norm === 'G83') {
          if (cannedCycle === null) cannedInitialZ = pos.Z
          cannedCycle = norm
        }
        else if (norm === 'G90') { absXYZ = true }
        else if (norm === 'G91') { absXYZ = false }
        else if (norm === 'G90.1') { absIJK = true }
        else if (norm === 'G91.1') { absIJK = false }
        else if (norm === 'G92') { lineG92 = true }
        else if (norm === 'G92.1') { lineG92_1 = true }
        else if (norm === 'G93') {
          if (!supportG93) addDiag(lineNum, 'G93', 'unsupported_command', 'Inverse-time feed (G93) is not enabled')
          else feedMode = 'G93'
        }
        else if (norm === 'G94') { feedMode = 'G94' }
        else if (norm === 'G98' || norm === 'G99') { cannedRetractMode = norm }
        else if (UNSUPPORTED_CODES.has(norm)) {
          addDiag(lineNum, norm, 'unsupported_command', `Unsupported G-code ${norm}`)
        }
        continue
      }

      if (letter === 'M') {
        if (norm === 'M3' || norm === 'M4') spindleState = norm
        else if (norm === 'M5') spindleState = 'M5'
        else if (norm === 'M6') {
          toolChanges++
          if (!hasExplicitOpMarkers && operations.length > 0) {
            ensureOp(operations.length, `Tool T${tool}`, tool)
          }
        }
        else if (UNSUPPORTED_CODES.has(norm)) {
          addDiag(lineNum, norm, 'unsupported_command', `Unsupported M-code ${norm}`)
        }
        continue
      }

      if (Number.isNaN(val)) continue
      if (letter === 'T') {
        tool = Math.trunc(val)
        toolsUsed.add(tool)
      } else if (letter === 'S') {
        spindleRpm = val
      } else if (letter === 'F') {
        if (feedMode === 'G93') feedRate = val
        else feedRate = val * unitsScale
      } else if (letter === 'X' || letter === 'Y' || letter === 'Z') {
        axisRaw[letter] = val * unitsScale
        hasAxisWord = true
      } else if (letter === 'I' || letter === 'J' || letter === 'K') {
        ijkRaw[letter] = val * unitsScale
        sawIJK = true
      } else if (letter === 'R') {
        rVal = val * unitsScale
      } else if (letter === 'Q') {
        qVal = val * unitsScale
      } else if (letter === 'P') {
        pVal = val
      } else if (letter === 'H') {
        hVal = Math.trunc(val)
      } else if (letter === 'L') {
        repeatCount = Math.max(1, Math.trunc(val))
      }
    }

    if (lineG4) {
      if (!Number.isNaN(pVal) && pVal > 0) dwellSeconds += pVal
      continue
    }
    if (lineG92_1) {
      g92Offset.X = 0; g92Offset.Y = 0; g92Offset.Z = 0
      continue
    }
    if (lineG92) {
      if (!Number.isNaN(axisRaw.X)) g92Offset.X += pos.X - axisRaw.X
      if (!Number.isNaN(axisRaw.Y)) g92Offset.Y += pos.Y - axisRaw.Y
      if (!Number.isNaN(axisRaw.Z)) g92Offset.Z += pos.Z - axisRaw.Z
      continue
    }

    if (!hasAxisWord && !sawIJK && lineMotion === null) continue

    const target = { X: pos.X, Y: pos.Y, Z: pos.Z }
    if (!Number.isNaN(axisRaw.X)) {
      if (absXYZ) target.X = axisRaw.X
      else target.X = pos.X + axisRaw.X
    }
    if (!Number.isNaN(axisRaw.Y)) {
      if (absXYZ) target.Y = axisRaw.Y
      else target.Y = pos.Y + axisRaw.Y
    }
    if (!Number.isNaN(axisRaw.Z)) {
      if (absXYZ) target.Z = axisRaw.Z
      else target.Z = pos.Z + axisRaw.Z
    }

    const offset = currentOffset(lineUseG53, lineNum)

    if (cannedCycle === 'G81' || cannedCycle === 'G83') {
      if (!Number.isNaN(rVal)) {
        if (absXYZ) cannedR = rVal
        else cannedR = pos.Z + rVal
      }
      if (!Number.isNaN(axisRaw.Z)) cannedZ = target.Z
      if (!Number.isNaN(qVal)) cannedQ = qVal
      if (hasAxisWord) {
        runCannedDrill({ X: target.X, Y: target.Y }, cannedR, cannedZ, cannedQ, repeatCount, offset, lineNum)
      }
      continue
    }

    let activeMotion = motionMode
    if (lineMotion !== null) activeMotion = lineMotion
    if (activeMotion === 0) {
      emitLinear(target, true, offset, lineNum)
    } else if (activeMotion === 1) {
      emitLinear(target, false, offset, lineNum)
    } else if (activeMotion === 2 || activeMotion === 3) {
      emitArc(target, activeMotion, ijkRaw, rVal, offset, lineNum)
    }
  }

  const unknownComponents = []
  if (nTravel > 0 && rapidRate <= 0) unknownComponents.push('rapid')
  if (hasUnknownFeed) unknownComponents.push('feed')
  if (toolChanges > 0 && toolChangeSeconds === null) unknownComponents.push('tool_change')

  let totalToolChangeSeconds = 0
  let reportedToolChangeSeconds = null
  if (toolChangeSeconds !== null) {
    totalToolChangeSeconds = toolChanges * toolChangeSeconds
    reportedToolChangeSeconds = totalToolChangeSeconds
  }
  let reportedRapidSeconds = null
  if (rapidRate > 0) reportedRapidSeconds = rapidSeconds
  const totalSeconds = feedSeconds + rapidSeconds + dwellSeconds + totalToolChangeSeconds

  const layers = layerBuckets.map(bucket => ({
    z: bucket.z,
    paths: bucket.p.slice(0, bucket.segments * STRIDE),
    widths: bucket.w.slice(0, bucket.segments),
  }))

  return {
    formatVersion: TOOLPATH_FORMAT_CNC,
    dialect: 'cnc',
    layers,
    operations,
    diagnostics,
    incompletePreview,
    stats: {
      layers: layers.length,
      operations: operations.length,
      path_segments: nSeg,
      travel_segments: nTravel,
      cut_length_mm: cutLength,
      rapid_length_mm: rapidLength,
      tools: [...toolsUsed].sort((a, b) => a - b),
      tool_changes: toolChanges,
      spindle_rpm: spindleRpm,
      spindle_state: spindleState,
      timeEstimate: {
        feed_seconds: feedSeconds,
        rapid_seconds: reportedRapidSeconds,
        dwell_seconds: dwellSeconds,
        tool_change_seconds: reportedToolChangeSeconds,
        total_seconds: totalSeconds,
        unknownComponents,
        disclaimer: 'Estimate excludes machine acceleration, cornering, and controller/cutting delays.',
      },
    },
  }
}
