// Pure playback math for the Preview Play/Pause feature.
//
// Default duration is 10 seconds at 1x speed across the active playback span (either the whole print from
// layerLo..topMoveLayer when Single layer is off, or just the selected layer when Single layer is on).
// Any finite positive speed multiplier (0.1, 0.5, 1, 3.7, 50, ...) is accepted.
import { layerMoveCount } from './toolpath_segments.js'

export const DEFAULT_PLAYBACK_SECONDS = 10
export const PLAYBACK_SPEED_PRESETS = Object.freeze([0.5, 1, 2, 5, 10])

/** Parse any positive finite speed multiplier; returns fallback on empty, NaN, Infinity or <= 0. */
export function parsePlaybackSpeed(raw, fallback = 1) {
  const n = Number(String(raw ?? '').trim())
  if (!Number.isFinite(n) || n <= 0) return fallback
  return n
}

/**
 * Cumulative move-count track across layers [fromLayer .. toLayer] (inclusive).
 * prefix[k] = total moves before layer (fromLayer + k); prefix[count] = total moves.
 */
export function buildPlaybackTrack(data, fromLayer, toLayer) {
  const start = Math.max(0, fromLayer | 0)
  const end = Math.max(start, toLayer | 0)
  const count = end - start + 1
  const prefix = new Uint32Array(count + 1)
  let sum = 0
  for (let i = 0; i < count; i++) {
    sum += layerMoveCount(data, start + i)
    prefix[i + 1] = sum
  }
  return { fromLayer: start, toLayer: end, prefix, total: sum }
}

/** Map a global move index [0 .. track.total] to { layer, at } via binary search over track.prefix. */
export function globalMoveToLayerMove(track, globalMove) {
  const clamped = Math.max(0, Math.min(track.total, Math.round(globalMove)))
  const count = track.toLayer - track.fromLayer + 1
  if (count <= 1 || track.total <= 0) return { layer: track.fromLayer, at: clamped }
  if (clamped >= track.total) {
    // End of track: sit on the last non-empty layer at its full move count.
    for (let i = count - 1; i >= 0; i--) {
      const len = track.prefix[i + 1] - track.prefix[i]
      if (len > 0) return { layer: track.fromLayer + i, at: len }
    }
    return { layer: track.toLayer, at: 0 }
  }
  let lo = 0
  let hi = count - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (track.prefix[mid + 1] <= clamped) lo = mid + 1
    else hi = mid
  }
  return { layer: track.fromLayer + lo, at: clamped - track.prefix[lo] }
}

/** Inverse of globalMoveToLayerMove: map (layer, at) to a global move index in [0 .. track.total]. */
export function layerMoveToGlobal(track, layer, at) {
  if (layer < track.fromLayer) return 0
  if (layer > track.toLayer) return track.total
  const idx = layer - track.fromLayer
  const len = track.prefix[idx + 1] - track.prefix[idx]
  let local = len
  if (at != null) local = Math.max(0, Math.min(len, at | 0))
  return track.prefix[idx] + local
}

/** Advance floating-point playback cursor by deltaSec at speed (1x = baseSeconds for the full span). */
export function advancePlayback({ current, total, deltaSec, speed, baseSeconds = DEFAULT_PLAYBACK_SECONDS }) {
  if (!(total > 0) || !(speed > 0) || !(baseSeconds > 0)) return { next: total, finished: true }
  const dt = Math.max(0, Number(deltaSec) || 0)
  const next = current + total * (dt * speed / baseSeconds)
  if (next >= total) return { next: total, finished: true }
  return { next, finished: false }
}
