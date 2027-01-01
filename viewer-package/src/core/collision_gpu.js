// GPU-accelerated exact 13-axis SAT Triangle-AABB collision detection with CPU fallback.
// Pure core module: runs under Node with zero DOM, React, renderer, or AGPL dependencies.

import {
  COLLISION_WORKGROUP_SIZE,
  COLLISION_SAT_EPS,
  COLLISION_SAT_SHADER,
} from './collision_gpu_shaders.js'

const SHADER_STAGE_COMPUTE = 0x0004
const USAGE_MAP_READ = 0x0001
const USAGE_COPY_SRC = 0x0004
const USAGE_COPY_DST = 0x0008
const USAGE_UNIFORM = 0x0040
const USAGE_STORAGE = 0x0080
const MAP_MODE_READ = 0x0001
const MAX_WORKGROUPS_PER_DIM = 65535
const PARAMS_BYTES = 16
const BOX_FLOATS = 8
const BOX_BYTES = BOX_FLOATS * 4

const f32 = Math.fround

function toFloat32Positions(positions) {
  if (positions instanceof Float32Array) return positions
  if (!positions || positions.length === 0) return new Float32Array(0)
  return new Float32Array(positions)
}

/**
 * Pack an array of AABB descriptors into a Float32Array of `[cx, cy, cz, 0, hx, hy, hz, 0]` per box.
 * Accepts either `{ center: [x,y,z], halfExtents: [x,y,z] }`, `{ min: [x,y,z], max: [x,y,z] }`,
 * or `{ minX, minY, minZ, maxX, maxY, maxZ }`.
 */
function packBoxes(boxes) {
  const count = boxes?.length ?? 0
  const data = new Float32Array(count * BOX_FLOATS)
  for (let i = 0; i < count; i++) {
    const box = boxes[i]
    const off = i * BOX_FLOATS
    let cx = 0
    let cy = 0
    let cz = 0
    let hx = 0
    let hy = 0
    let hz = 0
    if (box.center && box.halfExtents) {
      cx = f32(box.center[0])
      cy = f32(box.center[1])
      cz = f32(box.center[2])
      hx = Math.abs(f32(box.halfExtents[0]))
      hy = Math.abs(f32(box.halfExtents[1]))
      hz = Math.abs(f32(box.halfExtents[2]))
    } else if (box.min && box.max) {
      const x0 = f32(box.min[0])
      const y0 = f32(box.min[1])
      const z0 = f32(box.min[2])
      const x1 = f32(box.max[0])
      const y1 = f32(box.max[1])
      const z1 = f32(box.max[2])
      cx = f32(f32(x0 + x1) * 0.5)
      cy = f32(f32(y0 + y1) * 0.5)
      cz = f32(f32(z0 + z1) * 0.5)
      hx = Math.abs(f32(f32(x1 - x0) * 0.5))
      hy = Math.abs(f32(f32(y1 - y0) * 0.5))
      hz = Math.abs(f32(f32(z1 - z0) * 0.5))
    } else {
      const x0 = f32(box.minX ?? 0)
      const y0 = f32(box.minY ?? 0)
      const z0 = f32(box.minZ ?? 0)
      const x1 = f32(box.maxX ?? 0)
      const y1 = f32(box.maxY ?? 0)
      const z1 = f32(box.maxZ ?? 0)
      cx = f32(f32(x0 + x1) * 0.5)
      cy = f32(f32(y0 + y1) * 0.5)
      cz = f32(f32(z0 + z1) * 0.5)
      hx = Math.abs(f32(f32(x1 - x0) * 0.5))
      hy = Math.abs(f32(f32(y1 - y0) * 0.5))
      hz = Math.abs(f32(f32(z1 - z0) * 0.5))
    }
    data[off + 0] = cx
    data[off + 1] = cy
    data[off + 2] = cz
    data[off + 3] = 0
    data[off + 4] = hx
    data[off + 5] = hy
    data[off + 6] = hz
    data[off + 7] = 0
  }
  return { count, data }
}

function satAxisCpu(ax, ay, az, v0x, v0y, v0z, v1x, v1y, v1z, v2x, v2y, v2z, hx, hy, hz, eps) {
  const q0 = f32(f32(f32(ax * v0x) + f32(ay * v0y)) + f32(az * v0z))
  const q1 = f32(f32(f32(ax * v1x) + f32(ay * v1y)) + f32(az * v1z))
  const q2 = f32(f32(f32(ax * v2x) + f32(ay * v2y)) + f32(az * v2z))
  const r = f32(f32(f32(hx * Math.abs(ax)) + f32(hy * Math.abs(ay))) + f32(hz * Math.abs(az)))
  const lo = Math.min(q0, q1, q2)
  const hi = Math.max(q0, q1, q2)
  const bound = f32(r + eps)
  if (lo > bound || hi < -bound) return false
  return true
}

function triIntersectsBoxCpu(
  p0x, p0y, p0z,
  p1x, p1y, p1z,
  p2x, p2y, p2z,
  cx, cy, cz,
  hx, hy, hz,
  eps
) {
  const v0x = f32(p0x - cx)
  const v0y = f32(p0y - cy)
  const v0z = f32(p0z - cz)
  const v1x = f32(p1x - cx)
  const v1y = f32(p1y - cy)
  const v1z = f32(p1z - cz)
  const v2x = f32(p2x - cx)
  const v2y = f32(p2y - cy)
  const v2z = f32(p2z - cz)

  // 1. Three AABB face normals (X, Y, Z)
  const bx = f32(hx + eps)
  if (Math.min(v0x, v1x, v2x) > bx || Math.max(v0x, v1x, v2x) < -bx) return false
  const by = f32(hy + eps)
  if (Math.min(v0y, v1y, v2y) > by || Math.max(v0y, v1y, v2y) < -by) return false
  const bz = f32(hz + eps)
  if (Math.min(v0z, v1z, v2z) > bz || Math.max(v0z, v1z, v2z) < -bz) return false

  const e0x = f32(v1x - v0x)
  const e0y = f32(v1y - v0y)
  const e0z = f32(v1z - v0z)
  const e1x = f32(v2x - v1x)
  const e1y = f32(v2y - v1y)
  const e1z = f32(v2z - v1z)
  const e2x = f32(v0x - v2x)
  const e2y = f32(v0y - v2y)
  const e2z = f32(v0z - v2z)

  // 2. Triangle face normal
  const nx = f32(f32(e0y * e1z) - f32(e0z * e1y))
  const ny = f32(f32(e0z * e1x) - f32(e0x * e1z))
  const nz = f32(f32(e0x * e1y) - f32(e0y * e1x))
  const nr = f32(f32(f32(hx * Math.abs(nx)) + f32(hy * Math.abs(ny))) + f32(hz * Math.abs(nz)))
  const nd = f32(f32(f32(nx * v0x) + f32(ny * v0y)) + f32(nz * v0z))
  if (Math.abs(nd) > f32(nr + eps)) return false

  // 3. Nine edge cross-product axes (u_i x e_j)
  if (!satAxisCpu(0, -e0z, e0y, v0x, v0y, v0z, v1x, v1y, v1z, v2x, v2y, v2z, hx, hy, hz, eps)) return false
  if (!satAxisCpu(e0z, 0, -e0x, v0x, v0y, v0z, v1x, v1y, v1z, v2x, v2y, v2z, hx, hy, hz, eps)) return false
  if (!satAxisCpu(-e0y, e0x, 0, v0x, v0y, v0z, v1x, v1y, v1z, v2x, v2y, v2z, hx, hy, hz, eps)) return false

  if (!satAxisCpu(0, -e1z, e1y, v0x, v0y, v0z, v1x, v1y, v1z, v2x, v2y, v2z, hx, hy, hz, eps)) return false
  if (!satAxisCpu(e1z, 0, -e1x, v0x, v0y, v0z, v1x, v1y, v1z, v2x, v2y, v2z, hx, hy, hz, eps)) return false
  if (!satAxisCpu(-e1y, e1x, 0, v0x, v0y, v0z, v1x, v1y, v1z, v2x, v2y, v2z, hx, hy, hz, eps)) return false

  if (!satAxisCpu(0, -e2z, e2y, v0x, v0y, v0z, v1x, v1y, v1z, v2x, v2y, v2z, hx, hy, hz, eps)) return false
  if (!satAxisCpu(e2z, 0, -e2x, v0x, v0y, v0z, v1x, v1y, v1z, v2x, v2y, v2z, hx, hy, hz, eps)) return false
  if (!satAxisCpu(-e2y, e2x, 0, v0x, v0y, v0z, v1x, v1y, v1z, v2x, v2y, v2z, hx, hy, hz, eps)) return false

  return true
}

function collectHitBoxes(boxHits) {
  const hitBoxes = []
  for (let b = 0; b < boxHits.length; b++) {
    if (boxHits[b] > 0) hitBoxes.push(b)
  }
  return hitBoxes
}

/**
 * Exact 13-axis SAT Triangle-AABB collision test on CPU using f32 arithmetic matching the WGSL shader.
 * @param {Float32Array|number[]} positions Flat triangle vertex positions (9 floats per triangle)
 * @param {Array<object>} boxes AABB array (`{ center, halfExtents }` or `{ min, max }`)
 * @returns {{ boxHits: Uint32Array, totalHits: number, hitBoxes: number[] }}
 */
export function testTrianglesAgainstBoxesCpu(positions, boxes) {
  const pos = toFloat32Positions(positions)
  const triCount = Math.floor(pos.length / 9)
  const packed = packBoxes(boxes)
  const boxCount = packed.count
  const boxData = packed.data
  const boxHits = new Uint32Array(boxCount)
  let totalHits = 0

  if (triCount === 0 || boxCount === 0) {
    return { boxHits, totalHits: 0, hitBoxes: [] }
  }

  const eps = f32(COLLISION_SAT_EPS)
  for (let t = 0; t < triCount; t++) {
    const base = t * 9
    const p0x = pos[base + 0]
    const p0y = pos[base + 1]
    const p0z = pos[base + 2]
    const p1x = pos[base + 3]
    const p1y = pos[base + 4]
    const p1z = pos[base + 5]
    const p2x = pos[base + 6]
    const p2y = pos[base + 7]
    const p2z = pos[base + 8]

    for (let b = 0; b < boxCount; b++) {
      const off = b * BOX_FLOATS
      const hit = triIntersectsBoxCpu(
        p0x, p0y, p0z,
        p1x, p1y, p1z,
        p2x, p2y, p2z,
        boxData[off + 0], boxData[off + 1], boxData[off + 2],
        boxData[off + 4], boxData[off + 5], boxData[off + 6],
        eps
      )
      if (hit) {
        boxHits[b] = boxHits[b] + 1
        totalHits = totalHits + 1
      }
    }
  }

  return {
    boxHits,
    totalHits,
    hitBoxes: collectHitBoxes(boxHits),
  }
}

function align16(bytes) {
  return Math.max(16, Math.ceil(bytes / 16) * 16)
}

function packParamsBuffer(triCount, boxCount, strideX, eps) {
  const buf = new ArrayBuffer(PARAMS_BYTES)
  const u32 = new Uint32Array(buf)
  const f32View = new Float32Array(buf)
  u32[0] = triCount
  u32[1] = boxCount
  u32[2] = strideX
  f32View[3] = eps
  return buf
}

/**
 * Compile the WGSL 13-axis SAT Triangle-AABB collision shader on `device` and return a reusable runner.
 * @param {GPUDevice} device
 */
export async function makeCollisionGpu(device) {
  const module = device.createShaderModule({ code: COLLISION_SAT_SHADER })
  if (typeof module.getCompilationInfo === 'function') {
    const info = await module.getCompilationInfo()
    const failure = info.messages.find(message => message.type === 'error')
    if (failure) {
      throw new Error(`collision GPU shader: line ${failure.lineNum}: ${failure.message}`)
    }
  }

  const bindGroupLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'storage' } },
    ],
  })

  const pipeline = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] }),
    compute: { module, entryPoint: 'testTriBoxes' },
  })

  const runWithMeshBuffer = async (triBuffer, triCount, boxes) => {
    const packed = packBoxes(boxes)
    const boxCount = packed.count
    if (triCount === 0 || boxCount === 0) {
      return {
        boxHits: new Uint32Array(boxCount),
        totalHits: 0,
        hitBoxes: [],
        gpuMs: 0,
      }
    }

    const boxBytes = align16(boxCount * BOX_BYTES)
    const outCount = boxCount + 1
    const outBytes = align16(outCount * 4)

    const maxBinding = device.limits?.maxStorageBufferBindingSize ?? (128 * 1024 * 1024)
    const maxBuf = device.limits?.maxBufferSize ?? (256 * 1024 * 1024)
    if (boxBytes > maxBinding || boxBytes > maxBuf || outBytes > maxBinding || outBytes > maxBuf) {
      throw new Error('collision GPU box/output buffer exceeds device limit')
    }

    let groupsX = Math.ceil(triCount / COLLISION_WORKGROUP_SIZE)
    let groupsY = 1
    if (groupsX > MAX_WORKGROUPS_PER_DIM) {
      groupsY = Math.ceil(groupsX / MAX_WORKGROUPS_PER_DIM)
      groupsX = MAX_WORKGROUPS_PER_DIM
    }
    const strideX = groupsX * COLLISION_WORKGROUP_SIZE

    const toDestroy = []
    const createBuf = (size, usage) => {
      const buf = device.createBuffer({ size: align16(size), usage })
      toDestroy.push(buf)
      return buf
    }

    const t0 = performance.now()
    try {
      const paramsBuf = createBuf(PARAMS_BYTES, USAGE_UNIFORM | USAGE_COPY_DST)
      const boxesBuf = createBuf(boxBytes, USAGE_STORAGE | USAGE_COPY_DST)
      const hitsBuf = createBuf(outBytes, USAGE_STORAGE | USAGE_COPY_SRC | USAGE_COPY_DST)
      const readbackBuf = createBuf(outBytes, USAGE_COPY_DST | USAGE_MAP_READ)

      device.queue.writeBuffer(paramsBuf, 0, packParamsBuffer(triCount, boxCount, strideX, COLLISION_SAT_EPS))
      device.queue.writeBuffer(boxesBuf, 0, packed.data.buffer, packed.data.byteOffset, packed.data.byteLength)
      device.queue.writeBuffer(hitsBuf, 0, new Uint32Array(outCount))

      const bindGroup = device.createBindGroup({
        layout: bindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: paramsBuf } },
          { binding: 1, resource: { buffer: triBuffer } },
          { binding: 2, resource: { buffer: boxesBuf } },
          { binding: 3, resource: { buffer: hitsBuf } },
        ],
      })

      const encoder = device.createCommandEncoder()
      const pass = encoder.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, bindGroup)
      pass.dispatchWorkgroups(groupsX, groupsY, 1)
      pass.end()
      encoder.copyBufferToBuffer(hitsBuf, 0, readbackBuf, 0, outBytes)
      device.queue.submit([encoder.finish()])

      await readbackBuf.mapAsync(MAP_MODE_READ)
      const mapped = new Uint32Array(readbackBuf.getMappedRange().slice(0))
      readbackBuf.unmap()

      const gpuMs = performance.now() - t0
      const boxHits = mapped.slice(0, boxCount)
      const totalHits = mapped[boxCount]
      return {
        boxHits,
        totalHits,
        hitBoxes: collectHitBoxes(boxHits),
        gpuMs,
      }
    } finally {
      for (const buf of toDestroy) buf.destroy()
    }
  }

  /**
   * Upload triangle positions once to GPU memory for repeated zero-reupload box sweeps.
   * @param {Float32Array|number[]} positions
   */
  const uploadMesh = (positions) => {
    const pos = toFloat32Positions(positions)
    const triCount = Math.floor(pos.length / 9)
    let disposed = false
    let triBuffer = null

    if (triCount > 0) {
      const triBytes = align16(triCount * 9 * 4)
      const maxBinding = device.limits?.maxStorageBufferBindingSize ?? (128 * 1024 * 1024)
      const maxBuf = device.limits?.maxBufferSize ?? (256 * 1024 * 1024)
      if (triBytes > maxBinding || triBytes > maxBuf) {
        throw new Error(`collision GPU triangle buffer (${triBytes} bytes) exceeds device limit`)
      }
      triBuffer = device.createBuffer({
        size: triBytes,
        usage: USAGE_STORAGE | USAGE_COPY_DST,
      })
      const activeBytes = triCount * 9 * 4
      device.queue.writeBuffer(triBuffer, 0, pos.buffer, pos.byteOffset, activeBytes)
    }

    return {
      triCount,
      async testBoxes(boxes) {
        if (disposed) {
          throw new Error('collision GPU resident mesh has been disposed')
        }
        return runWithMeshBuffer(triBuffer, triCount, boxes)
      },
      dispose() {
        if (disposed) return
        disposed = true
        if (triBuffer) {
          triBuffer.destroy()
          triBuffer = null
        }
      },
    }
  }

  /**
   * One-shot upload, test against boxes, and clean up mesh buffer in `finally`.
   */
  const testBoxes = async (positions, boxes) => {
    const mesh = uploadMesh(positions)
    try {
      return await mesh.testBoxes(boxes)
    } finally {
      mesh.dispose()
    }
  }

  return {
    uploadMesh,
    testBoxes,
    dispose() {},
  }
}

/**
 * Run exact 13-axis SAT Triangle-AABB collision detection on GPU when `device` or `collisionGpu`
 * is provided, falling back cleanly to CPU on null or error.
 */
export async function testTrianglesAgainstBoxes({ positions, boxes, device = null, collisionGpu = null }) {
  const pos = toFloat32Positions(positions)
  const triCount = Math.floor(pos.length / 9)
  const boxCount = boxes?.length ?? 0

  if (collisionGpu || device) {
    let ownedRunner = null
    try {
      let runner = collisionGpu
      if (!runner) {
        ownedRunner = await makeCollisionGpu(device)
        runner = ownedRunner
      }
      const gpuRes = await runner.testBoxes(pos, boxes)
      return {
        boxHits: gpuRes.boxHits,
        totalHits: gpuRes.totalHits,
        hitBoxes: gpuRes.hitBoxes,
        stats: {
          engine: 'gpu',
          reason: null,
          triCount,
          boxCount,
          gpuMs: gpuRes.gpuMs,
        },
      }
    } catch (err) {
      const cpuRes = testTrianglesAgainstBoxesCpu(pos, boxes)
      let reason = 'WebGPU error'
      if (err && typeof err.message === 'string' && err.message.length > 0) {
        reason = err.message
      }
      return {
        boxHits: cpuRes.boxHits,
        totalHits: cpuRes.totalHits,
        hitBoxes: cpuRes.hitBoxes,
        stats: {
          engine: 'cpu',
          reason,
          triCount,
          boxCount,
          gpuMs: null,
        },
      }
    } finally {
      if (ownedRunner) ownedRunner.dispose()
    }
  }

  const cpuRes = testTrianglesAgainstBoxesCpu(pos, boxes)
  return {
    boxHits: cpuRes.boxHits,
    totalHits: cpuRes.totalHits,
    hitBoxes: cpuRes.hitBoxes,
    stats: {
      engine: 'cpu',
      reason: 'no WebGPU device',
      triCount,
      boxCount,
      gpuMs: null,
    },
  }
}
