import { useEffect, useRef, useState } from 'react'
import { computeStockBox, resolveWcsOrigin } from '../core/cnc_setup.js'
import {
  createStockHeightfield,
  resetStockHeightfield,
  rasterizeTrianglesToHeightfield,
  extractCncMoves,
  carveMove,
  sampleMoveAtDistance,
  computeComparisonColors,
  computeSimStats,
} from '../core/cnc_stock_sim.js'
import { extractPlateSetupTriangles, makeCncStockSimMesh } from './cnc_stock_sim_mesh.js'
import { defaultCncSetup, defaultCncTool } from '../settings/cnc_settings.js'

const CNC_PREVIEW_MODEL_OPACITY = 0.52
const BASE_SIM_DURATION_S = 14

/**
 * Coordinates CNC viewport modes (Prepare, Preview/Toolpath, Simulate):
 * - Defaults G0 rapid visibility ON in CNC mode.
 * - Renders live Stock + WCS overlay in Prepare & Preview (respecting showStock & stockOpacity).
 * - Keeps translucent 3D model visible in CNC Preview.
 * - In Simulate mode: runs Heightmap material-removal simulation, comparison shading,
 *   3D tool+holder animation, layer visibility toggles, and G-code preview modal state.
 */
export function useCncViewport({
  tech, canvasMode, settings, objects, selectedPlate, layerCount,
  apiRef, objectsRef, plateTpRef, plateResultsRef, plateOffsetsRef, three,
  setShowTravel, showTravelRef, gcodeResult, onExportGcode,
}) {
  const [progress, setProgress] = useState(1)
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState(1)
  const [resolution, setResolution] = useState(140)
  const [gcodeOpen, setGcodeOpen] = useState(false)
  const [vis, setVis] = useState({
    stock: true,
    model: false,
    tool: true,
    toolpath: true,
    fixture: true,
  })
  const [simStats, setSimStats] = useState(null)

  const progressRef = useRef(1)
  const speedRef = useRef(1)
  speedRef.current = speed
  const simMeshRef = useRef(null)
  const simStateRef = useRef({
    layers: null,
    plate: -1,
    res: 140,
    hf: null,
    extracted: null,
    carvedMoveIdx: -1,
    offX: 0,
    offZ: 0,
  })

  useEffect(() => {
    return () => {
      simMeshRef.current?.dispose()
      simMeshRef.current = null
    }
  }, [])

  // 1. Default G0 rapids ON in CNC mode, OFF otherwise
  useEffect(() => {
    const want = tech === 'CNC'
    if (showTravelRef.current === want) return
    showTravelRef.current = want
    setShowTravel(want)
    for (const e of Object.values(plateTpRef.current)) {
      e.ctl.setTravelVisible(want)
    }
    three.current?.invalidate?.()
  }, [tech]) // eslint-disable-line react-hooks/exhaustive-deps

  // 2. Stock & WCS overlay across Prepare / Preview / Simulate
  useEffect(() => {
    const api = apiRef.current
    if (!api?.setCncOverlay) return
    if (tech !== 'CNC') {
      api.setCncOverlay(null)
      return
    }
    const setup = settings?.cnc_setup ?? defaultCncSetup()
    let stockOpacity = 0.2
    if (Number.isFinite(setup.stockOpacity)) stockOpacity = setup.stockOpacity
    const showStockSetting = setup.showStock !== false

    if (canvasMode === 'preview' || canvasMode === 'simulate') {
      const r = plateResultsRef.current[selectedPlate]
      if (r?.cnc && r.stockBox) {
        const off = plateOffsetsRef.current[selectedPlate] ?? { offX: 0, offZ: 0 }
        let showBox = showStockSetting
        let showFixtures = true
        if (canvasMode === 'simulate') {
          showBox = false
          showFixtures = vis.fixture
        }
        api.setCncOverlay({
          visible: true,
          stockBox: r.stockBox,
          wcsOrigin: r.wcsOrigin ?? null,
          fixtures: r.cncRequest?.setup?.fixtures ?? [],
          showStockBox: showBox,
          showFixtures,
          stockOpacity,
          offX: off.offX,
          offZ: off.offZ,
        })
      }
      return
    }

    const bounds = api.modelBounds?.(selectedPlate)
    if (!bounds) {
      api.setCncOverlay(null)
      return
    }
    const origin = api.platePos?.(selectedPlate) ?? { x: 0, z: 0 }
    const meshBbox = {
      min: [bounds.minX - origin.x, bounds.minY + origin.z, bounds.minZ ?? 0],
      max: [bounds.maxX - origin.x, bounds.maxY + origin.z, bounds.maxZ ?? bounds.height ?? 0],
    }
    const stockBox = computeStockBox(meshBbox, {
      mode: setup.stockMode,
      margin: setup.stockMargin,
      margins: setup.stockMargins,
      box: setup.stockBox,
    })
    const wcsOrigin = resolveWcsOrigin(stockBox, setup.wcsXY, setup.wcsZFace)
    api.setCncOverlay({
      visible: true,
      stockBox,
      wcsOrigin,
      fixtures: setup.fixtures ?? [],
      showStockBox: showStockSetting,
      showFixtures: true,
      stockOpacity,
      offX: origin.x,
      offZ: origin.z,
    })
  }, [tech, canvasMode, settings?.cnc_setup, objects, selectedPlate, layerCount, vis.fixture]) // eslint-disable-line react-hooks/exhaustive-deps

  // 3. Model visibility & translucency per mode
  useEffect(() => {
    const t = three.current
    if (tech === 'CNC' && canvasMode === 'simulate' && t?.objectsGroup) {
      t.objectsGroup.visible = vis.model && objectsRef.current.length > 0
    }
    const translucent = tech === 'CNC' && canvasMode === 'preview'
    for (const o of objectsRef.current) {
      if (o.negative || !o.mesh?.material) continue
      const mat = o.mesh.material
      if (translucent) {
        mat.transparent = true
        mat.opacity = CNC_PREVIEW_MODEL_OPACITY
        mat.depthWrite = false
      } else {
        mat.transparent = false
        mat.opacity = 1
        mat.depthWrite = true
      }
      mat.needsUpdate = true
    }
    t?.invalidate?.()
  }, [tech, canvasMode, objects.length, vis.model]) // eslint-disable-line react-hooks/exhaustive-deps

  // 4. Toggle toolpath visibility in Simulate mode
  useEffect(() => {
    const entry = plateTpRef.current[selectedPlate]
    if (!entry) return
    const showTp = canvasMode !== 'simulate' || vis.toolpath
    entry.ctl.mesh.visible = showTp
    entry.ctl.travLines.visible = showTp && showTravelRef.current
    three.current?.invalidate?.()
  }, [canvasMode, selectedPlate, vis.toolpath, layerCount]) // eslint-disable-line react-hooks/exhaustive-deps

  function applySimAt(p) {
    const st = simStateRef.current
    if (!st.extracted || !st.extracted.moves.length) {
      simMeshRef.current?.hide()
      apiRef.current?.setNozzle?.(null)
      return
    }
    const clamped = Math.max(0, Math.min(1, p))
    const dist = clamped * st.extracted.totalLength
    const sample = sampleMoveAtDistance(st.extracted, dist)
    if (sample && vis.tool) {
      apiRef.current?.setNozzle?.({
        current: sample.point,
        end: null,
        tool: sample.tool,
        offX: st.offX,
        offZ: st.offZ,
      })
    } else {
      apiRef.current?.setNozzle?.(null)
    }

    if (!st.hf) {
      simMeshRef.current?.hide()
      return
    }
    const t = three.current
    if (!simMeshRef.current && t?.toolpathGroup) {
      simMeshRef.current = makeCncStockSimMesh(t.toolpathGroup, t.invalidate)
    }
    let targetIdx = -1
    if (sample) targetIdx = sample.moveIndex
    if (targetIdx < st.carvedMoveIdx || clamped === 0) {
      resetStockHeightfield(st.hf)
      st.carvedMoveIdx = -1
    }
    const moves = st.extracted.moves
    if (clamped > 0 && targetIdx >= 0) {
      const start = Math.max(0, st.carvedMoveIdx + 1)
      for (let i = start; i < targetIdx; i++) {
        carveMove(st.hf, moves[i], 1)
      }
      carveMove(st.hf, moves[targetIdx], sample.t)
      st.carvedMoveIdx = targetIdx - 1
      if (sample.t >= 0.999) st.carvedMoveIdx = targetIdx
    }
    if (vis.stock) {
      const colors = computeComparisonColors(st.hf, 0.25)
      simMeshRef.current?.update(st.hf, colors, st.offX, st.offZ)
    } else {
      simMeshRef.current?.hide()
    }
    setSimStats(computeSimStats(st.hf, 0.25))
  }

  // 5. Prepare heightfield when entering Simulate or changing resolution/result
  useEffect(() => {
    const r = plateResultsRef.current[selectedPlate]
    const active = tech === 'CNC' && canvasMode === 'simulate' && !!r?.cnc && !!r.layers?.length && !!r.stockBox
    if (!active) {
      setPlaying(false)
      simMeshRef.current?.hide()
      if (tech === 'CNC' && canvasMode !== 'preview') apiRef.current?.setNozzle?.(null)
      return
    }
    const st = simStateRef.current
    if (st.layers !== r.layers || st.plate !== selectedPlate || st.res !== resolution) {
      const tools = r.cncRequest?.tools ?? settings?.cnc_tools ?? [defaultCncTool()]
      const ops = r.cncRequest?.ops ?? settings?.cnc_ops ?? []
      const off = plateOffsetsRef.current[selectedPlate] ?? { offX: 0, offZ: 0 }
      const hf = createStockHeightfield(r.stockBox, resolution)
      const plateObjs = objectsRef.current.filter(o => o && o.visible !== false && !o.negative)
      const verts = extractPlateSetupTriangles(plateObjs, { x: off.offX, z: off.offZ })
      rasterizeTrianglesToHeightfield(hf, verts)
      st.layers = r.layers
      st.plate = selectedPlate
      st.res = resolution
      st.hf = hf
      st.extracted = extractCncMoves(r.layers, tools, ops)
      st.carvedMoveIdx = -1
      st.offX = off.offX
      st.offZ = off.offZ
      progressRef.current = 1
      setProgress(1)
      setPlaying(false)
    }
    applySimAt(progressRef.current)
  }, [tech, canvasMode, selectedPlate, layerCount, resolution, vis.stock, vis.tool]) // eslint-disable-line react-hooks/exhaustive-deps

  // 6. Smooth rAF playback loop
  useEffect(() => {
    if (!playing || canvasMode !== 'simulate') return undefined
    let rafId = 0
    let lastTs = performance.now()
    const step = (now) => {
      const dt = Math.min(0.1, (now - lastTs) / 1000)
      lastTs = now
      const next = Math.min(1, progressRef.current + (dt * speedRef.current) / BASE_SIM_DURATION_S)
      progressRef.current = next
      setProgress(next)
      applySimAt(next)
      if (next >= 1) {
        setPlaying(false)
        return
      }
      rafId = requestAnimationFrame(step)
    }
    rafId = requestAnimationFrame(step)
    return () => cancelAnimationFrame(rafId)
  }, [playing, canvasMode, vis.stock, vis.tool]) // eslint-disable-line react-hooks/exhaustive-deps

  let activeTool = null
  if (tech === 'CNC') {
    const tools = settings?.cnc_tools ?? [defaultCncTool()]
    const ops = settings?.cnc_ops ?? []
    const firstEnabled = ops.find(op => op && op.enabled)
    if (firstEnabled) {
      activeTool = tools.find(t => t.id === firstEnabled.toolId) ?? tools[0] ?? defaultCncTool()
    } else {
      activeTool = tools[0] ?? defaultCncTool()
    }
  }

  const r = plateResultsRef.current[selectedPlate]
  const inSimulate = tech === 'CNC' && canvasMode === 'simulate' && !!r?.cnc && !!r.layers?.length
  let barProps = null
  let panelProps = null
  if (inSimulate) {
    barProps = {
      progress,
      playing,
      speed,
      resolution,
      onSeek: (p) => {
        const clamped = Math.max(0, Math.min(1, p))
        setPlaying(false)
        progressRef.current = clamped
        setProgress(clamped)
        applySimAt(clamped)
      },
      onTogglePlay: () => {
        if (!playing && progressRef.current >= 0.999) {
          progressRef.current = 0
          setProgress(0)
          applySimAt(0)
        }
        setPlaying(v => !v)
      },
      onStep: (delta) => {
        const clamped = Math.max(0, Math.min(1, progressRef.current + delta))
        setPlaying(false)
        progressRef.current = clamped
        setProgress(clamped)
        applySimAt(clamped)
      },
      onSpeed: setSpeed,
      onResolution: setResolution,
    }
    panelProps = {
      vis,
      onToggleVis: (key, checked) => setVis(prev => ({ ...prev, [key]: checked })),
      simStats,
      validationStatus: r.validationStatus ?? 'incomplete',
      timeSec: r.stats?.timeEstimate?.total_seconds ?? r.stats?.time_estimate ?? 0,
    }
  }

  const gcodeModalProps = {
    open: gcodeOpen,
    onClose: () => setGcodeOpen(false),
    gcode: gcodeResult?.gcode ?? '',
    filename: gcodeResult?.files?.[0]?.name ?? `plate_${selectedPlate + 1}.nc`,
    onDownload: () => onExportGcode?.(gcodeResult),
  }

  return {
    activeTool,
    barProps,
    panelProps,
    gcodeModalProps,
    openGcodePreview: () => setGcodeOpen(true),
  }
}
