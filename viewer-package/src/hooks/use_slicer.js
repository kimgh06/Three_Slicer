import { log } from '../core/log.js'
import { effectiveSettings, plateTechnology } from '../core/plate_settings.js'
import { statsFromKernel } from '../core/kernel_stats.js'
import { useEffect, useRef, useState } from 'react'
import {
  deriveKernelParams, deriveSlaParams, settingRaw, bedCenter, bedOrigin, partialSupport,
  defaultCncMachine, defaultCncSetup, defaultCncTool, defaultCncOperation, serializeCncOperation,
} from 'three-slicer-viewer/settings'
import { asExported } from '../core/exported_preview.js'
import { DEFAULT_BED, MAX_PAINT_EXTRUDERS } from '../core/viewer_defaults.js'
import { towerFootprint, AUTO_GAP, AUTO_EDGE_MARGIN_MM } from '../core/tower_layout.js'
import { makeTerminationObservable, request } from '../core/worker_reply.js'
import { isTypedRefusal } from '../core/slice_errors.js'
import { gpuAccelerationMode, gpuOffsetEnabled, resolveGpuAcceleration } from '../core/gpu_acceleration.js'
import { frameCoalesce } from '../core/frame_coalesce.js'
import { poolPaintAction, paintedExtruderCount, paintBeyondFilaments } from '../core/paint_store.js'

// Every paint state a pool worker's import reply should count (1 = T1 .. MAX): the extruder count reads the highest.
const PAINT_STATES_ALL = Array.from({ length: MAX_PAINT_EXTRUDERS }, (_, index) => index + 1)


// Worker lifecycle + progress mapping (SAB polling) + the stage-30 streaming/watchdog/OOM retry ladder.
// A real hook: it owns the refs nobody else touches (SAB view, poll timer, stream accumulator) and the two
//  worker lifetime effects; the refs shared with the other concerns (workerRef, layer range, apiRef, …) come in as deps.
// `makeWorker` is the ONLY tie to a kernel: a factory returning a Worker that speaks this hook's protocol. This
//  package ships no such worker — a host binds three-slicer/client's makeSlicerWorker (the WASM kernel, AGPL), or
//  passes its own slicing worker. Everything else in here —
//  the message protocol, progress, the pool, the economy/classic ladder — is this package's.
export function useSlicer(deps) {
  const { makeWorker } = deps
  if (typeof makeWorker !== 'function') throw new Error('useSlicer: deps.makeWorker (a slicer worker factory) is required')
  const {
    settings, plateSettings, workerRef, apiRef, layersDataRef, layerLoRef, layerHiRef,
    paintStateCountsRef, extruderColorsRef, rebuildToolpaths, rebuildPaintOverlay,
    setProgress, setSliceRate, setSlicing, setError, setStats, setOverBed, setLayerCount,
    setLayerLo, setLayerHi, setGcodeResult, setCanvasMode, setPaintCounts, setSliceNotice,
    // Which kernel the selector worker loaded ('mt'|'st'), for the UI badge and the pool size. Optional.
    setKernelKind,
    // features.warmup / features.logs — `quiet` rides on the worker messages because the worker is a separate
    //  module instance and cannot see this side's logging flag.
    warmup, quiet,
  } = deps

  const pendingSliceRef = useRef(null)  // promise-based slice (for the sequential all-plates run) + the stage-30 watchdog timer
  const streamAccumRef = useRef(null)   // stage 30: streamed layer accumulator {layers:[{z,paths,widths}], gcode:[chunk]}
  const downgradeRef = useRef(false)    // stage 30: a downgrade (simplified) retry is in progress — buildParams simplifies infill + economy
  const lastGeomRef = useRef(null)      // G003 incremental: geometry digest of the last successful slice (plate-agnostic — a different plate yields a different digest)
  // The kernel download's fraction (the worker's 'kernelLoad'), null once the kernel answered 'warm' or before anything.
  const [kernelLoad, setKernelLoad] = useState(null)
  const kernelKindRef = useRef(null)    // 'mt' | 'st' | null — what the selector worker's 'warm' reply said
  const gpuSliceRef = useRef(false)     // the slice being posted to the selector worker asks for the GPU contour union
  const gpuOffsetRef = useRef(false)    // opt-in JFA+1 offset/Voronoi GPU pass on the selector worker
  const threadLimitRef = useRef(0)      // the most threads the selector worker's next slice may run (0: no limit), runSlice's `threads`
  const deferPreviewRef = useRef(false)  // the selector worker's next slice leaves its read-back out, runSlice's `deferPreview`
  const cachedGpuSliceRef = useRef(false)   // ...and whether the slice the worker's stage cache came from did
  const poolRef = useRef(new Set())     // live pool contexts (an all-plates run's extra workers) — cancel and unmount reach them here
  // Where the selector worker's progress goes. Normally the component's own state; during an all-plates run the
  //  pool re-routes it to that run's plate entry, so the one worker that also paints reports like the others do.
  const progressSinkRef = useRef(null)
  // One progress render per frame (core/frame_coalesce.js); the all-plates sink coalesces its own.
  const progressValueRef = useRef(0)
  const progressFrameRef = useRef(null)
  progressFrameRef.current ??= frameCoalesce(() => setProgress(progressValueRef.current), (run) => requestAnimationFrame(run), (frame) => cancelAnimationFrame(frame))
  const emitProgress = (v) => { const sink = progressSinkRef.current; if (sink) { sink.progress(v); return } progressValueRef.current = v; progressFrameRef.current.request() }
  const emitRate = (v) => { const sink = progressSinkRef.current; if (sink) sink.rate(v); else setSliceRate(v) }

  // ---- Live throughput: layers per second, while the slice runs ----
  // The two technologies feed this from OPPOSITE ends of the protocol, and each is the only usable source on its
  //  own path.
  //  · FFF takes the streamed 'layer' messages, so it reports during the EMISSION pass only. Not a choice: PASS1's
  //    live progress is the SAB counter, which is per-mille of the pass rather than a layer count (the total N
  //    arrives with the first progress message, at PASS1's END), and surfaces and support publish no per-layer
  //    news at all. Measured on a 38MB model: a 4.0s slice, 2.8s of it PASS1, rate shown for the last 0.6s at 379
  //    then 576 layers/s. On a support-heavy model emission is a far larger share (measured 38%).
  //  · SLA takes its progress messages instead (see the 'progress' branch), because slice_sla builds the whole
  //    scene and only then drains the sink: measured 1095 layer messages inside a 22ms burst at the end of a 2.8s
  //    run. Timing that burst would measure the drain, not the slicing.
  //  Batch mode (economy, MM) streams no layers and so shows no rate — it shows no preview either.
  const rateRef = useRef(null)      // { t, n, at } — window start, layers counted in it, last absolute count seen
  const RATE_WINDOW_MS = 250        // 400 was measured to fit only twice into a 0.6s emission; 250 reads sooner and still does not jitter
  const resetRate = () => { rateRef.current = null; emitRate(0) }
  // `absolute` is a layer count that only rises within one phase. A count that goes BACKWARDS is the next phase
  //  starting its own numbering, which restarts the window instead of subtracting into a negative rate.
  const noteLayers = (absolute) => {
    const now = performance.now()
    const window = rateRef.current
    if (!window || absolute < window.at) { rateRef.current = { t: now, n: 0, at: absolute }; return }
    window.n += absolute - window.at
    window.at = absolute
    const elapsed = now - window.t
    if (elapsed >= RATE_WINDOW_MS) { emitRate((window.n * 1000) / elapsed); window.t = now; window.n = 0 }
  }

  // ---- Progress: time-weighted mapping + real support progress (SAB polling) ----
  //  Measured time share per phase (774k tri): PASS1 7% · surfaces 6% · support 48% · emission 38% -> budget 15/5/40/40.
  const supSabRef = useRef(null)     // { arr: Uint32Array(SAB, ptr, 1) } — shared once by the mt worker
  const supPollRef = useRef(0)
  // Which support path the RUNNING slice takes — the progress counter behaves too differently between them to read
  //  the same way (see startSupPoll). A ref because the worker's message handler is installed once; written from the
  //  plate's own params at slice start, not from the global map (a tree override on one plate polled the wrong shape).
  const treeSupportRef = useRef(false)
  const stopSupPoll = () => { if (supPollRef.current) { clearInterval(supPollRef.current); supPollRef.current = 0 } }
  // G002: cancel an in-flight slice — written straight into the SAB flag (the kernel loop observes it even while the worker is blocked in wasm)
  const cancelSlice = () => {
    const sab = supSabRef.current; log.info('[vp-cancel] cancelSlice, hasView=', !!sab?.cancel)
    if (sab?.cancel) { try { Atomics.store(sab.cancel, 0, 1) } catch { sab.cancel[0] = 1 } }
    for (const ctx of poolRef.current) ctx.cancel()   // an all-plates run: every worker's flag, not just the selector's
  }
  const mapProgress = (done, total) => {
    const N = total > 2 ? (total - 2) / 2 : 0
    if (!N) return total ? done / total : 0
    if (done <= N) return 0.35 * (done / N)          // PASS1: 0 -> 35% (measured 2.8s/7.8s — real progress via SAB polling)
    if (done === N + 1) return 0.36                  // surfaces done -> entering support
    if (done === N + 2) return 0.87                  // support done (measured 4.0s)
    return 0.87 + 0.13 * ((done - N - 2) / N)        // emission: 87 -> 100% (measured 1.1s)
  }
  const startSupPoll = (N) => {
    const sab = supSabRef.current; if (!sab) return
    stopSupPoll()
    // The counter means different things on the two support paths, so one scale cannot serve both.
    //  · grid/snug run inside the tbb ParallelScope and emit ≈3.5xN items spread across the phase — real progress.
    //  · tree runs serial and emits tens of times more, front-loaded: the count saturates any fixed scale within
    //    seconds while the slow work emits almost none. There it can only say "still alive", not "how far".
    //  Reading it as progress on tree is what pinned the bar at 36% for 71.5s of a 76s slice (measured on a 53.9MB
    //  plate); rescaling alone just moved the freeze to whatever the cap was. So tree is driven by elapsed time on
    //  an asymptote — always moving, never claiming done. A real hang is still caught by the watchdog below.
    const tSup = Date.now()
    supPollRef.current = setInterval(() => { emitProgress(supportBand(sab, N, tSup)) }, 150)
  }
  // The two SAB-driven bands as functions of the counter, shared with the pool contexts below — the mapping is
  //  the measured thing here, and two copies of it would drift.
  const supportBand = (sab, N, tSup) => {
    const frac = treeSupportRef.current ? 1 - Math.exp(-(Date.now() - tSup) / 30000) : sab.arr[0] / (3.5 * N)
    return 0.36 + 0.51 * Math.min(0.95, frac)
  }
  const pass1Band = (sab) => 0.35 * Math.min(1, sab.arr[0] / 1000)
  // Real PASS1 progress (0 -> 35%): the kernel writes per-mille (0..1000) into the SAB counter — starts right after the slice is sent, ends on the first progress message
  const startP1Poll = () => {
    const sab = supSabRef.current; if (!sab) return
    stopSupPoll()
    let lastSabValue = sab.arr[0]
    supPollRef.current = setInterval(() => {
      const current = sab.arr[0]
      if (current !== lastSabValue) {
        lastSabValue = current
        pendingSliceRef.current?.kick?.()
      }
      emitProgress(pass1Band(sab))
    }, 150)
  }
  function getWorker() {
    if (!workerRef.current) {
      // Its end is observable (worker_reply.js): the paint store's waits on it must end when the watchdog or the
      //  memory ladder terminates it, not hang.
      const wk = makeTerminationObservable(makeWorker())   // the static worker pattern is isolated in make_worker.js (shipped unbundled, verbatim)
      wk.onmessage = (e) => {
        const d = e.data
        const pnd = pendingSliceRef.current
        if (d.type === 'progress') {   // stage 30: reset the watchdog (+record the phase) + weighted mapping + per-band polling control
          // An SLA slice reports layers linearly — the FFF phase weighting (and its SAB polling bands) would map
          //  a layer count onto surface/support phases that do not exist there.
          // SLA's rate comes from HERE, not from the layer stream the FFF path uses: measured on a 1095-layer
          //  resin slice, every layer message arrived inside a 22ms burst at the very end of a 2.8s run, because
          //  slice_sla produces the whole scene and only then drains the sink. Those timings describe the drain,
          //  not the slicing. Its progress counter is the opposite — linear in layers and spread across the run.
          if (pnd?.sla) { emitProgress(d.total ? d.done / d.total : 0); noteLayers(d.done); pnd?.kick?.(); return }
          const N = d.total > 2 ? (d.total - 2) / 2 : 0
          if (N && d.done <= N) stopSupPoll()          // first progress = PASS1 done -> stop P1 polling
          if (N && d.done === N + 1) startSupPoll(N)
          if (N && d.done >= N + 2) stopSupPoll()
          emitProgress(mapProgress(d.done, d.total)); pnd?.note?.(d.done, d.total); pnd?.kick?.()
        }
        else if (d.type === 'supsab') { try { supSabRef.current = { arr: new Uint32Array(d.buf, d.ptr, 1), cancel: d.cancelPtr ? new Uint32Array(d.buf, d.cancelPtr, 1) : null }; log.info('[vp-cancel] supsab cancelPtr=', d.cancelPtr) } catch (e) { log.info('[vp-cancel] supsab view fail', e) } }
        else if (d.type === 'layer') {   // stage-30 streaming: receive each layer immediately (transfer) -> accumulate, reset the watchdog
          pnd?.kick?.()
          const a = streamAccumRef.current
          if (a) { a.layers.push({ z: d.z, paths: d.paths, widths: d.widths }); if (d.gcode) a.gcode.push(d.gcode); noteLayers(a.layers.length) }
        }
        else if (d.type === 'done') { stopSupPoll(); if (pnd) { pendingSliceRef.current = null; pnd.stop?.(); pnd.resolve(assembleResult(d.result, undefined, pnd.paramsStr)) } else { handleResult(assembleResult(d.result)); setSlicing(false) } }
        // An error that names a request belongs to that request's own wait (worker_reply.js) — a paint command's,
        //  never the slice's: read here too, it showed "Slice failed" and killed a running slice over a paint load.
        else if (d.type === 'error' && d.requestId !== undefined) { /* answered by request() */ }
        else if (d.type === 'error') { stopSupPoll(); if (pnd) { pendingSliceRef.current = null; pnd.stop?.(); pnd.reject(new Error(d.error)) } else { setError('Slice failed: ' + d.error); setSlicing(false) } }
        else if (d.type === 'warm') { kernelKindRef.current = d.kernel ?? null; setKernelKind?.(kernelKindRef.current); setKernelLoad(null) }
        else if (d.type === 'kernelLoad') setKernelLoad(d.loaded / d.total)
        else if (d.type === 'prepared') { /* selector mesh registered */ }
        // The overlay request that follows a stroke is issued by support_paint.js, which is the one place that knows
        //  which states actually changed — asking for all of them on every sample is what made painting slow down as
        //  the painted area grew. This listener keeps only the enf/blk pair it has always kept.
        else if (d.type === 'painted') { setPaintCounts({ enf: d.enf, blk: d.blk }) }
        else if (d.type === 'overlay') { rebuildPaintOverlay(d.enf, d.blk, d.overlays) }
      }
      // Stage-30 OOM detection: worker error/messageerror -> reject the in-flight slice (the ladder decides on an economy retry).
      // Late errors from an already-discarded worker are ignored. An emscripten abort raises an error event per pthread, so
      //  the same worker fires onerror several times — the first rejected the pending slice and swapped the worker, and
      //  the rest used to overwrite the banner via setError, leaving a failure message even when the ladder succeeded.
      const killPending = (msg) => {
        if (workerRef.current !== wk) return
        stopSupPoll(); supSabRef.current = null
        const pnd = pendingSliceRef.current
        if (pnd) { pendingSliceRef.current = null; pnd.stop?.(); try { wk.terminate() } catch {} workerRef.current = null; pnd.reject(new Error(msg)) }
        else { setError(msg); setSlicing(false) }
      }
      wk.onerror = (ev) => killPending('Worker terminated (likely out of memory): ' + (ev.message || 'worker error'))
      wk.onmessageerror = () => killPending('Worker message error (structured clone failed)')
      workerRef.current = wk
      if (typeof window !== 'undefined') window.__vpWorker = wk   // dev/test aid: drive selector cmds directly
    }
    return workerRef.current
  }
  // Stage 30: assemble the streamed result — when streamed, g-code/layers already arrived as 'layer', so they are built from the accumulator.
  //  batch/MM keep gcode+layers in result as before. Economy mode yields an empty layers array (no toolpath) and g-code only.
  //  Either way the slice is then shown as the G-code it exports (core/exported_preview.js) — unless the worker did that
  //  itself (`exportedPreview` on the slice message; its result says so), which keeps the read-back off this thread.
  function assembleResult(result, a = streamAccumRef.current, paramsStr = null) {
    if (result?.exportedPreview || result?.cnc) return result
    if (result && result.stats && result.stats.streamed) {
      a = a || { layers: [], gcode: [] }
      // Spread first: fields beside the stream (the SLA solid meshes) must survive assembly.
      return asExported({ ...result, stats: result.stats, layers: a.layers, gcode: a.gcode.join('') }, paramsStr)
    }
    if (result && typeof result.gcode === 'string' && result.stats) return asExported(result, paramsStr)
    return result
  }
  function handleResult(result) {
    if (result.error) { setError(String(result.error)); return }
    layersDataRef.current = result.layers
    const n = result.layers.length
    layerLoRef.current = 0; layerHiRef.current = n - 1; setLayerLo(0); setLayerHi(n - 1)   // dual slider covers the full range
    rebuildToolpaths()
    apiRef.current?.onSliced()
    setCanvasMode('preview')   // S2: switch to Preview automatically once slicing finishes
    setStats(statsFromKernel(result.stats, result.throughput))
    setOverBed(!!result.stats.over_bed)
    setLayerCount(n)
    setGcodeResult(result)
  }

  useEffect(() => () => {
    if (workerRef.current) { workerRef.current.terminate(); workerRef.current = null }
    for (const ctx of Array.from(poolRef.current)) ctx.terminate()
  }, [])

  // Warmup: right after mount, create the worker and load the kernel (3.4MB parse, wasm compile, mt pthread pool) ahead of time.
  //  It finishes while the user picks and arranges models, so the first slice click no longer feels like a load.
  // Off (features.warmup === false) it is not merely deferred but never paid at all on a page that never slices —
  //  a G-code viewer driven by the `gcode` prop runs the parser and the renderer and touches the kernel nowhere,
  //  so warming it up downloads and compiles several megabytes of WASM for a code path that will not execute.
  useEffect(() => {
    if (warmup === false) return
    try { getWorker().postMessage({ cmd: 'warmup', quiet }) } catch { /* a load failure is reported properly on the first slice */ }
  }, [])   // eslint-disable-line react-hooks/exhaustive-deps

  // ---- Slicing (derived from the right panel settings) — per plate (stage 29-2) + streaming/watchdog/OOM ladder (stage 30) ----
  const WATCHDOG_MS = 60000   // stage-30 hang watchdog: no progress/layer news for 60s -> declared dead
  const SILENT_STAGE_MS = 300000   // surface/support window (around 50% progress): the kernel is structurally silent — minutes are normal on large models. A relaxed limit to avoid false positives.
  function sliceOne(buf, paramsStr, cmd) {
    return new Promise((resolve, reject) => {
      // dev/test hooks (not set in production): __vpFail(n)=force a failure (ladder verification) · __vpStallNext=unresponsive worker (watchdog) · __vpWatchdogOnce=short watchdog (ms).
      if (typeof window !== 'undefined' && window.__vpFail && window.__vpFail(window.__vpSliceN = (window.__vpSliceN || 0) + 1)) { reject(new Error('forced failure (test hook)')); return }
      let stall = false
      if (typeof window !== 'undefined' && window.__vpStallNext) {
        window.__vpStallNext = false
        stall = true
      }
      let customWd = false
      let wdMs = WATCHDOG_MS
      if (typeof window !== 'undefined' && window.__vpWatchdogOnce) {
        wdMs = window.__vpWatchdogOnce
        window.__vpWatchdogOnce = 0
        customWd = true
      }
      streamAccumRef.current = { layers: [], gcode: [] }   // reset the streaming accumulator (layers arrive one by one)
      resetRate()   // a retry in the OOM ladder is a fresh slice, and last attempt's rate is not this one's
      let t = 0
      let lastD = 0, lastT = 0
      const __ts = performance.now(); let __stage = ''   // [vp-prof] phase arrival timestamps (temporary)
      const note = (done, total) => {
        lastD = done; lastT = total
        let N = 0
        if (total > 2) N = (total - 2) / 2
        let st = ''
        if (N) {
          if (done < N) st = 'PASS1…'
          else if (done === N) st = 'PASS1-done'
          else if (done === N + 1) st = 'surf-done'
          else if (done === N + 2) st = 'support-done'
          else if (done === total) st = 'emit-done'
          else st = 'emit…'
        }
        if (st && st !== __stage) { log.info(`[vp-prof] ${st} +${((performance.now() - __ts) / 1000).toFixed(1)}s`); __stage = st }
      }
      // If we are still in PASS 1 before the first progress message (!lastT) or inside the surface/support window
      //  (d ∈ [N, N+2), N=(t−2)/2), use the relaxed limit — silence is normal there on high-poly models, so the 60s
      //  watchdog would kill a healthy slice. Always respect explicit test hooks (__vpWatchdogOnce / __vpStallNext).
      const curWd = () => {
        if (customWd || stall) return wdMs
        if (!lastT) return SILENT_STAGE_MS
        let N = 0
        if (lastT > 2) N = (lastT - 2) / 2
        if (N && lastD >= N && lastD < N + 2) return SILENT_STAGE_MS
        return wdMs
      }
      const stop = () => { if (t) { clearTimeout(t); t = 0 } }
      const kick = () => { stop(); const ms = curWd(); t = setTimeout(() => {
        pendingSliceRef.current = null
        stopSupPoll(); supSabRef.current = null   // worker gone -> drop the SAB polling/reference
        try { workerRef.current?.terminate() } catch {} ; workerRef.current = null   // force-terminate the stalled worker
        reject(new Error(`watchdog: no progress for ${ms}ms — assuming memory pressure`))
      }, ms) }
      pendingSliceRef.current = { resolve, reject, kick, stop, note, sla: cmd === 'sla' || cmd === 'cnc', paramsStr }
      kick()
      const message = { stl: buf, params: paramsStr, stall }
      if (cmd) message.cmd = cmd
      if ((!cmd || cmd === 'cnc') && gpuSliceRef.current) message.gpu = true
      if (!cmd && gpuSliceRef.current && gpuOffsetRef.current) message.gpuOffset = true
      // The worker shows the slice as its exported G-code itself (core/exported_preview.js): the read-back used to be
      //  the main thread's, which was busy for the whole of a slice-all.
      if (!cmd) message.exportedPreview = true
      if (!cmd && deferPreviewRef.current) message.deferPreview = true
      if (threadLimitRef.current > 0) message.threads = threadLimitRef.current   // this worker's share of the cores in a pool run
      getWorker().postMessage(message)
      if (cmd !== 'sla' && cmd !== 'cnc') startP1Poll()   // real PASS1 progress (0 -> 35%) — a no-op when SAB is unsupported (st); SLA/CNC report linearly themselves
    })
  }
  function recreateWorker() { try { workerRef.current?.terminate() } catch {} ; workerRef.current = null; getWorker() }
  // The selector worker, seen through the same interface a pool context has — so the ladder below runs on either.
  const selectorCtx = { sliceOne, recreate: recreateWorker, readBack: (result, params, opts) => readBackOn(workerRef.current, result, params, opts) }
  // The read-back a `deferPreview` slice left out (core/exported_preview.js), made by a worker once the run's last
  //  plate is cut: the finalized G-code goes back in and the preview layers and figures come out. A worker that
  //  cannot answer leaves the result with the kernel's own layers.
  async function readBackOn(worker, result, params, opts = null) {
    if (!result?.previewPending) return result
    const { previewPending, ...kept } = result
    const payload = { cmd: 'readback', gcode: result.gcode, stats: result.stats, params }
    if (opts?.packToolpath) {
      payload.packToolpath = true
      payload.lineWidth = opts.lineWidth
      payload.cnc = !!opts.cnc
    }
    const answer = await request(worker, payload, { types: ['readback'] })
    if (!answer?.layers?.length) return kept
    const next = { ...kept, layers: answer.layers, stats: answer.stats }
    if (answer.toolpathPayload) next.toolpathPayload = answer.toolpathPayload
    return next
  }
  const readBack = (result, params, ctx = null, opts = null) => (ctx ?? selectorCtx).readBack(result, params, opts)

  // ---- Plate-parallel slicing: a worker of its own for one plate at a time (core/slice_pool.js sizes the pool) ----
  // The selector worker's state is spread over the hook (the brush, the SAB bands, the incremental cache) because it
  //  lives as long as the component. A pool worker lives for one all-plates run and paints nothing, so everything it
  //  needs fits in this closure: its pending slice, its stream accumulator, its SAB view, its poll and its watchdog.
  //  It reports through `onProgress`/`onRate` instead of the component's state — the run collects those per plate.
  //  The STL is COPIED into it, not transferred: the ladder re-sends the same buffer on a classic/economy retry, and
  //  a transferred buffer is detached (measured: a 150MB copy is tens of ms against a 2s+ slice).
  function createPoolContext({ onProgress, onRate } = {}) {
    let wk = null, pending = null, accum = null, sab = null, poll = 0, watchdog = 0, rate = null
    let lastD = 0, lastT = 0, tSup = 0, readyResolve = null, loaded = false
    const ctx = { kernel: null, ready: new Promise(r => { readyResolve = r }) }
    const stopPoll = () => { if (poll) { clearInterval(poll); poll = 0 } }
    const stopWatchdog = () => { if (watchdog) { clearTimeout(watchdog); watchdog = 0 } }
    const settle = () => { stopPoll(); stopWatchdog(); const p = pending; pending = null; return p }
    const noteRate = (absolute) => {   // the same 250ms window the selector path uses (see noteLayers)
      const now = performance.now()
      if (!rate || absolute < rate.at) { rate = { t: now, n: 0, at: absolute }; return }
      rate.n += absolute - rate.at; rate.at = absolute
      const elapsed = now - rate.t
      if (elapsed >= RATE_WINDOW_MS) { onRate?.((rate.n * 1000) / elapsed); rate.t = now; rate.n = 0 }
    }
    const fail = (msg) => { const p = settle(); try { wk?.terminate() } catch {} ; wk = null; sab = null; p?.reject(new Error(msg)) }
    const kick = () => {
      stopWatchdog()
      let N = 0
      if (lastT > 2) N = (lastT - 2) / 2
      let ms = WATCHDOG_MS
      if (!lastT || (N && lastD >= N && lastD < N + 2)) ms = SILENT_STAGE_MS
      watchdog = setTimeout(() => fail(`watchdog: no progress for ${ms}ms — assuming memory pressure`), ms)
    }
    const spawn = () => {
      wk = makeTerminationObservable(makeWorker())
      ctx.holdsPaint = false   // a fresh worker's selector is empty
      wk.onmessage = (e) => {
        const d = e.data
        if (d.type === 'warm') { loaded = true; ctx.kernel = d.kernel ?? null; readyResolve?.(ctx.kernel); readyResolve = null }
        else if (d.type === 'supsab') { try { sab = { arr: new Uint32Array(d.buf, d.ptr, 1), cancel: d.cancelPtr ? new Uint32Array(d.buf, d.cancelPtr, 1) : null } } catch {} }
        else if (d.type === 'progress') {
          kick()
          if (pending?.sla) { onProgress?.(d.total ? d.done / d.total : 0); noteRate(d.done); return }
          const N = d.total > 2 ? (d.total - 2) / 2 : 0
          if (N && d.done === N + 1) tSup = Date.now()
          lastD = d.done; lastT = d.total
          onProgress?.(mapProgress(d.done, d.total))
        }
        else if (d.type === 'layer') { kick(); if (accum) { accum.layers.push({ z: d.z, paths: d.paths, widths: d.widths }); if (d.gcode) accum.gcode.push(d.gcode); noteRate(accum.layers.length) } }
        else if (d.type === 'done') { const p = settle(); p?.resolve(assembleResult(d.result, accum, p?.paramsStr)) }
        else if (d.type === 'error') { const p = settle(); p?.reject(new Error(d.error)) }
      }
      // A worker that dies before it ever answered the warmup never ran the kernel — its SCRIPT did not load
      //  (measured: a dev server taken down under an open page fails every pool plate in 3s with the selector
      //  worker, already loaded, still slicing fine). Calling that "out of memory" sent the diagnosis the wrong way.
      wk.onerror = (ev) => fail(loaded
        ? 'Worker terminated (likely out of memory): ' + (ev.message || 'worker error')
        : 'Worker failed to load its script (server unreachable?): ' + (ev.message || 'worker error'))
      wk.onmessageerror = () => fail('Worker message error (structured clone failed)')
      wk.postMessage({ cmd: 'warmup', quiet })
    }
    // A pool worker's kernel reads painting from its OWN selector, and slicing does not reset it — so the selector
    //  has to hold exactly THIS plate's paint before the slice: loaded from the plate's store when it has some,
    //  cleared when it has none but the previous plate left some (measured before this: an unpainted plate sliced
    //  after a painted one printed the other plate's paint, T2 314 -> 1215 mm, 51 -> 85 tool changes). Resolves
    //  with the painted facet count per state (null: nothing painted), which decides the extruder count.
    ctx.holdsPaint = false
    ctx.syncPaint = async (buf, paint) => {
      if (!wk) spawn()
      const action = poolPaintAction(paint, ctx.holdsPaint)
      if (action === 'clear') { wk.postMessage({ cmd: 'clear' }); ctx.holdsPaint = false }
      if (action !== 'load') return null
      wk.postMessage({ cmd: 'prepare', stl: buf })
      ctx.holdsPaint = true
      const reply = await request(wk, { cmd: 'importPaint', facets: paint.facets, hex: paint.hex, states: PAINT_STATES_ALL }, { types: ['painted'] })
      // A plate whose paint did not load must not be sliced as if it had none (single-material, and nothing said).
      //  "failed to load" is what the run already treats as this worker's failure: it re-queues the plate onto the
      //  selector worker (plate_actions.js), which loads the paint its own way.
      if (!reply) throw new Error('Worker failed to load the plate paint')
      return reply.counts ?? {}
    }
    ctx.sliceOne = (buf, paramsStr, cmd) => new Promise((resolve, reject) => {
      // dev/test hook (not set in production): __vpPoolFail = n fails the next n pool slices as a worker death,
      //  which is how the re-queue path is exercised without actually exhausting memory.
      if (typeof window !== 'undefined' && window.__vpPoolFail > 0) { window.__vpPoolFail--; reject(new Error('Worker terminated (likely out of memory): test hook')); return }
      if (!wk) spawn()
      accum = { layers: [], gcode: [] }; rate = null; lastD = 0; lastT = 0; onRate?.(0)
      pending = { resolve, reject, sla: cmd === 'sla' || cmd === 'cnc', paramsStr }
      kick()
      const message = { stl: buf, params: paramsStr }
      if (cmd) message.cmd = cmd
      // The same rule as the selector worker's slice (resolveGpuAcceleration), decided per plate in runSlice. Every
      //  worker of a tab shares the browser's one adapter, so this spreads the run over that GPU, not over more GPUs.
      if ((!cmd || cmd === 'cnc') && ctx.gpuSlice) message.gpu = true
      if (!cmd && ctx.gpuSlice && ctx.gpuOffset) message.gpuOffset = true
      if (!cmd) message.exportedPreview = true   // as the selector worker's slice does
      if (!cmd && ctx.deferPreview) message.deferPreview = true
      if (ctx.threads > 0) message.threads = ctx.threads
      wk.postMessage(message)
      if (cmd !== 'sla' && cmd !== 'cnc') {   // the two SAB bands between progress messages, as the selector path polls them
        stopPoll()
        let lastSabValue = null
        if (sab) lastSabValue = sab.arr[0]
        poll = setInterval(() => {
          if (!sab || !pending) return
          const current = sab.arr[0]
          if (lastSabValue !== null && current !== lastSabValue) kick()
          lastSabValue = current
          let N = 0
          if (lastT > 2) N = (lastT - 2) / 2
          if (!lastT) onProgress?.(pass1Band(sab))
          else if (N && lastD === N + 1) onProgress?.(supportBand(sab, N, tSup))
        }, 150)
      }
    })
    ctx.recreate = () => { try { wk?.terminate() } catch {} ; wk = null; sab = null; loaded = false; spawn() }
    ctx.readBack = (result, params, opts) => readBackOn(wk, result, params, opts)
    ctx.cancel = () => { if (sab?.cancel) { try { Atomics.store(sab.cancel, 0, 1) } catch { sab.cancel[0] = 1 } } }
    ctx.terminate = () => { settle()?.reject(new Error('canceled')); try { wk?.terminate() } catch {} ; wk = null; sab = null; poolRef.current.delete(ctx) }
    poolRef.current.add(ctx)
    spawn()
    return ctx
  }
  const isWorkerDeath = (e) => /out of memory|failed to load|watchdog/.test(String(e?.message || e))
  // OOM retry ladder: (1) normal (streaming) -> on failure (error/abort/watchdog) (2) recreate the worker + retry with **classic walls**
  //  -> (3) recreate the worker + finish in economy mode (no toolpaths or time estimate, g-code only). If everything fails it throws -> the caller
  //  offers a downgrade (simplified) retry. Partial g-code is never handed out.
  //
  // Why (2) exists (measured): Arachne wall generation builds a Voronoi diagram, and meshes like CAD tessellations (STEP/OCCT) — whose
  //  vertices are unwelded and which contain sliver triangles — produce degenerate cells in the sliced polygons, killing the worker with
  //  "memory access out of bounds" (an assert at Voronoi.cpp:334 in upstream debug builds).
  //  The same model finishes fine with wall_generator=classic -> this rung comes before economy mode
  //  (economy only reduces infill, which does nothing for an Arachne crash).
  // `afterRecreate` runs after each ctx.recreate(): a recreated worker's selector is EMPTY, and a painted plate
  //  retried on it came out single-material with "G-code is fine" (measured: T2 646.59 mm / 75 tool changes on the
  //  first try, 0 / 0 on the classic-walls retry). It puts the plate's paint back before the retry is posted.
  async function sliceLadder(buf, params, ctx = selectorCtx, afterRecreate = null) {
    const isCancel = (e) => String(e?.message || e).includes('canceled')
    try { const r = await ctx.sliceOne(buf, JSON.stringify(params)); return { r, economy: !!(r.stats && r.stats.economy) } }
    catch (e1) {
      if (isCancel(e1)) throw e1   // G002: cancellation propagates without retrying
      if (isTypedRefusal(e1)) throw e1   // decided by the input: a retry fails the same way (core/slice_errors.js)
      // A pool worker's death is the POOL's problem, not this plate's: it died of the memory the other workers
      //  are holding, and retrying classic and economy under the same pressure is two more heaps for nothing.
      //  The run re-queues the plate for the selector worker once the pool has drained (plate_actions.js).
      if (ctx !== selectorCtx && isWorkerDeath(e1)) throw e1
      if (params.wall_generator !== 'classic') {
        ctx.recreate()
        await afterRecreate?.()
        try {
          const r = await ctx.sliceOne(buf, JSON.stringify({ ...params, wall_generator: 'classic', keep_stages: false, reuse_stages: 0 }))
          return { r, economy: !!(r.stats && r.stats.economy), classicWalls: true }
        } catch (e2) { if (isCancel(e2)) throw e2 }
      }
      ctx.recreate()
      await afterRecreate?.()
      // Economy retry: do not keep the stage cache (minimize the heap) and disable reuse (a new worker has no cache anyway)
      const r = await ctx.sliceOne(buf, JSON.stringify({ ...params, economy: true, keep_stages: false, reuse_stages: 0 }))   // a failure propagates as a throw
      return { r, economy: true, recovered: true }
    }
  }
  // G003 incremental: geometry digest (SHA-256, native — 37MB ≈ 0.1s). When it matches the last successful slice,
  //  the kernel stage cache is reused (reuse_stages=2) — if a parameter affects layers, the kernel's layerKey is the second line of defense.
  async function geomDigest(buf) {
    try { const d = await crypto.subtle.digest('SHA-256', buf); return Array.from(new Uint8Array(d, 0, 8)).map(b => b.toString(16).padStart(2, '0')).join('') }
    catch { return null }   // non-secure context and friends — incremental disabled (always a full slice)
  }
  function applyIncremental(params, dig) {
    if (params.economy) return   // economy mode: keeping the cache adds heap pressure — no incremental
    params.keep_stages = true
    params.reuse_stages = dig && dig === lastGeomRef.current ? 2 : 0
  }
  function buildParams(merged, { painted = true, paintCounts = null, paintKind = null } = {}) {
    // The plate this merge cut — the per-plate override merges over the global map for it, and the wipe_tower_x/y
    //  arrays index by it. With no override `effective` IS `settings` (same reference), so the pre-feature
    //  behaviour is preserved byte for byte.
    const effective = effectiveSettings(settings, plateSettings, merged.plate)
    const params = deriveKernelParams(effective, { plate: merged.plate, objectNames: merged.members?.map(member => member.name) })
    // Ring or the real WipeTower: `wipe_tower_real` is a viewer knob in the settings map (not a schema key, like
    //  sla_antialias), so it follows the plate override like every other tower setting. It used to be component
    //  state — one mode for every plate, lost on reload.
    if (merged.extruders >= 2 && merged.split > 0) {
      params.extruder_count = merged.extruders; params.mm_group_split = merged.split
      // One group per extruder run — mm_group_split alone can only express two.
      if (merged.splits?.length) { params.mm_group_splits = merged.splits; params.mm_group_tools = merged.tools }
      params.wipe_tower_real = !!effective.wipe_tower_real
    }
    // Every object of the plate on one filament that is not the first: the single-material path prints it with that
    //  filament, and the start template loads it. Without this a plate assigned to filament 4 loaded filament 1
    //  (measured on a Bambu Lab X2D project: `M620 S0A` where Bambu Studio's own slice starts on filament 4).
    if (merged.extruders === 1 && merged.tools[0] > 0) params.single_tool = merged.tools[0]
    // Material painting assigns tools per facet, so `merged` — which reads whole-object assignment only — cannot
    //  see it. The kernel gates its multi-tool path on `extruder_count >= 2 && (groups || painted tools)`, so a
    //  painted-but-unassigned model short-circuits on the FIRST term and the paint is silently ignored: measured
    //  as a painted and an unpainted export coming out byte-identical. Selector state s addresses extruder s
    //  (ENFORCER==Extruder1), so the highest painted state is the extruder count the kernel has to allow for.
    // The paint counts describe the SELECTOR worker's mesh. A pool worker slices a plate the brush never touched,
    //  so for it they are someone else's facets — reading them would widen its extruder count for nothing.
    //  A pool plate brings its own counts instead: the ones its worker reported after loading the plate's stored
    //  paint (runSlice below).
    let reportedCounts = paintCounts
    if (reportedCounts == null && painted) reportedCounts = paintStateCountsRef?.current
    // `paintKind` is the annotation the worker's selector holds: support paint is not a tool.
    const filamentCount = extruderColorsRef?.current?.length ?? MAX_PAINT_EXTRUDERS
    const highestPaintedState = paintedExtruderCount(reportedCounts, paintKind, filamentCount)
    const unconfigured = paintBeyondFilaments(reportedCounts, paintKind, filamentCount)
    if (unconfigured.length)
      setSliceNotice?.(`Paint for ${unconfigured.map(state => 'T' + state).join(', ')} was left out: only ${filamentCount} ` +
                       'filament(s) are configured. Add the filament to print it.')
    if (highestPaintedState >= 2) {                 // state 1 alone is the default tool — nothing to switch to
      params.extruder_count = Math.max(params.extruder_count ?? 1, highestPaintedState)
      params.wipe_tower_real = !!effective.wipe_tower_real
    }
    // Filament identity and physical constants, straight from the settings map the filament card writes. Upstream
    //  reports all of these in the G-code footer; without them an export says how much filament it used but not
    //  what the filament was. Also switches on the two footer blocks — the kernel leaves them off so its own
    //  default output stays byte-identical, and the app is the thing that wants to behave like upstream.
    const perFilament = (key) => {
      const raw = settingRaw(effective, key)
      const list = Array.isArray(raw) ? raw : (raw == null || raw === '' ? [] : [raw])
      return list.length ? list : undefined
    }
    const asNumbers = (list) => list && list.map(v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0 })
    const filamentType = perFilament('filament_type')
    const filamentId   = perFilament('filament_settings_id')
    const density      = asNumbers(perFilament('filament_density'))
    const cost         = asNumbers(perFilament('filament_cost'))
    if (filamentType) params.filament_type = filamentType
    if (filamentId)   params.filament_settings_id = filamentId
    if (density)      params.filament_density = density
    if (cost)         params.filament_cost = cost
    params.gcode_stats_block = true
    params.gcode_config_block = true
    // ;TYPE: on every role change: an exported .gcode / .gcode.3mf read back as text colours as the slice did.
    params.gcode_role_tags = true

    // Prime tower next to the model. The kernel's default corner (10,10) is wherever the bed is, not wherever the
    //  model is — measured 90mm of travel per tool change with a centred model. Only when nothing chose a position:
    //  deriveKernelParams already wrote prime_tower_x/y if the card or a drag set wipe_tower_x/y, and this used to
    //  overwrite that on every slice, so a tower dragged in Prepare sliced somewhere else.
    if ((params.extruder_count ?? 1) >= 2 && Number.isFinite(merged.minX) && params.prime_tower_x == null) {
      // The same footprint and gap the scene's stand-in uses (tower_layout.js), so the two cannot drift. One known
      //  difference stays: the slice keeps AUTO_EDGE_MARGIN_MM inside the bed edge, the stand-in clamps flush.
      const towerSide = towerFootprint(params, params.wipe_tower_real ?? true)
      const bedWidth = params.bed_width ?? DEFAULT_BED.width, bedDepth = params.bed_depth ?? DEFAULT_BED.depth
      // Slice frame -> printer frame is one addition, the bed centre (the kernel's own gw.offX), and both boxes are in it.
      const center = bedCenter(params), origin = bedOrigin(params)
      const modelLeft = merged.minX + center.x, modelMiddleY = (merged.minY + merged.maxY) / 2 + center.y
      const lowestCornerX = origin.x + AUTO_EDGE_MARGIN_MM, lowestCornerY = origin.y + AUTO_EDGE_MARGIN_MM
      const highestCornerX = origin.x + bedWidth - towerSide - AUTO_EDGE_MARGIN_MM, highestCornerY = origin.y + bedDepth - towerSide - AUTO_EDGE_MARGIN_MM
      params.prime_tower_x = Math.min(Math.max(modelLeft - AUTO_GAP - towerSide, lowestCornerX), highestCornerX)
      params.prime_tower_y = Math.min(Math.max(modelMiddleY - towerSide / 2, lowestCornerY), highestCornerY)
    }
    // Profile settings the template path reads but does not do yet (settings_core.js partialSupport). Before the paint
    //  notices, which say more about why a print came out single-material and so take the line.
    const gaps = partialSupport(effective, { toolCount: params.extruder_count ?? 1 })
    if (gaps.length)
      setSliceNotice?.(`Not applied from the printer profile: ${gaps.map(gap => `${gap.key} (${gap.effect})`).join('; ')}.`)
    // Two ways a painted model slices exactly like an unpainted one, both of them by design and neither of them
    //  visible in the result — the export just comes out single-material. Said here, at the one place that knows
    //  both the paint and the settings, because the alternative is the user concluding the brush is broken.
    //  · support on: slicer_core.cpp keeps painted models on the single-material path (slice_multimaterial emits
    //    no support, and one selector state cannot say "blocker" and "Extruder2" apart).
    //  · only T1 painted: state 1 IS the default extruder, so there is no second tool to switch to.
    if (highestPaintedState > 0) {                   // material paint only (paintedExtruderCount)
      // Support and material painting now slice together — the multi-material path runs the same support pass the
      //  single-material one does. What survives is the AMBIGUITY: one selector, and upstream's enum makes a support
      //  BLOCKER and Extruder2 the same mark, so a model carrying both reads the blocker as a material.
      if (params.enable_support && reportedCounts[2] > 0)
        setSliceNotice?.('Support is on and T2 is painted. One facet carries one mark, and a support blocker is ' +
                         'the same mark as T2 — the painted areas were sliced as T2, not as blocked support.')
      else if (highestPaintedState < 2)
        setSliceNotice?.('Only T1 was painted. T1 is the default extruder every unpainted facet already uses, ' +
                         'so the slice is unchanged — paint T2 or higher to get a second material.')
    }
    if (downgradeRef.current) { params.sparse_infill_pattern = 'rectilinear'; params.infill_density = Math.min(params.infill_density ?? 0.15, 0.08); params.economy = true }  // downgrade retry
    if (typeof window !== 'undefined' && window.__vpForceTree) { params.enable_support = true; params.support_style = 'tree'; params.support_threshold_angle = 40 }  // stage-31 test hook: force tree support (not set in production)
    // Omitted without seam paint or height-based layer tool changes, as every optional parameter is (AGENTS.md).
    if (merged.seam?.enforcers.length) params.seam_enforcers = merged.seam.enforcers
    if (merged.seam?.blockers.length) params.seam_blockers = merged.seam.blockers
    if (Array.isArray(effective.layer_tool_changes) && effective.layer_tool_changes.length) {
      const layerToolChanges = []
      for (const entry of effective.layer_tool_changes) {
        if (!entry || !Number.isFinite(entry.z) || !Number.isInteger(entry.tool) || entry.tool < 0) continue
        layerToolChanges.push({ z: entry.z, tool: entry.tool })
      }
      if (layerToolChanges.length) params.layer_tool_changes = layerToolChanges
    }
    if (painted && typeof window !== 'undefined') window.__vpParams = params   // dev/test aid: the parameters actually handed to the kernel (the selector worker's — a pool run would race it)
    return params
  }
  // One merged STL through the whole ladder: parameters + incremental digest + the last-successful-geometry bookkeeping.
  //  Finishing via economy/classic used different parameters, so the cache cannot be reused (lastGeom is cleared).
  // `ctx` is a pool context for a plate sliced beside the selected one; null is the selector worker itself.
  // `resyncPaint` (selector worker only): puts the plate's paint back into a recreated selector worker — the caller
  //  owns the selector (support_paint.js); a pool context re-syncs itself (ctx.syncPaint).
  // `threads`: the most threads this slice may run at once, a pool run's share per worker (core/slice_pool.js
  //  threadsPerWorker); 0 leaves the kernel free to use every core, which is what a single slice wants.
  // `deferPreview`: the result comes back without its read-back (`previewPending`), which the caller asks for with
  //  `readBack` when it has cores to spare — a slice-all, after its last plate.
  async function runSlice(merged, ctx = null, { syncPaint = null, resyncPaint = null, threads = 0, deferPreview = false } = {}) {
    if (ctx) { ctx.threads = threads; ctx.deferPreview = deferPreview }
    else { threadLimitRef.current = threads; deferPreviewRef.current = deferPreview }
    // SLA routing: the technology key sends the merge to the pure-JS contour slicer instead of the kernel. No
    //  retry ladder and no incremental cache — there is no Arachne to crash and no stage cache to reuse — and the
    //  derived params ride on the result so the SL1 writer rasterizes with the values this slice actually used.
    //  PER-PLATE technology: each merge routes by its own plate's effective map, so an SLA-override plate goes
    //  to slice_sla while its FFF neighbours take the kernel — the mixed-technology stage's core switch.
    if (plateTechnology(settings, plateSettings, merged.plate) === 'CNC') {
      const eff = effectiveSettings(settings, plateSettings, merged.plate)
      const machine = eff.cnc_machine ?? defaultCncMachine()
      const setup = eff.cnc_setup ?? defaultCncSetup()
      const tools = eff.cnc_tools ?? [defaultCncTool()]
      const rawOps = eff.cnc_ops ?? [defaultCncOperation('profile', tools[0].id, 'op_1')]
      const ops = rawOps.map(serializeCncOperation).filter(Boolean)
      if (!ops.some(op => op.enabled !== false)) {
        throw new Error('No enabled CNC operations — add or enable an operation in the Operations card')
      }
      const cncRequest = { machine, setup, tools, ops }
      const gpuMode = gpuAccelerationMode(eff)
      if (ctx) {
        ctx.gpuSlice = resolveGpuAcceleration({ mode: gpuMode, kernelKind: ctx.kernel ?? kernelKindRef.current }).engine === 'gpu'
      } else {
        gpuSliceRef.current = resolveGpuAcceleration({ mode: gpuMode, kernelKind: kernelKindRef.current }).engine === 'gpu'
      }
      if (!ctx && typeof window !== 'undefined') window.__vpParams = cncRequest
      const r = await (ctx ?? selectorCtx).sliceOne(merged.buf, JSON.stringify(cncRequest), 'cnc')
      return { r: { ...r, cnc: true, cncRequest }, params: cncRequest }
    }
    if (plateTechnology(settings, plateSettings, merged.plate) === 'SLA') {
      const slaParams = deriveSlaParams(effectiveSettings(settings, plateSettings, merged.plate))
      if (!ctx && typeof window !== 'undefined') window.__vpParams = slaParams   // dev/test aid, same as the FFF path
      const r = await (ctx ?? selectorCtx).sliceOne(merged.buf, JSON.stringify(slaParams), 'sla')
      // merged.buf survives (the post copies, it does not transfer) — the preview renders this exact geometry
      //  as a solid mesh, lifted by the elevation, beside the kernel's support/pad meshes.
      return { r: { ...r, gcode: '', slaParams, modelSTL: merged.buf }, params: slaParams }
    }
    // A pool worker's selector must hold this plate's paint, or none (ctx.syncPaint above).
    const storedPaint = merged.paint?.color ?? merged.paint?.supports
    let paintCounts = null, dig = null, paintKind = null, releaseSelector = () => {}
    if (ctx) {
      paintCounts = await ctx.syncPaint(merged.buf, storedPaint)
      if (merged.paint?.color) paintKind = 'color'
    } else {
      // The selector worker's selector is loaded LAST, with nothing awaited between the load and the post: a drag
      //  commit re-registers the selector, and one that landed in a gap (the digest used to sit there) swapped it
      //  back to the selected plate, so another plate of a slice-all was cut with that plate's facets and paint.
      dig = await geomDigest(merged.buf)
      const synced = await syncPaint?.()   // the annotation the selector now holds, and the hold on it
      paintKind = synced?.kind ?? null
      releaseSelector = synced?.release ?? releaseSelector
    }
    // Everything below up to the post is synchronous; the hold is released right after it (or if it throws first).
    try {
      const params = buildParams(merged, { painted: !ctx, paintCounts, paintKind })
      // Where this plate's tower was built (the auto placement included) rides on its own result, so the card reads
      //  the selected plate's — it used to read window.__vpParams, the selector worker's last slice, which after a
      //  pool run was another plate's coordinates.
      const withTower = (out) => {
        if (out?.r) out.r.towerParams = { prime_tower_x: params.prime_tower_x, prime_tower_y: params.prime_tower_y }
        return { ...out, params }
      }
      const effSettings = effectiveSettings(settings, plateSettings, merged.plate)
      const gpuMode = gpuAccelerationMode(effSettings)
      const gpuOffsetOn = gpuOffsetEnabled(effSettings)
      if (ctx) {
        // A pool worker is thrown away after the run, so a stage cache in it is heap for nothing — and the digest
        //  bookkeeping belongs to the selector worker, which is the only one that ever slices the same plate twice.
        params.keep_stages = false; params.reuse_stages = 0
        // ctx.kernel is known once the worker has warmed; before that it is the selector worker's, from the same factory
        ctx.gpuSlice = resolveGpuAcceleration({ mode: gpuMode, kernelKind: ctx.kernel ?? kernelKindRef.current }).engine === 'gpu'
        ctx.gpuOffset = gpuOffsetOn
        return withTower(await sliceLadder(merged.buf, params, ctx, () => ctx.syncPaint(merged.buf, storedPaint)))
      }
      treeSupportRef.current = params.support_style === 'tree'
      gpuSliceRef.current = resolveGpuAcceleration({ mode: gpuMode, kernelKind: kernelKindRef.current }).engine === 'gpu'
      gpuOffsetRef.current = gpuOffsetOn
      applyIncremental(params, dig)
      // The stage cache holds the contours of the slice that filled it. A slice that asks for the other engine must
      //  compute its own, or switching the GPU on would change nothing until the model moved.
      if (gpuSliceRef.current !== cachedGpuSliceRef.current) params.reuse_stages = 0
      cachedGpuSliceRef.current = gpuSliceRef.current
      // sliceLadder posts the slice before its first await, so the hold is released once the call returns.
      const slicing = sliceLadder(merged.buf, params, selectorCtx, resyncPaint)   // on a normal failure: classic walls -> economy retry
      releaseSelector()
      try {
        const out = await slicing
        lastGeomRef.current = dig
        if (out.economy || out.classicWalls) lastGeomRef.current = null
        return withTower(out)
      } catch (e) { lastGeomRef.current = null; throw e }
    } finally { releaseSelector() }
  }

  return { getWorker, cancelSlice, runSlice, readBack, pendingSliceRef, downgradeRef, createPoolContext, kernelKindRef, progressSinkRef, kernelLoad }
}
