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
import { makeCncStockSimGpu } from '../core/cnc_stock_sim_gpu.js'
import { extractPlateSetupTriangles, makeCncStockSimMesh } from './cnc_stock_sim_mesh.js'
import { acquireGpuDevice } from './gpu_device.js'
import { defaultCncSetup, defaultCncTool } from '../settings/cnc_settings.js'

const CNC_PREVIEW_MODEL_OPACITY = 0.52
const BASE_SIM_DURATION_S = 14
const GPU_BATCH_THRESHOLD = 32
const GPU_HIGH_RES_THRESHOLD = 256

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
  const [gpuSimEngine, setGpuSimEngine] = useState(null)

  const progressRef = useRef(1)
  const speedRef = useRef(1)
  speedRef.current = speed
  const visRef = useRef(vis)
  visRef.current = vis
  const mountedRef = useRef(true)
  const simGenRef = useRef(0)
  const gpuRunnerRef = useRef(null)
  const gpuInitPromiseRef = useRef(null)
  const gpuUnavailableRef = useRef(false)
  const simMeshRef = useRef(null)
  const simStateRef = useRef({
    active: false,
    layers: null,
    plate: -1,
    res: 140,
    stockBox: null,
    hf: null,
    extracted: null,
    carvedMoveIdx: -1,
    gpuSession: null,
    gpuCarvedMoveIdx: -1,
    gpuInFlight: false,
    disposeSessionAfterFlight: null,
    pendingProgress: null,
    offX: 0,
    offZ: 0,
  })

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      simGenRef.current += 1
      const st = simStateRef.current
      st.active = false
      st.pendingProgress = null
      if (st.gpuSession) {
        if (st.gpuInFlight) {
          st.disposeSessionAfterFlight = st.gpuSession
        } else {
          st.gpuSession.dispose()
        }
        st.gpuSession = null
        st.gpuCarvedMoveIdx = -1
      }
      if (gpuRunnerRef.current) {
        gpuRunnerRef.current.dispose()
        gpuRunnerRef.current = null
      }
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

  function ensureGpuRunner() {
    if (gpuRunnerRef.current) return Promise.resolve(gpuRunnerRef.current)
    if (gpuUnavailableRef.current) return Promise.resolve(null)
    if (gpuInitPromiseRef.current) return gpuInitPromiseRef.current
    gpuInitPromiseRef.current = acquireGpuDevice()
      .then(async (device) => {
        if (!device) {
          gpuUnavailableRef.current = true
          if (mountedRef.current) setGpuSimEngine('cpu')
          return null
        }
        const runner = await makeCncStockSimGpu(device)
        if (!mountedRef.current) {
          runner.dispose()
          return null
        }
        gpuRunnerRef.current = runner
        setGpuSimEngine('gpu')
        return runner
      })
      .catch(() => {
        gpuUnavailableRef.current = true
        if (mountedRef.current) setGpuSimEngine('cpu')
        return null
      })
    return gpuInitPromiseRef.current
  }

  function releaseGpuSession(st) {
    if (!st.gpuSession) return
    if (st.gpuInFlight) {
      st.disposeSessionAfterFlight = st.gpuSession
    } else {
      st.gpuSession.dispose()
    }
    st.gpuSession = null
    st.gpuCarvedMoveIdx = -1
  }

  function applyCpuCarve(st, clamped, sample, targetIdx) {
    if (targetIdx < st.carvedMoveIdx || clamped === 0) {
      resetStockHeightfield(st.hf)
      st.carvedMoveIdx = -1
      if (st.gpuSession && !st.gpuInFlight) {
        st.gpuSession.reset()
        st.gpuCarvedMoveIdx = -1
      }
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
    if (visRef.current.stock) {
      const colors = computeComparisonColors(st.hf, 0.25)
      simMeshRef.current?.update(st.hf, colors, st.offX, st.offZ)
    } else {
      simMeshRef.current?.hide()
    }
    setSimStats(computeSimStats(st.hf, 0.25))
  }

  async function runGpuCarve(gen, hf, clamped, sample, targetIdx) {
    const st = simStateRef.current
    st.gpuInFlight = true
    try {
      const runner = await ensureGpuRunner()
      if (!mountedRef.current || simGenRef.current !== gen || st.hf !== hf) return
      if (!runner) {
        applyCpuCarve(st, clamped, sample, targetIdx)
        return
      }
      if (!st.gpuSession) {
        st.gpuSession = runner.createSession({
          stockBox: st.stockBox,
          gridW: hf.nx,
          gridH: hf.ny,
          modelZ: hf.modelZ,
        })
        st.gpuCarvedMoveIdx = -1
      }
      if (targetIdx < st.gpuCarvedMoveIdx) {
        st.gpuSession.reset()
        st.gpuCarvedMoveIdx = -1
      }
      const moves = st.extracted.moves
      const gpuStart = Math.max(0, st.gpuCarvedMoveIdx + 1)
      const batch = []
      for (let i = gpuStart; i < targetIdx; i++) {
        batch.push(moves[i])
      }
      if (sample.t >= 0.999) {
        batch.push(moves[targetIdx])
      } else {
        batch.push({ ...moves[targetIdx], tEnd: sample.t })
      }
      await st.gpuSession.carveMoves(batch)
      if (!mountedRef.current || simGenRef.current !== gen || st.hf !== hf) return
      st.gpuCarvedMoveIdx = targetIdx - 1
      if (sample.t >= 0.999) st.gpuCarvedMoveIdx = targetIdx

      const readback = await st.gpuSession.readHeightfield()
      if (!mountedRef.current || simGenRef.current !== gen || st.hf !== hf) return
      hf.zGrid.set(readback.zGrid)
      hf.touched.set(readback.touched)
      st.carvedMoveIdx = st.gpuCarvedMoveIdx

      if (visRef.current.stock) {
        const colors = await st.gpuSession.compareColors(0.25)
        if (!mountedRef.current || simGenRef.current !== gen || st.hf !== hf) return
        simMeshRef.current?.update(hf, colors, st.offX, st.offZ)
      } else {
        simMeshRef.current?.hide()
      }
      setSimStats(computeSimStats(hf, 0.25))
      setGpuSimEngine('gpu')
    } catch {
      if (st.gpuSession) {
        try { st.gpuSession.dispose() } catch { /* ignore */ }
        st.gpuSession = null
        st.gpuCarvedMoveIdx = -1
      }
      gpuUnavailableRef.current = true
      if (mountedRef.current) setGpuSimEngine('cpu')
      if (mountedRef.current && simGenRef.current === gen && st.hf === hf) {
        applyCpuCarve(st, clamped, sample, targetIdx)
      }
    } finally {
      st.gpuInFlight = false
      if (st.disposeSessionAfterFlight) {
        try { st.disposeSessionAfterFlight.dispose() } catch { /* ignore */ }
        st.disposeSessionAfterFlight = null
      }
      if (!mountedRef.current && st.gpuSession) {
        try { st.gpuSession.dispose() } catch { /* ignore */ }
        st.gpuSession = null
        st.gpuCarvedMoveIdx = -1
      }
      if (mountedRef.current && st.active && st.pendingProgress !== null) {
        const nextP = st.pendingProgress
        st.pendingProgress = null
        applySimAt(nextP)
      }
    }
  }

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
    if (sample && visRef.current.tool) {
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
    if (st.gpuInFlight) {
      st.pendingProgress = clamped
      return
    }
    let targetIdx = -1
    if (sample) targetIdx = sample.moveIndex
    if (clamped === 0 || targetIdx < 0) {
      applyCpuCarve(st, clamped, sample, targetIdx)
      return
    }

    let start = Math.max(0, st.carvedMoveIdx + 1)
    if (targetIdx < st.carvedMoveIdx) {
      start = 0
    }
    const batchCount = targetIdx - start + 1
    const wantGpu = !gpuUnavailableRef.current && (batchCount >= GPU_BATCH_THRESHOLD || st.res >= GPU_HIGH_RES_THRESHOLD)
    if (wantGpu) {
      runGpuCarve(simGenRef.current, st.hf, clamped, sample, targetIdx)
      return
    }

    applyCpuCarve(st, clamped, sample, targetIdx)
  }

  // 5. Prepare heightfield when entering Simulate or changing resolution/result
  useEffect(() => {
    const r = plateResultsRef.current[selectedPlate]
    const active = tech === 'CNC' && canvasMode === 'simulate' && !!r?.cnc && !!r.layers?.length && !!r.stockBox
    const st = simStateRef.current
    st.active = active
    if (!active) {
      simGenRef.current += 1
      st.pendingProgress = null
      setPlaying(false)
      simMeshRef.current?.hide()
      if (tech === 'CNC' && canvasMode !== 'preview') apiRef.current?.setNozzle?.(null)
      return
    }
    ensureGpuRunner()
    if (st.layers !== r.layers || st.plate !== selectedPlate || st.res !== resolution) {
      simGenRef.current += 1
      st.pendingProgress = null
      releaseGpuSession(st)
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
      st.stockBox = r.stockBox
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
      gpuSimEngine,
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
