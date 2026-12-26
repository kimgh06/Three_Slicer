// Unit tests for Preview playback (10s default duration + arbitrary positive speed multiplier).
//   Run: node viewer-package/tests/test_preview_playback.mjs
import assert from 'node:assert/strict'
import { buildSegmentData } from '../src/core/toolpath_segments.js'
import {
  DEFAULT_PLAYBACK_SECONDS, PLAYBACK_SPEED_PRESETS,
  parsePlaybackSpeed, buildPlaybackTrack, globalMoveToLayerMove, layerMoveToGlobal, advancePlayback,
} from '../src/core/preview_playback.js'

const seg = (x0, y0, z, x1, y1, role = 1, tool = 0) => {
  const enc = role + tool * 16
  return [x0, y0, z, enc, x1, y1, z, enc]
}

// 1. Default constants and arbitrary positive speed parsing
assert.equal(DEFAULT_PLAYBACK_SECONDS, 10)
assert.ok(PLAYBACK_SPEED_PRESETS.includes(1))
assert.equal(parsePlaybackSpeed('1'), 1)
assert.equal(parsePlaybackSpeed('0.125'), 0.125)
assert.equal(parsePlaybackSpeed('3.75'), 3.75)
assert.equal(parsePlaybackSpeed('250'), 250)
assert.equal(parsePlaybackSpeed('0', 1), 1)
assert.equal(parsePlaybackSpeed('-2', 1), 1)
assert.equal(parsePlaybackSpeed('abc', 2), 2)
assert.equal(parsePlaybackSpeed('', 2), 2)
assert.equal(parsePlaybackSpeed('Infinity', 1), 1)

// 2. Multi-layer track mapping
const layers = [
  { z: 0.2, paths: Float32Array.from([...seg(0, 0, 0.2, 10, 0), ...seg(10, 0, 0.2, 10, 10)]), widths: Float32Array.from([0.4, 0.4]) },
  { z: 0.4, paths: Float32Array.from([...seg(0, 0, 0.4, 10, 0), ...seg(10, 0, 0.4, 10, 10), ...seg(10, 10, 0.4, 0, 10)]), widths: Float32Array.from([0.4, 0.4, 0.4]) },
  { z: 0.6, paths: Float32Array.from([...seg(0, 0, 0.6, 5, 0)]), widths: Float32Array.from([0.4]) },
]
const data = buildSegmentData(layers, 0.4)
const track = buildPlaybackTrack(data, 0, 2)
assert.equal(track.total, 6)
assert.deepEqual(globalMoveToLayerMove(track, 0), { layer: 0, at: 0 })
assert.deepEqual(globalMoveToLayerMove(track, 1), { layer: 0, at: 1 })
assert.deepEqual(globalMoveToLayerMove(track, 2), { layer: 1, at: 0 })
assert.deepEqual(globalMoveToLayerMove(track, 4), { layer: 1, at: 2 })
assert.deepEqual(globalMoveToLayerMove(track, 5), { layer: 2, at: 0 })
assert.deepEqual(globalMoveToLayerMove(track, 6), { layer: 2, at: 1 })

// Inverse mapping round-trip
assert.equal(layerMoveToGlobal(track, 1, 2), 4)
assert.equal(layerMoveToGlobal(track, 2, null), 6)

// 3. 10-second default duration at 1x, scaling linearly with arbitrary speed
const halfAt1x = advancePlayback({ current: 0, total: 1000, deltaSec: 5, speed: 1 })
assert.equal(halfAt1x.next, 500)
assert.equal(halfAt1x.finished, false)

const doneAt1x = advancePlayback({ current: 500, total: 1000, deltaSec: 5, speed: 1 })
assert.equal(doneAt1x.next, 1000)
assert.equal(doneAt1x.finished, true)

const customSpeed = advancePlayback({ current: 0, total: 1000, deltaSec: 1, speed: 2.5 })
assert.equal(customSpeed.next, 250)
assert.equal(customSpeed.finished, false)

const veryFast = advancePlayback({ current: 0, total: 1000, deltaSec: 0.2, speed: 100 })
assert.equal(veryFast.next, 1000)
assert.equal(veryFast.finished, true)

console.log('ALL PREVIEW PLAYBACK TESTS PASSED')
