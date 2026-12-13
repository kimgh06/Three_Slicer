// 12-model CNC benchmark & validation suite (2.5D, 3D, safety diagnostics, edge cases, performance).
// Zero ternary operators per repository rules.
// Run: node packages/wasm-core/tests/test_cnc_benchmark_suite.mjs

import assert from 'node:assert'
import createSlicer from '../../engine/src/slicer_core.js'
import { parseGcode } from 'three-slicer-viewer/gcode'

function buildBinaryStl(tris) {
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

function addBoxTris(tris, x0, y0, z0, x1, y1, z1) {
  tris.push([[x0, y0, z0], [x1, y1, z0], [x1, y0, z0]])
  tris.push([[x0, y0, z0], [x0, y1, z0], [x1, y1, z0]])
  tris.push([[x0, y0, z1], [x1, y0, z1], [x1, y1, z1]])
  tris.push([[x0, y0, z1], [x1, y1, z1], [x0, y1, z1]])
  tris.push([[x0, y0, z0], [x1, y0, z0], [x1, y0, z1]])
  tris.push([[x0, y0, z0], [x1, y0, z1], [x0, y0, z1]])
  tris.push([[x0, y1, z0], [x1, y1, z1], [x1, y1, z0]])
  tris.push([[x0, y1, z0], [x0, y1, z1], [x1, y1, z1]])
  tris.push([[x0, y0, z0], [x0, y0, z1], [x0, y1, z1]])
  tris.push([[x0, y0, z0], [x0, y1, z1], [x0, y1, z0]])
  tris.push([[x1, y0, z0], [x1, y1, z0], [x1, y1, z1]])
  tris.push([[x1, y0, z0], [x1, y1, z1], [x1, y0, z1]])
}

function makeBoxStl(w, d, h) {
  const tris = []
  addBoxTris(tris, 0, 0, 0, w, d, h)
  return buildBinaryStl(tris)
}

function makeCylinderStl(cx, cy, radius, height, segments) {
  const tris = []
  for (let i = 0; i < segments; i++) {
    const a0 = (i / segments) * Math.PI * 2
    const a1 = ((i + 1) / segments) * Math.PI * 2
    const x0 = cx + Math.cos(a0) * radius
    const y0 = cy + Math.sin(a0) * radius
    const x1 = cx + Math.cos(a1) * radius
    const y1 = cy + Math.sin(a1) * radius
    // bottom
    tris.push([[cx, cy, 0], [x1, y1, 0], [x0, y0, 0]])
    // top
    tris.push([[cx, cy, height], [x0, y0, height], [x1, y1, height]])
    // side
    tris.push([[x0, y0, 0], [x1, y1, 0], [x1, y1, height]])
    tris.push([[x0, y0, 0], [x1, y1, height], [x0, y0, height]])
  }
  return buildBinaryStl(tris)
}

function makeTwinIslandsStl() {
  const tris = []
  addBoxTris(tris, 0, 0, 0, 40, 40, 4)
  addBoxTris(tris, 8, 16, 4, 16, 24, 10)
  addBoxTris(tris, 24, 16, 4, 32, 24, 10)
  return buildBinaryStl(tris)
}

function makeWedgeStl() {
  const tris = [
    [[0, 0, 0], [20, 20, 0], [20, 0, 0]],
    [[0, 0, 0], [0, 20, 0], [20, 20, 0]],
    [[0, 0, 2], [20, 0, 10], [20, 20, 10]],
    [[0, 0, 2], [20, 20, 10], [0, 20, 2]],
    [[0, 0, 0], [20, 0, 0], [20, 0, 10]],
    [[0, 0, 0], [20, 0, 10], [0, 0, 2]],
    [[0, 20, 0], [20, 20, 10], [20, 20, 0]],
    [[0, 20, 0], [0, 20, 2], [20, 20, 10]],
    [[0, 0, 0], [0, 0, 2], [0, 20, 2]],
    [[0, 0, 0], [0, 20, 2], [0, 20, 0]],
    [[20, 0, 0], [20, 20, 0], [20, 20, 10]],
    [[20, 0, 0], [20, 20, 10], [20, 0, 10]],
  ]
  return buildBinaryStl(tris)
}

function makeDomeStl(cx, cy, radius, stacks, slices) {
  const tris = []
  for (let i = 0; i < stacks; i++) {
    const phi0 = (i / stacks) * (Math.PI / 2)
    const phi1 = ((i + 1) / stacks) * (Math.PI / 2)
    const r0 = Math.cos(phi0) * radius
    const z0 = Math.sin(phi0) * radius
    const r1 = Math.cos(phi1) * radius
    const z1 = Math.sin(phi1) * radius
    for (let j = 0; j < slices; j++) {
      const th0 = (j / slices) * Math.PI * 2
      const th1 = ((j + 1) / slices) * Math.PI * 2
      const p00 = [cx + Math.cos(th0) * r0, cy + Math.sin(th0) * r0, z0]
      const p10 = [cx + Math.cos(th1) * r0, cy + Math.sin(th1) * r0, z0]
      const p01 = [cx + Math.cos(th0) * r1, cy + Math.sin(th0) * r1, z1]
      const p11 = [cx + Math.cos(th1) * r1, cy + Math.sin(th1) * r1, z1]
      tris.push([p00, p10, p11])
      tris.push([p00, p11, p01])
    }
  }
  // flat base cap
  for (let j = 0; j < slices; j++) {
    const th0 = (j / slices) * Math.PI * 2
    const th1 = ((j + 1) / slices) * Math.PI * 2
    tris.push([
      [cx, cy, 0],
      [cx + Math.cos(th1) * radius, cy + Math.sin(th1) * radius, 0],
      [cx + Math.cos(th0) * radius, cy + Math.sin(th0) * radius, 0],
    ])
  }
  return buildBinaryStl(tris)
}

function makeSteppedBlockStl() {
  const tris = []
  addBoxTris(tris, 0, 0, 0, 30, 30, 4)
  addBoxTris(tris, 4, 4, 4, 26, 26, 8)
  addBoxTris(tris, 8, 8, 8, 22, 22, 12)
  return buildBinaryStl(tris)
}

function makeUndercutTSlotStl() {
  const tris = []
  // base
  addBoxTris(tris, 0, 0, 0, 20, 20, 4)
  // narrow neck
  addBoxTris(tris, 6, 0, 4, 14, 20, 8)
  // wide top overhang
  addBoxTris(tris, 0, 0, 8, 20, 20, 12)
  return buildBinaryStl(tris)
}

function makeOpenDegenerateStl() {
  const tris = [
    // open quad (no volume)
    [[0, 0, 5], [20, 0, 5], [20, 20, 5]],
    [[0, 0, 5], [20, 20, 5], [0, 20, 5]],
    // zero-area degenerate triangle
    [[5, 5, 5], [5, 5, 5], [10, 10, 5]],
  ]
  return buildBinaryStl(tris)
}

function baseMachine() {
  return {
    dialect: 'grbl',
    supportsM6: false,
    travelMin: [-50, -50, -50],
    travelMax: [300, 300, 100],
    spindleDwellSeconds: 1.0,
  }
}

function baseTools() {
  return [
    { id: 't_flat', number: 1, type: 'flat', diameter: 4, fluteLength: 20, exposedLength: 30 },
    { id: 't_drill', number: 2, type: 'drill', diameter: 3, fluteLength: 20, exposedLength: 30 },
    { id: 't_ball', number: 3, type: 'ball', diameter: 4, fluteLength: 20, exposedLength: 30 },
  ]
}

const Module = await createSlicer()

// 1. Rectangular Box (face + profile + G-code round-trip)
{
  const stl = makeBoxStl(20, 20, 10)
  const req = {
    machine: baseMachine(),
    setup: {
      clearanceHeight: 15,
      retractHeight: 5,
      feedHeight: 2,
      sacrificialDepth: 0,
      wcsOrigin: { x: 0, y: 0, z: 12 },
      wcsMcsOffset: [50, 50, -10],
    },
    stock: { min: [-2, -2, -2], max: [22, 22, 12] },
    tools: baseTools(),
    ops: [
      { id: 'box_face', enabled: true, type: 'face', toolId: 't_flat', topHeight: 0, bottomHeight: -2, stepdown: 1, stepover: 3, feed: 800, plunge: 250, rpm: 12000 },
      { id: 'box_prof', enabled: true, type: 'profile', toolId: 't_flat', side: 'outside', topHeight: -2, bottomHeight: -12, stepdown: 5, feed: 600, plunge: 200, rpm: 12000 },
    ],
  }
  const r = Module.slice_cnc(stl, JSON.stringify(req), () => {})
  assert.strictEqual(r.valid, true, `1. Rectangular Box failed: ${JSON.stringify(r.diagnostics)}`)
  assert.strictEqual(r.layers.length, 2)
  assert.ok(r.stats.cut_length_mm > 0)
  const parsed = parseGcode(r.gcode, { dialect: 'cnc', rapidRate: 3000 })
  assert.strictEqual(parsed.incompletePreview, false)
  assert.strictEqual(parsed.layers.length, 2)
  console.log('  ok: 1. Rectangular Box')
}

// 2. Cylinder (profile radius compensation + circular silhouette)
{
  const stl = makeCylinderStl(10, 10, 10, 10, 32)
  const req = {
    machine: baseMachine(),
    setup: {
      clearanceHeight: 15,
      retractHeight: 5,
      feedHeight: 2,
      sacrificialDepth: 0,
      wcsOrigin: { x: 0, y: 0, z: 10 },
      wcsMcsOffset: [50, 50, -10],
    },
    stock: { min: [-4, -4, 0], max: [24, 24, 10] },
    tools: baseTools(),
    ops: [
      { id: 'cyl_prof', enabled: true, type: 'profile', toolId: 't_flat', side: 'outside', topHeight: 0, bottomHeight: -5, stepdown: 2.5, feed: 600, plunge: 200, rpm: 12000 },
    ],
  }
  const r = Module.slice_cnc(stl, JSON.stringify(req), () => {})
  assert.strictEqual(r.valid, true, `2. Cylinder failed: ${JSON.stringify(r.diagnostics)}`)
  // Radius 10 + tool radius 2 = 12 around (10,10), so toolpath reaches X=-2..22
  assert.ok(r.gcode.includes('X-2.') || r.gcode.includes('X22.'), '2. Cylinder profile applies tool radius compensation')
  console.log('  ok: 2. Cylinder')
}

// 3. Multi-pocket / Twin Islands (pocket offset)
{
  const stl = makeTwinIslandsStl()
  const req = {
    machine: baseMachine(),
    setup: {
      clearanceHeight: 15,
      retractHeight: 5,
      feedHeight: 2,
      sacrificialDepth: 0,
      wcsOrigin: { x: 0, y: 0, z: 10 },
      wcsMcsOffset: [50, 50, -10],
    },
    stock: { min: [0, 0, 0], max: [40, 40, 10] },
    tools: baseTools(),
    ops: [
      {
        id: 'twin_pocket',
        enabled: true,
        type: 'pocket',
        toolId: 't_flat',
        pattern: 'offset',
        region: {
          loops: [
            [[2, 2], [38, 2], [38, 38], [2, 38]],
            [[8, 16], [16, 16], [16, 24], [8, 24]],
            [[24, 16], [32, 16], [32, 24], [24, 24]],
          ],
        },
        topHeight: 0,
        bottomHeight: -6,
        stepdown: 3,
        stepover: 2,
        feed: 700,
        plunge: 200,
        rpm: 12000,
      },
    ],
  }
  const r = Module.slice_cnc(stl, JSON.stringify(req), () => {})
  assert.strictEqual(r.valid, true, `3. Twin Islands failed: ${JSON.stringify(r.diagnostics)}`)
  assert.ok(r.stats.cut_length_mm > 50)
  console.log('  ok: 3. Multi-pocket / Twin Islands')
}

// 4. Narrow Slot (tool larger than slot -> CNC_UNREACHABLE_REGION or CNC_INVALID_REGION)
{
  const stl = makeBoxStl(30, 20, 10)
  const req = {
    machine: baseMachine(),
    setup: {
      clearanceHeight: 15,
      retractHeight: 5,
      feedHeight: 2,
      sacrificialDepth: 0,
      wcsOrigin: { x: 0, y: 0, z: 10 },
      wcsMcsOffset: [50, 50, -10],
    },
    stock: { min: [0, 0, 0], max: [30, 20, 10] },
    tools: [
      { id: 't_big', number: 1, type: 'flat', diameter: 6, fluteLength: 20, exposedLength: 30 },
    ],
    ops: [
      {
        id: 'narrow_slot',
        enabled: true,
        type: 'pocket',
        toolId: 't_big',
        pattern: 'offset',
        region: { loops: [[[5, 9], [25, 9], [25, 11], [5, 11]]] },
        topHeight: 0,
        bottomHeight: -4,
        stepdown: 2,
        stepover: 2,
        feed: 500,
        plunge: 150,
        rpm: 12000,
      },
    ],
  }
  const r = Module.slice_cnc(stl, JSON.stringify(req), () => {})
  assert.strictEqual(r.valid, false)
  assert.ok(
    r.diagnostics.some(d => d.code === 'CNC_UNREACHABLE_REGION' || d.code === 'CNC_INVALID_REGION'),
    `4. Narrow Slot expected unreachable/invalid region, got: ${JSON.stringify(r.diagnostics)}`
  )
  console.log('  ok: 4. Narrow Slot')
}

// 5. Through-hole Plate (drill peck + profile with autoTabCount: 4 + sacrificialDepth)
{
  const stl = makeBoxStl(30, 30, 6)
  const req = {
    machine: baseMachine(),
    setup: {
      clearanceHeight: 15,
      retractHeight: 5,
      feedHeight: 2,
      sacrificialDepth: 2,
      wcsOrigin: { x: 0, y: 0, z: 6 },
      wcsMcsOffset: [50, 50, -10],
    },
    stock: { min: [-2, -2, 0], max: [32, 32, 6] },
    tools: baseTools(),
    ops: [
      {
        id: 'plate_drill',
        enabled: true,
        type: 'drill',
        toolId: 't_drill',
        region: { holes: [[8, 8], [22, 8], [22, 22], [8, 22]] },
        topHeight: 0,
        bottomHeight: -6.5,
        peckDepth: 2,
        plunge: 150,
        rpm: 10000,
      },
      {
        id: 'plate_prof',
        enabled: true,
        type: 'profile',
        toolId: 't_flat',
        side: 'outside',
        topHeight: 0,
        bottomHeight: -6.5,
        stepdown: 3.25,
        feed: 600,
        plunge: 200,
        rpm: 12000,
        autoTabCount: 4,
        tabWidth: 4,
        tabHeight: 1.5,
      },
    ],
  }
  const r = Module.slice_cnc(stl, JSON.stringify(req), () => {})
  assert.strictEqual(r.valid, true, `5. Through-hole Plate failed: ${JSON.stringify(r.diagnostics)}`)
  assert.strictEqual(r.files.length, 2)
  assert.ok(!r.diagnostics.some(d => d.code === 'CNC_GOUGE'))
  assert.ok(!r.diagnostics.some(d => d.code === 'CNC_WORKHOLDING_UNVERIFIED'))
  console.log('  ok: 5. Through-hole Plate')
}

// 6. Sloped Wedge (rough3d + finishWaterline)
{
  const stl = makeWedgeStl()
  const req = {
    machine: baseMachine(),
    setup: {
      clearanceHeight: 15,
      retractHeight: 5,
      feedHeight: 2,
      sacrificialDepth: 0,
      wcsOrigin: { x: 0, y: 0, z: 12 },
      wcsMcsOffset: [50, 50, -10],
    },
    stock: { min: [-2, -2, -2], max: [22, 22, 12] },
    tools: baseTools(),
    ops: [
      { id: 'wedge_r3d', enabled: true, type: 'rough3d', toolId: 't_flat', topHeight: -2, bottomHeight: -8, stepdown: 3, stepover: 2, feed: 800, plunge: 250, rpm: 12000, radialAllowance: 0.5, axialAllowance: 0.2, tolerance: 0.05 },
      { id: 'wedge_wl', enabled: true, type: 'finishWaterline', toolId: 't_ball', topHeight: -2, bottomHeight: -8, stepdown: 2, feed: 900, plunge: 300, rpm: 14000, tolerance: 0.05 },
    ],
  }
  const r = Module.slice_cnc(stl, JSON.stringify(req), () => {})
  assert.strictEqual(r.valid, true, `6. Sloped Wedge failed: ${JSON.stringify(r.diagnostics)}`)
  assert.strictEqual(r.layers.length, 2)
  assert.ok(r.stats.cut_length_mm > 0)
  console.log('  ok: 6. Sloped Wedge')
}

// 7. Spherical Dome (finishRaster with ball endmill)
{
  const stl = makeDomeStl(10, 10, 10, 12, 24)
  const req = {
    machine: baseMachine(),
    setup: {
      clearanceHeight: 15,
      retractHeight: 5,
      feedHeight: 2,
      sacrificialDepth: 0,
      wcsOrigin: { x: 0, y: 0, z: 12 },
      wcsMcsOffset: [50, 50, -10],
    },
    stock: { min: [-2, -2, -2], max: [22, 22, 12] },
    tools: baseTools(),
    ops: [
      { id: 'dome_ras', enabled: true, type: 'finishRaster', toolId: 't_ball', topHeight: 0, bottomHeight: -12, stepover: 2, feed: 1000, plunge: 300, rpm: 14000, tolerance: 0.05 },
    ],
  }
  const r = Module.slice_cnc(stl, JSON.stringify(req), () => {})
  assert.strictEqual(r.valid, true, `7. Spherical Dome failed: ${JSON.stringify(r.diagnostics)}`)
  assert.strictEqual(r.layers.length, 1)
  assert.ok(r.stats.cut_length_mm > 0)
  console.log('  ok: 7. Spherical Dome')
}

// 8. Stepped Block (rough3d multi-stepdown)
{
  const stl = makeSteppedBlockStl()
  const req = {
    machine: baseMachine(),
    setup: {
      clearanceHeight: 15,
      retractHeight: 5,
      feedHeight: 2,
      sacrificialDepth: 0,
      wcsOrigin: { x: 0, y: 0, z: 14 },
      wcsMcsOffset: [50, 50, -10],
    },
    stock: { min: [-2, -2, -2], max: [32, 32, 14] },
    tools: baseTools(),
    ops: [
      { id: 'step_r3d', enabled: true, type: 'rough3d', toolId: 't_flat', topHeight: -2, bottomHeight: -10, stepdown: 2.5, stepover: 2, feed: 800, plunge: 250, rpm: 12000, tolerance: 0.05 },
    ],
  }
  const r = Module.slice_cnc(stl, JSON.stringify(req), () => {})
  assert.strictEqual(r.valid, true, `8. Stepped Block failed: ${JSON.stringify(r.diagnostics)}`)
  assert.strictEqual(r.layers.length, 1)
  assert.ok(r.stats.cut_length_mm > 0)
  console.log('  ok: 8. Stepped Block')
}

// 9. Undercut T-slot / overhang (3-axis slicing succeeds safely without crashing or gouging)
{
  const stl = makeUndercutTSlotStl()
  const req = {
    machine: baseMachine(),
    setup: {
      clearanceHeight: 15,
      retractHeight: 5,
      feedHeight: 2,
      sacrificialDepth: 0,
      wcsOrigin: { x: 0, y: 0, z: 14 },
      wcsMcsOffset: [50, 50, -10],
    },
    stock: { min: [-2, -2, -2], max: [22, 22, 14] },
    tools: baseTools(),
    ops: [
      { id: 't_r3d', enabled: true, type: 'rough3d', toolId: 't_flat', topHeight: -2, bottomHeight: -10, stepdown: 3, stepover: 2.5, feed: 800, plunge: 250, rpm: 12000, tolerance: 0.05 },
      { id: 't_ras', enabled: true, type: 'finishRaster', toolId: 't_ball', topHeight: 0, bottomHeight: -12, stepover: 3, feed: 1000, plunge: 300, rpm: 14000, tolerance: 0.05 },
    ],
  }
  const r = Module.slice_cnc(stl, JSON.stringify(req), () => {})
  assert.strictEqual(r.valid, true, `9. Undercut T-slot failed: ${JSON.stringify(r.diagnostics)}`)
  assert.ok(!r.diagnostics.some(d => d.code === 'CNC_GOUGE' || d.code === 'CNC_GOUGE_DETECTED'))
  assert.ok(r.stats.cut_length_mm > 0)
  console.log('  ok: 9. Undercut T-slot / overhang')
}

// 10. Fixture Collision (fixtures box intersecting motion -> CNC_FIXTURE_COLLISION blocking)
{
  const stl = makeBoxStl(20, 20, 10)
  const req = {
    machine: baseMachine(),
    setup: {
      clearanceHeight: 15,
      retractHeight: 5,
      feedHeight: 2,
      sacrificialDepth: 0,
      wcsOrigin: { x: 0, y: 0, z: 12 },
      wcsMcsOffset: [50, 50, -10],
      fixtures: [{ min: [-5, -5, -5], max: [25, 25, 10] }],
    },
    stock: { min: [-2, -2, -2], max: [22, 22, 12] },
    tools: baseTools(),
    ops: [
      { id: 'fix_face', enabled: true, type: 'face', toolId: 't_flat', topHeight: 0, bottomHeight: -2, stepdown: 1, stepover: 3, feed: 800, plunge: 250, rpm: 12000 },
    ],
  }
  const r = Module.slice_cnc(stl, JSON.stringify(req), () => {})
  assert.strictEqual(r.valid, false)
  assert.ok(r.diagnostics.some(d => d.code === 'CNC_FIXTURE_COLLISION' && d.blocking === true))
  console.log('  ok: 10. Fixture Collision')
}

// 11. Open / Degenerate Mesh (single open quad + zero-area tri -> handled gracefully without NaN/crash)
{
  const stl = makeOpenDegenerateStl()
  const req = {
    machine: baseMachine(),
    setup: {
      clearanceHeight: 15,
      retractHeight: 5,
      feedHeight: 2,
      sacrificialDepth: 0,
      wcsOrigin: { x: 0, y: 0, z: 12 },
      wcsMcsOffset: [50, 50, -10],
    },
    stock: { min: [-2, -2, -2], max: [22, 22, 12] },
    tools: baseTools(),
    ops: [
      { id: 'deg_r3d', enabled: true, type: 'rough3d', toolId: 't_flat', topHeight: -2, bottomHeight: -7, stepdown: 2.5, stepover: 4, feed: 800, plunge: 250, rpm: 12000, tolerance: 0.1 },
    ],
  }
  const r = Module.slice_cnc(stl, JSON.stringify(req), () => {})
  assert.strictEqual(typeof r.valid, 'boolean')
  assert.ok(Number.isFinite(r.stats.cut_length_mm), 'cut_length_mm must be finite')
  assert.ok(!r.gcode.includes('NaN'), 'G-code must not contain NaN')
  console.log('  ok: 11. Open / Degenerate Mesh')
}

// 12. Large Mesh (~2,400+ triangles high-res dome -> completes within < 15s)
{
  const stl = makeDomeStl(15, 15, 15, 25, 50) // 25 * 50 * 2 + 50 = 2550 triangles
  const triCount = new DataView(stl.buffer).getUint32(80, true)
  assert.ok(triCount >= 2400, `Expected >= 2400 triangles, got ${triCount}`)
  const req = {
    machine: baseMachine(),
    setup: {
      clearanceHeight: 15,
      retractHeight: 5,
      feedHeight: 2,
      sacrificialDepth: 0,
      wcsOrigin: { x: 0, y: 0, z: 17 },
      wcsMcsOffset: [50, 50, -10],
    },
    stock: { min: [-2, -2, -2], max: [32, 32, 17] },
    tools: baseTools(),
    ops: [
      { id: 'lg_r3d', enabled: true, type: 'rough3d', toolId: 't_flat', topHeight: -2, bottomHeight: -10, stepdown: 4, stepover: 4, feed: 800, plunge: 250, rpm: 12000, tolerance: 0.1 },
      { id: 'lg_ras', enabled: true, type: 'finishRaster', toolId: 't_ball', topHeight: 0, bottomHeight: -17, stepover: 4, feed: 1000, plunge: 300, rpm: 14000, tolerance: 0.1 },
    ],
  }
  const t0 = performance.now()
  const r = Module.slice_cnc(stl, JSON.stringify(req), () => {})
  const elapsedMs = performance.now() - t0
  assert.strictEqual(r.valid, true, `12. Large Mesh failed: ${JSON.stringify(r.diagnostics)}`)
  assert.ok(r.stats.cut_length_mm > 0)
  assert.ok(elapsedMs < 15000, `12. Large Mesh took ${elapsedMs.toFixed(0)} ms (> 15000 ms budget)`)
  console.log(`  ok: 12. Large Mesh (${triCount} tris in ${elapsedMs.toFixed(0)} ms)`)
}

console.log('test_cnc_benchmark_suite: ALL 12 MODELS OK')
