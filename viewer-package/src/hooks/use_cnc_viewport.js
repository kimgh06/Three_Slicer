import { useEffect } from 'react'
import { computeStockBox, resolveWcsOrigin } from '../core/cnc_setup.js'
import { defaultCncSetup, defaultCncTool } from '../settings/cnc_settings.js'

const CNC_PREVIEW_MODEL_OPACITY = 0.52

export function useCncViewport({
  tech, canvasMode, settings, objects, selectedPlate,
  apiRef, objectsRef, plateTpRef, plateResultsRef, plateOffsetsRef, three,
  setShowTravel, showTravelRef,
}) {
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

  useEffect(() => {
    const api = apiRef.current
    if (!api?.setCncOverlay) return
    if (tech !== 'CNC') {
      api.setCncOverlay(null)
      return
    }
    if (canvasMode === 'preview') {
      const r = plateResultsRef.current[selectedPlate]
      if (r?.cnc && r.stockBox) {
        const off = plateOffsetsRef.current[selectedPlate] ?? { offX: 0, offZ: 0 }
        api.setCncOverlay({
          visible: true,
          stockBox: r.stockBox,
          wcsOrigin: r.wcsOrigin ?? null,
          fixtures: r.cncRequest?.setup?.fixtures ?? [],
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
    const setup = settings?.cnc_setup ?? defaultCncSetup()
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
      offX: origin.x,
      offZ: origin.z,
    })
  }, [tech, canvasMode, settings?.cnc_setup, objects, selectedPlate]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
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
    three.current?.invalidate?.()
  }, [tech, canvasMode, objects.length]) // eslint-disable-line react-hooks/exhaustive-deps

  if (tech !== 'CNC') return null
  const tools = settings?.cnc_tools ?? [defaultCncTool()]
  const ops = settings?.cnc_ops ?? []
  const firstEnabled = ops.find(op => op && op.enabled)
  if (firstEnabled) {
    const matched = tools.find(t => t.id === firstEnabled.toolId)
    if (matched) return matched
  }
  return tools[0] ?? defaultCncTool()
}
