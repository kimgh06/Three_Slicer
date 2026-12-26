import { useEffect, useRef, useState } from 'react'
import { layerMoveCount, moveCursor, topMoveLayer } from '../core/toolpath_segments.js'
import {
  DEFAULT_PLAYBACK_SECONDS, PLAYBACK_SPEED_PRESETS,
  parsePlaybackSpeed, buildPlaybackTrack, globalMoveToLayerMove, layerMoveToGlobal, advancePlayback,
} from '../core/preview_playback.js'

// The move scrub — the horizontal counterpart of the layer slider, and upstream's sequential view
// (GCodeViewer's update_sequential_view_current) in this viewer's terms: the vertical slider picks WHICH layers
// are shown, this one picks how far into the TOP one the print has got. The top layer is cut at move `at` —
// extrusions and travels together, in emission order — and the nozzle marker goes where that move ended, with a
// ghost where the layer ends.
//
// Playback drives the same O(1) GPU range controls at 60fps via requestAnimationFrame, defaulting to 10s at 1x
// across the active span (whole print when Single layer is off; current layer when Single layer is on) while
// throttling React slider/counter sync to ~15fps so million-segment prints play smoothly.

const UI_SYNC_INTERVAL_MS = 66

export function useMoveScrub({
  layerLo = 0, layerHi, layerCount, singleLayer = false, setLayerLo = null, setLayerHi = null,
  canvasMode, apiRef, toolpathRef, plateOffset, onEventRef, activeTool = null,
}) {
  const [at, setAt] = useState(null)
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState(1)
  const [speedText, setSpeedText] = useState('1')

  const speedRef = useRef(1)
  speedRef.current = speed
  const playbackRef = useRef({ active: false, raf: 0, internalLayerSync: false })

  const stopPlayback = () => {
    const state = playbackRef.current
    if (state.raf) { cancelAnimationFrame(state.raf); state.raf = 0 }
    if (state.active) { state.active = false; setPlaying(false) }
  }

  // Manual layer slider change resets the scrub and stops playback; our own playback layer updates skip this.
  useEffect(() => {
    if (playbackRef.current.internalLayerSync) {
      playbackRef.current.internalLayerSync = false
      return
    }
    stopPlayback()
    setAt(null)
  }, [layerLo, layerHi, layerCount])
  // Leaving Preview drops both scrub and playback: in Prepare there is no toolpath to cut and no nozzle to place.
  useEffect(() => {
    if (canvasMode !== 'preview') { stopPlayback(); setAt(null) }
  }, [canvasMode])
  useEffect(() => () => stopPlayback(), [])

  const control = toolpathRef?.current
  const data = control?.data
  let scrubLayer = 0
  if (data) scrubLayer = topMoveLayer(data, layerLo, layerHi)
  let max = 0
  if (data) max = layerMoveCount(data, scrubLayer)

  useEffect(() => {
    if (canvasMode === 'simulate') return
    if (playbackRef.current.active) return   // rAF drives GPU + nozzle imperatively during playback
    const api = apiRef?.current
    if (!api) return
    const ctl = toolpathRef?.current
    if (!ctl?.setMoveRange) return
    const cursor = ctl.setMoveRange(at)
    if (at == null || !cursor?.point) { api.setNozzle?.(null); return }
    const end = moveCursor(ctl.data, cursor.layer, layerMoveCount(ctl.data, cursor.layer))
    api.setNozzle?.({ current: cursor.point, end: end?.point ?? null, tool: activeTool, ...(plateOffset || {}) })
  }, [at, layerLo, layerHi, canvasMode, control, activeTool])   // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (at == null) return
    onEventRef?.current?.({ type: 'moveScrub', value: { at, max } })
  }, [at])   // eslint-disable-line react-hooks/exhaustive-deps

  function onScrub(v) {
    stopPlayback()
    if (v == null) { setAt(null); return }
    setAt(Math.max(0, Math.min(max, v | 0)))
  }

  function onSpeedInput(text) {
    setSpeedText(text)
    const parsed = parsePlaybackSpeed(text, null)
    if (parsed != null) setSpeed(parsed)
  }

  function onSpeedSelect(value) {
    const parsed = parsePlaybackSpeed(value, 1)
    setSpeed(parsed)
    setSpeedText(String(parsed))
  }

  function onTogglePlay() {
    if (playbackRef.current.active) { stopPlayback(); return }
    const ctl = toolpathRef?.current
    const tpData = ctl?.data
    if (!ctl?.setMoveRange || !tpData || layerCount <= 0) return

    let fromLayer = layerLo
    let toLayer = topMoveLayer(tpData, layerLo, Math.max(0, layerCount - 1))
    if (singleLayer) {
      fromLayer = scrubLayer
      toLayer = scrubLayer
    }
    const track = buildPlaybackTrack(tpData, fromLayer, toLayer)
    if (track.total <= 0) return

    let startGlobal = layerMoveToGlobal(track, scrubLayer, at)
    if (at == null || startGlobal >= track.total) startGlobal = 0

    let cursorFloat = startGlobal
    let shownLayer = -1
    let uiLayer = -1
    let lastTs = performance.now()
    let lastUiSync = 0
    const state = playbackRef.current
    state.active = true
    setPlaying(true)

    const applyFrame = (pos, syncUi) => {
      if (pos.layer !== shownLayer) {
        shownLayer = pos.layer
        let nextLo = fromLayer
        if (singleLayer) nextLo = pos.layer
        ctl.setLayerRange(nextLo, pos.layer)
      }
      const cursor = ctl.setMoveRange(pos.at)
      const api = apiRef?.current
      if (api && cursor?.point) {
        const end = moveCursor(tpData, cursor.layer, layerMoveCount(tpData, cursor.layer))
        api.setNozzle?.({ current: cursor.point, end: end?.point ?? null, tool: activeTool, ...(plateOffset || {}) })
      }
      if (syncUi) {
        if (pos.layer !== uiLayer && setLayerHi) {
          uiLayer = pos.layer
          state.internalLayerSync = true
          if (singleLayer && setLayerLo) setLayerLo(pos.layer)
          setLayerHi(pos.layer)
        }
        setAt(pos.at)
      }
    }

    // Show the starting frame immediately so clicking Play never waits a frame.
    applyFrame(globalMoveToLayerMove(track, cursorFloat), true)

    const step = (now) => {
      if (!state.active) return
      const dtSec = Math.min(0.1, Math.max(0, (now - lastTs) / 1000))
      lastTs = now
      const stepped = advancePlayback({
        current: cursorFloat,
        total: track.total,
        deltaSec: dtSec,
        speed: speedRef.current,
        baseSeconds: DEFAULT_PLAYBACK_SECONDS,
      })
      cursorFloat = stepped.next
      if (stepped.finished) {
        state.active = false
        state.raf = 0
        let finalLo = fromLayer
        if (singleLayer) finalLo = track.toLayer
        ctl.setLayerRange(finalLo, track.toLayer)
        ctl.setMoveRange(null)
        apiRef?.current?.setNozzle?.(null)
        if (setLayerHi) {
          state.internalLayerSync = true
          if (singleLayer && setLayerLo) setLayerLo(track.toLayer)
          setLayerHi(track.toLayer)
        }
        setAt(null)
        setPlaying(false)
        return
      }
      const pos = globalMoveToLayerMove(track, cursorFloat)
      const shouldSyncUi = (now - lastUiSync) >= UI_SYNC_INTERVAL_MS
      if (shouldSyncUi) lastUiSync = now
      applyFrame(pos, shouldSyncUi)
      state.raf = requestAnimationFrame(step)
    }
    state.raf = requestAnimationFrame(step)
  }

  let point = null
  if (at != null && data) point = moveCursor(data, scrubLayer, at).point

  return {
    at,
    max,
    point,
    onScrub,
    playback: {
      playing,
      speed,
      speedText,
      presets: PLAYBACK_SPEED_PRESETS,
      onTogglePlay,
      onSpeedInput,
      onSpeedSelect,
    },
  }
}
