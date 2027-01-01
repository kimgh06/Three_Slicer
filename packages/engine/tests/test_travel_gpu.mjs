// GPU-accelerated toolpath travel optimization (src/travel_gpu.js + src/travel_gpu_shaders.js), end to end:
//   [synthetic]          5x5 scrambled multi-island grid across multiple layers: >30% travel drop, bijection, extrusion preserved
//   [reversible]         open infill chains where flipping direction saves travel distance (generic + Float32Array)
//   [edge]               empty layers, 1-chain, 2-chain, and coincident coordinates
//   [repeat]             determinism across repeated runs
//   [slicer-integration] real 3x3 multi-pillar STL sliced by createSlicer(): extrusion length preserved (1e-6), travel reduced
//   [fallback]           null device or failing fake device falls back cleanly to CPU with reason populated
//   [gpu]                real WGSL compute shader on Dawn WebGPU (if available, otherwise skip cleanly)
//
// Run: node packages/engine/tests/test_travel_gpu.mjs
import { strict as assert } from 'node:assert'
import createSlicer from '../src/slicer_core.js'
import { parseGcode } from 'three-slicer-viewer/gcode'
import {
  extractLayerChains,
  reorderLayerPaths,
  mortonOrderChains,
  travelDistance,
  optimizeTravelCpu,
  makeTravelGpu,
  optimizeToolpathTravel,
  optimizeGcodeTravel,
} from '../src/travel_gpu.js'

let passed = 0
let skipped = 0
const ok = (name) => { passed++; console.log('  ok', name) }
const skip = (name) => { skipped++; console.log('  skip', name) }

const STRIDE = 8
const ROLE_MASK = 15

function boxTriangles(originX, originY, originZ, sizeX, sizeY, sizeZ) {
  const corners = [[0,0,0],[1,0,0],[1,1,0],[0,1,0],[0,0,1],[1,0,1],[1,1,1],[0,1,1]]
    .map(([x, y, z]) => [originX + x * sizeX, originY + y * sizeY, originZ + z * sizeZ])
  const faces = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]]
  return faces.map(face => face.map(index => corners[index]))
}

function toSTL(triangles) {
  const buffer = Buffer.alloc(84 + triangles.length * 50)
  buffer.writeUInt32LE(triangles.length, 80)
  triangles.forEach((triangle, index) => {
    let offset = 84 + index * 50 + 12
    for (const vertex of triangle) {
      for (const value of vertex) {
        buffer.writeFloatLE(value, offset)
        offset += 4
      }
    }
  })
  return new Uint8Array(buffer)
}

function extrusionMetrics(paths) {
  let segs = 0
  let length = 0
  let travel = 0
  for (let k = 0; k < paths.length; k += STRIDE) {
    const role = paths[k + 3] & ROLE_MASK
    const d = Math.hypot(paths[k + 4] - paths[k], paths[k + 5] - paths[k + 1])
    if (role === 0) {
      travel += d
    } else {
      segs++
      length += d
    }
  }
  return { segs, length, travel }
}

function assertBijection(order, n) {
  assert.equal(order.length, n, `order length ${order.length} !== ${n}`)
  const seen = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    const v = order[i]
    assert.ok(v >= 0 && v < n, `order index ${v} out of range [0, ${n})`)
    assert.equal(seen[v], 0, `duplicate chain index ${v}`)
    seen[v] = 1
  }
}

// Deterministic pseudo-random shuffle (LCG) for repeatable scrambled grids
function makeScrambledGridLayer(gridN, spacing, z, seed) {
  const islands = []
  for (let gx = 0; gx < gridN; gx++) {
    for (let gy = 0; gy < gridN; gy++) {
      const cx = gx * spacing
      const cy = gy * spacing
      const r = 2.0
      islands.push([
        [cx, cy, cx + r, cy],
        [cx + r, cy, cx + r, cy + r],
        [cx + r, cy + r, cx, cy + r],
        [cx, cy + r, cx, cy],
      ])
    }
  }
  let state = seed >>> 0
  for (let i = islands.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const j = state % (i + 1)
    const tmp = islands[i]
    islands[i] = islands[j]
    islands[j] = tmp
  }

  // Pack into stride-8 Float32Array with explicit travel segments between islands
  const segs = []
  let prevX = null
  let prevY = null
  for (const loop of islands) {
    const first = loop[0]
    if (prevX !== null) {
      segs.push([prevX, prevY, z, 0, first[0], first[1], z, 0])
    }
    for (const seg of loop) {
      segs.push([seg[0], seg[1], z, 1, seg[2], seg[3], z, 1])
      prevX = seg[2]
      prevY = seg[3]
    }
  }
  const paths = new Float32Array(segs.length * STRIDE)
  const widths = new Float32Array(segs.length)
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]
    for (let m = 0; m < STRIDE; m++) paths[i * STRIDE + m] = s[m]
    if (s[3] === 0) widths[i] = 0
    else widths[i] = 0.42
  }
  return { z, paths, widths }
}

// ── 1. [synthetic] 5x5 scrambled grid across 8 layers ────────────────────────────────────────────
const synthLayers = []
for (let l = 0; l < 8; l++) {
  synthLayers.push(makeScrambledGridLayer(5, 20, 0.2 * (l + 1), 1337 + l * 97))
}
{
  const beforeExtr = synthLayers.map(ly => extrusionMetrics(ly.paths))
  const res = await optimizeToolpathTravel({ layers: synthLayers, device: null })
  assert.equal(res.stats.engine, 'cpu')
  assert.ok(res.stats.savedPct > 30, `expected >30% travel savings on 5x5 scrambled grid, got ${res.stats.savedPct.toFixed(1)}%`)

  for (let l = 0; l < synthLayers.length; l++) {
    const chains = extractLayerChains(synthLayers[l].paths)
    assert.equal(chains.length, 25)
    const cpuSingle = optimizeTravelCpu(chains)
    assertBijection(cpuSingle.order, 25)

    const afterExtr = extrusionMetrics(res.layers[l].paths)
    assert.equal(afterExtr.segs, beforeExtr[l].segs, `layer ${l} extrusion segment count preserved`)
    assert.ok(Math.abs(afterExtr.length - beforeExtr[l].length) < 1e-4, `layer ${l} extrusion length preserved`)
    assert.ok(afterExtr.travel < beforeExtr[l].travel, `layer ${l} travel strictly reduced`)
  }
  ok(`[synthetic] 5x5x8 scrambled grid: ${res.stats.beforeTravelMm.toFixed(1)} -> ${res.stats.afterTravelMm.toFixed(1)} mm (-${res.stats.savedPct.toFixed(1)}%)`)
}

// ── 2. [reversible] Open infill lines where flipping saves travel ────────────────────────────────
{
  // Parallel horizontal lines all oriented left-to-right (0->40). Flipping alternating lines turns
  //  ~40mm diagonal return travels into 1mm vertical steps.
  const openChains = []
  for (let i = 0; i < 10; i++) {
    openChains.push({ startX: 0, startY: i * 1.0, endX: 40, endY: i * 1.0, reversible: true })
  }
  const before = travelDistance(openChains)
  const opt = optimizeTravelCpu(openChains, { useMorton: false })
  assertBijection(opt.order, openChains.length)
  assert.ok(opt.afterTravelMm < before * 0.2, `reversible flips should slash travel (${before.toFixed(1)} -> ${opt.afterTravelMm.toFixed(1)} mm)`)
  const flippedCount = opt.flips.reduce((acc, v) => acc + v, 0)
  assert.ok(flippedCount >= 4, `expected alternating flips, got ${flippedCount}`)

  // Also verify Float32Array reorder preserves extrusion length and slashes travel
  const rawSegs = []
  for (let i = 0; i < 10; i++) {
    if (i > 0) rawSegs.push([40, (i - 1) * 1.0, 0.2, 0, 0, i * 1.0, 0.2, 0])
    rawSegs.push([0, i * 1.0, 0.2, 2, 40, i * 1.0, 0.2, 2])
  }
  const f32 = new Float32Array(rawSegs.flat())
  const reordered = reorderLayerPaths(f32, opt.order, opt.flips)
  const mBefore = extrusionMetrics(f32)
  const mAfter = extrusionMetrics(reordered)
  assert.equal(mAfter.segs, mBefore.segs)
  assert.ok(Math.abs(mAfter.length - mBefore.length) < 1e-5)
  assert.ok(mAfter.travel < mBefore.travel * 0.2)
  ok(`[reversible] 10 open infill lines: ${before.toFixed(1)} -> ${opt.afterTravelMm.toFixed(1)} mm (${flippedCount} flipped)`)
}

// ── 2b. [irreversible-open] Irreversible directed open chains (O(1) prefix-sum path) ─────────────
{
  const irrevChains = []
  let state = 424242 >>> 0
  for (let i = 0; i < 40; i++) {
    const gx = i % 8
    const gy = Math.floor(i / 8)
    const x0 = gx * 15
    const y0 = gy * 15
    irrevChains.push({ startX: x0, startY: y0, endX: x0 + 6, endY: y0 + 2, reversible: false })
  }
  // Deterministically scramble order
  for (let i = irrevChains.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const j = state % (i + 1)
    const tmp = irrevChains[i]
    irrevChains[i] = irrevChains[j]
    irrevChains[j] = tmp
  }
  const before = travelDistance(irrevChains)
  const opt = optimizeTravelCpu(irrevChains)
  assertBijection(opt.order, irrevChains.length)
  for (let i = 0; i < irrevChains.length; i++) {
    assert.equal(opt.flips[i], 0, 'irreversible open chain must never flip')
  }
  const exactAfter = travelDistance(irrevChains, opt.order, opt.flips)
  assert.ok(Math.abs(opt.afterTravelMm - exactAfter) < 1e-9, `afterTravelMm ${opt.afterTravelMm} !== exact ${exactAfter}`)
  assert.ok(opt.afterTravelMm < before * 0.7, `expected >30% savings on 40 scrambled irreversible open chains (${before.toFixed(1)} -> ${opt.afterTravelMm.toFixed(1)} mm)`)

  // Scale check: 332 irreversible open chains (Plate 1 max size) completes rapidly with O(N^2) prefix sums
  const largeIrrev = []
  let s2 = 987654321 >>> 0
  for (let i = 0; i < 332; i++) {
    s2 = (Math.imul(s2, 1664525) + 1013904223) >>> 0
    const x = ((s2 >>> 16) % 200)
    s2 = (Math.imul(s2, 1664525) + 1013904223) >>> 0
    const y = ((s2 >>> 16) % 200)
    largeIrrev.push({ startX: x, startY: y, endX: x + 4, endY: y + 1, reversible: false })
  }
  const t0 = performance.now()
  const largeOpt = optimizeTravelCpu(largeIrrev)
  const elapsedMs = performance.now() - t0
  assertBijection(largeOpt.order, 332)
  const largeExact = travelDistance(largeIrrev, largeOpt.order, largeOpt.flips)
  assert.ok(Math.abs(largeOpt.afterTravelMm - largeExact) < 1e-7)
  assert.ok(largeOpt.afterTravelMm < largeOpt.beforeTravelMm)
  ok(`[irreversible-open] 40 chains: ${before.toFixed(1)} -> ${opt.afterTravelMm.toFixed(1)} mm; 332 chains in ${elapsedMs.toFixed(1)} ms (${largeOpt.beforeTravelMm.toFixed(0)} -> ${largeOpt.afterTravelMm.toFixed(0)} mm)`)
}

// ── 3. [edge] Empty, 1-chain, 2-chain, identical coordinates ─────────────────────────────────────
{
  const emptyRes = await optimizeToolpathTravel({ layers: [], device: null })
  assert.deepEqual(emptyRes.layers, [])
  assert.equal(emptyRes.stats.beforeTravelMm, 0)

  const emptyLayer = { z: 0.2, paths: new Float32Array(0), widths: new Float32Array(0) }
  const oneChain = [{ startX: 10, startY: 10, endX: 20, endY: 10, reversible: true }]
  const twoChains = [
    { startX: 0, startY: 0, endX: 10, endY: 0, reversible: true },
    { startX: 0, startY: 1, endX: 10, endY: 1, reversible: true },
  ]
  const coincident = [
    { startX: 5, startY: 5, endX: 5, endY: 5, reversible: false },
    { startX: 5, startY: 5, endX: 5, endY: 5, reversible: false },
    { startX: 5, startY: 5, endX: 5, endY: 5, reversible: false },
  ]

  assert.equal(extractLayerChains(emptyLayer.paths).length, 0)
  assert.deepEqual(Array.from(mortonOrderChains([])), [])
  assert.deepEqual(Array.from(mortonOrderChains(oneChain)), [0])
  assert.deepEqual(Array.from(mortonOrderChains(coincident)), [0, 1, 2])

  const opt1 = optimizeTravelCpu(oneChain, { startPoint: { x: 25, y: 10 } })
  assert.equal(opt1.flips[0], 1, '1-chain flips toward startPoint when closer')
  assert.ok(opt1.afterTravelMm < opt1.beforeTravelMm)

  const opt2 = optimizeTravelCpu(twoChains)
  assertBijection(opt2.order, 2)
  assert.ok(opt2.afterTravelMm <= opt2.beforeTravelMm)

  const optCoinc = optimizeTravelCpu(coincident)
  assertBijection(optCoinc.order, 3)
  assert.equal(optCoinc.afterTravelMm, 0)

  const edgeOut = await optimizeToolpathTravel({ layers: [emptyLayer], device: null })
  assert.equal(edgeOut.layers[0].paths.length, 0)
  ok('[edge] empty, 1-chain, 2-chain, and coincident coordinates')
}

// ── 4. [repeat] Determinism ──────────────────────────────────────────────────────────────────────
{
  const run1 = await optimizeToolpathTravel({ layers: synthLayers, device: null })
  const run2 = await optimizeToolpathTravel({ layers: synthLayers, device: null })
  assert.equal(run1.stats.afterTravelMm, run2.stats.afterTravelMm)
  for (let l = 0; l < synthLayers.length; l++) {
    assert.deepEqual(Array.from(run1.layers[l].paths), Array.from(run2.layers[l].paths))
  }
  ok('[repeat] deterministic output across repeated runs')
}

// ── 5. [slicer-integration] Real 3x3 multi-pillar STL via createSlicer() ─────────────────────────
const pillarTris = []
for (let gx = 0; gx < 3; gx++) {
  for (let gy = 0; gy < 3; gy++) {
    pillarTris.push(...boxTriangles(gx * 25, gy * 25, 0, 10, 10, 3))
  }
}
const pillarsStl = toSTL(pillarTris)
const paramsText = JSON.stringify({
  layer_height: 0.2, first_layer_height: 0.2, line_width: 0.42, wall_loops: 2,
  infill_density: 0.15, bed_width: 180, bed_depth: 180, printable_height: 180, skirt_loops: 0,
})
const kernel = await createSlicer()
const sliced = kernel.slice(pillarsStl, paramsText, () => {})
assert.ok(!sliced.error && sliced.layers.length > 0, `slice failed: ${sliced.error}`)

const slicedCpu = await optimizeToolpathTravel({ layers: sliced.layers, device: null })
{
  let totalExtrBefore = 0
  let totalExtrAfter = 0
  let totalSegsBefore = 0
  let totalSegsAfter = 0
  for (let l = 0; l < sliced.layers.length; l++) {
    const b = extrusionMetrics(sliced.layers[l].paths)
    const a = extrusionMetrics(slicedCpu.layers[l].paths)
    totalExtrBefore += b.length
    totalExtrAfter += a.length
    totalSegsBefore += b.segs
    totalSegsAfter += a.segs
    assert.equal(a.segs, b.segs, `sliced layer ${l} extrusion segment count preserved`)
    assert.ok(Math.abs(a.length - b.length) < 1e-4, `sliced layer ${l} extrusion length preserved (${a.length} vs ${b.length})`)
  }
  const relDiff = Math.abs(totalExtrAfter - totalExtrBefore) / Math.max(totalExtrBefore, 1e-9)
  assert.ok(relDiff < 1e-6, `total extrusion length relative diff ${relDiff} >= 1e-6`)
  assert.ok(slicedCpu.stats.afterTravelMm <= slicedCpu.stats.beforeTravelMm + 1e-6, 'travel must never worsen')
  ok(`[slicer-integration] 3x3 pillars (${sliced.layers.length} layers, ${totalSegsBefore} extr segs): travel ${slicedCpu.stats.beforeTravelMm.toFixed(1)} -> ${slicedCpu.stats.afterTravelMm.toFixed(1)} mm (-${slicedCpu.stats.savedPct.toFixed(1)}%), extr relDiff=${relDiff.toExponential(2)}`)
}

// ── 5b. [preserve-roles] Keep print-order role phases intact while optimizing within each phase ──
{
  // Build a synthetic layer with 12 scrambled outer-wall loops (role=1) followed by 12 scrambled
  //  infill lines (role=2) spanning the same XY footprint. Without preserveRoles they would interleave;
  //  with preserveRoles: true, every role=1 chain must stay before every role=2 chain while travel drops.
  const segs = []
  let prevX = null
  let prevY = null
  const addChain = (pts, role) => {
    const first = pts[0]
    if (prevX !== null) segs.push([prevX, prevY, 0.2, 0, first[0], first[1], 0.2, 0])
    for (const s of pts) {
      segs.push([s[0], s[1], 0.2, role, s[2], s[3], 0.2, role])
      prevX = s[2]
      prevY = s[3]
    }
  }
  const orderIdx = [0, 7, 2, 11, 4, 9, 1, 6, 10, 3, 8, 5]
  for (const idx of orderIdx) {
    const cx = (idx % 4) * 20
    const cy = Math.floor(idx / 4) * 20
    addChain([
      [cx, cy, cx + 6, cy],
      [cx + 6, cy, cx + 6, cy + 6],
      [cx + 6, cy + 6, cx, cy + 6],
      [cx, cy + 6, cx, cy],
    ], 1)
  }
  for (const idx of orderIdx) {
    const cx = (idx % 4) * 20 + 1
    const cy = Math.floor(idx / 4) * 20 + 3
    addChain([[cx, cy, cx + 4, cy]], 2)
  }
  const paths = new Float32Array(segs.flat())
  const layer = { z: 0.2, paths }

  const res = await optimizeToolpathTravel({ layers: [layer], device: null, options: { preserveRoles: true } })
  assert.ok(res.stats.afterTravelMm < res.stats.beforeTravelMm * 0.65, `expected >35% savings within role phases (${res.stats.beforeTravelMm.toFixed(1)} -> ${res.stats.afterTravelMm.toFixed(1)} mm)`)

  const outChains = extractLayerChains(res.layers[0].paths)
  assert.equal(outChains.length, 24)
  let seenInfill = false
  for (const c of outChains) {
    if (c.role === 2) seenInfill = true
    if (c.role === 1) assert.equal(seenInfill, false, 'outer wall chain must never appear after infill when preserveRoles is true')
  }

  // Also verify preserveRoles: true on real sliced 3x3 pillars keeps exact role-run sequence per layer
  const slicedPreserved = await optimizeToolpathTravel({ layers: sliced.layers, device: null, options: { preserveRoles: true } })
  assert.ok(slicedPreserved.stats.afterTravelMm <= slicedPreserved.stats.beforeTravelMm + 1e-6)
  for (let l = 0; l < sliced.layers.length; l++) {
    const beforeRoles = extractLayerChains(sliced.layers[l].paths).map(c => c.role)
    const afterRoles = extractLayerChains(slicedPreserved.layers[l].paths).map(c => c.role)
    assert.deepEqual(afterRoles, beforeRoles, `sliced layer ${l} role sequence preserved`)
  }
  ok(`[preserve-roles] synthetic ${res.stats.beforeTravelMm.toFixed(1)} -> ${res.stats.afterTravelMm.toFixed(1)} mm (-${res.stats.savedPct.toFixed(1)}%); 3x3 pillars ${slicedPreserved.stats.beforeTravelMm.toFixed(1)} -> ${slicedPreserved.stats.afterTravelMm.toFixed(1)} mm (-${slicedPreserved.stats.savedPct.toFixed(1)}%)`)
}

// ── 5c. [gcode-sync] Synchronize travel optimization into emitted .gcode & verify via parseGcode ─
{
  const gOpt = await optimizeGcodeTravel({ gcode: sliced.gcode, device: null, options: { preserveRoles: true } })
  assert.equal(gOpt.stats.engine, 'cpu')
  assert.ok(gOpt.stats.afterTravelMm < gOpt.stats.beforeTravelMm, 'G-code travel strictly reduced')

  const parsedBefore = parseGcode(sliced.gcode)
  const parsedAfter = parseGcode(gOpt.gcode)
  assert.equal(parsedAfter.layers.length, parsedBefore.layers.length, `layer count ${parsedAfter.layers.length} !== ${parsedBefore.layers.length}`)

  let extrBefore = 0
  let extrAfter = 0
  let travelBefore = 0
  let travelAfter = 0
  for (let l = 0; l < parsedBefore.layers.length; l++) {
    const mb = extrusionMetrics(parsedBefore.layers[l].paths)
    const ma = extrusionMetrics(parsedAfter.layers[l].paths)
    extrBefore += mb.length
    extrAfter += ma.length
    travelBefore += mb.travel
    travelAfter += ma.travel
  }
  const extrRelDiff = Math.abs(extrAfter - extrBefore) / Math.max(extrBefore, 1e-9)
  assert.ok(extrRelDiff < 1e-4, `re-parsed G-code extrusion length relDiff ${extrRelDiff} >= 1e-4`)
  assert.ok(travelAfter < travelBefore, `re-parsed G-code travel not reduced (${travelBefore.toFixed(1)} -> ${travelAfter.toFixed(1)} mm)`)

  // Verify total E delta sum in G-code is conserved identically
  const sumE = (text) => {
    let total = 0
    for (const line of text.split('\n')) {
      const code = line.split(';')[0]
      const m = /\bG0?1\b[^;]*\bE([-+]?\d+\.?\d*)/i.exec(code)
      if (m) total += Number(m[1])
    }
    return total
  }
  const eBefore = sumE(sliced.gcode)
  const eAfter = sumE(gOpt.gcode)
  assert.ok(Math.abs(eAfter - eBefore) < 1e-6, `total G-code E sum drifted: ${eBefore} vs ${eAfter}`)

  // Safety guard: M82 (absolute E) G-code must be returned untouched
  const m82Gcode = sliced.gcode.replace('M83 ; relative E', 'M82 ; absolute E')
  const m82Out = await optimizeGcodeTravel({ gcode: m82Gcode, device: null })
  assert.equal(m82Out.stats.engine, 'skipped')
  assert.match(m82Out.stats.reason, /M82/)
  assert.equal(m82Out.gcode, m82Gcode, 'M82 G-code must be returned untouched')

  // Safety guard: G92 inside a layer must be returned untouched
  const g92Gcode = sliced.gcode.replace('; LAYER 0', '; LAYER 0\nG92 E0')
  const g92Out = await optimizeGcodeTravel({ gcode: g92Gcode, device: null })
  assert.equal(g92Out.stats.engine, 'skipped')
  assert.match(g92Out.stats.reason, /G92/)
  assert.equal(g92Out.gcode, g92Gcode, 'G92 G-code must be returned untouched')

  // Safety guard: single-axis XY modal move (omitted Y) must be returned untouched
  const modalGcode = 'M83\nG90\n; LAYER 0 Z0.2\nG0 X0 Y0\nG1 X5 E0.2\n'
  const modalOut = await optimizeGcodeTravel({ gcode: modalGcode, device: null })
  assert.equal(modalOut.stats.engine, 'skipped')
  assert.match(modalOut.stats.reason, /single-axis/i)
  assert.equal(modalOut.gcode, modalGcode, 'single-axis modal move G-code must be returned untouched')

  // Regression guard: consecutive detour G0 moves must close the active group and preserve order
  const detourGcode = 'M83\nG90\n; LAYER 0 Z0.2\nG0 X0 Y0\nG1 X1.000 Y0.000 E0.1\nG0 X1 Y5\nG0 X5 Y5\nG1 X6.000 Y5.000 E0.1\n'
  const detourOut = await optimizeGcodeTravel({ gcode: detourGcode, device: null })
  assert.equal(detourOut.gcode, detourGcode, 'detour G0 sequence must remain in exact original order')

  const gSavedPct = ((travelBefore - travelAfter) / Math.max(travelBefore, 1e-9)) * 100
  ok(`[gcode-sync] 3x3 pillars (${parsedAfter.layers.length} layers): re-parsed travel ${travelBefore.toFixed(1)} -> ${travelAfter.toFixed(1)} mm (-${gSavedPct.toFixed(1)}%), extr relDiff=${extrRelDiff.toExponential(2)}, E diff=${Math.abs(eAfter - eBefore).toExponential(2)}; M82/G92/modal/detour safe`)
}

// ── 6. [fallback] Null device & failing fake device ──────────────────────────────────────────────
{
  const nullRes = await optimizeToolpathTravel({ layers: synthLayers.slice(0, 2), device: null })
  assert.equal(nullRes.stats.engine, 'cpu')
  assert.ok(typeof nullRes.stats.reason === 'string' && nullRes.stats.reason.length > 0)

  const brokenDevice = {
    createShaderModule: () => { throw new Error('simulated WebGPU device lost') },
  }
  const failRes = await optimizeToolpathTravel({ layers: synthLayers.slice(0, 2), device: brokenDevice })
  assert.equal(failRes.stats.engine, 'cpu')
  assert.match(failRes.stats.reason, /simulated WebGPU device lost/)
  assert.equal(failRes.stats.afterTravelMm, nullRes.stats.afterTravelMm)
  for (let l = 0; l < 2; l++) {
    assert.deepEqual(Array.from(failRes.layers[l].paths), Array.from(nullRes.layers[l].paths))
  }
  ok('[fallback] null device and failing fake device fall back cleanly to CPU with reason')
}

// ── 7. [gpu] Real WGSL compute shader on Dawn WebGPU (if available) ──────────────────────────────
let device = null
try {
  const modPath = process.env.TRAVEL_GPU_WEBGPU_PATH || process.env.CONTOUR_GPU_WEBGPU_PATH || 'webgpu'
  const mod = await import(modPath)
  Object.assign(globalThis, mod.globals ?? {})
  const gpu = mod.create([])
  globalThis.__travelGpuInstance = gpu
  const adapter = await gpu.requestAdapter()
  if (adapter) device = await adapter.requestDevice()
} catch {
  device = null
}

if (!device) {
  skip('[gpu] no WebGPU device (set TRAVEL_GPU_WEBGPU_PATH or install webgpu)')
} else {
  const travelGpu = await makeTravelGpu(device)
  const gpuSynth = await optimizeToolpathTravel({ layers: synthLayers, device, options: { travelGpu } })
  assert.equal(gpuSynth.stats.engine, 'gpu')
  assert.equal(gpuSynth.stats.reason, null)
  assert.ok(gpuSynth.stats.savedPct > 30, `GPU savedPct ${gpuSynth.stats.savedPct.toFixed(1)}%`)

  const cpuSynth = await optimizeToolpathTravel({ layers: synthLayers, device: null })
  const synthDiff = Math.abs(gpuSynth.stats.afterTravelMm - cpuSynth.stats.afterTravelMm) / Math.max(cpuSynth.stats.afterTravelMm, 1e-6)
  assert.ok(synthDiff < 0.02, `GPU vs CPU synthetic drift ${(synthDiff * 100).toFixed(3)}%`)

  const gpuSliced = await optimizeToolpathTravel({ layers: sliced.layers, device, options: { travelGpu } })
  assert.equal(gpuSliced.stats.engine, 'gpu')
  assert.ok(gpuSliced.stats.afterTravelMm <= gpuSliced.stats.beforeTravelMm + 1e-6)
  const slicedDiff = Math.abs(gpuSliced.stats.afterTravelMm - slicedCpu.stats.afterTravelMm) / Math.max(slicedCpu.stats.afterTravelMm, 1e-6)
  assert.ok(slicedDiff < 0.02, `GPU vs CPU sliced drift ${(slicedDiff * 100).toFixed(3)}%`)

  const gpuAgain = await optimizeToolpathTravel({ layers: synthLayers, device, options: { travelGpu } })
  assert.equal(gpuAgain.stats.afterTravelMm, gpuSynth.stats.afterTravelMm)
  for (let l = 0; l < synthLayers.length; l++) {
    assert.deepEqual(Array.from(gpuAgain.layers[l].paths), Array.from(gpuSynth.layers[l].paths))
  }
  travelGpu.dispose()
  ok(`[gpu] synthetic ${gpuSynth.stats.beforeTravelMm.toFixed(1)} -> ${gpuSynth.stats.afterTravelMm.toFixed(1)} mm (${gpuSynth.stats.gpuMs.toFixed(2)} ms), sliced ${gpuSliced.stats.beforeTravelMm.toFixed(1)} -> ${gpuSliced.stats.afterTravelMm.toFixed(1)} mm (${gpuSliced.stats.gpuMs.toFixed(2)} ms)`)
}

console.log(`test_travel_gpu: ${passed} checks passed, ${skipped} skipped`)
process.exit(0)
