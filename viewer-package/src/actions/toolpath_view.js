import { log } from '../core/log.js'
import { slaPreviewPayload } from '../core/sla_preview.js'
import * as THREE from 'three'
import { settingRaw, schemaDefault } from 'three-slicer-viewer/settings'
import { buildSegmentData, roleRatios } from 'three-slicer-viewer'
import { makeToolpath } from 'three-slicer-viewer'
import { computeSegmentColors } from 'three-slicer-viewer'
import { ROLE } from '../core/toolpath_encoding.js'
import { resultToolColors } from '../core/gcode_parse.js'
import { projectedPixels } from '../core/toolpath_lod.js'
import { IMPOSTOR_MAX_PX } from '../core/octahedral.js'
import { filamentMaterialsFromSettings } from '../core/filament_materials.js'
import { MAX_PAINT_EXTRUDERS } from '../core/viewer_defaults.js'
import { createToolpathImpostor } from '../scene/impostor_toolpath.js'

// Toolpath build (stage 24: upstream libvgcode GPU instancing / all plates rendered at once).
// The component keeps owning the refs/state; this factory only receives what it uses and is rebuilt each
//  render so the values it closes over (settings) stay fresh.
const legendOf = (cc) => ({ min: cc.min, max: cc.max, label: cc.label, unit: cc.unit, cont: cc.cont })

export function makeToolpathView(deps) {
  const {
    three, apiRef, plateTpRef, toolpathRef, segDataRef, layersDataRef, plateResultsRef, plateOffsetsRef,
    lineWidthRef, showTravelRef, viewTypeRef, layerLoRef, layerHiRef, selectedPlateRef, extruderColorsRef,
    settings, setSegCount, setColorRange, setRoleLegend,
  } = deps

  function disposePlateToolpath(idx) {
    apiRef.current?.setSlaStatic?.(idx, null)   // a resin plate's static preview goes with its slot
    const e = plateTpRef.current[idx]
    if (!e) return
    e.group.remove(e.ctl.mesh); e.group.remove(e.ctl.travLines); e.ctl.dispose()
    if (e.impostor) { e.group.remove(e.impostor.mesh); e.impostor.dispose() }
    three.current.toolpathGroup?.remove(e.group)
    delete plateTpRef.current[idx]
    if (toolpathRef.current === e.ctl) { toolpathRef.current = null; segDataRef.current = null }
  }
  function clearToolpaths() {
    for (const k of Object.keys(plateTpRef.current)) disposePlateToolpath(Number(k))
    apiRef.current?.clearSlaStatics?.()
    toolpathRef.current = null; segDataRef.current = null
  }
  // (Re)builds the real toolpath for plate idx — the subgroup carries its own offset, so it shows alongside other plates.
  function buildPlateToolpath(idx, layers) {
    const { toolpathGroup } = three.current
    if (!toolpathGroup) return null
    disposePlateToolpath(idx)
    if (!layers || !layers.length) return null
    const isCnc = !!plateResultsRef.current[idx]?.cnc
    const seg = buildSegmentData(layers, lineWidthRef.current, { cnc: isCnc })
    if (import.meta.env?.DEV && seg.hasNaN) log.error('[toolpath] non-finite vertex data')   // dev regression detection
    const ctl = makeToolpath(THREE, seg)
    const off = plateOffsetsRef.current[idx] || { offX: 0, offZ: 0 }
    const group = new THREE.Group()
    group.rotation.x = -Math.PI / 2
    group.position.set(off.offX || 0, 0, off.offZ || 0)
    group.add(ctl.mesh); group.add(ctl.travLines)
    let impostor = null
    if (seg.bbox && !isCnc) {
      const localBox = new THREE.Box3(new THREE.Vector3(...seg.bbox.min), new THREE.Vector3(...seg.bbox.max))
      impostor = createToolpathImpostor(THREE, { sourceMesh: ctl.mesh, localBox })
      group.add(impostor.mesh)
      const worldCenter = new THREE.Vector3()
      group.userData.updateImpostor = (camera, viewportPixels, renderer) => {
        if (!ctl.isFullRange() || !camera?.isPerspectiveCamera) {
          ctl.mesh.visible = true
          impostor.mesh.visible = false
          return false
        }
        group.updateMatrixWorld()
        impostor.mesh.getWorldPosition(worldCenter)
        const dist = camera.position.distanceTo(worldCenter)
        const screenPx = projectedPixels(impostor.radius * 2, dist, camera.fov, viewportPixels)
        if (screenPx > IMPOSTOR_MAX_PX) {
          ctl.mesh.visible = true
          impostor.mesh.visible = false
          return false
        }
        if (!impostor.isReady()) {
          impostor.stepBake(renderer)
          if (!impostor.isReady()) {
            ctl.mesh.visible = true
            impostor.mesh.visible = false
            return true   // still baking; keep rendering until finished
          }
        }
        ctl.mesh.visible = false
        impostor.mesh.visible = true
        impostor.updateView(camera)
        return false
      }
    }
    toolpathGroup.add(group)
    ctl.setTravelVisible(showTravelRef.current)
    ctl.setLayerRange(0, Math.max(0, layers.length - 1))            // unfocused default: full range
    // layers = source reference (used to detect a re-slice); colorRange = the legend for the colours just applied
    const entry = { group, ctl, seg, layers, impostor, colorRange: null }
    applyPlateColors(idx, entry, viewCtx())
    plateTpRef.current[idx] = entry
    return entry
  }
  // Ensures a real toolpath exists for every cached plate result — so all plates can be inspected after slice-all.
  //  If the source layer reference changed (re-slice), the stale object is rebuilt.
  // One plate per task, so the page stays responsive between plates; the focused plate's own toolpath is built by
  //  showPlateResult before this gets to it. A later call starts over from the results as they are then.
  //  Not while the other plates slice: built as each plate's result landed, the toolpaths were ~9.5 s of main-thread
  //  work inside a run that already keeps every core busy (measured on a 28-plate project, 8 cores: slice-all
  //  21.4 -> 19.8-20.0 s with no preview work in the run), and built in one go after the run they held the main thread
  //  for ~7 s.
  let ensureRound = 0
  function ensurePlateToolpaths() {
    ensureRound += 1
    const round = ensureRound
    const waiting = []
    for (const key of Object.keys(plateResultsRef.current)) {
      // A resin plate's static preview is set now: showPlateResult takes the focused one back off right after this.
      if (plateResultsRef.current[key]?.stats?.sla) ensurePlateToolpath(Number(key))
      else waiting.push(Number(key))
    }
    const buildNext = () => {
      if (round !== ensureRound || !waiting.length) return
      ensurePlateToolpath(waiting.shift())
      if (waiting.length) setTimeout(buildNext)
    }
    if (waiting.length) setTimeout(buildNext)
  }
  function ensurePlateToolpath(idx) {
    const r = plateResultsRef.current[idx]
    if (!r || r.error || !r.layers || !r.layers.length) return
    // A resin result previews as solid meshes, not as outline toolpaths — and if this plate's PREVIOUS result
    //  was FFF, its toolpath entry is still in the scene and must go, or the two render together. Every resin
    //  plate gets a static (unclipped) preview here; showPlateResult swaps the focused one for the clipped slot.
    if (r.stats?.sla) {
      disposePlateToolpath(idx)
      apiRef.current?.setSlaStatic?.(idx, slaPreviewPayload(r, plateOffsetsRef.current[idx]))
      return
    }
    const e = plateTpRef.current[idx]
    if (!e || e.layers !== r.layers) buildPlateToolpath(idx, r.layers)
  }
  // The CPU builds no geometry — buildSegmentData only prepares the texture stream -> makeToolpath creates the instanced mesh.
  //  Even 1.77M+ segments render in one go with O(1) geometry (a 24-vertex template) + O(n) textures (no chunking or fallback needed).
  // Stage 25: context for view-type coloring — speed/fan/temperature are absent from the kernel toolpath and derived from settings (kernel unchanged).
  //  Type -> feature speed mapping (same as the desktop settings for outer wall, infill, …). Schema values are read directly via settingRaw.
  function viewCtx() {
    // A value the map holds but cannot parse falls back to the schema default — what it would read unedited. These
    //  used to carry literals of their own, several of which disagreed with the schema (support 35 vs 80, nozzle
    //  210 vs 200), so a malformed value coloured the legend from a profile nobody had.
    const S = k => {
      for (const value of [settingRaw(settings, k), schemaDefault(k)]) {
        const number = parseFloat(Array.isArray(value) ? value[0] : value)
        if (Number.isFinite(number)) return number
      }
      return undefined
    }
    const ow = S('outer_wall_speed')
    return {
      // The filament palette, so the Filament view can paint each tool in its own colour rather than a stand-in.
      toolColors: extruderColorsRef?.current ?? [],
      speedByType: {
        [ROLE.WALL]: ow, [ROLE.SPARSE]: S('sparse_infill_speed'), [ROLE.SOLID]: S('internal_solid_infill_speed'),
        [ROLE.SKIRT]: ow, [ROLE.SUPPORT]: S('support_speed'), [ROLE.RAFT]: S('support_speed'),
        [ROLE.GAP]: S('gap_infill_speed'), [ROLE.THIN]: ow, [ROLE.BRIDGE]: S('bridge_speed'),
        [ROLE.IRONING]: S('ironing_speed'), [ROLE.PRIME]: ow,
      },
      firstLayerSpeed: S('initial_layer_speed'),
      closeFanLayers: S('close_fan_the_first_x_layers'),
      fanNormal: S('fan_max_speed'),
      tempNormal: S('nozzle_temperature'),
      tempFirst: S('nozzle_temperature_initial_layer') ?? S('nozzle_temperature'),
    }
  }
  // A plate whose result carries its own palette (a loaded G-code file) is drawn in it; the rest in the session's.
  function plateToolColors(idx) {
    return resultToolColors(plateResultsRef.current[idx]?.stats, extruderColorsRef?.current)
  }
  function plateCtx(idx, ctx) { return { ...ctx, toolColors: plateToolColors(idx) } }
  function applyPlateColors(idx, entry, ctx) {
    if (viewTypeRef.current === 'filament' && typeof entry.ctl.setToolPalette === 'function') {
      const palette = plateToolColors(idx)
      const mats = filamentMaterialsFromSettings(settings, Math.max(palette.length, MAX_PAINT_EXTRUDERS))
      const gpuHandled = entry.ctl.setToolPalette(palette, mats, true)
      if (gpuHandled) {
        entry.colorRange = { min: 0, max: 0, label: 'Filament', unit: '', cont: false }
        entry.impostor?.invalidate()
        return
      }
    }
    entry.ctl.setToolPalette?.(null, null, false)
    const cc = computeSegmentColors(entry.seg, viewTypeRef.current, plateCtx(idx, ctx))
    entry.ctl.setColors(cc.segColor)
    entry.impostor?.invalidate()
    entry.colorRange = legendOf(cc)
  }
  // Recomputes the color texture for the current view type — applied to every plate; legend/range follow the focused plate.
  function applyViewColors() {
    const ctx = viewCtx()
    for (const [idx, e] of Object.entries(plateTpRef.current)) {
      applyPlateColors(Number(idx), e, ctx)
      if (e.ctl === toolpathRef.current) setColorRange(e.colorRange)
    }
  }
  // A plate focus changes which legend is shown, not any plate's colours: each entry keeps the range of the colours
  //  it was last painted with. Recolouring every plate here was 266-279ms per switch on haaland.3mf (6 plates).
  function showFocusedColorRange(entry) { setColorRange(entry.colorRange) }
  // Rebuilds the focused plate's (selectedPlateRef) toolpath and refreshes aliases/stats. Other plates' objects are kept.
  function rebuildToolpaths() {
    const idx = selectedPlateRef.current
    const data = layersDataRef.current || []
    if (!data.length) {
      disposePlateToolpath(idx)
      setSegCount(0); toolpathRef.current = null; segDataRef.current = null
      return
    }
    const entry = buildPlateToolpath(idx, data)
    if (!entry) { setSegCount(0); return }
    toolpathRef.current = entry.ctl
    segDataRef.current = entry.seg
    entry.ctl.setLayerRange(layerLoRef.current, layerHiRef.current)
    applyViewColors()
    setSegCount(entry.seg.nSeg)
    setRoleLegend(roleRatios(entry.seg.typeLengths))   // S6.3: share per role
  }
  function applyLayerRange() { toolpathRef.current?.setLayerRange(layerLoRef.current, layerHiRef.current) }

  return { disposePlateToolpath, clearToolpaths, buildPlateToolpath, ensurePlateToolpaths, viewCtx, applyViewColors, showFocusedColorRange, rebuildToolpaths, applyLayerRange, plateToolColors }
}
