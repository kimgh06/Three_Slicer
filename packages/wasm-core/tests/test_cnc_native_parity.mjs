// Compare WASM slice_cnc finishRaster Z heights against a native clang++ OpenCAMLib binary.
// Run: node packages/wasm-core/tests/test_cnc_native_parity.mjs

import assert from 'node:assert'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import createSlicer from '../../engine/src/slicer_core.js'

let camRoot = 'packages/wasm-core/cam_port'
if (existsSync('slicers/opencamlib/src/geo/point.cpp')) camRoot = 'slicers/opencamlib/src'

const srcs = [
  'packages/wasm-core/tests/ocl_native_ref.cpp',
  `${camRoot}/geo/point.cpp`,
  `${camRoot}/geo/ccpoint.cpp`,
  `${camRoot}/geo/clpoint.cpp`,
  `${camRoot}/geo/triangle.cpp`,
  `${camRoot}/geo/stlsurf.cpp`,
  `${camRoot}/geo/bbox.cpp`,
  `${camRoot}/common/numeric.cpp`,
  `${camRoot}/cutters/millingcutter.cpp`,
  `${camRoot}/cutters/ballcutter.cpp`,
  `${camRoot}/cutters/cylcutter.cpp`,
  `${camRoot}/cutters/bullcutter.cpp`,
  `${camRoot}/cutters/ellipse.cpp`,
  `${camRoot}/cutters/ellipseposition.cpp`,
  `${camRoot}/dropcutter/batchdropcutter.cpp`,
  `${camRoot}/algo/fiber.cpp`,
  `${camRoot}/algo/interval.cpp`,
]

const bin = '/tmp/ocl_native_ref'
execFileSync('clang++', [
  '-std=c++17', '-O2',
  '-I/opt/homebrew/include',
  `-I${camRoot}/geo`, `-I${camRoot}/common`, `-I${camRoot}/cutters`,
  `-I${camRoot}/dropcutter`, `-I${camRoot}/algo`,
  ...srcs,
  '-o', bin,
], { stdio: 'inherit' })

const nativeOut = execFileSync(bin, [], { encoding: 'utf8' }).trim().split('\n')
const nativeByX = new Map()
for (const line of nativeOut) {
  const [xs, ys, zs] = line.trim().split(/\s+/)
  nativeByX.set(Number(xs).toFixed(2), Number(zs))
}
assert.ok(nativeByX.size >= 20, `Expected >= 20 native samples, got ${nativeByX.size}`)

// Build identical wedge STL for WASM slice_cnc
const tris = [
  [[0, 0, 0], [20, 20, 0], [20, 0, 0]], [[0, 0, 0], [0, 20, 0], [20, 20, 0]],
  [[0, 0, 2], [20, 0, 10], [20, 20, 10]], [[0, 0, 2], [20, 20, 10], [0, 20, 2]],
  [[0, 0, 0], [20, 0, 0], [20, 0, 10]], [[0, 0, 0], [20, 0, 10], [0, 0, 2]],
  [[0, 20, 0], [20, 20, 10], [20, 20, 0]], [[0, 20, 0], [0, 20, 2], [20, 20, 10]],
  [[0, 0, 0], [0, 0, 2], [0, 20, 2]], [[0, 0, 0], [0, 20, 2], [0, 20, 0]],
  [[20, 0, 0], [20, 20, 0], [20, 20, 10]], [[20, 0, 0], [20, 20, 10], [20, 0, 10]],
]
const buf = new ArrayBuffer(84 + tris.length * 50)
const dv = new DataView(buf)
dv.setUint32(80, tris.length, true)
let off = 84
for (const t of tris) {
  off += 12
  for (const v of t) {
    dv.setFloat32(off, v[0], true); dv.setFloat32(off + 4, v[1], true); dv.setFloat32(off + 8, v[2], true)
    off += 12
  }
  dv.setUint16(off, 0, true); off += 2
}

const Module = await createSlicer()
const req = {
  machine: { dialect: 'grbl', supportsM6: false, travelMin: [-50, -50, -50], travelMax: [250, 250, 50] },
  setup: { clearanceHeight: 15, retractHeight: 5, feedHeight: 2, wcsOrigin: { x: 0, y: 0, z: 12 }, wcsMcsOffset: [50, 50, -10] },
  stock: { min: [0, 0, 0], max: [20, 20, 12] },
  tools: [{ id: 't_ball', number: 1, type: 'ball', diameter: 4, fluteLength: 20, exposedLength: 30 }],
  ops: [{ id: 'fras', enabled: true, type: 'finishRaster', toolId: 't_ball', topHeight: 0, bottomHeight: -10, stepover: 5, feed: 1000, plunge: 300, rpm: 14000, tolerance: 0.05 }],
}

const res = Module.slice_cnc(new Uint8Array(buf), JSON.stringify(req), () => {})
assert.strictEqual(res.valid, true)

// Extract Y=10.000 points from WASM G-code and compare to native OpenCAMLib within 0.002 mm
let matched = 0
let maxDelta = 0
for (const line of res.gcode.split('\n')) {
  const m = /^G1 X([-\d.]+) Y10\.000 Z([-\d.]+)/.exec(line)
  if (!m) continue
  const xKey = Number(m[1]).toFixed(2)
  if (!nativeByX.has(xKey)) continue
  const delta = Math.abs(Number(m[2]) - nativeByX.get(xKey))
  if (delta > maxDelta) maxDelta = delta
  assert.ok(delta <= 0.002, `WASM vs native Z mismatch at X=${xKey}: wasm=${m[2]} native=${nativeByX.get(xKey)}`)
  matched++
}
assert.ok(matched >= 20, `Expected >= 20 matched points, got ${matched}`)
console.log(`cnc_native_parity: ALL OK (${matched} points matched against native OpenCAMLib, max delta ${maxDelta.toFixed(6)} mm)`)
