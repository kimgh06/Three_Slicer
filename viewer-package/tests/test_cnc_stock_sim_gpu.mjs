// GPU-accelerated 2.5D CNC stock removal simulation tests:
//   [parity]   Synthetic flat-endmill pocket, ball-endmill ramp, bull-nose & vbit grooves
//              (plus drill plunge & travel skip): verify CPU fallback matches cnc_stock_sim.js (maxAbsDiff < 1e-5)
//   [fallback] device: null and failing fake device fall back cleanly to CPU with reason
//   [gpu]      Real WGSL compute shaders on Dawn WebGPU if available (CNC_SIM_GPU_WEBGPU_PATH or webgpu), else skip cleanly
//
// Run: node viewer-package/tests/test_cnc_stock_sim_gpu.mjs
import { strict as assert } from 'node:assert'
import { ROLE } from '../src/core/toolpath_encoding.js'
import {
  createStockHeightfield,
  rasterizeTrianglesToHeightfield,
  carveMove,
  computeComparisonColors,
} from '../src/core/cnc_stock_sim.js'
import {
  makeCncStockSimGpu,
  simulateCncStock,
} from '../src/core/cnc_stock_sim_gpu.js'

let passed = 0
let skipped = 0
const ok = (name) => { passed++; console.log('  ok', name) }
const skip = (name) => { skipped++; console.log('  skip', name) }

function maxAbsDiff(a, b) {
  assert.equal(a.length, b.length, `length mismatch: ${a.length} vs ${b.length}`)
  let worst = 0
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i])
    if (d > worst) worst = d
  }
  return worst
}

function buildScenario() {
  const stockBox = { min: [0, 0, 0], max: [60, 40, 20] }
  const maxDim = 61

  // Reference heightfield + modelZ surface (flat deck at z=12 over x=[5,55], y=[5,35])
  const refHf = createStockHeightfield(stockBox, maxDim)
  const modelTris = new Float32Array([
    5, 5, 12,   55, 5, 12,   55, 35, 12,
    5, 5, 12,   55, 35, 12,   5, 35, 12,
  ])
  rasterizeTrianglesToHeightfield(refHf, modelTris)

  const flatTool = { type: 'flat', diameter: 6 }
  const ballTool = { type: 'ball', diameter: 6 }
  const bullTool = { type: 'bull', diameter: 8, cornerRadius: 2 }
  const vbitTool = { type: 'vbit', diameter: 6, vAngle: 90 }
  const drillTool = { type: 'drill', diameter: 4, vAngle: 118 }

  const moves = [
    // Travel move (must be skipped!)
    { x0: 0, y0: 20, z0: 2, x1: 60, y1: 20, z1: 2, role: ROLE.TRAVEL, tool: flatTool },

    // 1. Flat-endmill rectangular pocket (3 parallel passes at z=12)
    { x0: 8, y0: 8, z0: 12, x1: 24, y1: 8, z1: 12, role: ROLE.CUT, tool: flatTool },
    { x0: 24, y0: 8, z0: 12, x1: 24, y1: 14, z1: 12, role: ROLE.CUT, tool: flatTool },
    { x0: 24, y0: 14, z0: 12, x1: 8, y1: 14, z1: 12, role: ROLE.CUT, tool: flatTool },

    // 2. Ball-endmill 3D ramp (z=18 down to z=9 across x=30..52, y=10)
    { x0: 30, y0: 10, z0: 18, x1: 52, y1: 10, z1: 9, role: ROLE.CUT, tool: ballTool },

    // 3. Bull-nose groove (sloped pass across y=24)
    { x0: 8, y0: 24, z0: 15, x1: 30, y1: 24, z1: 11, role: ROLE.CUT, tool: bullTool },

    // 4. V-bit engraving groove (across y=32)
    { x0: 10, y0: 32, z0: 14, x1: 48, y1: 32, z1: 14, role: ROLE.CUT, tool: vbitTool },

    // 5. Drill plunge at (45, 24)
    { x0: 45, y0: 24, z0: 20, x1: 45, y1: 24, z1: 8, role: ROLE.CUT, tool: drillTool },
  ]

  for (let i = 0; i < moves.length; i++) {
    carveMove(refHf, moves[i], 1)
  }
  const refColors = computeComparisonColors(refHf, 0.25)

  return {
    stockBox,
    maxDim,
    moves,
    modelZ: new Float32Array(refHf.modelZ),
    refHf,
    refColors,
  }
}

const scenario = buildScenario()

// ── 1. [parity] CPU fallback matches cnc_stock_sim.js exactly ────────────────────────────────────
{
  const res = await simulateCncStock({
    stockBox: scenario.stockBox,
    moves: scenario.moves,
    maxDim: scenario.maxDim,
    modelZ: scenario.modelZ,
    tolerance: 0.25,
    device: null,
  })

  assert.equal(res.gridW, scenario.refHf.nx)
  assert.equal(res.gridH, scenario.refHf.ny)
  assert.equal(res.stats.engine, 'cpu')
  assert.equal(res.stats.cells, scenario.refHf.nx * scenario.refHf.ny)
  assert.equal(res.stats.moveCount, scenario.moves.length)

  const zDiff = maxAbsDiff(res.zGrid, scenario.refHf.zGrid)
  assert.ok(zDiff < 1e-5, `expected zGrid maxAbsDiff < 1e-5, got ${zDiff}`)

  const colorDiff = maxAbsDiff(res.colors, scenario.refColors)
  assert.ok(colorDiff < 1e-5, `expected colors maxAbsDiff < 1e-5, got ${colorDiff}`)

  // Sanity check that carving actually removed stock in each tool region
  const flatIdx = 8 * res.gridW + 16
  assert.ok(Math.abs(res.zGrid[flatIdx] - 12) < 1e-4, 'flat pocket should reach z=12')
  const drillIdx = 24 * res.gridW + 45
  assert.ok(Math.abs(res.zGrid[drillIdx] - 8) < 1e-4, 'drill plunge should reach z=8')

  ok(`[parity] flat pocket, ball ramp, bull-nose, vbit & drill match cnc_stock_sim.js (maxAbsDiff=${zDiff.toExponential(2)})`)
}

// ── 2. [fallback] Null device and failing fake device fall back cleanly to CPU with reason ───────
{
  const nullRes = await simulateCncStock({
    stockBox: scenario.stockBox,
    moves: scenario.moves,
    maxDim: scenario.maxDim,
    modelZ: scenario.modelZ,
    device: null,
  })
  assert.equal(nullRes.stats.engine, 'cpu')
  assert.equal(nullRes.stats.gpuMs, null)
  assert.ok(typeof nullRes.stats.reason === 'string' && nullRes.stats.reason.length > 0)

  const brokenDevice = {
    createShaderModule: () => { throw new Error('simulated WebGPU device lost') },
  }
  const failRes = await simulateCncStock({
    stockBox: scenario.stockBox,
    moves: scenario.moves,
    maxDim: scenario.maxDim,
    modelZ: scenario.modelZ,
    device: brokenDevice,
  })
  assert.equal(failRes.stats.engine, 'cpu')
  assert.equal(failRes.stats.gpuMs, null)
  assert.match(failRes.stats.reason, /simulated WebGPU device lost/)
  assert.ok(maxAbsDiff(failRes.zGrid, scenario.refHf.zGrid) < 1e-5)

  ok('[fallback] device: null and failing fake device fall back cleanly to CPU with reason')
}

// ── 3. [gpu] Real WGSL compute shader parity on Dawn WebGPU (if available) ───────────────────────
let device = null
try {
  const modPath = process.env.CNC_SIM_GPU_WEBGPU_PATH || process.env.CONTOUR_GPU_WEBGPU_PATH || 'webgpu'
  const mod = await import(modPath)
  Object.assign(globalThis, mod.globals ?? {})
  const gpu = mod.create([])
  globalThis.__cncSimGpuInstance = gpu
  const adapter = await gpu.requestAdapter()
  if (adapter) device = await adapter.requestDevice()
} catch {
  device = null
}

if (!device) {
  skip('[gpu] no WebGPU device (set CNC_SIM_GPU_WEBGPU_PATH or install webgpu)')
} else {
  const simGpu = await makeCncStockSimGpu(device)
  try {
    // (a) One-shot simulateCncStock via simGpu
    const gpuRes = await simulateCncStock({
      stockBox: scenario.stockBox,
      moves: scenario.moves,
      maxDim: scenario.maxDim,
      modelZ: scenario.modelZ,
      tolerance: 0.25,
      simGpu,
    })
    assert.equal(gpuRes.stats.engine, 'gpu')
    assert.equal(gpuRes.stats.reason, null)
    assert.equal(gpuRes.stats.cells, scenario.refHf.nx * scenario.refHf.ny)
    assert.equal(gpuRes.stats.moveCount, scenario.moves.length)
    assert.ok(typeof gpuRes.stats.gpuMs === 'number' && gpuRes.stats.gpuMs >= 0)

    const zDiff = maxAbsDiff(gpuRes.zGrid, scenario.refHf.zGrid)
    assert.ok(zDiff < 1e-4, `GPU zGrid maxAbsDiff expected < 1e-4, got ${zDiff}`)

    const colorDiff = maxAbsDiff(gpuRes.colors, scenario.refColors)
    assert.ok(colorDiff < 1e-4, `GPU colors maxAbsDiff expected < 1e-4, got ${colorDiff}`)

    // (b) Incremental resident session test: split moves into two batches
    const session = simGpu.createSession({
      stockBox: scenario.stockBox,
      gridW: scenario.refHf.nx,
      gridH: scenario.refHf.ny,
      modelZ: scenario.modelZ,
    })
    try {
      await session.carveMoves(scenario.moves.slice(0, 4))
      await session.carveMoves(scenario.moves.slice(4))
      const incHf = await session.readHeightfield()
      const incDiff = maxAbsDiff(incHf.zGrid, scenario.refHf.zGrid)
      assert.ok(incDiff < 1e-4, `Incremental GPU session maxAbsDiff expected < 1e-4, got ${incDiff}`)
      const incColors = await session.compareColors(0.25)
      assert.ok(maxAbsDiff(incColors, scenario.refColors) < 1e-4)
    } finally {
      session.dispose()
    }

    ok(`[gpu] real WebGPU parity matches cnc_stock_sim.js (maxAbsDiff=${zDiff.toExponential(2)}, gpuMs=${gpuRes.stats.gpuMs.toFixed(2)})`)
  } finally {
    simGpu.dispose()
  }
}

console.log(`test_cnc_stock_sim_gpu: ${passed} checks passed, ${skipped} skipped`)
process.exit(0)
