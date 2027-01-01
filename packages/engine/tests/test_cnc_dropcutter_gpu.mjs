// GPU-accelerated CNC 3D Drop-Cutter heightfield tests (src/cnc_dropcutter_gpu.js + src/cnc_dropcutter_gpu_shaders.js):
//   [analytical] 2,256-triangle hemisphere dome with ball (R=3) and flat (R=3) endmills: matches analytical
//                contact height within tessellation tolerance and never gouges below the mesh surface
//   [bull]       bull-nose endmill (R=4, r=1.5) on a stepped block + sloped ramp: exact analytical step & slope parity
//   [fallback]   device: null and failing fake device fall back cleanly to CPU with reason
//   [gpu]        real WGSL compute shader parity on Dawn WebGPU (if available, otherwise skip cleanly)
//
// Run: node packages/engine/tests/test_cnc_dropcutter_gpu.mjs
import { strict as assert } from 'node:assert'
import {
  dropCutterCpu,
  makeCncDropCutterGpu,
  generateCncHeightfield,
} from '../src/cnc_dropcutter_gpu.js'

let passed = 0
let skipped = 0
const ok = (name) => { passed++; console.log('  ok', name) }
const skip = (name) => { skipped++; console.log('  skip', name) }

function pushTri(out, a, b, c) {
  out.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2])
}

function pushQuad(out, a, b, c, d) {
  pushTri(out, a, b, c)
  pushTri(out, a, c, d)
}

/**
 * Build a hemisphere dome mesh of radius `R` centered at (0, 0, 0), z >= 0.
 * rings=24, segs=48 -> 48 + 23 * 48 * 2 = 2,256 triangles.
 */
function buildHemisphereDome(radius, rings = 24, segs = 48) {
  const verts = []
  const apex = [0, 0, radius]
  const ringPt = (ri, si) => {
    const phi = (ri / rings) * (Math.PI / 2)
    const theta = (si / segs) * (Math.PI * 2)
    const r = radius * Math.sin(phi)
    return [r * Math.cos(theta), r * Math.sin(theta), radius * Math.cos(phi)]
  }

  for (let si = 0; si < segs; si++) {
    const sNext = (si + 1) % segs
    pushTri(verts, apex, ringPt(1, si), ringPt(1, sNext))
  }
  for (let ri = 1; ri < rings; ri++) {
    for (let si = 0; si < segs; si++) {
      const sNext = (si + 1) % segs
      const a = ringPt(ri, si)
      const b = ringPt(ri + 1, si)
      const c = ringPt(ri + 1, sNext)
      const d = ringPt(ri, sNext)
      pushQuad(verts, a, b, c, d)
    }
  }
  return new Float32Array(verts)
}

/**
 * Build a stepped block [0..10]x[0..10] at z=10 plus a sloped ramp [20..36]x[0..10] rising z = 0.5*(x-20).
 */
function buildStepAndRampMesh() {
  const verts = []
  // Stepped block top face z = 10, x in [0, 10], y in [0, 10]
  pushQuad(verts, [0, 0, 10], [10, 0, 10], [10, 10, 10], [0, 10, 10])
  // Vertical step wall at x = 10 from z = 0 to z = 10
  pushQuad(verts, [10, 0, 0], [10, 0, 10], [10, 10, 10], [10, 10, 0])
  // Sloped ramp x in [20, 36], y in [0, 10], z = 0.5 * (x - 20) (z from 0 to 8)
  pushQuad(verts, [20, 0, 0], [36, 0, 8], [36, 10, 8], [20, 10, 0])
  return new Float32Array(verts)
}

// ── 1. [analytical] Hemisphere dome (2,256 triangles) with ball & flat endmills ──────────────────
const DOME_R = 20
const TOOL_R = 3
const domePositions = buildHemisphereDome(DOME_R, 24, 48)
const domeTriCount = domePositions.length / 9
assert.ok(domeTriCount >= 2000, `expected >= 2000 dome triangles, got ${domeTriCount}`)

{
  const gridOpts = {
    toolRadius: TOOL_R,
    step: 1.0,
    originX: -24,
    originY: -24,
    gridW: 49,
    gridH: 49,
    zFloor: 0,
  }

  // Ball endmill (R = 3 mm)
  const ballRes = dropCutterCpu(domePositions, { ...gridOpts, toolType: 'ball' })
  // Inscribed radius of a (24-ring, 48-seg) tessellated hemisphere
  const DOME_R_IN = DOME_R * Math.cos(Math.PI / 48) * Math.cos(Math.PI / 48)
  let maxBallCapErr = 0
  let maxBallOver = 0
  for (let gy = 0; gy < ballRes.gridH; gy++) {
    const cy = ballRes.originY + gy * ballRes.stepY
    for (let gx = 0; gx < ballRes.gridW; gx++) {
      const cx = ballRes.originX + gx * ballRes.stepX
      const d = Math.hypot(cx, cy)
      let zAnalytic = 0
      if (d < DOME_R + TOOL_R) {
        zAnalytic = Math.max(0, Math.sqrt((DOME_R + TOOL_R) * (DOME_R + TOOL_R) - d * d) - TOOL_R)
      }
      let zInscribed = 0
      if (d < DOME_R_IN + TOOL_R) {
        zInscribed = Math.max(0, Math.sqrt((DOME_R_IN + TOOL_R) * (DOME_R_IN + TOOL_R) - d * d) - TOOL_R)
      }
      const zGot = ballRes.zGrid[gy * ballRes.gridW + gx]
      if (d <= DOME_R) {
        const err = Math.abs(zGot - zAnalytic)
        if (err > maxBallCapErr) maxBallCapErr = err
      }
      if (zGot - zAnalytic > maxBallOver) maxBallOver = zGot - zAnalytic
      assert.ok(zGot >= zInscribed - 1e-3, `ball dome at (${cx},${cy}) below inscribed sphere: ${zGot} < ${zInscribed}`)
    }
  }
  assert.ok(maxBallCapErr < 0.1, `ball dome cap max error ${maxBallCapErr.toFixed(4)} mm exceeded 0.1 mm`)
  assert.ok(maxBallOver < 1e-3, `ball dome overshot analytical sphere by ${maxBallOver.toFixed(5)} mm`)

  // Zero-gouge verification against every mesh vertex on a strided subset of grid points
  const vertCount = domePositions.length / 3
  for (let gy = 0; gy < ballRes.gridH; gy += 2) {
    const cy = ballRes.originY + gy * ballRes.stepY
    for (let gx = 0; gx < ballRes.gridW; gx += 2) {
      const cx = ballRes.originX + gx * ballRes.stepX
      const zGot = ballRes.zGrid[gy * ballRes.gridW + gx]
      for (let v = 0; v < vertCount; v++) {
        const vx = domePositions[v * 3]
        const vy = domePositions[v * 3 + 1]
        const vz = domePositions[v * 3 + 2]
        const d2 = (vx - cx) * (vx - cx) + (vy - cy) * (vy - cy)
        if (d2 <= TOOL_R * TOOL_R) {
          const minSafe = vz + Math.sqrt(Math.max(0, TOOL_R * TOOL_R - d2)) - TOOL_R
          assert.ok(zGot >= minSafe - 1e-4, `ball gouged vertex at (${cx},${cy}): zGot=${zGot} < minSafe=${minSafe}`)
        }
      }
    }
  }

  // Flat endmill (R = 3 mm)
  const flatRes = dropCutterCpu(domePositions, { ...gridOpts, toolType: 'flat' })
  let maxFlatCapErr = 0
  let maxFlatOver = 0
  for (let gy = 0; gy < flatRes.gridH; gy++) {
    const cy = flatRes.originY + gy * flatRes.stepY
    for (let gx = 0; gx < flatRes.gridW; gx++) {
      const cx = flatRes.originX + gx * flatRes.stepX
      const d = Math.hypot(cx, cy)
      const rClosest = Math.max(0, d - TOOL_R)
      let zAnalytic = 0
      if (rClosest < DOME_R) {
        zAnalytic = Math.sqrt(DOME_R * DOME_R - rClosest * rClosest)
      }
      let zInscribed = 0
      if (rClosest < DOME_R_IN) {
        zInscribed = Math.sqrt(DOME_R_IN * DOME_R_IN - rClosest * rClosest)
      }
      const zGot = flatRes.zGrid[gy * flatRes.gridW + gx]
      if (rClosest <= DOME_R - 1.5) {
        const err = Math.abs(zGot - zAnalytic)
        if (err > maxFlatCapErr) maxFlatCapErr = err
      }
      if (zGot - zAnalytic > maxFlatOver) maxFlatOver = zGot - zAnalytic
      assert.ok(zGot >= zInscribed - 1e-3, `flat dome at (${cx},${cy}) below inscribed sphere: ${zGot} < ${zInscribed}`)
    }
  }
  assert.ok(maxFlatCapErr < 0.15, `flat dome cap max error ${maxFlatCapErr.toFixed(4)} mm exceeded 0.15 mm`)
  assert.ok(maxFlatOver < 1e-3, `flat dome overshot analytical sphere by ${maxFlatOver.toFixed(5)} mm`)

  // Zero-gouge verification for flat endmill against every mesh vertex
  for (let gy = 0; gy < flatRes.gridH; gy += 2) {
    const cy = flatRes.originY + gy * flatRes.stepY
    for (let gx = 0; gx < flatRes.gridW; gx += 2) {
      const cx = flatRes.originX + gx * flatRes.stepX
      const zGot = flatRes.zGrid[gy * flatRes.gridW + gx]
      for (let v = 0; v < vertCount; v++) {
        const vx = domePositions[v * 3]
        const vy = domePositions[v * 3 + 1]
        const vz = domePositions[v * 3 + 2]
        const d2 = (vx - cx) * (vx - cx) + (vy - cy) * (vy - cy)
        if (d2 <= TOOL_R * TOOL_R) {
          assert.ok(zGot >= vz - 1e-4, `flat gouged vertex at (${cx},${cy}): zGot=${zGot} < vz=${vz}`)
        }
      }
    }
  }

  ok(`[analytical] ${domeTriCount}-tri hemisphere dome (R=${DOME_R}): ball capErr=${maxBallCapErr.toFixed(4)} mm, flat capErr=${maxFlatCapErr.toFixed(4)} mm, 0 gouges`)
}

// ── 2. [bull] Bull-nose endmill on stepped block + sloped ramp ───────────────────────────────────
const stepRampPositions = buildStepAndRampMesh()
{
  const R = 4.0
  const rCorner = 1.5
  const rFlat = R - rCorner
  const res = dropCutterCpu(stepRampPositions, {
    toolType: 'bull',
    toolRadius: R,
    cornerRadius: rCorner,
    stepX: 0.25,
    stepY: 1.0,
    originX: 0,
    originY: 0,
    gridW: 161,
    gridH: 11,
    zFloor: 0,
  })

  const gyMid = 5 // y = 5 (well inside [0, 10])
  // Verify step transition across x = 10 (y = 5)
  let maxStepErr = 0
  for (let gx = 0; gx <= 64; gx++) {
    const cx = res.originX + gx * res.stepX // 0 .. 16
    const zGot = res.zGrid[gyMid * res.gridW + gx]
    let zExpected = 0
    if (cx <= 10 + rFlat) {
      zExpected = 10
    } else if (cx < 10 + R) {
      const dr = (cx - 10) - rFlat
      zExpected = 10 + Math.sqrt(Math.max(0, rCorner * rCorner - dr * dr)) - rCorner
    }
    const err = Math.abs(zGot - zExpected)
    if (err > maxStepErr) maxStepErr = err
  }
  assert.ok(maxStepErr < 1e-4, `bull step max error ${maxStepErr.toFixed(6)} mm exceeded 1e-4 mm`)

  // Verify sloped ramp interior x in [24, 31], y = 5
  // Plane: z = 0.5 * (x - 20), unit normal n = (-1/sqrt(5), 0, 2/sqrt(5))
  const invSqrt5 = 1 / Math.sqrt(5)
  const nz = 2 * invSqrt5
  const hLen = invSqrt5
  let maxRampErr = 0
  for (let gx = 96; gx <= 124; gx++) {
    const cx = res.originX + gx * res.stepX // 24 .. 31
    const zGot = res.zGrid[gyMid * res.gridW + gx]
    const xContact = cx + rFlat + rCorner * hLen
    const zContact = 0.5 * (xContact - 20)
    const zExpected = zContact + rCorner * (nz - 1)
    const err = Math.abs(zGot - zExpected)
    if (err > maxRampErr) maxRampErr = err
  }
  assert.ok(maxRampErr < 1e-4, `bull ramp max error ${maxRampErr.toFixed(6)} mm exceeded 1e-4 mm`)
  ok(`[bull] bull-nose (R=${R}, r=${rCorner}) step maxErr=${maxStepErr.toExponential(2)} mm, ramp maxErr=${maxRampErr.toExponential(2)} mm`)
}

// ── 3. [fallback] Null device & failing fake device ──────────────────────────────────────────────
{
  const opts = { toolType: 'ball', toolRadius: 3, step: 2, originX: -22, originY: -22, gridW: 23, gridH: 23, zFloor: 0 }
  const nullRes = await generateCncHeightfield({
    positions: domePositions,
    options: opts,
    device: null,
  })
  assert.equal(nullRes.stats.engine, 'cpu')
  assert.ok(typeof nullRes.stats.reason === 'string' && nullRes.stats.reason.length > 0)
  assert.equal(nullRes.stats.triCount, domeTriCount)
  assert.equal(nullRes.stats.samples, 23 * 23)

  const brokenDevice = {
    createShaderModule: () => { throw new Error('simulated WebGPU device lost') },
  }
  const failRes = await generateCncHeightfield({
    positions: domePositions,
    options: opts,
    device: brokenDevice,
  })
  assert.equal(failRes.stats.engine, 'cpu')
  assert.match(failRes.stats.reason, /simulated WebGPU device lost/)
  assert.equal(failRes.zGrid.length, nullRes.zGrid.length)
  for (let i = 0; i < nullRes.zGrid.length; i++) {
    assert.equal(failRes.zGrid[i], nullRes.zGrid[i], `fallback sample ${i} diverged`)
  }
  ok('[fallback] null device and failing fake device fall back cleanly to CPU with reason')
}

// ── 4. [gpu] Real WGSL compute shader parity on Dawn WebGPU (if available) ───────────────────────
let device = null
try {
  const modPath = process.env.CNC_DROP_GPU_WEBGPU_PATH || process.env.CONTOUR_GPU_WEBGPU_PATH || 'webgpu'
  const mod = await import(modPath)
  Object.assign(globalThis, mod.globals ?? {})
  const gpu = mod.create([])
  globalThis.__cncDropGpuInstance = gpu
  const adapter = await gpu.requestAdapter()
  if (adapter) device = await adapter.requestDevice()
} catch {
  device = null
}

if (!device) {
  skip('[gpu] no WebGPU device (set CNC_DROP_GPU_WEBGPU_PATH or install webgpu)')
} else {
  const dropCutterGpu = await makeCncDropCutterGpu(device)
  const cases = [
    {
      label: 'ball-dome',
      positions: domePositions,
      options: { toolType: 'ball', toolRadius: 3, step: 1.0, originX: -24, originY: -24, gridW: 49, gridH: 49, zFloor: 0 },
    },
    {
      label: 'flat-dome',
      positions: domePositions,
      options: { toolType: 'flat', toolRadius: 3, step: 1.0, originX: -24, originY: -24, gridW: 49, gridH: 49, zFloor: 0 },
    },
    {
      label: 'bull-step-ramp',
      positions: stepRampPositions,
      options: { toolType: 'bull', toolRadius: 4, cornerRadius: 1.5, stepX: 0.5, stepY: 1.0, originX: 0, originY: 0, gridW: 81, gridH: 11, zFloor: 0 },
    },
  ]

  for (const tc of cases) {
    const cpuRes = await generateCncHeightfield({ positions: tc.positions, options: tc.options, device: null })
    const gpuRes = await generateCncHeightfield({ positions: tc.positions, options: tc.options, device, dropCutterGpu })
    assert.equal(gpuRes.stats.engine, 'gpu', `${tc.label} expected gpu engine`)
    assert.equal(gpuRes.stats.reason, null)
    assert.equal(gpuRes.zGrid.length, cpuRes.zGrid.length)
    let maxDiff = 0
    for (let i = 0; i < cpuRes.zGrid.length; i++) {
      const diff = Math.abs(gpuRes.zGrid[i] - cpuRes.zGrid[i])
      if (diff > maxDiff) maxDiff = diff
    }
    assert.ok(maxDiff < 1e-4, `${tc.label} GPU vs CPU max diff ${maxDiff} exceeded 1e-4 mm`)
  }
  dropCutterGpu.dispose()
  ok('[gpu] GPU matches CPU across ball, flat, and bull endmills on dome and step+ramp meshes')
}

console.log(`test_cnc_dropcutter_gpu: ${passed} checks passed, ${skipped} skipped`)
process.exit(0)
