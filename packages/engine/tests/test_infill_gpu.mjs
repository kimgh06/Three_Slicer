// GPU-accelerated parallel scanline infill line-polygon clipping (src/infill_gpu.js + src/infill_gpu_shaders.js):
//   [synthetic]          20x20 mm square with 15% rectilinear & grid infill: exact segment count, analytical length, boundary endpoints
//   [hole]               20x20 mm square with central 8x8 mm hole: segments split cleanly around hole (zero pass-through)
//   [patterns]           rectilinear (0°/90° alternating), grid (0°+90°), triangles (0°/60°/120°)
//   [slicer-integration] real 3x3 multi-pillar STL sliced by createSlicer(): positive infill coverage across all interior layers
//   [fallback]           device: null and failing fake device fall back cleanly to CPU with reason
//   [gpu]                real WGSL compute shader on Dawn WebGPU (if available, otherwise skip cleanly)
//
// Run: node packages/engine/tests/test_infill_gpu.mjs
import { strict as assert } from 'node:assert'
import createSlicer from '../src/slicer_core.js'
import {
  extractInfillRegionsFromPaths,
  clipInfillCpu,
  makeInfillGpu,
  generateInfill,
} from '../src/infill_gpu.js'

let passed = 0
let skipped = 0
const ok = (name) => { passed++; console.log('  ok', name) }
const skip = (name) => { skipped++; console.log('  skip', name) }

const EPS = 1e-4

function squarePoly(x0, y0, x1, y1, cw = false) {
  if (cw) {
    return [[x0, y0], [x0, y1], [x1, y1], [x1, y0]]
  }
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
}

function pointOnSquareBoundary(x, y, x0, y0, x1, y1, eps = EPS) {
  const onLeft = Math.abs(x - x0) <= eps && y >= y0 - eps && y <= y1 + eps
  const onRight = Math.abs(x - x1) <= eps && y >= y0 - eps && y <= y1 + eps
  const onBottom = Math.abs(y - y0) <= eps && x >= x0 - eps && x <= x1 + eps
  const onTop = Math.abs(y - y1) <= eps && x >= x0 - eps && x <= x1 + eps
  return onLeft || onRight || onBottom || onTop
}

function segmentEntersOpenBox(seg, bx0, by0, bx1, by1, eps = 1e-3) {
  // Sample midpoint and 1/4, 3/4 points; for axis-aligned or angled segments, also test parametric clip
  const dx = seg.x1 - seg.x0
  const dy = seg.y1 - seg.y0
  let t0 = 0
  let t1 = 1
  const clip = (p, q) => {
    if (Math.abs(p) < 1e-12) {
      return q >= 0
    }
    const r = q / p
    if (p < 0) {
      if (r > t1) return false
      if (r > t0) t0 = r
    } else {
      if (r < t0) return false
      if (r < t1) t1 = r
    }
    return true
  }
  const ix0 = bx0 + eps
  const iy0 = by0 + eps
  const ix1 = bx1 - eps
  const iy1 = by1 - eps
  if (!clip(-dx, seg.x0 - ix0)) return false
  if (!clip(dx, ix1 - seg.x0)) return false
  if (!clip(-dy, seg.y0 - iy0)) return false
  if (!clip(dy, iy1 - seg.y0)) return false
  return t1 - t0 > 1e-6
}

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

// ── 1. [synthetic] 20x20 mm square with 15% rectilinear and grid infill ──────────────────────────
{
  const sq = [squarePoly(0, 0, 20, 20)]
  // Rectilinear 15%, lineWidth 0.42 -> spacing = 0.42 / 0.15 = 2.8 mm
  // Half-step lines: (k + 0.5) * 2.8 in (0, 20) -> 1.4, 4.2, 7.0, 9.8, 12.6, 15.4, 18.2 (7 lines * 20 mm = 140 mm)
  const rect0 = clipInfillCpu(sq, { density: 0.15, lineWidth: 0.42, pattern: 'rectilinear', layerIndex: 0 })
  assert.equal(rect0.length, 7, `expected 7 rectilinear segments on 20x20 square, got ${rect0.length}`)
  let rectLen0 = 0
  for (const s of rect0) {
    assert.ok(Math.abs(s.y0 - s.y1) < EPS, 'layer 0 rectilinear segments must be horizontal (0°)')
    assert.ok(pointOnSquareBoundary(s.x0, s.y0, 0, 0, 20, 20), `start (${s.x0}, ${s.y0}) must lie on boundary`)
    assert.ok(pointOnSquareBoundary(s.x1, s.y1, 0, 0, 20, 20), `end (${s.x1}, ${s.y1}) must lie on boundary`)
    rectLen0 += Math.hypot(s.x1 - s.x0, s.y1 - s.y0)
  }
  assert.ok(Math.abs(rectLen0 - 140) < 1e-3, `expected 140 mm rectilinear length, got ${rectLen0}`)

  // Odd layer rotates to 90° (vertical)
  const rect1 = clipInfillCpu(sq, { density: 0.15, lineWidth: 0.42, pattern: 'rectilinear', layerIndex: 1 })
  assert.equal(rect1.length, 7, `expected 7 vertical rectilinear segments on layer 1, got ${rect1.length}`)
  for (const s of rect1) {
    assert.ok(Math.abs(s.x0 - s.x1) < EPS, 'layer 1 rectilinear segments must be vertical (90°)')
    assert.ok(pointOnSquareBoundary(s.x0, s.y0, 0, 0, 20, 20))
    assert.ok(pointOnSquareBoundary(s.x1, s.y1, 0, 0, 20, 20))
  }

  // Grid 15%, lineWidth 0.42 -> spacing = 2 * 0.42 / 0.15 = 5.6 mm
  // 0° lines at 2.8, 8.4, 14.0, 19.6 (4 lines) + 90° lines at -2.8, -8.4, -14.0, -19.6 -> x = 2.8, 8.4, 14.0, 19.6 (4 lines)
  // Total = 8 segments, total length = 8 * 20 = 160 mm
  const grid = clipInfillCpu(sq, { density: 0.15, lineWidth: 0.42, pattern: 'grid', layerIndex: 0 })
  assert.equal(grid.length, 8, `expected 8 grid segments on 20x20 square, got ${grid.length}`)
  let gridLen = 0
  for (const s of grid) {
    assert.ok(pointOnSquareBoundary(s.x0, s.y0, 0, 0, 20, 20), `grid start (${s.x0}, ${s.y0}) must lie on boundary`)
    assert.ok(pointOnSquareBoundary(s.x1, s.y1, 0, 0, 20, 20), `grid end (${s.x1}, ${s.y1}) must lie on boundary`)
    gridLen += Math.hypot(s.x1 - s.x0, s.y1 - s.y0)
  }
  assert.ok(Math.abs(gridLen - 160) < 1e-3, `expected 160 mm grid length, got ${gridLen}`)
  ok(`[synthetic] 20x20 square @ 15%: rectilinear=${rect0.length} segs (${rectLen0.toFixed(1)} mm), grid=${grid.length} segs (${gridLen.toFixed(1)} mm)`)
}

// ── 2. [hole] 20x20 mm square with central 8x8 mm hole [6..14] x [6..14] ─────────────────────────
{
  const outer = squarePoly(0, 0, 20, 20, false)
  const hole = squarePoly(6, 6, 14, 14, true)
  const polys = [outer, hole]

  // Rectilinear: lines at y = 1.4, 4.2 (1 seg each), y = 7.0, 9.8, 12.6 (2 segs each: [0,6] & [14,20]), y = 15.4, 18.2 (1 seg each)
  // Total = 2 + 6 + 2 = 10 segments, total length = 4 * 20 + 3 * (6 + 6) = 80 + 36 = 116 mm
  const rectHole = clipInfillCpu(polys, { density: 0.15, lineWidth: 0.42, pattern: 'rectilinear', layerIndex: 0 })
  assert.equal(rectHole.length, 10, `expected 10 split segments around hole, got ${rectHole.length}`)
  let rectHoleLen = 0
  for (const s of rectHole) {
    assert.ok(!segmentEntersOpenBox(s, 6, 6, 14, 14), `segment (${s.x0},${s.y0})->(${s.x1},${s.y1}) passed through hole`)
    rectHoleLen += Math.hypot(s.x1 - s.x0, s.y1 - s.y0)
  }
  assert.ok(Math.abs(rectHoleLen - 116) < 1e-3, `expected 116 mm length around hole, got ${rectHoleLen}`)

  // Also verify triangles pattern never passes through the hole
  const triHole = clipInfillCpu(polys, { density: 0.2, lineWidth: 0.42, pattern: 'triangles', layerIndex: 0 })
  assert.ok(triHole.length > 0)
  for (const s of triHole) {
    assert.ok(!segmentEntersOpenBox(s, 6, 6, 14, 14), `triangle segment (${s.x0},${s.y0})->(${s.x1},${s.y1}) passed through hole`)
  }
  ok(`[hole] 20x20 with 8x8 hole: rectilinear=${rectHole.length} segs (${rectHoleLen.toFixed(1)} mm), triangles=${triHole.length} segs, 0 hole crossings`)
}

// ── 3. [patterns] Verify rectilinear, grid, and triangles across multi-layer batch ───────────────
{
  const sq = [squarePoly(0, 0, 20, 20)]
  const multi = [sq, sq, sq, sq]
  for (const pattern of ['rectilinear', 'grid', 'triangles']) {
    const res = await generateInfill({
      layers: multi,
      device: null,
      options: { density: 0.2, lineWidth: 0.42, pattern },
    })
    assert.equal(res.stats.engine, 'cpu')
    assert.equal(res.layers.length, 4)
    assert.ok(res.stats.totalSegments > 0, `${pattern} must produce segments`)
    assert.ok(res.stats.totalLengthMm > 0, `${pattern} must have positive length`)
    for (let l = 0; l < 4; l++) {
      assert.ok(res.layers[l].segments.length > 0, `${pattern} layer ${l} must have segments`)
      for (const s of res.layers[l].segments) {
        assert.ok(pointOnSquareBoundary(s.x0, s.y0, 0, 0, 20, 20), `${pattern} endpoint outside boundary`)
        assert.ok(pointOnSquareBoundary(s.x1, s.y1, 0, 0, 20, 20), `${pattern} endpoint outside boundary`)
      }
    }
  }
  ok('[patterns] rectilinear, grid, and triangles all produce valid boundary-clipped segments')
}

// ── 4. [slicer-integration] Real 3x3 multi-pillar STL via createSlicer() ─────────────────────────
const pillarTris = []
for (let gx = 0; gx < 3; gx++) {
  for (let gy = 0; gy < 3; gy++) {
    pillarTris.push(...boxTriangles(gx * 25, gy * 25, 0, 12, 12, 3))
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

const slicedCpu = await generateInfill({
  layers: sliced.layers,
  device: null,
  options: { density: 0.15, lineWidth: 0.42, pattern: 'rectilinear' },
})
{
  assert.equal(slicedCpu.layers.length, sliced.layers.length)
  assert.ok(slicedCpu.stats.totalSegments > 0)
  assert.ok(slicedCpu.stats.totalLengthMm > 0)
  for (let l = 0; l < sliced.layers.length; l++) {
    const regions = extractInfillRegionsFromPaths(sliced.layers[l].paths)
    assert.equal(regions.length, 9, `layer ${l} should extract 9 innermost pillar wall loops, got ${regions.length}`)
    assert.ok(slicedCpu.layers[l].segments.length >= 27, `layer ${l} should have >=27 infill segments across 9 pillars, got ${slicedCpu.layers[l].segments.length}`)
    assert.ok(slicedCpu.layers[l].totalLengthMm > 100, `layer ${l} should have >100 mm infill, got ${slicedCpu.layers[l].totalLengthMm.toFixed(1)}`)
  }
  ok(`[slicer-integration] 3x3 pillars (${sliced.layers.length} layers): ${slicedCpu.stats.totalSegments} segs, ${slicedCpu.stats.totalLengthMm.toFixed(1)} mm total infill`)
}

// ── 5. [fallback] Null device & failing fake device ──────────────────────────────────────────────
{
  const sq = [squarePoly(0, 0, 20, 20)]
  const nullRes = await generateInfill({
    layers: [sq, sq],
    device: null,
    options: { density: 0.15, lineWidth: 0.42, pattern: 'grid' },
  })
  assert.equal(nullRes.stats.engine, 'cpu')
  assert.ok(typeof nullRes.stats.reason === 'string' && nullRes.stats.reason.length > 0)

  const brokenDevice = {
    createShaderModule: () => { throw new Error('simulated WebGPU device lost') },
  }
  const failRes = await generateInfill({
    layers: [sq, sq],
    device: brokenDevice,
    options: { density: 0.15, lineWidth: 0.42, pattern: 'grid' },
  })
  assert.equal(failRes.stats.engine, 'cpu')
  assert.match(failRes.stats.reason, /simulated WebGPU device lost/)
  assert.equal(failRes.stats.totalSegments, nullRes.stats.totalSegments)
  assert.ok(Math.abs(failRes.stats.totalLengthMm - nullRes.stats.totalLengthMm) < 1e-9)
  ok('[fallback] null device and failing fake device fall back cleanly to CPU with reason')
}

// ── 6. [gpu] Real WGSL compute shader on Dawn WebGPU (if available) ──────────────────────────────
let device = null
try {
  const modPath = process.env.INFILL_GPU_WEBGPU_PATH || process.env.CONTOUR_GPU_WEBGPU_PATH || 'webgpu'
  const mod = await import(modPath)
  Object.assign(globalThis, mod.globals ?? {})
  const gpu = mod.create([])
  globalThis.__infillGpuInstance = gpu
  const adapter = await gpu.requestAdapter()
  if (adapter) device = await adapter.requestDevice()
} catch {
  device = null
}

if (!device) {
  skip('[gpu] no WebGPU device (set INFILL_GPU_WEBGPU_PATH or install webgpu)')
} else {
  const infillGpu = await makeInfillGpu(device)
  for (const pattern of ['rectilinear', 'grid', 'triangles']) {
    const cpuRes = await generateInfill({
      layers: sliced.layers,
      device: null,
      options: { density: 0.15, lineWidth: 0.42, pattern },
    })
    const gpuRes = await generateInfill({
      layers: sliced.layers,
      device,
      options: { density: 0.15, lineWidth: 0.42, pattern, infillGpu },
    })
    assert.equal(gpuRes.stats.engine, 'gpu')
    assert.equal(gpuRes.stats.reason, null)
    assert.equal(gpuRes.stats.totalSegments, cpuRes.stats.totalSegments, `GPU vs CPU segment count mismatch for ${pattern}`)
    const relDiff = Math.abs(gpuRes.stats.totalLengthMm - cpuRes.stats.totalLengthMm) / Math.max(cpuRes.stats.totalLengthMm, 1e-6)
    assert.ok(relDiff < 1e-4, `GPU vs CPU length drift for ${pattern}: ${relDiff}`)
  }
  infillGpu.dispose()
  ok('[gpu] GPU matches CPU across rectilinear, grid, and triangles on sliced 3x3 pillars')
}

console.log(`test_infill_gpu: ${passed} checks passed, ${skipped} skipped`)
process.exit(0)
