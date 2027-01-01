// GPU-accelerated 2D Polygon Offsetting & Distance Field / Voronoi (JFA+1) tests:
//   [synthetic]          20x20 mm square with 2 inward wall loops (lineWidth 0.42) + hole-in-square outer/inner offsets
//   [voronoi]            medial-axis / Voronoi ridge detection finds the center skeleton of a thin rectangle
//   [slicer-integration] real box + multi-pillar STL sliced by createSlicer(), outer contours extracted & offset
//   [fallback]           null device and failing fake device fall back cleanly to CPU with reason populated
//   [gpu]                real WGSL compute shaders on Dawn WebGPU (if available, otherwise skip cleanly)
//
// Run: node packages/engine/tests/test_offset_gpu.mjs
import { strict as assert } from 'node:assert'
import createSlicer from '../src/slicer_core.js'
import {
  extractOuterContoursFromPaths,
  offsetLayersCpu,
  makeOffsetGpu,
  generateOffsets,
} from '../src/offset_gpu.js'

let passed = 0
let skipped = 0
const ok = (name) => { passed++; console.log('  ok', name) }
const skip = (name) => { skipped++; console.log('  skip', name) }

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

function polyBounds(pts) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let i = 0; i < pts.length; i++) {
    const x = pts[i][0]
    const y = pts[i][1]
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY }
}

function assertClosedPolyline(pts, label) {
  assert.ok(Array.isArray(pts) && pts.length >= 4, `${label}: expected >= 4 points, got ${pts?.length}`)
  const first = pts[0]
  const last = pts[pts.length - 1]
  const gap = Math.hypot(last[0] - first[0], last[1] - first[1])
  assert.ok(gap <= 1e-4, `${label}: polyline not closed (gap=${gap})`)
}

// ── 1. [synthetic] 20x20 mm square + hole-in-square ──────────────────────────────────────────────
const square20 = [[0, 0], [20, 0], [20, 20], [0, 20]]
const holeSquare = [
  [[0, 0], [20, 0], [20, 20], [0, 20]],
  [[6, 6], [6, 14], [14, 14], [14, 6]],
]
const synthOpts = { wallLoops: 2, lineWidth: 0.42, cellSize: 0.08 }

{
  const res = offsetLayersCpu([[square20]], synthOpts)
  assert.equal(res.stats.engine, 'cpu')
  assert.equal(res.layers.length, 1)
  const ly = res.layers[0]
  assert.equal(ly.rings.length, 2, '2 wall loops generated')
  const tol = ly.grid.cellSize * 1.1

  for (let w = 0; w < 2; w++) {
    const ring = ly.rings[w]
    const d = 0.42 * (0.5 + w)
    const expectedSpan = 20 - 2 * d
    assert.equal(ring.polylines.length, 1, `wall loop ${w} has 1 closed loop`)
    assertClosedPolyline(ring.polylines[0], `square loop ${w}`)
    const b = polyBounds(ring.polylines[0])
    assert.ok(Math.abs(b.width - expectedSpan) <= tol, `loop ${w} width ${b.width.toFixed(3)} vs expected ${expectedSpan.toFixed(3)} (tol=${tol.toFixed(3)})`)
    assert.ok(Math.abs(b.height - expectedSpan) <= tol, `loop ${w} height ${b.height.toFixed(3)} vs expected ${expectedSpan.toFixed(3)} (tol=${tol.toFixed(3)})`)
    assert.ok(Math.abs(b.minX - d) <= tol && Math.abs(b.maxX - (20 - d)) <= tol, `loop ${w} X inset matches ${d}`)
  }

  // Hole-in-square: outer square shrinks inward, inner 8x8 hole expands outward
  const holeRes = offsetLayersCpu([holeSquare], synthOpts)
  const hLy = holeRes.layers[0]
  const hTol = hLy.grid.cellSize * 1.25
  for (let w = 0; w < 2; w++) {
    const ring = hLy.rings[w]
    const d = 0.42 * (0.5 + w)
    assert.equal(ring.polylines.length, 2, `hole-in-square loop ${w} produces 2 contours (outer + hole)`)
    const boxes = ring.polylines.map(p => {
      assertClosedPolyline(p, `hole-in-square loop ${w}`)
      return polyBounds(p)
    }).sort((a, b) => a.width - b.width)

    const innerBox = boxes[0]
    const outerBox = boxes[1]
    const expectedHoleSpan = 8 + 2 * d
    const expectedOuterSpan = 20 - 2 * d
    assert.ok(Math.abs(innerBox.width - expectedHoleSpan) <= hTol, `hole loop ${w} width ${innerBox.width.toFixed(3)} vs ${expectedHoleSpan.toFixed(3)}`)
    assert.ok(Math.abs(innerBox.height - expectedHoleSpan) <= hTol, `hole loop ${w} height ${innerBox.height.toFixed(3)} vs ${expectedHoleSpan.toFixed(3)}`)
    assert.ok(Math.abs(outerBox.width - expectedOuterSpan) <= hTol, `outer loop ${w} width ${outerBox.width.toFixed(3)} vs ${expectedOuterSpan.toFixed(3)}`)
    assert.ok(Math.abs(outerBox.height - expectedOuterSpan) <= hTol, `outer loop ${w} height ${outerBox.height.toFixed(3)} vs ${expectedOuterSpan.toFixed(3)}`)
  }
  ok(`[synthetic] 20x20 square (2 wall loops) & hole-in-square outer/inner offsets within grid tol (${tol.toFixed(3)} mm)`)
}

// ── 2. [voronoi] Medial-axis / Voronoi ridge on thin rectangle ───────────────────────────────────
const thinRect = [[0, 0], [4, 0], [4, 20], [0, 20]]
{
  const res = offsetLayersCpu([[thinRect]], { wallLoops: 2, lineWidth: 0.42, cellSize: 0.08 })
  const ly = res.layers[0]
  assert.ok(ly.voronoiCells.length > 20, `expected >20 Voronoi ridge cells, got ${ly.voronoiCells.length}`)

  // Inspect central section y in [4, 16] (away from the 45-degree corner bisectors):
  // every ridge cell should lie tightly along the medial axis x = 2.0 with inscribed radius ~ 2.0
  const spineCells = ly.voronoiCells.filter(c => c.y >= 4 && c.y <= 16)
  assert.ok(spineCells.length > 20, `expected >20 central spine ridge cells, got ${spineCells.length}`)
  let maxXErr = 0
  let maxRadErr = 0
  for (let i = 0; i < spineCells.length; i++) {
    const xErr = Math.abs(spineCells[i].x - 2.0)
    const rErr = Math.abs(spineCells[i].radius - 2.0)
    if (xErr > maxXErr) maxXErr = xErr
    if (rErr > maxRadErr) maxRadErr = rErr
  }
  const ridgeTol = ly.grid.cellSize * 2.0
  assert.ok(maxXErr <= ridgeTol, `medial axis max X error ${maxXErr.toFixed(3)} > ${ridgeTol.toFixed(3)}`)
  assert.ok(maxRadErr <= ridgeTol, `medial axis max radius error ${maxRadErr.toFixed(3)} > ${ridgeTol.toFixed(3)}`)
  ok(`[voronoi] thin 4x20 mm rectangle center skeleton (${spineCells.length} spine cells, maxXErr=${maxXErr.toFixed(3)} mm, maxRadErr=${maxRadErr.toFixed(3)} mm)`)
}

// ── 3. [slicer-integration] Real multi-pillar STL via createSlicer() ─────────────────────────────
const pillarTris = []
for (let gx = 0; gx < 2; gx++) {
  for (let gy = 0; gy < 2; gy++) {
    pillarTris.push(...boxTriangles(gx * 16, gy * 16, 0, 10, 10, 1.2))
  }
}
const pillarsStl = toSTL(pillarTris)
const paramsText = JSON.stringify({
  layer_height: 0.2,
  first_layer_height: 0.2,
  line_width: 0.42,
  wall_loops: 2,
  infill_density: 0.15,
  bed_width: 180,
  bed_depth: 180,
  printable_height: 180,
  skirt_loops: 0,
})
const kernel = await createSlicer()
const sliced = kernel.slice(pillarsStl, paramsText, () => {})
assert.ok(!sliced.error && sliced.layers.length > 0, `slice failed: ${sliced.error}`)

const slicedCpu = await generateOffsets({
  layers: sliced.layers,
  device: null,
  options: { wallLoops: 2, lineWidth: 0.42, cellSize: 0.15 },
})
{
  assert.equal(slicedCpu.stats.engine, 'cpu')
  assert.equal(slicedCpu.layers.length, sliced.layers.length)
  assert.ok(slicedCpu.stats.totalPolylines > 0, 'expected non-zero offset polylines')
  assert.ok(slicedCpu.stats.totalLengthMm > 0, 'expected positive offset polyline length')

  for (let l = 0; l < slicedCpu.layers.length; l++) {
    const contours = extractOuterContoursFromPaths(sliced.layers[l].paths)
    assert.ok(contours.length >= 4, `layer ${l} should extract >=4 pillar contours, got ${contours.length}`)
    const outLy = slicedCpu.layers[l]
    assert.equal(outLy.rings.length, 2)
    assert.ok(outLy.polylines.length >= 8, `layer ${l} should have >=8 offset polylines (4 pillars x 2 walls), got ${outLy.polylines.length}`)
    for (let i = 0; i < outLy.polylines.length; i++) {
      assertClosedPolyline(outLy.polylines[i], `sliced layer ${l} polyline ${i}`)
    }
  }
  ok(`[slicer-integration] 2x2 pillars (${sliced.layers.length} layers, ${slicedCpu.stats.totalPolylines} offset polylines, ${slicedCpu.stats.totalLengthMm.toFixed(1)} mm)`)
}

// ── 4. [fallback] Null device & failing fake device ──────────────────────────────────────────────
{
  const nullRes = await generateOffsets({
    layers: [[square20]],
    device: null,
    options: synthOpts,
  })
  assert.equal(nullRes.stats.engine, 'cpu')
  assert.ok(typeof nullRes.stats.reason === 'string' && nullRes.stats.reason.length > 0)
  assert.equal(nullRes.stats.totalPolylines, 2)

  const brokenDevice = {
    createShaderModule: () => { throw new Error('simulated WebGPU device lost') },
  }
  const failRes = await generateOffsets({
    layers: [[square20]],
    device: brokenDevice,
    options: synthOpts,
  })
  assert.equal(failRes.stats.engine, 'cpu')
  assert.match(failRes.stats.reason, /simulated WebGPU device lost/)
  assert.equal(failRes.stats.totalPolylines, nullRes.stats.totalPolylines)
  assert.ok(Math.abs(failRes.stats.totalLengthMm - nullRes.stats.totalLengthMm) < 1e-6)
  ok('[fallback] null device and failing fake device fall back cleanly to CPU with reason')
}

// ── 5. [gpu] Real WGSL compute shaders on Dawn WebGPU (if available) ─────────────────────────────
let device = null
try {
  const modPath = process.env.OFFSET_GPU_WEBGPU_PATH || process.env.CONTOUR_GPU_WEBGPU_PATH || 'webgpu'
  const mod = await import(modPath)
  Object.assign(globalThis, mod.globals ?? {})
  const gpu = mod.create([])
  globalThis.__offsetGpuInstance = gpu
  const adapter = await gpu.requestAdapter()
  if (adapter) device = await adapter.requestDevice()
} catch {
  device = null
}

if (!device) {
  skip('[gpu] no WebGPU device (set OFFSET_GPU_WEBGPU_PATH or install webgpu)')
} else {
  const offsetGpu = await makeOffsetGpu(device)
  const gpuSynth = await generateOffsets({
    layers: [[square20], holeSquare, [thinRect]],
    device,
    options: { ...synthOpts, offsetGpu },
  })
  assert.equal(gpuSynth.stats.engine, 'gpu')
  assert.equal(gpuSynth.stats.reason, null)
  assert.equal(gpuSynth.layers[0].polylines.length, 2)
  assert.equal(gpuSynth.layers[1].polylines.length, 4)
  assert.ok(gpuSynth.layers[2].voronoiCells.length > 20)

  const cpuSynth = await generateOffsets({
    layers: [[square20], holeSquare, [thinRect]],
    device: null,
    options: synthOpts,
  })
  const lenDiff = Math.abs(gpuSynth.stats.totalLengthMm - cpuSynth.stats.totalLengthMm) / Math.max(cpuSynth.stats.totalLengthMm, 1e-6)
  assert.ok(lenDiff < 1e-3, `GPU vs CPU synthetic length drift ${(lenDiff * 100).toFixed(4)}%`)

  const gpuSliced = await generateOffsets({
    layers: sliced.layers,
    device,
    options: { wallLoops: 2, lineWidth: 0.42, cellSize: 0.15, offsetGpu },
  })
  assert.equal(gpuSliced.stats.engine, 'gpu')
  const slicedDiff = Math.abs(gpuSliced.stats.totalLengthMm - slicedCpu.stats.totalLengthMm) / Math.max(slicedCpu.stats.totalLengthMm, 1e-6)
  assert.ok(slicedDiff < 1e-3, `GPU vs CPU sliced length drift ${(slicedDiff * 100).toFixed(4)}%`)

  offsetGpu.dispose()
  ok(`[gpu] synthetic (${gpuSynth.stats.gpuMs.toFixed(2)} ms, drift=${(lenDiff * 100).toFixed(4)}%), sliced (${gpuSliced.stats.gpuMs.toFixed(2)} ms, drift=${(slicedDiff * 100).toFixed(4)}%)`)
}

console.log(`test_offset_gpu: ${passed} checks passed, ${skipped} skipped`)
process.exit(0)
