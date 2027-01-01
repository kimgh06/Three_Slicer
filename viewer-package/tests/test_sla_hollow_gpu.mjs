// GPU-accelerated 3D SDF SLA Hollowing + Drain Hole Carving tests:
//   [sphere]      48x48x48 solid sphere hollowed to exact 2.0 mm shell, >30% resin saved, watertight
//   [drain-hole]  Cylindrical drain hole piercing bottom wall opens a clean tunnel to inner cavity
//   [anisotropic] Anisotropic SLA pitch (dx=0.05, dy=0.05, dz=0.05 vs dz=0.1) yields uniform mm walls
//   [fallback]    device: null and failing fake device fall back cleanly to CPU with reason
//   [gpu]         Real WGSL compute shaders on Dawn WebGPU (if available, otherwise skip cleanly)
//
// Run: node viewer-package/tests/test_sla_hollow_gpu.mjs
import { strict as assert } from 'node:assert'
import {
  hollowMasksCpu,
  makeSlaHollowGpu,
  hollowSlaLayers,
} from '../src/core/sla_hollow_gpu.js'

let passed = 0
let skipped = 0
const ok = (name) => { passed++; console.log('  ok', name) }
const skip = (name) => { skipped++; console.log('  skip', name) }

function makeSphereVolume(size, pitchMm, radiusMm) {
  const layers = new Array(size)
  const centerMm = (size * pitchMm) * 0.5
  const rSq = radiusMm * radiusMm
  for (let z = 0; z < size; z++) {
    const layer = new Uint8Array(size * size)
    const pz = (z + 0.5) * pitchMm - centerMm
    for (let y = 0; y < size; y++) {
      const py = (y + 0.5) * pitchMm - centerMm
      const rowOff = y * size
      for (let x = 0; x < size; x++) {
        const px = (x + 0.5) * pitchMm - centerMm
        if (px * px + py * py + pz * pz <= rSq) {
          layer[rowOff + x] = 255
        }
      }
    }
    layers[z] = layer
  }
  return layers
}

function makeSolidBoxVolume(w, h, d, marginX, marginY, marginZ) {
  const layers = new Array(d)
  for (let z = 0; z < d; z++) {
    const layer = new Uint8Array(w * h)
    if (z >= marginZ && z < d - marginZ) {
      for (let y = marginY; y < h - marginY; y++) {
        const rowOff = y * w
        for (let x = marginX; x < w - marginX; x++) {
          layer[rowOff + x] = 255
        }
      }
    }
    layers[z] = layer
  }
  return layers
}

function canReachViaAir(layers, w, h, d, startX, startY, startZ, targetX, targetY, targetZ) {
  const sliceSize = w * h
  const visited = new Uint8Array(sliceSize * d)
  const startIdx = startZ * sliceSize + startY * w + startX
  const targetIdx = targetZ * sliceSize + targetY * w + targetX
  if (layers[startZ][startY * w + startX] !== 0) return false
  if (layers[targetZ][targetY * w + targetX] !== 0) return false

  const queue = new Int32Array(sliceSize * d)
  let head = 0
  let tail = 0
  queue[tail++] = startIdx
  visited[startIdx] = 1

  while (head < tail) {
    const cur = queue[head++]
    if (cur === targetIdx) return true
    const rem = cur % sliceSize
    const z = (cur - rem) / sliceSize
    const x = rem % w
    const y = (rem - x) / w

    if (x > 0) {
      const ni = cur - 1
      if (visited[ni] === 0 && layers[z][rem - 1] === 0) {
        visited[ni] = 1
        queue[tail++] = ni
      }
    }
    if (x + 1 < w) {
      const ni = cur + 1
      if (visited[ni] === 0 && layers[z][rem + 1] === 0) {
        visited[ni] = 1
        queue[tail++] = ni
      }
    }
    if (y > 0) {
      const ni = cur - w
      if (visited[ni] === 0 && layers[z][rem - w] === 0) {
        visited[ni] = 1
        queue[tail++] = ni
      }
    }
    if (y + 1 < h) {
      const ni = cur + w
      if (visited[ni] === 0 && layers[z][rem + w] === 0) {
        visited[ni] = 1
        queue[tail++] = ni
      }
    }
    if (z > 0) {
      const ni = cur - sliceSize
      if (visited[ni] === 0 && layers[z - 1][rem] === 0) {
        visited[ni] = 1
        queue[tail++] = ni
      }
    }
    if (z + 1 < d) {
      const ni = cur + sliceSize
      if (visited[ni] === 0 && layers[z + 1][rem] === 0) {
        visited[ni] = 1
        queue[tail++] = ni
      }
    }
  }
  return false
}

// ── 1. [sphere] 48x48x48 solid sphere hollowed with 2.0 mm wall ──────────────────────────────────
const SPHERE_SIZE = 48
const SPHERE_PITCH = 0.5 // 24 mm cube, 2.0 mm wall = 4 voxels
const SPHERE_RADIUS = 10.0 // 20 voxels radius, 4 voxels air margin on each side
const SPHERE_WALL_MM = 2.0
const sphereLayers = makeSphereVolume(SPHERE_SIZE, SPHERE_PITCH, SPHERE_RADIUS)
const sphereOpts = {
  width: SPHERE_SIZE,
  height: SPHERE_SIZE,
  wallThicknessMm: SPHERE_WALL_MM,
  dx: SPHERE_PITCH,
  dy: SPHERE_PITCH,
  dz: SPHERE_PITCH,
}
const sphereHollowed = hollowMasksCpu(sphereLayers, sphereOpts)
{
  const { layers, stats } = sphereHollowed
  assert.equal(layers.length, SPHERE_SIZE)
  assert.ok(stats.solidBefore > 30000, `expected >30000 solid voxels, got ${stats.solidBefore}`)
  assert.ok(stats.solidAfter < stats.solidBefore, 'hollowing must reduce solid voxel count')
  assert.ok(stats.savedPct > 30, `expected >30% resin saved, got ${stats.savedPct.toFixed(1)}%`)

  // Center cavity must be hollow (0)
  const mid = SPHERE_SIZE / 2
  assert.equal(layers[mid][mid * SPHERE_SIZE + mid], 0, 'sphere center must be hollow')

  // Measure wall thickness along +X from center (y=mid, z=mid):
  // Outer sphere extends from x=4 to x=43 (20 voxels from center on each side).
  // Exact 2.0 mm (4 voxels) shell must be solid at x=40..43 and hollow at x=mid..39.
  let wallVoxelsPosX = 0
  for (let x = mid; x < SPHERE_SIZE; x++) {
    if (layers[mid][mid * SPHERE_SIZE + x] === 255) {
      wallVoxelsPosX = wallVoxelsPosX + 1
    }
  }
  const wallMmPosX = wallVoxelsPosX * SPHERE_PITCH
  assert.equal(wallMmPosX, SPHERE_WALL_MM, `expected +X wall thickness ${SPHERE_WALL_MM} mm, got ${wallMmPosX} mm`)

  // Check +Z wall thickness as well
  let wallVoxelsPosZ = 0
  for (let z = mid; z < SPHERE_SIZE; z++) {
    if (layers[z][mid * SPHERE_SIZE + mid] === 255) {
      wallVoxelsPosZ = wallVoxelsPosZ + 1
    }
  }
  const wallMmPosZ = wallVoxelsPosZ * SPHERE_PITCH
  assert.equal(wallMmPosZ, SPHERE_WALL_MM, `expected +Z wall thickness ${SPHERE_WALL_MM} mm, got ${wallMmPosZ} mm`)

  // Watertightness check: 6-connected air flood-fill from outside corner (0,0,0) must NOT reach center
  const leaked = canReachViaAir(layers, SPHERE_SIZE, SPHERE_SIZE, SPHERE_SIZE, 0, 0, 0, mid, mid, mid)
  assert.equal(leaked, false, 'hollowed sphere shell must be 100% watertight with zero holes')

  ok(`[sphere] 48x48x48 sphere: ${stats.savedPct.toFixed(1)}% resin saved, exact ${wallMmPosX} mm shell, watertight`)
}

// ── 2. [drain-hole] Cylindrical drain hole piercing bottom wall ──────────────────────────────────
const sphereCenterMm = (SPHERE_SIZE * SPHERE_PITCH) * 0.5
const drainHoleOpts = {
  ...sphereOpts,
  drainHoles: [
    {
      x0: sphereCenterMm,
      y0: sphereCenterMm,
      z0: 0.0,
      x1: sphereCenterMm,
      y1: sphereCenterMm,
      z1: 6.0,
      radius: 1.5,
    },
  ],
}
const sphereDrained = hollowMasksCpu(sphereLayers, drainHoleOpts)
{
  const { layers, stats } = sphereDrained
  const mid = SPHERE_SIZE / 2
  assert.ok(stats.solidAfter < sphereHollowed.stats.solidAfter, 'drain hole must carve additional voxels')

  // Bottom wall voxels along axis (x=mid, y=mid, z=4..7) must be carved to air (0)
  for (let z = 0; z < 12; z++) {
    assert.equal(layers[z][mid * SPHERE_SIZE + mid], 0, `drain tunnel at z=${z} must be open air`)
  }

  // Top wall voxels along axis (x=mid, y=mid, z=40..43) must remain intact solid (255)
  let topWallVoxels = 0
  for (let z = mid; z < SPHERE_SIZE; z++) {
    if (layers[z][mid * SPHERE_SIZE + mid] === 255) {
      topWallVoxels = topWallVoxels + 1
    }
  }
  assert.equal(topWallVoxels * SPHERE_PITCH, SPHERE_WALL_MM, 'top wall must remain intact')

  // Connectivity check: outside air (0,0,0) must now reach the inner cavity center (mid,mid,mid)
  const connected = canReachViaAir(layers, SPHERE_SIZE, SPHERE_SIZE, SPHERE_SIZE, 0, 0, 0, mid, mid, mid)
  assert.equal(connected, true, 'drain hole must open a clean tunnel from outside into the inner cavity')

  ok(`[drain-hole] cylindrical drain hole opens clean tunnel to cavity (carved ${sphereHollowed.stats.solidAfter - stats.solidAfter} voxels)`)
}

// ── 3. [anisotropic] Uniform physical wall thickness in mm under anisotropic SLA pitch ───────────
{
  const wallMm = 0.3
  // Case A: Isotropic dx=0.05, dy=0.05, dz=0.05 (40x40x40 = 2.0 x 2.0 x 2.0 mm)
  const isoW = 40
  const isoH = 40
  const isoD = 40
  const isoBox = makeSolidBoxVolume(isoW, isoH, isoD, 4, 4, 4)
  const isoRes = hollowMasksCpu(isoBox, {
    width: isoW,
    height: isoH,
    wallThicknessMm: wallMm,
    dx: 0.05,
    dy: 0.05,
    dz: 0.05,
  })

  // Case B: Anisotropic dx=0.05, dy=0.05, dz=0.10 (40x40x20 = 2.0 x 2.0 x 2.0 mm)
  const anisoW = 40
  const anisoH = 40
  const anisoD = 20
  const anisoBox = makeSolidBoxVolume(anisoW, anisoH, anisoD, 4, 4, 2)
  const anisoRes = hollowMasksCpu(anisoBox, {
    width: anisoW,
    height: anisoH,
    wallThicknessMm: wallMm,
    dx: 0.05,
    dy: 0.05,
    dz: 0.10,
  })

  const measureWall = (layers, w, h, d, axis) => {
    const mx = Math.floor(w / 2)
    const my = Math.floor(h / 2)
    const mz = Math.floor(d / 2)
    let count = 0
    if (axis === 'x') {
      for (let x = mx; x < w; x++) {
        if (layers[mz][my * w + x] === 255) count = count + 1
      }
    } else if (axis === 'y') {
      for (let y = my; y < h; y++) {
        if (layers[mz][y * w + mx] === 255) count = count + 1
      }
    } else {
      for (let z = mz; z < d; z++) {
        if (layers[z][my * w + mx] === 255) count = count + 1
      }
    }
    return count
  }

  const isoWallX = measureWall(isoRes.layers, isoW, isoH, isoD, 'x')
  const isoWallY = measureWall(isoRes.layers, isoW, isoH, isoD, 'y')
  const isoWallZ = measureWall(isoRes.layers, isoW, isoH, isoD, 'z')
  assert.equal(isoWallX, 6, 'isotropic X wall should be 6 voxels (0.30 mm)')
  assert.equal(isoWallY, 6, 'isotropic Y wall should be 6 voxels (0.30 mm)')
  assert.equal(isoWallZ, 6, 'isotropic Z wall should be 6 voxels (0.30 mm)')

  const anisoWallX = measureWall(anisoRes.layers, anisoW, anisoH, anisoD, 'x')
  const anisoWallY = measureWall(anisoRes.layers, anisoW, anisoH, anisoD, 'y')
  const anisoWallZ = measureWall(anisoRes.layers, anisoW, anisoH, anisoD, 'z')
  assert.equal(anisoWallX, 6, 'anisotropic X wall should be 6 voxels (0.30 mm)')
  assert.equal(anisoWallY, 6, 'anisotropic Y wall should be 6 voxels (0.30 mm)')
  assert.equal(anisoWallZ, 3, 'anisotropic Z wall should be 3 voxels (0.30 mm at dz=0.10)')

  assert.ok(Math.abs(anisoWallX * 0.05 - wallMm) < 1e-6)
  assert.ok(Math.abs(anisoWallY * 0.05 - wallMm) < 1e-6)
  assert.ok(Math.abs(anisoWallZ * 0.10 - wallMm) < 1e-6)

  ok(`[anisotropic] uniform ${wallMm} mm walls: iso=(${isoWallX},${isoWallY},${isoWallZ}) vox, aniso=(${anisoWallX},${anisoWallY},${anisoWallZ}) vox`)
}

// ── 4. [fallback] Null device & failing fake device ──────────────────────────────────────────────
{
  const nullRes = await hollowSlaLayers({
    layers: sphereLayers,
    options: drainHoleOpts,
    device: null,
  })
  assert.equal(nullRes.stats.engine, 'cpu')
  assert.equal(nullRes.stats.gpuMs, null)
  assert.ok(typeof nullRes.stats.reason === 'string' && nullRes.stats.reason.length > 0)
  assert.equal(nullRes.stats.solidBefore, sphereDrained.stats.solidBefore)
  assert.equal(nullRes.stats.solidAfter, sphereDrained.stats.solidAfter)

  // Memory budget guard: an oversized volume must throw RangeError instead of OOMing CPU
  assert.throws(() => {
    hollowMasksCpu(sphereLayers, { ...drainHoleOpts, maxDistBufferBytes: 1024 })
  }, RangeError)
  await assert.rejects(async () => {
    await hollowSlaLayers({
      layers: sphereLayers,
      options: { ...drainHoleOpts, maxDistBufferBytes: 1024 },
      hollowGpu: { hollowMasks: async () => { throw new Error('buffer exceeds device limit') }, dispose: () => {} },
    })
  }, /exceeds device limit/)

  const brokenDevice = {
    createShaderModule: () => { throw new Error('simulated WebGPU device lost') },
  }
  const failRes = await hollowSlaLayers({
    layers: sphereLayers,
    options: drainHoleOpts,
    device: brokenDevice,
  })
  assert.equal(failRes.stats.engine, 'cpu')
  assert.equal(failRes.stats.gpuMs, null)
  assert.match(failRes.stats.reason, /simulated WebGPU device lost/)
  assert.equal(failRes.stats.solidAfter, sphereDrained.stats.solidAfter)
  for (let z = 0; z < SPHERE_SIZE; z++) {
    assert.deepEqual(failRes.layers[z], sphereDrained.layers[z])
  }

  ok('[fallback] null device and failing fake device fall back cleanly to CPU with reason')
}

// ── 5. [gpu] Real WGSL compute shaders on Dawn WebGPU (if available) ─────────────────────────────
let device = null
try {
  const modPath = process.env.SLA_HOLLOW_GPU_WEBGPU_PATH || 'webgpu'
  const mod = await import(modPath)
  Object.assign(globalThis, mod.globals ?? {})
  const gpu = mod.create([])
  globalThis.__slaHollowGpuInstance = gpu
  const adapter = await gpu.requestAdapter()
  if (adapter) device = await adapter.requestDevice()
} catch {
  device = null
}

if (!device) {
  skip('[gpu] no WebGPU device (set SLA_HOLLOW_GPU_WEBGPU_PATH or install webgpu)')
} else {
  const hollowGpu = await makeSlaHollowGpu(device)
  try {
    // Parity check on sphere with drain hole
    const gpuRes = await hollowSlaLayers({
      layers: sphereLayers,
      options: drainHoleOpts,
      hollowGpu,
    })
    assert.equal(gpuRes.stats.engine, 'gpu')
    assert.equal(gpuRes.stats.reason, null)
    assert.ok(typeof gpuRes.stats.gpuMs === 'number' && gpuRes.stats.gpuMs >= 0)
    assert.equal(gpuRes.stats.solidBefore, sphereDrained.stats.solidBefore)
    assert.equal(gpuRes.stats.solidAfter, sphereDrained.stats.solidAfter)
    for (let z = 0; z < SPHERE_SIZE; z++) {
      assert.deepEqual(gpuRes.layers[z], sphereDrained.layers[z], `GPU layer ${z} must match CPU exactly`)
    }

    // Parity check on anisotropic box
    const anisoBox = makeSolidBoxVolume(40, 40, 20, 4, 4, 2)
    const anisoOpts = {
      width: 40,
      height: 40,
      wallThicknessMm: 0.3,
      dx: 0.05,
      dy: 0.05,
      dz: 0.10,
    }
    const anisoCpu = hollowMasksCpu(anisoBox, anisoOpts)
    const anisoGpu = await hollowSlaLayers({
      layers: anisoBox,
      options: anisoOpts,
      hollowGpu,
    })
    assert.equal(anisoGpu.stats.engine, 'gpu')
    assert.equal(anisoGpu.stats.solidAfter, anisoCpu.stats.solidAfter)
    for (let z = 0; z < 20; z++) {
      assert.deepEqual(anisoGpu.layers[z], anisoCpu.layers[z], `anisotropic GPU layer ${z} must match CPU`)
    }

    ok(`[gpu] GPU matches CPU bit-for-bit on sphere+drain (${gpuRes.stats.gpuMs.toFixed(1)} ms) and anisotropic box`)
  } finally {
    hollowGpu.dispose()
  }
}

console.log(`test_sla_hollow_gpu: ${passed} checks passed, ${skipped} skipped`)
process.exit(0)
