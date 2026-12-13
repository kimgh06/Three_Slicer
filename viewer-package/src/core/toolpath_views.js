// View-type coloring: kernel/derived per-vertex values -> the packed color texture the shader reads.
import { TYPE_COLOR, TOOL_COLOR, DEFAULT_RANGES_COLORS, packColor, rangeColorAt, hexToRgb } from './toolpath_palette.js'

const LUT_SIZE = 256
const HEATMAP_LUT = (() => {
  const lut = new Float32Array(LUT_SIZE)
  for (let i = 0; i < LUT_SIZE; i++) {
    lut[i] = packColor(rangeColorAt(i, 0, LUT_SIZE - 1, DEFAULT_RANGES_COLORS))
  }
  return lut
})()

const PACKED_TYPE_COLOR = (() => {
  const fallback = packColor(TYPE_COLOR[1])
  const lut = new Float32Array(32)
  lut.fill(fallback)
  for (const [k, rgb] of Object.entries(TYPE_COLOR)) {
    const idx = Number(k)
    if (Number.isInteger(idx) && idx >= 0 && idx < lut.length) lut[idx] = packColor(rgb)
  }
  return lut
})()

const PACKED_TOOL_COLOR = Float32Array.from(TOOL_COLOR, packColor)

// View type list (the highest-priority EViewType entries from the desktop app). value(i)=view value of vertex i, cont=continuous (heatmap) / false=fixed color.
export const VIEW_TYPES = [
  { key: 'feature',  label: 'Feature type', cont: false, unit: '' },
  { key: 'speed',    label: 'Speed',        cont: true,  unit: 'mm/s' },
  { key: 'height',   label: 'Layer Height', cont: true,  unit: 'mm' },
  { key: 'width',    label: 'Line Width',   cont: true,  unit: 'mm' },
  { key: 'fan',      label: 'Fan Speed',    cont: true,  unit: '%' },
  { key: 'temp',     label: 'Temperature',  cont: true,  unit: '°C' },
  // Last, like upstream's EViewType::Tool: it answers "did my painted regions come out on the extruder I assigned?",
  //  which is a check you run after slicing, not a property you scrub through. Discrete like the feature view — an
  //  extruder index is a label, and a heatmap over it would imply tool 2 sits "between" tools 1 and 3.
  { key: 'filament', label: 'Filament',     cont: false, unit: '' },
  { key: 'operation', label: 'Operation',   cont: false, unit: '' },
]
// Per-vertex view value. speed/fan/temp are absent from the kernel toolpath, so they are derived from settings (the cheap option, kernel unchanged).
//  ctx: { speedByType:{type:val}, firstLayerSpeed, fanByType or fanFirstLayers, tempNormal, tempFirst, closeFanLayers }
function viewValue(viewType, meta, i, ctx) {
  const t = meta.vType[i], layer = meta.vLayer[i], first = layer === 0
  if (viewType === 'height') return meta.vHeight[i]
  if (viewType === 'width') return meta.vWidth[i]
  if (viewType === 'speed') {
    if (first) return ctx.firstLayerSpeed
    return ctx.speedByType[t] ?? ctx.speedByType[1]
  }
  if (viewType === 'fan') {
    if (layer < ctx.closeFanLayers) return 0
    if (t === 9) return 100
    return ctx.fanNormal
  }
  if (viewType === 'temp') {
    if (first) return ctx.tempFirst
    return ctx.tempNormal
  }
  return 0
}

/**
 * Per-segment packed colors: Float32Array(nSeg) + range min/max.
 * Each segment's two endpoints share the same color, so computing once per segment with pre-packed LUTs
 * avoids the 8x memory allocation (nV*4) and per-vertex array churn of computeColors.
 */
export function computeSegmentColors(data, viewType, ctx) {
  const { meta, nSeg } = data
  const segColor = new Float32Array(nSeg)
  const vt = VIEW_TYPES.find(v => v.key === viewType) || VIEW_TYPES[0]
  if (!vt.cont) {
    if (vt.key === 'filament' || vt.key === 'operation') {
      const custom = ctx?.toolColors ?? []
      const nTools = Math.max(PACKED_TOOL_COLOR.length, custom.length)
      const toolLut = new Float32Array(nTools)
      for (let t = 0; t < nTools; t++) {
        const hex = custom[t]
        if (hex) toolLut[t] = packColor(hexToRgb(hex))
        else toolLut[t] = PACKED_TOOL_COLOR[t % PACKED_TOOL_COLOR.length]
      }
      const vTool = meta.vTool
      if (!vTool) {
        segColor.fill(toolLut[0])
      } else {
        for (let s = 0; s < nSeg; s++) {
          const t = vTool[s * 2]
          if (t < nTools) segColor[s] = toolLut[t]
          else segColor[s] = PACKED_TOOL_COLOR[t % PACKED_TOOL_COLOR.length]
        }
      }
    } else {
      const vType = meta.vType
      const fallback = PACKED_TYPE_COLOR[1]
      for (let s = 0; s < nSeg; s++) {
        const t = vType[s * 2]
        if (t < PACKED_TYPE_COLOR.length) segColor[s] = PACKED_TYPE_COLOR[t]
        else segColor[s] = fallback
      }
    }
    return { segColor, min: 0, max: 0, viewType, label: vt.label, unit: vt.unit, cont: false }
  }
  let lo = Infinity, hi = -Infinity
  for (let s = 0; s < nSeg; s++) {
    const raw = viewValue(viewType, meta, s * 2, ctx)
    let v = 0
    if (Number.isFinite(raw)) v = raw
    if (v < lo) lo = v
    if (v > hi) hi = v
  }
  if (!Number.isFinite(lo)) { lo = 0; hi = 1 }
  const span = hi - lo
  if (span <= 0) {
    segColor.fill(HEATMAP_LUT[0])
  } else {
    const scale = (LUT_SIZE - 1) / span
    for (let s = 0; s < nSeg; s++) {
      const raw = viewValue(viewType, meta, s * 2, ctx)
      let v = 0
      if (Number.isFinite(raw)) v = raw
      let idx = ((v - lo) * scale + 0.5) | 0
      if (idx < 0) idx = 0
      else if (idx >= LUT_SIZE) idx = LUT_SIZE - 1
      segColor[s] = HEATMAP_LUT[idx]
    }
  }
  return { segColor, min: lo, max: hi, viewType, label: vt.label, unit: vt.unit, cont: true }
}

// View type -> per-vertex colors, Float32Array(nV*4, .r=packed) + range min/max. feature uses fixed colors.
export function computeColors(data, viewType, ctx) {
  const { nV, nSeg } = data
  const out = computeSegmentColors(data, viewType, ctx)
  const color = new Float32Array(nV * 4)
  const sc = out.segColor
  for (let s = 0; s < nSeg; s++) {
    const c = sc[s]
    color[s * 8] = c
    color[s * 8 + 4] = c
  }
  return { color, min: out.min, max: out.max, viewType: out.viewType, label: out.label, unit: out.unit, cont: out.cont }
}
