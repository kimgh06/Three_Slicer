import assert from 'node:assert'
import { STRIDE, ROLE, encodeRole } from '../src/core/toolpath_encoding.js'
import {
  createStockHeightfield,
  resetStockHeightfield,
  rasterizeTrianglesToHeightfield,
  toolProfileOffsetZ,
  carveMove,
  extractCncMoves,
  sampleMoveAtDistance,
  computeComparisonColors,
  computeSimStats,
} from '../src/core/cnc_stock_sim.js'

const near = (a, b, eps = 1e-4) => Math.abs(a - b) <= eps

// 1. Heightfield creation & reset
const stockBox = { min: [0, 0, 0], max: [40, 20, 20] }
const hf = createStockHeightfield(stockBox, 41)
assert.strictEqual(hf.nx, 41)
assert.strictEqual(hf.ny, 21)
assert.ok(near(hf.stepX, 1))
assert.ok(near(hf.stepY, 1))
assert.strictEqual(hf.zGrid.length, 41 * 21)
assert.strictEqual(hf.modelZ.length, 41 * 21)
assert.strictEqual(hf.touched.length, 41 * 21)
assert.strictEqual(hf.zGrid[0], 20)
assert.strictEqual(hf.modelZ[0], 0)
assert.strictEqual(hf.touched[0], 0)

// 2. Rasterize triangles into modelZ
// Flat square at z=15 over x=[10,30], y=[5,15]
const verts = new Float32Array([
  10, 5, 15,   30, 5, 15,   30, 15, 15,
  10, 5, 15,   30, 15, 15,  10, 15, 15,
])
rasterizeTrianglesToHeightfield(hf, verts)
const insideIdx = 10 * hf.nx + 20 // (x=20, y=10)
const outsideIdx = 2 * hf.nx + 2 // (x=2, y=2)
assert.ok(near(hf.modelZ[insideIdx], 15))
assert.ok(near(hf.modelZ[outsideIdx], 0))

// 3. Tool profiles
const flatTool = { type: 'flat', diameter: 6 }
assert.strictEqual(toolProfileOffsetZ(flatTool, 0), 0)
assert.strictEqual(toolProfileOffsetZ(flatTool, 3), 0)
assert.strictEqual(toolProfileOffsetZ(flatTool, 3.1), Infinity)

const ballTool = { type: 'ball', diameter: 6 }
assert.ok(near(toolProfileOffsetZ(ballTool, 0), 0))
assert.ok(near(toolProfileOffsetZ(ballTool, 3), 3))
assert.ok(near(toolProfileOffsetZ(ballTool, 1.5), 3 - Math.sqrt(9 - 2.25)))

const bullTool = { type: 'bull', diameter: 10, cornerRadius: 2 }
assert.ok(near(toolProfileOffsetZ(bullTool, 3), 0))
assert.ok(near(toolProfileOffsetZ(bullTool, 5), 2))

const vbitTool = { type: 'vbit', diameter: 6, vAngle: 90 }
assert.ok(near(toolProfileOffsetZ(vbitTool, 2), 2))

const drillTool = { type: 'drill', diameter: 6 }
assert.ok(near(toolProfileOffsetZ(drillTool, 1.5), 1.5 / Math.tan((118 * Math.PI) / 360)))

// 4. Carving moves (skipping TRAVEL, partial tEnd, full move)
carveMove(hf, {
  x0: 0, y0: 10, z0: 5,
  x1: 40, y1: 10, z1: 5,
  role: ROLE.TRAVEL,
  tool: flatTool,
}, 1)
assert.strictEqual(hf.zGrid[insideIdx], 20)
assert.strictEqual(hf.touched[insideIdx], 0)

// Carve along y=10 from x=10 to x=30 at z=15 (on-spec over model!) with tEnd=0.5 (x=10..20)
carveMove(hf, {
  x0: 10, y0: 10, z0: 15,
  x1: 30, y1: 10, z1: 15,
  role: ROLE.CUT,
  tool: flatTool,
}, 0.5)
const midLeftIdx = 10 * hf.nx + 15 // x=15, y=10
const midRightIdx = 10 * hf.nx + 25 // x=25, y=10
assert.ok(near(hf.zGrid[midLeftIdx], 15))
assert.strictEqual(hf.touched[midLeftIdx], 1)
assert.strictEqual(hf.zGrid[midRightIdx], 20)

// Complete the cut to x=30
carveMove(hf, {
  x0: 10, y0: 10, z0: 15,
  x1: 30, y1: 10, z1: 15,
  role: ROLE.CUT,
  tool: flatTool,
}, 1)
assert.ok(near(hf.zGrid[midRightIdx], 15))

// Reset keeps modelZ and clears zGrid/touched
resetStockHeightfield(hf)
assert.strictEqual(hf.zGrid[midLeftIdx], 20)
assert.strictEqual(hf.touched[midLeftIdx], 0)
assert.ok(near(hf.modelZ[insideIdx], 15))

// 5. Comparison colors & sim stats (on-spec, excess, raw, gouge)
// Carve excess at (x=15, y=10) down to z=18 (modelZ=15 -> excess 3mm)
carveMove(hf, { x0: 15, y0: 10, z0: 18, x1: 15, y1: 10, z1: 18, role: ROLE.CUT, tool: { type: 'flat', diameter: 2 } }, 1)
// Carve on-spec at (x=20, y=10) down to z=15 (modelZ=15 -> on-spec)
carveMove(hf, { x0: 20, y0: 10, z0: 15, x1: 20, y1: 10, z1: 15, role: ROLE.CUT, tool: { type: 'flat', diameter: 2 } }, 1)
// Carve gouge at (x=25, y=10) down to z=12 (modelZ=15 -> gouge 3mm)
carveMove(hf, { x0: 25, y0: 10, z0: 12, x1: 25, y1: 10, z1: 12, role: ROLE.CUT, tool: { type: 'flat', diameter: 2 } }, 1)

const colors = computeComparisonColors(hf, 0.25)
assert.strictEqual(colors.length, hf.nx * hf.ny * 3)
// Raw untouched outside
assert.ok(colors[outsideIdx * 3 + 1] > colors[outsideIdx * 3]) // sage green > red
// Excess (blue dominant)
assert.ok(colors[midLeftIdx * 3 + 2] > 0.8)
// On-spec (green dominant)
assert.ok(colors[insideIdx * 3 + 1] > 0.7)
// Gouge (red dominant)
assert.ok(colors[midRightIdx * 3] > 0.8)

const stats = computeSimStats(hf, 0.25)
assert.ok(near(stats.initialVolumeMm3, 40 * 20 * 20))
assert.ok(stats.removedVolumeMm3 > 0)
assert.ok(near(stats.removedPct + stats.remainingPct, 100, 1e-6))
assert.ok(stats.gougeCells >= 1)
assert.ok(near(stats.maxGougeMm, 3))
assert.ok(stats.maxExcessMm >= 19.5)

// 6. extractCncMoves & sampleMoveAtDistance
const tools = [
  { id: 't1', number: 1, type: 'flat', diameter: 6 },
  { id: 't2', number: 2, type: 'ball', diameter: 4 },
]
const ops = [
  { id: 'op0', toolId: 't1' },
  { id: 'op1', toolId: 't2' },
]
const segs = new Float32Array(2 * STRIDE)
// Move 0: (0,0,10) -> (10,0,10) TRAVEL op 0 (len 10)
segs[0] = 0; segs[1] = 0; segs[2] = 10; segs[3] = encodeRole(ROLE.TRAVEL, 0)
segs[4] = 10; segs[5] = 0; segs[6] = 10; segs[7] = encodeRole(ROLE.TRAVEL, 0)
// Move 1: (10,0,10) -> (10,20,10) CUT op 1 (len 20)
segs[8] = 10; segs[9] = 0; segs[10] = 10; segs[11] = encodeRole(ROLE.CUT, 1)
segs[12] = 10; segs[13] = 20; segs[14] = 10; segs[15] = encodeRole(ROLE.CUT, 1)

const extracted = extractCncMoves([{ z: 10, paths: segs }], tools, ops)
assert.strictEqual(extracted.moves.length, 2)
assert.ok(near(extracted.totalLength, 30))
assert.strictEqual(extracted.moves[0].role, ROLE.TRAVEL)
assert.strictEqual(extracted.moves[0].tool.id, 't1')
assert.strictEqual(extracted.moves[1].role, ROLE.CUT)
assert.strictEqual(extracted.moves[1].tool.id, 't2')

const s0 = sampleMoveAtDistance(extracted, 0)
assert.strictEqual(s0.moveIndex, 0)
assert.deepStrictEqual(s0.point, [0, 0, 10])

const sMid = sampleMoveAtDistance(extracted, 20)
assert.strictEqual(sMid.moveIndex, 1)
assert.ok(near(sMid.t, 0.5))
assert.ok(near(sMid.point[0], 10) && near(sMid.point[1], 10) && near(sMid.point[2], 10))
assert.strictEqual(sMid.tool.id, 't2')

const sEnd = sampleMoveAtDistance(extracted, 100)
assert.strictEqual(sEnd.moveIndex, 1)
assert.strictEqual(sEnd.t, 1)
assert.deepStrictEqual(sEnd.point, [10, 20, 10])

console.log('cnc_stock_sim: ALL OK')
