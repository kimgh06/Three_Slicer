// Parallel worker pool for building toolpath GPU/LOD TypedArrays across plates.
// Pure JS (no React/THREE/DOM imports) so Node tests can drive it with a fake worker factory.
import { buildToolpathPayload } from './toolpath_pack.js'

export const MAX_TOOLPATH_WORKERS = 8

export function resolveToolpathWorkerCount(jobCount, cores = 0) {
  if (jobCount <= 0) return 0
  let available = 0
  if (Number.isFinite(cores) && cores > 0) available = Math.floor(cores)
  let target = 2
  if (available >= 2) target = available - 1
  if (target > MAX_TOOLPATH_WORKERS) target = MAX_TOOLPATH_WORKERS
  if (target > jobCount) target = jobCount
  return target
}

/**
 * Runs a batch of toolpath build jobs across up to `resolveToolpathWorkerCount(jobs.length)` workers.
 * Each job is `{ key, layers, defaultLineWidth, opts }`.
 * Calls `onResult(job, payload)` as each plate finishes (in completion order, so plates pop in progressively).
 * Falls back to main-thread execution when Worker is unavailable or `makeWorker` is omitted.
 * Returns `{ done: Promise<void>, cancel: () => void }`.
 */
export function runToolpathPool(jobs, { makeWorker, onResult, onError, cores } = {}) {
  const queue = jobs.slice()
  let canceled = false
  const workers = []

  const terminateAll = () => {
    while (workers.length) {
      const w = workers.pop()
      try { w.terminate?.() } catch {}
    }
  }

  const cancel = () => {
    canceled = true
    terminateAll()
  }

  const canUseWorkers = typeof makeWorker === 'function' && (typeof Worker === 'function' || cores === 'force-worker')
  const workerCount = resolveToolpathWorkerCount(queue.length, Number.isFinite(cores) ? cores : undefined)

  if (!canUseWorkers || workerCount <= 0) {
    const done = new Promise((resolve) => {
      const step = () => {
        if (canceled || !queue.length) { resolve(); return }
        const job = queue.shift()
        try {
          const payload = buildToolpathPayload(job.layers, job.defaultLineWidth, job.opts)
          if (!canceled) onResult?.(job, payload)
        } catch (err) {
          if (!canceled) onError?.(job, err)
        }
        if (queue.length && !canceled) setTimeout(step, 0)
        else resolve()
      }
      if (queue.length) setTimeout(step, 0)
      else resolve()
    })
    return { done, cancel }
  }

  let nextId = 1
  const done = new Promise((resolve) => {
    let active = 0
    let alive = 0
    let finished = false
    const drainOnMain = () => {
      while (queue.length && !canceled) {
        const job = queue.shift()
        try {
          const payload = buildToolpathPayload(job.layers, job.defaultLineWidth, job.opts)
          if (!canceled) onResult?.(job, payload)
        } catch (buildErr) {
          if (!canceled) onError?.(job, buildErr)
        }
      }
    }
    const finishIfIdle = () => {
      if (finished) return
      if (active === 0 && alive === 0 && queue.length && !canceled) drainOnMain()
      if (active === 0 && (canceled || !queue.length)) {
        finished = true
        terminateAll()
        resolve()
      }
    }

    for (let i = 0; i < workerCount; i++) {
      let worker = null
      try {
        worker = makeWorker()
      } catch (err) {
        if (i === 0 && !workers.length) {
          // Worker construction failed immediately — drain remaining jobs on the main thread.
          while (queue.length && !canceled) {
            const job = queue.shift()
            try {
              const payload = buildToolpathPayload(job.layers, job.defaultLineWidth, job.opts)
              if (!canceled) onResult?.(job, payload)
            } catch (buildErr) {
              if (!canceled) onError?.(job, buildErr)
            }
          }
          finishIfIdle()
          return
        }
        break
      }
      workers.push(worker)
      alive += 1
      let dead = false
      let currentJob = null

      const dispatch = () => {
        if (canceled || !queue.length) {
          currentJob = null
          finishIfIdle()
          return
        }
        const job = queue.shift()
        currentJob = job
        active += 1
        const id = nextId
        nextId += 1
        worker.postMessage({
          id,
          layers: job.layers,
          defaultLineWidth: job.defaultLineWidth,
          opts: job.opts,
        })
      }

      worker.onmessage = ({ data }) => {
        const job = currentJob
        currentJob = null
        active -= 1
        if (!canceled && job) {
          if (data?.ok) onResult?.(job, data.payload)
          else onError?.(job, new Error(data?.error || 'toolpath build worker failed'))
        }
        dispatch()
      }

      worker.onerror = (event) => {
        if (dead) return
        dead = true
        alive -= 1
        const job = currentJob
        currentJob = null
        if (job) active -= 1
        if (!canceled && job) onError?.(job, event?.error || new Error(event?.message || 'toolpath build worker crashed'))
        try { worker.terminate?.() } catch {}
        finishIfIdle()
      }

      dispatch()
    }
    finishIfIdle()
  })

  return { done, cancel }
}
