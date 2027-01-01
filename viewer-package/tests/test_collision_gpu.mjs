// GPU-accelerated exact 13-axis SAT Triangle-AABB collision detection tests:
//   [sat]       Exact SAT edge cases (inside, edge-only pierce, face-crossing, outside, edge-cross separating axis)
//   [multi-box] Multi-box sweep against a 12-triangle cube mesh + verifying hitBoxes & boxHits
//   [fallback]  device: null and failing fake device fall back cleanly to CPU with reason
//   [gpu]       Real WGSL compute shader on Dawn WebGPU (if available, otherwise skip cleanly)
//
// Run: node viewer-package/tests/test_collision_gpu.mjs
import { strict as assert } from 'node:assert'
import {
  testTrianglesAgainstBoxesCpu,
  makeCollisionGpu,
  testTrianglesAgainstBoxes,
} from '../src/core/collision_gpu.js'

let passed = 0
let skipped = 0
const ok = (name) => { passed++; console.log('  ok', name) }
const skip = (name) => { skipped++; console.log('  skip', name) }

function unitCubeMesh(ox, oy, oz, sx, sy, sz) {
  const corners = [
    [ox, oy, oz],
    [ox + sx, oy, oz],
    [ox + sx, oy + sy, oz],
    [ox, oy + sy, oz],
    [ox, oy, oz + sz],
    [ox + sx, oy, oz + sz],
    [ox + sx, oy + sy, oz + sz],
    [ox, oy + sy, oz + sz],
  ]
  const faces = [
    [0, 2, 1], [0, 3, 2],
    [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4],
    [1, 2, 6], [1, 6, 5],
    [2, 3, 7], [2, 7, 6],
    [3, 0, 4], [3, 4, 7],
  ]
  const out = new Float32Array(faces.length * 9)
  let ptr = 0
  for (const [a, b, c] of faces) {
    out[ptr++] = corners[a][0]; out[ptr++] = corners[a][1]; out[ptr++] = corners[a][2]
    out[ptr++] = corners[b][0]; out[ptr++] = corners[b][1]; out[ptr++] = corners[b][2]
    out[ptr++] = corners[c][0]; out[ptr++] = corners[c][1]; out[ptr++] = corners[c][2]
  }
  return out
}

// ── 1. [sat] Exact 13-axis SAT edge cases ────────────────────────────────────────────────────────
{
  // Unit box centered at origin: [-1, 1]^3
  const unitBox = [{ center: [0, 0, 0], halfExtents: [1, 1, 1] }]

  // (a) Triangle fully inside box
  const triInside = new Float32Array([
    -0.5, -0.5, 0.0,
     0.5, -0.5, 0.0,
     0.0,  0.5, 0.0,
  ])
  const resInside = testTrianglesAgainstBoxesCpu(triInside, unitBox)
  assert.equal(resInside.totalHits, 1, 'triangle fully inside box must hit')
  assert.equal(resInside.boxHits[0], 1)

  // (b) Triangle piercing box without any vertex inside (classic edge-only pierce!)
  // Edge from (-2, 0, 0) to (2, 0, 0) goes straight through origin; third vertex at (0, 5, 0) is outside.
  const triEdgePierce = new Float32Array([
    -2.0, 0.0, 0.0,
     2.0, 0.0, 0.0,
     0.0, 5.0, 0.0,
  ])
  const resEdgePierce = testTrianglesAgainstBoxesCpu(triEdgePierce, unitBox)
  assert.equal(resEdgePierce.totalHits, 1, 'edge-only pierce without vertices inside must hit')

  // (c) Large triangle whose interior crosses the box (no vertex AND no edge enters the box!)
  // Plane z = 0 with vertices far away in XY: (-10, -10, 0), (10, -10, 0), (0, 10, 0)
  const triFaceCross = new Float32Array([
    -10.0, -10.0, 0.0,
     10.0, -10.0, 0.0,
      0.0,  10.0, 0.0,
  ])
  const resFaceCross = testTrianglesAgainstBoxesCpu(triFaceCross, unitBox)
  assert.equal(resFaceCross.totalHits, 1, 'triangle face crossing box interior must hit')

  // (d) Triangle completely outside box (separated by box X face normal)
  const triOutside = new Float32Array([
    5.0, 0.0, 0.0,
    6.0, 0.0, 0.0,
    5.5, 1.0, 0.0,
  ])
  const resOutside = testTrianglesAgainstBoxesCpu(triOutside, unitBox)
  assert.equal(resOutside.totalHits, 0, 'disjoint triangle must not hit')
  assert.deepEqual(resOutside.hitBoxes, [])

  // (e) Triangle whose AABB overlaps the box, and whose plane intersects the box,
  //     but which is separated ONLY by one of the 9 edge cross-product axes:
  //     Plane z = 0 passes through the box center [-1, 1]^3; triangle lies near corner (+1, +1, 0):
  //     Vertices: (0.2, 2.0, 0), (2.0, 0.2, 0), (2.0, 2.0, 0).
  //     - Triangle AABB is [0.2, 2.0] x [0.2, 2.0] x [0, 0], which OVERLAPS [-1, 1]^3!
  //     - Triangle plane is z = 0, which PASSES RIGHT THROUGH the box center!
  //     - Edge from (0.2, 2.0, 0) to (2.0, 0.2, 0) lies on x + y = 2.2 > 2.0 (box corner is (1,1,0) -> x+y=2.0).
  //     - The ONLY separating axis is u_z x e0 = (-e0.y, e0.x, 0) = (1.8, 1.8, 0), one of the 9 edge cross products!
  const triCornerMiss = new Float32Array([
    0.2, 2.0, 0.0,
    2.0, 0.2, 0.0,
    2.0, 2.0, 0.0,
  ])
  const resCornerMiss = testTrianglesAgainstBoxesCpu(triCornerMiss, unitBox)
  assert.equal(resCornerMiss.totalHits, 0, 'rotated triangle near box corner must be separated by edge cross-product axis')

  // (f) Same geometry shifted inward by 0.3 so x + y = 1.9 < 2.0 -> now intersects box corner!
  const triCornerHit = new Float32Array([
    0.0, 1.9, 0.0,
    1.9, 0.0, 0.0,
    2.0, 2.0, 0.0,
  ])
  const resCornerHit = testTrianglesAgainstBoxesCpu(triCornerHit, unitBox)
  assert.equal(resCornerHit.totalHits, 1, 'shifted triangle crossing box corner must hit')

  // (g) Triangle separated ONLY by its own face normal (AABB overlaps box, e.g. diagonal plane x+y+z = 3.5 > 3.0)
  //     Vertices: (3.5, 0, 0), (0, 3.5, 0), (0, 0, 3.5) -> AABB [0, 3.5]^3 overlaps [-1, 1]^3,
  //     but plane x+y+z = 3.5 misses box corner (1,1,1) where x+y+z = 3.0.
  const triPlaneMiss = new Float32Array([
    3.5, 0.0, 0.0,
    0.0, 3.5, 0.0,
    0.0, 0.0, 3.5,
  ])
  const resPlaneMiss = testTrianglesAgainstBoxesCpu(triPlaneMiss, unitBox)
  assert.equal(resPlaneMiss.totalHits, 0, 'triangle separated only by its own face normal must not hit')

  ok('[sat] exact 13-axis SAT edge cases (inside, edge-pierce, face-cross, outside, edge-cross sep, plane sep)')
}

// ── 2. [multi-box] Multi-box sweep against a 12-triangle cube mesh ───────────────────────────────
const cubePositions = unitCubeMesh(0, 0, 0, 10, 10, 10)
const sweepBoxes = [
  // Box 0: encloses entire cube -> hits all 12 triangles
  { min: [-1, -1, -1], max: [11, 11, 11] },
  // Box 1: completely outside cube -> 0 hits
  { min: [20, 20, 20], max: [25, 25, 25] },
  // Box 2: strictly inside hollow interior of cube [2,8]^3 -> hits 0 surface triangles
  { min: [2, 2, 2], max: [8, 8, 8] },
  // Box 3: intersects only the bottom face (z = 0) interior -> hits the 2 bottom triangles
  { min: [2, 2, -1], max: [8, 8, 1] },
  // Box 4: straddles corner (0, 0, 0) -> hits faces meeting at (0,0,0)
  { center: [0, 0, 0], halfExtents: [0.5, 0.5, 0.5] },
]
{
  const res = testTrianglesAgainstBoxesCpu(cubePositions, sweepBoxes)
  assert.equal(res.boxHits.length, 5)
  assert.equal(res.boxHits[0], 12, 'enclosing box must hit all 12 cube triangles')
  assert.equal(res.boxHits[1], 0, 'disjoint box must hit 0 triangles')
  assert.equal(res.boxHits[2], 0, 'interior hollow box must hit 0 surface triangles')
  assert.equal(res.boxHits[3], 2, 'bottom-face box must hit exactly 2 bottom triangles')
  assert.ok(res.boxHits[4] >= 3 && res.boxHits[4] <= 6, `corner box hit count expected in [3..6], got ${res.boxHits[4]}`)
  const expectedTotal = res.boxHits[0] + res.boxHits[1] + res.boxHits[2] + res.boxHits[3] + res.boxHits[4]
  assert.equal(res.totalHits, expectedTotal)
  assert.deepEqual(res.hitBoxes, [0, 3, 4])
  ok(`[multi-box] 12-tri cube x 5 boxes: boxHits=[${Array.from(res.boxHits).join(',')}], hitBoxes=[${res.hitBoxes.join(',')}]`)
}

// ── 3. [fallback] Null device & failing fake device ──────────────────────────────────────────────
{
  const nullRes = await testTrianglesAgainstBoxes({
    positions: cubePositions,
    boxes: sweepBoxes,
    device: null,
  })
  assert.equal(nullRes.stats.engine, 'cpu')
  assert.equal(nullRes.stats.triCount, 12)
  assert.equal(nullRes.stats.boxCount, 5)
  assert.equal(nullRes.stats.gpuMs, null)
  assert.ok(typeof nullRes.stats.reason === 'string' && nullRes.stats.reason.length > 0)

  const brokenDevice = {
    createShaderModule: () => { throw new Error('simulated WebGPU device lost') },
  }
  const failRes = await testTrianglesAgainstBoxes({
    positions: cubePositions,
    boxes: sweepBoxes,
    device: brokenDevice,
  })
  assert.equal(failRes.stats.engine, 'cpu')
  assert.match(failRes.stats.reason, /simulated WebGPU device lost/)
  assert.deepEqual(Array.from(failRes.boxHits), Array.from(nullRes.boxHits))
  assert.equal(failRes.totalHits, nullRes.totalHits)
  assert.deepEqual(failRes.hitBoxes, nullRes.hitBoxes)
  ok('[fallback] null device and failing fake device fall back cleanly to CPU with reason')
}

// ── 4. [gpu] Real WGSL compute shader on Dawn WebGPU (if available) ──────────────────────────────
let device = null
try {
  const modPath = process.env.COLLISION_GPU_WEBGPU_PATH || process.env.CONTOUR_GPU_WEBGPU_PATH || 'webgpu'
  const mod = await import(modPath)
  Object.assign(globalThis, mod.globals ?? {})
  const gpu = mod.create([])
  globalThis.__collisionGpuInstance = gpu
  const adapter = await gpu.requestAdapter()
  if (adapter) device = await adapter.requestDevice()
} catch {
  device = null
}

if (!device) {
  skip('[gpu] no WebGPU device (set COLLISION_GPU_WEBGPU_PATH or install webgpu)')
} else {
  const collisionGpu = await makeCollisionGpu(device)
  try {
    // One-shot test via testTrianglesAgainstBoxes
    const cpuRes = testTrianglesAgainstBoxesCpu(cubePositions, sweepBoxes)
    const gpuRes = await testTrianglesAgainstBoxes({
      positions: cubePositions,
      boxes: sweepBoxes,
      collisionGpu,
    })
    assert.equal(gpuRes.stats.engine, 'gpu')
    assert.equal(gpuRes.stats.reason, null)
    assert.equal(gpuRes.stats.triCount, 12)
    assert.equal(gpuRes.stats.boxCount, 5)
    assert.ok(typeof gpuRes.stats.gpuMs === 'number' && gpuRes.stats.gpuMs >= 0)
    assert.deepEqual(Array.from(gpuRes.boxHits), Array.from(cpuRes.boxHits))
    assert.equal(gpuRes.totalHits, cpuRes.totalHits)
    assert.deepEqual(gpuRes.hitBoxes, cpuRes.hitBoxes)

    // Resident mesh test: upload once, run multiple sweeps (including edge-case SAT triangles)
    const satPositions = new Float32Array([
      // Inside
      -0.5, -0.5, 0.0,   0.5, -0.5, 0.0,   0.0, 0.5, 0.0,
      // Edge pierce
      -2.0,  0.0, 0.0,   2.0,  0.0, 0.0,   0.0, 5.0, 0.0,
      // Face cross
      -10.0, -10.0, 0.0, 10.0, -10.0, 0.0, 0.0, 10.0, 0.0,
      // Outside
       5.0,  0.0, 0.0,   6.0,  0.0, 0.0,   5.5, 1.0, 0.0,
      // Corner miss (edge cross-product separating axis)
       0.2,  2.0, 0.0,   2.0,  0.2, 0.0,   2.0, 2.0, 0.0,
      // Corner hit
       0.0,  1.9, 0.0,   1.9,  0.0, 0.0,   2.0, 2.0, 0.0,
      // Plane miss (triangle normal separating axis)
       3.5,  0.0, 0.0,   0.0,  3.5, 0.0,   0.0, 0.0, 3.5,
    ])
    const satBoxes = [
      { center: [0, 0, 0], halfExtents: [1, 1, 1] },
      { center: [5.5, 0.5, 0], halfExtents: [0.6, 0.6, 0.6] },
    ]
    const resident = collisionGpu.uploadMesh(satPositions)
    try {
      assert.equal(resident.triCount, 7)
      const satCpu = testTrianglesAgainstBoxesCpu(satPositions, satBoxes)
      const satGpu = await resident.testBoxes(satBoxes)
      assert.deepEqual(Array.from(satGpu.boxHits), Array.from(satCpu.boxHits))
      assert.equal(satGpu.totalHits, satCpu.totalHits)
      assert.deepEqual(satGpu.hitBoxes, satCpu.hitBoxes)

      // Second sweep on the same resident mesh with different boxes
      const satBoxes2 = [{ center: [0, 0, 0], halfExtents: [0.25, 0.25, 0.25] }]
      const satCpu2 = testTrianglesAgainstBoxesCpu(satPositions, satBoxes2)
      const satGpu2 = await resident.testBoxes(satBoxes2)
      assert.deepEqual(Array.from(satGpu2.boxHits), Array.from(satCpu2.boxHits))
      assert.equal(satGpu2.totalHits, satCpu2.totalHits)
    } finally {
      resident.dispose()
    }
    ok('[gpu] GPU matches CPU exactly on cube sweep and resident SAT edge-case sweeps')
  } finally {
    collisionGpu.dispose()
  }
}

console.log(`test_collision_gpu: ${passed} checks passed, ${skipped} skipped`)
process.exit(0)
