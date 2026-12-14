// 2.5D CAM kernel + GRBL 1.1 post-processor + safety validator test suite.
// Run: node packages/wasm-core/tests/test_cnc_25d.mjs

import assert from 'node:assert'
import createSlicer from '../../engine/src/slicer_core.js'
import { parseGcode } from 'three-slicer-viewer/gcode'
import { ROLE } from '../../../viewer-package/src/core/toolpath_encoding.js'

function makeBoxSTL(w = 20, d = 20, h = 10) {
  const tris = []
  const tri = (a, b, c) => tris.push([a, b, c])
  const [x0, x1, y0, y1, z0, z1] = [0, w, 0, d, 0, h]
  // bottom
  tri([x0, y0, z0], [x1, y1, z0], [x1, y0, z0])
  tri([x0, y0, z0], [x0, y1, z0], [x1, y1, z0])
  // top
  tri([x0, y0, z1], [x1, y0, z1], [x1, y1, z1])
  tri([x0, y0, z1], [x1, y1, z1], [x0, y1, z1])
  // front/back
  tri([x0, y0, z0], [x1, y0, z0], [x1, y0, z1])
  tri([x0, y0, z0], [x1, y0, z1], [x0, y0, z1])
  tri([x0, y1, z0], [x1, y1, z1], [x1, y1, z0])
  tri([x0, y1, z0], [x0, y1, z1], [x1, y1, z1])
  // left/right
  tri([x0, y0, z0], [x0, y0, z1], [x0, y1, z1])
  tri([x0, y0, z0], [x0, y1, z1], [x0, y1, z0])
  tri([x1, y0, z0], [x1, y1, z0], [x1, y1, z1])
  tri([x1, y0, z0], [x1, y1, z1], [x1, y0, z1])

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

const Module = await createSlicer()
const boxStl = makeBoxSTL(20, 20, 10)
const baseReq = {
  machine: {
    dialect: 'grbl',
    supportsM6: false,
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
    { id: 't1', number: 1, type: 'flat', diameter: 4, fluteLength: 20, exposedLength: 30 },
    { id: 't2', number: 2, type: 'drill', diameter: 3, fluteLength: 20, exposedLength: 30 },
  ],
  ops: [
    { id: 'op_face', enabled: true, type: 'face', toolId: 't1', topHeight: 0, bottomHeight: -2, stepdown: 1, stepover: 2, feed: 800, plunge: 250, rpm: 12000 },
    { id: 'op_prof', enabled: true, type: 'profile', toolId: 't1', side: 'outside', topHeight: -2, bottomHeight: -6, stepdown: 2, feed: 600, plunge: 200, rpm: 12000, tabs: [{ x: 10, y: -2, width: 4, height: 1.5 }] },
    { id: 'op_pock', enabled: true, type: 'pocket', toolId: 't1', pattern: 'zigzag', region: { loops: [[[2, 2], [18, 2], [18, 18], [2, 18]]] }, topHeight: -2, bottomHeight: -4, stepdown: 2, stepover: 2, feed: 700, plunge: 200, rpm: 12000 },
    { id: 'op_drill', enabled: true, type: 'drill', toolId: 't2', region: { holes: [[5, 5], [15, 15]] }, topHeight: 0, bottomHeight: -5, peckDepth: 2.5, plunge: 150, rpm: 10000 },
  ],
}

// 1. Valid 2.5D run with facing, profile+tabs, zigzag pocket, peck drill -> GRBL split into 2 files (T1, T2)
const r1 = Module.slice_cnc(boxStl, JSON.stringify(baseReq), () => {})
assert.strictEqual(r1.valid, true, `Expected valid, got diags: ${JSON.stringify(r1.diagnostics)}`)
assert.strictEqual(r1.validationStatus, 'passed')
assert.strictEqual(r1.layers.length, 4)
assert.strictEqual(r1.files.length, 2, 'T1 (3 ops) then T2 (1 op) -> 2 NC files')
assert.ok(!r1.gcode.includes('M6'), 'GRBL must not emit M6')
assert.ok(!r1.gcode.includes('G81') && !r1.gcode.includes('G83'), 'GRBL must expand drilling')

// Round-trip G-code through viewer CNC parser
const parsed = parseGcode(r1.gcode, { dialect: 'cnc', rapidRate: 3000 })
assert.strictEqual(parsed.incompletePreview, false)
assert.strictEqual(parsed.layers.length, 4)
assert.ok(parsed.stats.path_segments > 10)

// 2. A -> B -> A tool sequence preserves order into 3 sequential files
const abaReq = {
  ...baseReq,
  ops: [
    { id: 'a1', enabled: true, type: 'face', toolId: 't1', topHeight: 0, bottomHeight: -1, stepdown: 1, stepover: 2, feed: 800, plunge: 250, rpm: 12000 },
    { id: 'b1', enabled: true, type: 'drill', toolId: 't2', region: { holes: [[10, 10]] }, topHeight: 0, bottomHeight: -3, peckDepth: 0, plunge: 150, rpm: 10000 },
    { id: 'a2', enabled: true, type: 'profile', toolId: 't1', side: 'outside', topHeight: -1, bottomHeight: -3, stepdown: 2, feed: 600, plunge: 200, rpm: 12000 },
  ],
}
const rAba = Module.slice_cnc(boxStl, JSON.stringify(abaReq), () => {})
assert.strictEqual(rAba.valid, true)
assert.strictEqual(rAba.files.length, 3, 'A -> B -> A produces 3 sequential files')
assert.strictEqual(rAba.files[0].toolNumber, 1)
assert.strictEqual(rAba.files[1].toolNumber, 2)
assert.strictEqual(rAba.files[2].toolNumber, 1)

// 3. Safety diagnostics: depth exceeds flute, fixture collision, out of envelope, stock too small, unknown WCS
const badDepth = {
  ...baseReq,
  ops: [{ id: 'deep', enabled: true, type: 'profile', toolId: 't1', topHeight: 0, bottomHeight: -25, stepdown: 5, feed: 500, plunge: 200, rpm: 12000 }],
  setup: { ...baseReq.setup, sacrificialDepth: 20 },
}
const rDeep = Module.slice_cnc(boxStl, JSON.stringify(badDepth), () => {})
assert.strictEqual(rDeep.valid, false)
assert.ok(rDeep.diagnostics.some(d => d.code === 'CNC_DEPTH_EXCEEDS_FLUTE'))

const badFixture = {
  ...baseReq,
  setup: { ...baseReq.setup, fixtures: [{ min: [-5, -5, -5], max: [25, 25, 10] }] },
}
const rFix = Module.slice_cnc(boxStl, JSON.stringify(badFixture), () => {})
assert.strictEqual(rFix.valid, false)
assert.ok(rFix.diagnostics.some(d => d.code === 'CNC_FIXTURE_COLLISION'))

const badEnv = {
  ...baseReq,
  machine: { ...baseReq.machine, travelMax: [60, 60, 50] },
}
const rEnv = Module.slice_cnc(boxStl, JSON.stringify(badEnv), () => {})
assert.strictEqual(rEnv.valid, false)
assert.ok(rEnv.diagnostics.some(d => d.code === 'CNC_OUT_OF_ENVELOPE'))

const badStock = {
  ...baseReq,
  stock: { min: [0, 0, 0], max: [10, 10, 10] },
}
const rStock = Module.slice_cnc(boxStl, JSON.stringify(badStock), () => {})
assert.strictEqual(rStock.valid, false)
assert.ok(rStock.diagnostics.some(d => d.code === 'CNC_STOCK_TOO_SMALL'))

const unverifiedWcs = {
  ...baseReq,
  setup: { ...baseReq.setup, wcsMcsOffset: null },
}
const rUnv = Module.slice_cnc(boxStl, JSON.stringify(unverifiedWcs), () => {})
assert.strictEqual(rUnv.valid, true)
assert.strictEqual(rUnv.validationStatus, 'incomplete')
assert.ok(rUnv.diagnostics.some(d => d.code === 'CNC_WCS_UNVERIFIED'))

// 4. Auto-fit bottomHeight (null) cuts down to stock_wcs.min[2]
const autoDepthReq = {
  ...baseReq,
  ops: [{ id: 'p_auto', enabled: true, type: 'profile', toolId: 't1', side: 'outside', topHeight: 0, bottomHeight: null, stepdown: 4, feed: 600, plunge: 200, rpm: 12000 }],
}
const rAuto = Module.slice_cnc(boxStl, JSON.stringify(autoDepthReq), () => {})
assert.strictEqual(rAuto.valid, true)
assert.ok(rAuto.gcode.includes('Z-14.000') || rAuto.gcode.includes('Z-14'), 'auto bottomHeight reaches stock bottom (-14 mm)')

// 5. Ramp & Helix entry modes emit CNC_ROLE_LEAD (14) sloped moves, and autoTabCount places bridges
const rampReq = {
  ...baseReq,
  ops: [{ id: 'p_ramp', enabled: true, type: 'profile', toolId: 't1', side: 'outside', entryMode: 'ramp', autoTabCount: 4, autoTabWidth: 5, autoTabHeight: 2, topHeight: 0, bottomHeight: -4, stepdown: 2, feed: 600, plunge: 200, rpm: 12000 }],
}
const rRamp = Module.slice_cnc(boxStl, JSON.stringify(rampReq), () => {})
assert.strictEqual(rRamp.valid, true)
let rampLeadCount = 0
for (let i = 0; i < rRamp.layers[0].paths.length; i += 8) {
  if ((rRamp.layers[0].paths[i + 3] & 15) === 14) rampLeadCount++
}
assert.ok(rampLeadCount > 0, `ramp + autoTabs emits CNC_ROLE_LEAD segments (${rampLeadCount})`)

const helixReq = {
  ...baseReq,
  ops: [{ id: 'p_helix', enabled: true, type: 'profile', toolId: 't1', side: 'outside', entryMode: 'helix', topHeight: 0, bottomHeight: -4, stepdown: 2, feed: 600, plunge: 200, rpm: 12000 }],
}
const rHelix = Module.slice_cnc(boxStl, JSON.stringify(helixReq), () => {})
assert.strictEqual(rHelix.valid, true)
let helixLeadCount = 0
for (let i = 0; i < rHelix.layers[0].paths.length; i += 8) {
  if ((rHelix.layers[0].paths[i + 3] & 15) === 14) helixLeadCount++
}
assert.ok(helixLeadCount >= 16, `helix entry emits helical CNC_ROLE_LEAD spiral (${helixLeadCount})`)

// 6. grblhal dialect: emits (Dialect: grblHAL) header and honors supportsM6 without G43
const grblHalM6 = {
  ...baseReq,
  machine: { ...baseReq.machine, dialect: 'grblhal', supportsM6: true },
}
const rHalM6 = Module.slice_cnc(boxStl, JSON.stringify(grblHalM6), () => {})
assert.strictEqual(rHalM6.valid, true)
assert.strictEqual(rHalM6.files.length, 1, 'grblhal with supportsM6=true writes 1 combined file')
assert.ok(rHalM6.gcode.includes('(Dialect: grblHAL)'), 'grblhal emits dialect header')
assert.ok(rHalM6.gcode.includes('T1 M6') && rHalM6.gcode.includes('T2 M6'), 'grblhal with supportsM6 emits M6')
assert.ok(!rHalM6.gcode.includes('G43'), 'grblhal does not emit LinuxCNC G43')

const grblHalNoM6 = {
  ...baseReq,
  machine: { ...baseReq.machine, dialect: 'grblhal', supportsM6: false },
}
const rHalNoM6 = Module.slice_cnc(boxStl, JSON.stringify(grblHalNoM6), () => {})
assert.strictEqual(rHalNoM6.valid, true)
assert.strictEqual(rHalNoM6.files.length, 2, 'grblhal with supportsM6=false splits per-tool files')
assert.ok(rHalNoM6.files[0].gcode.includes('(Dialect: grblHAL)'))
assert.ok(!rHalNoM6.gcode.includes('M6'))

// 7. CONT-05 / CONT-06: climb vs conventional winding and explicit direction:'cw' override
function signedCutArea(paths) {
  let area = 0
  for (let i = 0; i < paths.length; i += 8) {
    if ((paths[i + 3] & 15) === 12) {
      const x0 = paths[i]
      const y0 = paths[i + 1]
      const x1 = paths[i + 4]
      const y1 = paths[i + 5]
      area += x0 * y1 - x1 * y0
    }
  }
  return area * 0.5
}

const climbOutReq = {
  ...baseReq,
  ops: [{ id: 'p_climb', enabled: true, type: 'profile', toolId: 't1', side: 'outside', cutMode: 'climb', topHeight: 0, bottomHeight: -2, stepdown: 2, feed: 600, plunge: 200, rpm: 12000 }],
}
const rClimbOut = Module.slice_cnc(boxStl, JSON.stringify(climbOutReq), () => {})
assert.strictEqual(rClimbOut.valid, true)
assert.ok(signedCutArea(rClimbOut.layers[0].paths) < 0, 'outside + climb is CW (negative signed area)')

const convOutReq = {
  ...baseReq,
  ops: [{ id: 'p_conv', enabled: true, type: 'profile', toolId: 't1', side: 'outside', cutMode: 'conventional', topHeight: 0, bottomHeight: -2, stepdown: 2, feed: 600, plunge: 200, rpm: 12000 }],
}
const rConvOut = Module.slice_cnc(boxStl, JSON.stringify(convOutReq), () => {})
assert.strictEqual(rConvOut.valid, true)
assert.ok(signedCutArea(rConvOut.layers[0].paths) > 0, 'outside + conventional is CCW (positive signed area)')

const cwOverrideReq = {
  ...baseReq,
  ops: [{ id: 'p_cw', enabled: true, type: 'profile', toolId: 't1', side: 'outside', cutMode: 'conventional', direction: 'cw', topHeight: 0, bottomHeight: -2, stepdown: 2, feed: 600, plunge: 200, rpm: 12000 }],
}
const rCwOverride = Module.slice_cnc(boxStl, JSON.stringify(cwOverrideReq), () => {})
assert.strictEqual(rCwOverride.valid, true)
assert.ok(signedCutArea(rCwOverride.layers[0].paths) < 0, 'explicit direction=cw overrides conventional CCW')

// 8. finishPass adds spring pass at bottomHeight with 0 radialAllowance
const noFinReq = {
  ...baseReq,
  ops: [{ id: 'p_nofin', enabled: true, type: 'profile', toolId: 't1', side: 'outside', radialAllowance: 0.5, finishPass: false, topHeight: 0, bottomHeight: -2, stepdown: 2, feed: 600, plunge: 200, rpm: 12000 }],
}
const finReq = {
  ...baseReq,
  ops: [{ id: 'p_fin', enabled: true, type: 'profile', toolId: 't1', side: 'outside', radialAllowance: 0.5, finishPass: true, topHeight: 0, bottomHeight: -2, stepdown: 2, feed: 600, plunge: 200, rpm: 12000 }],
}
const rNoFin = Module.slice_cnc(boxStl, JSON.stringify(noFinReq), () => {})
const rFin = Module.slice_cnc(boxStl, JSON.stringify(finReq), () => {})
assert.strictEqual(rFin.valid, true)
assert.ok(rFin.stats.cut_length_mm > rNoFin.stats.cut_length_mm + 50, 'finishPass adds full spring pass at bottom Z')

// 9. leadRadius emits tangent arc lead-in and lead-out moves in CNC_ROLE_LEAD
const leadReq = {
  ...baseReq,
  ops: [{ id: 'p_lead', enabled: true, type: 'profile', toolId: 't1', side: 'outside', leadRadius: 2.0, topHeight: 0, bottomHeight: -2, stepdown: 2, feed: 600, plunge: 200, rpm: 12000 }],
}
const rLead = Module.slice_cnc(boxStl, JSON.stringify(leadReq), () => {})
assert.strictEqual(rLead.valid, true)
let leadArcCount = 0
for (let i = 0; i < rLead.layers[0].paths.length; i += 8) {
  if ((rLead.layers[0].paths[i + 3] & 15) === 14) leadArcCount++
}
assert.ok(leadArcCount >= 12, `leadRadius emits lead-in + lead-out CNC_ROLE_LEAD segments (${leadArcCount})`)

// 10. COL-11 / COL-12: separated CNC_WORKHOLDING_UNVERIFIED and CNC_SPOILBOARD_UNVERIFIED
assert.ok(rAuto.diagnostics.some(d => d.code === 'CNC_WORKHOLDING_UNVERIFIED' && d.blocking === false), 'through-cut without workholding emits non-blocking CNC_WORKHOLDING_UNVERIFIED')
assert.ok(rAuto.diagnostics.some(d => d.code === 'CNC_SPOILBOARD_UNVERIFIED' && d.blocking === false), 'through-cut without spoilboard depth emits non-blocking CNC_SPOILBOARD_UNVERIFIED')

const throughWithTabs = {
  ...baseReq,
  ops: [{ id: 'p_tabbed', enabled: true, type: 'profile', toolId: 't1', side: 'outside', autoTabCount: 2, topHeight: 0, bottomHeight: -14, stepdown: 7, feed: 600, plunge: 200, rpm: 12000 }],
}
const rTabbed = Module.slice_cnc(boxStl, JSON.stringify(throughWithTabs), () => {})
assert.strictEqual(rTabbed.valid, true)
assert.ok(!rTabbed.diagnostics.some(d => d.code === 'CNC_WORKHOLDING_UNVERIFIED'), 'through-cut with autoTabCount suppresses CNC_WORKHOLDING_UNVERIFIED')
assert.ok(rTabbed.diagnostics.some(d => d.code === 'CNC_SPOILBOARD_UNVERIFIED'), 'tabs alone still emit CNC_SPOILBOARD_UNVERIFIED when sacrificialDepth=0')

const throughSpoilOnly = {
  ...baseReq,
  setup: { ...baseReq.setup, sacrificialDepth: 1.0 },
  ops: [{ id: 'p_spoil', enabled: true, type: 'profile', toolId: 't1', side: 'outside', topHeight: 0, bottomHeight: -14, stepdown: 7, feed: 600, plunge: 200, rpm: 12000 }],
}
const rSpoilOnly = Module.slice_cnc(boxStl, JSON.stringify(throughSpoilOnly), () => {})
assert.ok(rSpoilOnly.diagnostics.some(d => d.code === 'CNC_WORKHOLDING_UNVERIFIED'), 'sacrificialDepth alone still emits CNC_WORKHOLDING_UNVERIFIED')
assert.ok(!rSpoilOnly.diagnostics.some(d => d.code === 'CNC_SPOILBOARD_UNVERIFIED'), 'sacrificialDepth > 0 suppresses CNC_SPOILBOARD_UNVERIFIED')

// 11. COL-03 / COL-04: CNC_HOLDER_COLLISION and CNC_SHANK_COLLISION
const holderColReq = {
  ...baseReq,
  tools: [{ id: 't_short', number: 1, type: 'flat', diameter: 4, fluteLength: 15, exposedLength: 10, holderDiameter: 25, holderLength: 25 }],
  ops: [{ id: 'p_hold', enabled: true, type: 'profile', toolId: 't_short', side: 'outside', topHeight: 0, bottomHeight: -12, stepdown: 6, feed: 600, plunge: 200, rpm: 12000 }],
}
const rHold = Module.slice_cnc(boxStl, JSON.stringify(holderColReq), () => {})
assert.strictEqual(rHold.valid, false)
assert.ok(rHold.diagnostics.some(d => d.code === 'CNC_HOLDER_COLLISION' && d.blocking === true))

const shankColReq = {
  ...baseReq,
  tools: [{ id: 't_shank', number: 1, type: 'flat', diameter: 4, shankDiameter: 6, fluteLength: 5, exposedLength: 30 }],
  ops: [{ id: 'p_shank', enabled: true, type: 'profile', toolId: 't_shank', side: 'outside', topHeight: 0, bottomHeight: -8, stepdown: 4, feed: 600, plunge: 200, rpm: 12000 }],
}
const rShank = Module.slice_cnc(boxStl, JSON.stringify(shankColReq), () => {})
assert.strictEqual(rShank.valid, false)
assert.ok(rShank.diagnostics.some(d => d.code === 'CNC_SHANK_COLLISION' && d.blocking === true))

// 12. Non-center-cutting plunge check
const nonCenterPlungeReq = {
  ...baseReq,
  tools: [{ id: 't_ncc', number: 1, type: 'flat', diameter: 6, fluteLength: 20, exposedLength: 32, centerCutting: false }],
  ops: [{ id: 'p_ncc', enabled: true, type: 'profile', toolId: 't_ncc', side: 'outside', entryMode: 'plunge', topHeight: 0, bottomHeight: -6, stepdown: 3, feed: 600, plunge: 200, rpm: 12000 }],
}
const rNccPlunge = Module.slice_cnc(boxStl, JSON.stringify(nonCenterPlungeReq), () => {})
assert.strictEqual(rNccPlunge.valid, false)
assert.ok(rNccPlunge.diagnostics.some(d => d.code === 'CNC_NON_CENTER_PLUNGE' && d.blocking === true))

const nonCenterRampReq = {
  ...nonCenterPlungeReq,
  ops: [{ id: 'p_ncc_ramp', enabled: true, type: 'profile', toolId: 't_ncc', side: 'outside', entryMode: 'ramp', topHeight: 0, bottomHeight: -6, stepdown: 3, feed: 600, plunge: 200, rpm: 12000 }],
}
const rNccRamp = Module.slice_cnc(boxStl, JSON.stringify(nonCenterRampReq), () => {})
assert.strictEqual(rNccRamp.valid, true)
assert.ok(!rNccRamp.diagnostics.some(d => d.code === 'CNC_NON_CENTER_PLUNGE'))

console.log('test_cnc_25d: ALL OK')
