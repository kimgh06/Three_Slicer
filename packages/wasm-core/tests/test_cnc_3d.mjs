// 3D CAM kernel (OpenCAMLib port), LinuxCNC dialect, ST/MT determinism tests.
// Run: node packages/wasm-core/tests/test_cnc_3d.mjs

import assert from 'node:assert'
import createSlicer from '../../engine/src/slicer_core.js'
import createSlicerMt from '../../engine/src/slicer_core.mt.js'
import { parseGcode } from 'three-slicer-viewer/gcode'

// 20x20x10 pyramid/wedge STL with sloped faces
function makeWedgeSTL() {
  const tris = [
    // bottom z=0
    [[0, 0, 0], [20, 20, 0], [20, 0, 0]],
    [[0, 0, 0], [0, 20, 0], [20, 20, 0]],
    // sloped top from z=2 at x=0 to z=10 at x=20
    [[0, 0, 2], [20, 0, 10], [20, 20, 10]],
    [[0, 0, 2], [20, 20, 10], [0, 20, 2]],
    // front y=0
    [[0, 0, 0], [20, 0, 0], [20, 0, 10]],
    [[0, 0, 0], [20, 0, 10], [0, 0, 2]],
    // back y=20
    [[0, 20, 0], [20, 20, 10], [20, 20, 0]],
    [[0, 20, 0], [0, 20, 2], [20, 20, 10]],
    // left x=0
    [[0, 0, 0], [0, 0, 2], [0, 20, 2]],
    [[0, 0, 0], [0, 20, 2], [0, 20, 0]],
    // right x=20
    [[20, 0, 0], [20, 20, 0], [20, 20, 10]],
    [[20, 0, 0], [20, 20, 10], [20, 0, 10]],
  ]
  const buf = new ArrayBuffer(84 + tris.length * 50)
  const dv = new DataView(buf)
  dv.setUint32(80, tris.length, true)
  let off = 84
  for (const t of tris) {
    off += 12
    for (const v of t) {
      dv.setFloat32(off, v[0], true)
      dv.setFloat32(off + 4, v[1], true)
      dv.setFloat32(off + 8, v[2], true)
      off += 12
    }
    dv.setUint16(off, 0, true)
    off += 2
  }
  return new Uint8Array(buf)
}

const wedge = makeWedgeSTL()
const req = {
  machine: {
    dialect: 'linuxcnc',
    supportsM6: true,
    travelMin: [-50, -50, -50],
    travelMax: [250, 250, 50],
    spindleDwellSeconds: 1.0,
  },
  setup: {
    clearanceHeight: 15,
    retractHeight: 5,
    feedHeight: 2,
    sacrificialDepth: 0,
    wcsOrigin: { x: 0, y: 0, z: 12 },
    wcsMcsOffset: [50, 50, -10],
  },
  stock: { min: [-2, -2, -2], max: [22, 22, 12] },
  tools: [
    { id: 't_flat', number: 1, type: 'flat', diameter: 4, fluteLength: 20, exposedLength: 30 },
    { id: 't_ball', number: 2, type: 'ball', diameter: 4, fluteLength: 20, exposedLength: 30 },
  ],
  ops: [
    { id: 'r3d', enabled: true, type: 'rough3d', toolId: 't_flat', topHeight: -2, bottomHeight: -8, stepdown: 3, stepover: 2, feed: 800, plunge: 250, rpm: 12000, radialAllowance: 0.5, axialAllowance: 0.2, tolerance: 0.05 },
    { id: 'fras', enabled: true, type: 'finishRaster', toolId: 't_ball', topHeight: 0, bottomHeight: -10, stepover: 4, feed: 1000, plunge: 300, rpm: 14000, tolerance: 0.05 },
    { id: 'fwl', enabled: true, type: 'finishWaterline', toolId: 't_ball', topHeight: -2, bottomHeight: -8, stepdown: 3, feed: 900, plunge: 300, rpm: 14000, tolerance: 0.05 },
  ],
}

const ModST = await createSlicer()
const r1 = ModST.slice_cnc(wedge, JSON.stringify(req), () => {})
assert.strictEqual(r1.valid, true, `Expected valid 3D result, got: ${JSON.stringify(r1.diagnostics)}`)
assert.strictEqual(r1.layers.length, 3)
assert.strictEqual(r1.files.length, 1, 'LinuxCNC with M6 writes 1 combined NC file')
assert.ok(r1.gcode.includes('T1 M6') && r1.gcode.includes('G43 H1'), 'LinuxCNC emits T1 M6 + G43 H1')
assert.ok(r1.gcode.includes('T2 M6') && r1.gcode.includes('G43 H2'), 'LinuxCNC emits T2 M6 + G43 H2')

const parsed = parseGcode(r1.gcode, { dialect: 'cnc', rapidRate: 3000 })
assert.strictEqual(parsed.incompletePreview, false)
assert.strictEqual(parsed.layers.length, 3)

// Determinism: repeated ST run produces identical G-code
const r2 = ModST.slice_cnc(wedge, JSON.stringify(req), () => {})
assert.strictEqual(r1.gcode, r2.gcode, 'ST 3D CAM is deterministic')

// MT parity: MT build matches ST within geometric tolerance
const ModMT = await createSlicerMt()
const rMt = ModMT.slice_cnc(wedge, JSON.stringify(req), () => {})
assert.strictEqual(rMt.valid, true)
assert.strictEqual(rMt.layers.length, r1.layers.length, 'MT and ST layer counts match')
assert.ok(Math.abs(rMt.stats.cut_length_mm - r1.stats.cut_length_mm) < 0.05, 'MT and ST cut length agree within 0.05 mm')
ModMT.PThread?.terminateAllThreads?.()

// grblhal dialect on 3D ops
const halReq = {
  ...req,
  machine: { ...req.machine, dialect: 'grblhal', supportsM6: true },
}
const rHal = ModST.slice_cnc(wedge, JSON.stringify(halReq), () => {})
assert.strictEqual(rHal.valid, true)
assert.ok(rHal.gcode.includes('(Dialect: grblHAL)'))
assert.ok(rHal.gcode.includes('T1 M6') && rHal.gcode.includes('T2 M6'))
assert.ok(!rHal.gcode.includes('G43'))

// COL-01: CNC_GOUGE when 3D roughing cuts below stock minZ without sacrificialDepth
const gougeReq = {
  ...req,
  setup: { ...req.setup, sacrificialDepth: 0 },
  ops: [
    { id: 'r3d_gouge', enabled: true, type: 'rough3d', toolId: 't_flat', topHeight: -12.5, bottomHeight: -15.0, stepdown: 1, stepover: 2, feed: 800, plunge: 250, rpm: 12000, radialAllowance: 0.0, axialAllowance: 0.0, tolerance: 0.05 },
  ],
}
const rGouge = ModST.slice_cnc(wedge, JSON.stringify(gougeReq), () => {})
assert.strictEqual(rGouge.valid, false)
assert.ok(rGouge.diagnostics.some(d => (d.code === 'CNC_GOUGE' || d.code === 'CNC_GOUGE_DETECTED') && d.blocking === true))

// COL-04: CNC_HOLDER_COLLISION on 3D finishRaster with short exposedLength
const holder3dReq = {
  ...req,
  tools: [
    { id: 't_short_ball', number: 2, type: 'ball', diameter: 4, fluteLength: 20, exposedLength: 5, holderDiameter: 20, holderLength: 25 },
  ],
  ops: [
    { id: 'fras_short', enabled: true, type: 'finishRaster', toolId: 't_short_ball', topHeight: 0, bottomHeight: -10, stepover: 4, feed: 1000, plunge: 300, rpm: 14000, tolerance: 0.05 },
  ],
}
const rHold3d = ModST.slice_cnc(wedge, JSON.stringify(holder3dReq), () => {})
assert.strictEqual(rHold3d.valid, false)
assert.ok(rHold3d.diagnostics.some(d => d.code === 'CNC_HOLDER_COLLISION' && d.blocking === true))

console.log('test_cnc_3d: ALL OK')
