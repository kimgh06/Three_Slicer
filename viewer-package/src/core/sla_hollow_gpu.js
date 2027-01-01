// GPU-accelerated 3D SDF SLA Hollowing + Cylindrical Drain Hole Carving with exact CPU fallback.
// Uses an exact 3-pass separable bounded 3D squared Euclidean Distance Transform (X -> Y -> Z)
// supporting anisotropic SLA voxel pitch (dx, dy, dz) and zero auxiliary stack memory.
// Pure core module: runs under Node with zero DOM, React, renderer, or AGPL dependencies.

import {
  SLA_HOLLOW_WORKGROUP_SIZE,
  SLA_HOLLOW_INF_DIST_SQ,
  SLA_HOLLOW_EDT_X_SHADER,
  SLA_HOLLOW_EDT_Y_SHADER,
  SLA_HOLLOW_EDT_Z_SHADER,
  SLA_HOLLOW_APPLY_SHADER,
} from './sla_hollow_gpu_shaders.js'

const SHADER_STAGE_COMPUTE = 0x0004
const USAGE_MAP_READ = 0x0001
const USAGE_COPY_SRC = 0x0004
const USAGE_COPY_DST = 0x0008
const USAGE_UNIFORM = 0x0040
const USAGE_STORAGE = 0x0080
const MAP_MODE_READ = 0x0001
const MAX_WORKGROUPS_PER_DIM = 65535
const PARAMS_BYTES = 80
const HOLE_FLOATS = 8
const HOLE_BYTES = HOLE_FLOATS * 4
const WALL_EPS = 1e-5

const f32 = Math.fround

function align16(bytes) {
  return Math.max(16, Math.ceil(bytes / 16) * 16)
}

function normalizeOptions(layers, options = {}) {
  const depth = layers?.length ?? 0
  let width = Math.floor(options.width ?? 0)
  let height = Math.floor(options.height ?? 0)
  if (width <= 0 || height <= 0) {
    throw new Error('sla hollowing requires positive width and height')
  }
  const dx = f32(options.dx ?? 0.05)
  const dy = f32(options.dy ?? 0.05)
  const dz = f32(options.dz ?? 0.05)
  if (dx <= 0 || dy <= 0 || dz <= 0) {
    throw new Error('sla hollowing requires positive voxel pitch (dx, dy, dz)')
  }
  const wallThicknessMm = Math.max(0, Number(options.wallThicknessMm ?? 2.0))
  const hollowActive = wallThicknessMm > 0
  const wallThicknessSq = f32(f32(f32(wallThicknessMm) * f32(wallThicknessMm)) + WALL_EPS)
  const threshold = Number(options.threshold ?? 0)

  const origin = options.origin ?? [0, 0, 0]
  const originX = f32(origin[0] ?? 0)
  const originY = f32(origin[1] ?? 0)
  const originZ = f32(origin[2] ?? 0)

  let maxStepsX = 0
  let maxStepsY = 0
  let maxStepsZ = 0
  if (hollowActive) {
    maxStepsX = Math.max(1, Math.ceil(wallThicknessMm / dx))
    maxStepsY = Math.max(1, Math.ceil(wallThicknessMm / dy))
    maxStepsZ = Math.max(1, Math.ceil(wallThicknessMm / dz))
  }

  let drainHoles = []
  if (Array.isArray(options.drainHoles)) {
    drainHoles = options.drainHoles
  }

  return {
    width,
    height,
    depth,
    dx,
    dy,
    dz,
    wallThicknessMm,
    wallThicknessSq,
    hollowActive,
    threshold,
    originX,
    originY,
    originZ,
    maxStepsX,
    maxStepsY,
    maxStepsZ,
    drainHoles,
  }
}

function packDrainHoles(drainHoles) {
  const count = drainHoles.length
  const allocCount = Math.max(1, count)
  const data = new Float32Array(allocCount * HOLE_FLOATS)
  for (let i = 0; i < count; i++) {
    const hole = drainHoles[i]
    const off = i * HOLE_FLOATS
    const r = Math.max(0, f32(hole.radius ?? 0))
    data[off + 0] = f32(hole.x0 ?? 0)
    data[off + 1] = f32(hole.y0 ?? 0)
    data[off + 2] = f32(hole.z0 ?? 0)
    data[off + 3] = f32(r * r)
    data[off + 4] = f32(hole.x1 ?? 0)
    data[off + 5] = f32(hole.y1 ?? 0)
    data[off + 6] = f32(hole.z1 ?? 0)
    data[off + 7] = 0
  }
  return { count, data }
}

function packLayersToBits(layers, width, height, threshold) {
  const depth = layers.length
  const sliceSize = width * height
  const totalVoxels = sliceSize * depth
  const wordCount = Math.ceil(totalVoxels / 32)
  const bits = new Uint32Array(wordCount)
  let solidBefore = 0

  for (let z = 0; z < depth; z++) {
    const layer = layers[z]
    if (!layer || layer.length < sliceSize) {
      throw new Error(`sla hollowing layer ${z} is shorter than ${sliceSize}`)
    }
    const zBase = z * sliceSize
    for (let i = 0; i < sliceSize; i++) {
      if (layer[i] > threshold) {
        const idx = zBase + i
        bits[idx >>> 5] = bits[idx >>> 5] | (1 << (idx & 31))
        solidBefore = solidBefore + 1
      }
    }
  }

  return { bits, totalVoxels, wordCount, solidBefore }
}

function unpackBitsToLayers(bits, width, height, depth) {
  const sliceSize = width * height
  const outLayers = new Array(depth)
  let solidAfter = 0

  for (let z = 0; z < depth; z++) {
    const layer = new Uint8Array(sliceSize)
    const zBase = z * sliceSize
    for (let i = 0; i < sliceSize; i++) {
      const idx = zBase + i
      if (((bits[idx >>> 5] >>> (idx & 31)) & 1) !== 0) {
        layer[i] = 255
        solidAfter = solidAfter + 1
      }
    }
    outLayers[z] = layer
  }

  return { layers: outLayers, solidAfter }
}

function computeSavedPct(solidBefore, solidAfter) {
  if (solidBefore <= 0) return 0
  return ((solidBefore - solidAfter) / solidBefore) * 100
}

function isSolidBit(bits, idx) {
  return ((bits[idx >>> 5] >>> (idx & 31)) & 1) !== 0
}

function pointInDrainHoleCpu(px, py, pz, holeData, holeIndex) {
  const off = holeIndex * HOLE_FLOATS
  const ax = holeData[off + 0]
  const ay = holeData[off + 1]
  const az = holeData[off + 2]
  const rSq = holeData[off + 3]
  const bx = holeData[off + 4]
  const by = holeData[off + 5]
  const bz = holeData[off + 6]

  const abx = f32(bx - ax)
  const aby = f32(by - ay)
  const abz = f32(bz - az)
  const apx = f32(px - ax)
  const apy = f32(py - ay)
  const apz = f32(pz - az)

  const abLenSq = f32(f32(f32(abx * abx) + f32(aby * aby)) + f32(abz * abz))
  let t = 0
  if (abLenSq > 1e-12) {
    const dotVal = f32(f32(f32(apx * abx) + f32(apy * aby)) + f32(apz * abz))
    t = f32(dotVal / abLenSq)
    if (t < 0) t = 0
    if (t > 1) t = 1
  }

  const cx = f32(ax + f32(abx * t))
  const cy = f32(ay + f32(aby * t))
  const cz = f32(az + f32(abz * t))
  const dx = f32(px - cx)
  const dy = f32(py - cy)
  const dz = f32(pz - cz)
  const distSq = f32(f32(f32(dx * dx) + f32(dy * dy)) + f32(dz * dz))
  return distSq <= rSq
}

const DEFAULT_MAX_DIST_BUFFER_BYTES = 256 * 1024 * 1024 // 256 MiB per EDT buffer (512 MiB for ping-pong pair)

function assertHollowMemoryBudget(width, height, depth, maxDistBytes = DEFAULT_MAX_DIST_BUFFER_BYTES) {
  const totalVoxels = width * height * depth
  const distBytes = totalVoxels * 4
  if (!Number.isFinite(distBytes) || distBytes > maxDistBytes) {
    const mb = (distBytes / (1024 * 1024)).toFixed(1)
    const capMb = (maxDistBytes / (1024 * 1024)).toFixed(0)
    throw new RangeError(
      `SLA hollowing volume ${width}x${height}x${depth} requires ${mb} MiB per EDT buffer (limit ${capMb} MiB); aborting safely instead of exhausting memory`
    )
  }
}

/**
 * Exact CPU reference implementation of 3-pass separable bounded 3D EDT SLA hollowing + drain holes.
 * Matches the WGSL compute shaders using f32 arithmetic.
 *
 * @param {Uint8Array[]} layers Stacked gray8 masks (length = layerCount, each width * height)
 * @param {object} options `{ width, height, wallThicknessMm, dx, dy, dz, origin, drainHoles, threshold }`
 * @returns {{ layers: Uint8Array[], stats: { solidBefore: number, solidAfter: number, savedPct: number } }}
 */
export function hollowMasksCpu(layers, options = {}) {
  const cfg = normalizeOptions(layers, options)
  const {
    width,
    height,
    depth,
    dx,
    dy,
    dz,
    wallThicknessSq,
    hollowActive,
    threshold,
    originX,
    originY,
    originZ,
    maxStepsX,
    maxStepsY,
    maxStepsZ,
    drainHoles,
  } = cfg

  if (depth === 0) {
    return {
      layers: [],
      stats: { solidBefore: 0, solidAfter: 0, savedPct: 0 },
    }
  }
  if (hollowActive) {
    assertHollowMemoryBudget(width, height, depth, options.maxDistBufferBytes ?? DEFAULT_MAX_DIST_BUFFER_BYTES)
  }

  const packed = packLayersToBits(layers, width, height, threshold)
  const { bits, totalVoxels, wordCount, solidBefore } = packed
  const packedHoles = packDrainHoles(drainHoles)
  const holeCount = packedHoles.count
  const holeData = packedHoles.data

  if (solidBefore === 0) {
    const emptyLayers = new Array(depth)
    const sliceSize = width * height
    for (let z = 0; z < depth; z++) {
      emptyLayers[z] = new Uint8Array(sliceSize)
    }
    return {
      layers: emptyLayers,
      stats: { solidBefore: 0, solidAfter: 0, savedPct: 0 },
    }
  }

  const sliceSize = width * height
  let distA = null

  if (hollowActive) {
    distA = new Float32Array(totalVoxels)
    const distB = new Float32Array(totalVoxels)
    const infSq = f32(SLA_HOLLOW_INF_DIST_SQ)

    // Pass 1: X-axis bounded 1D EDT
    for (let z = 0; z < depth; z++) {
      const zBase = z * sliceSize
      for (let y = 0; y < height; y++) {
        const rowBase = zBase + y * width
        for (let x = 0; x < width; x++) {
          const idx = rowBase + x
          if (!isSolidBit(bits, idx)) {
            distA[idx] = 0
            continue
          }
          let best = infSq
          for (let s = 1; s <= maxStepsX; s++) {
            let hitAir = false
            if (x < s) {
              hitAir = true
            } else if (!isSolidBit(bits, rowBase + (x - s))) {
              hitAir = true
            }
            if (!hitAir) {
              if (x + s >= width) {
                hitAir = true
              } else if (!isSolidBit(bits, rowBase + (x + s))) {
                hitAir = true
              }
            }
            if (hitAir) {
              const stepDist = f32(f32(s) * dx)
              best = f32(stepDist * stepDist)
              break
            }
          }
          distA[idx] = best
        }
      }
    }

    // Pass 2: Y-axis bounded 1D EDT
    for (let z = 0; z < depth; z++) {
      const zBase = z * sliceSize
      for (let y = 0; y < height; y++) {
        const rowBase = zBase + y * width
        for (let x = 0; x < width; x++) {
          const idx = rowBase + x
          let best = distA[idx]
          if (best <= 0) {
            distB[idx] = 0
            continue
          }
          for (let sy = -maxStepsY; sy <= maxStepsY; sy++) {
            if (sy === 0) continue
            const ny = y + sy
            const stepDist = f32(f32(sy) * dy)
            const stepSq = f32(stepDist * stepDist)
            let baseDistSq = 0
            if (ny >= 0 && ny < height) {
              baseDistSq = distA[zBase + ny * width + x]
            }
            const cand = f32(baseDistSq + stepSq)
            if (cand < best) {
              best = cand
            }
          }
          distB[idx] = best
        }
      }
    }

    // Pass 3: Z-axis bounded 1D EDT (writes back into distA)
    for (let z = 0; z < depth; z++) {
      const zBase = z * sliceSize
      for (let rem = 0; rem < sliceSize; rem++) {
        const idx = zBase + rem
        let best = distB[idx]
        if (best <= 0) {
          distA[idx] = 0
          continue
        }
        for (let sz = -maxStepsZ; sz <= maxStepsZ; sz++) {
          if (sz === 0) continue
          const nz = z + sz
          const stepDist = f32(f32(sz) * dz)
          const stepSq = f32(stepDist * stepDist)
          let baseDistSq = 0
          if (nz >= 0 && nz < depth) {
            baseDistSq = distB[nz * sliceSize + rem]
          }
          const cand = f32(baseDistSq + stepSq)
          if (cand < best) {
            best = cand
          }
        }
        distA[idx] = best
      }
    }
  }

  // Pass 4: Hollow + Drain hole carving
  const outBits = new Uint32Array(wordCount)
  for (let wordIdx = 0; wordIdx < wordCount; wordIdx++) {
    const srcWord = bits[wordIdx]
    if (srcWord === 0) continue
    const baseVoxel = wordIdx * 32
    let dstWord = 0
    for (let bit = 0; bit < 32; bit++) {
      if (((srcWord >>> bit) & 1) === 0) continue
      const idx = baseVoxel + bit
      if (idx >= totalVoxels) break

      if (hollowActive && distA[idx] > wallThicknessSq) {
        continue
      }

      let carved = false
      if (holeCount > 0) {
        const rem = idx % sliceSize
        const z = (idx - rem) / sliceSize
        const x = rem % width
        const y = (rem - x) / width
        const px = f32(originX + f32(f32(x + 0.5) * dx))
        const py = f32(originY + f32(f32(y + 0.5) * dy))
        const pz = f32(originZ + f32(f32(z + 0.5) * dz))
        for (let hi = 0; hi < holeCount; hi++) {
          if (pointInDrainHoleCpu(px, py, pz, holeData, hi)) {
            carved = true
            break
          }
        }
      }

      if (!carved) {
        dstWord = dstWord | (1 << bit)
      }
    }
    outBits[wordIdx] = dstWord >>> 0
  }

  const unpacked = unpackBitsToLayers(outBits, width, height, depth)
  return {
    layers: unpacked.layers,
    stats: {
      solidBefore,
      solidAfter: unpacked.solidAfter,
      savedPct: computeSavedPct(solidBefore, unpacked.solidAfter),
    },
  }
}

function computeDispatch2D(totalItems) {
  let groupsX = Math.ceil(totalItems / SLA_HOLLOW_WORKGROUP_SIZE)
  let groupsY = 1
  if (groupsX > MAX_WORKGROUPS_PER_DIM) {
    groupsY = Math.ceil(groupsX / MAX_WORKGROUPS_PER_DIM)
    groupsX = MAX_WORKGROUPS_PER_DIM
  }
  const strideX = groupsX * SLA_HOLLOW_WORKGROUP_SIZE
  return { groupsX, groupsY, strideX }
}

function packParamsBuffer(cfg, totalVoxels, wordCount, holeCount, strideX, applyStrideX) {
  const buf = new ArrayBuffer(PARAMS_BYTES)
  const u32 = new Uint32Array(buf)
  const f32View = new Float32Array(buf)

  u32[0] = cfg.width
  u32[1] = cfg.height
  u32[2] = cfg.depth
  u32[3] = strideX

  f32View[4] = cfg.dx
  f32View[5] = cfg.dy
  f32View[6] = cfg.dz
  f32View[7] = cfg.wallThicknessSq

  f32View[8] = cfg.originX
  f32View[9] = cfg.originY
  f32View[10] = cfg.originZ
  u32[11] = holeCount

  u32[12] = cfg.maxStepsX
  u32[13] = cfg.maxStepsY
  u32[14] = cfg.maxStepsZ
  u32[15] = totalVoxels

  u32[16] = applyStrideX
  u32[17] = wordCount
  if (cfg.hollowActive) {
    u32[18] = 1
  } else {
    u32[18] = 0
  }
  u32[19] = 0

  return buf
}

async function compileShader(device, code, label) {
  const module = device.createShaderModule({ code })
  if (typeof module.getCompilationInfo === 'function') {
    const info = await module.getCompilationInfo()
    const failure = info.messages.find(message => message.type === 'error')
    if (failure) {
      throw new Error(`sla hollow GPU ${label} shader: line ${failure.lineNum}: ${failure.message}`)
    }
  }
  return module
}

/**
 * Compile the 4 WGSL compute pipelines for 3-pass separable 3D EDT + SLA hollowing/drain holes.
 * @param {GPUDevice} device
 */
export async function makeSlaHollowGpu(device) {
  const modX = await compileShader(device, SLA_HOLLOW_EDT_X_SHADER, 'edtX')
  const modY = await compileShader(device, SLA_HOLLOW_EDT_Y_SHADER, 'edtY')
  const modZ = await compileShader(device, SLA_HOLLOW_EDT_Z_SHADER, 'edtZ')
  const modApply = await compileShader(device, SLA_HOLLOW_APPLY_SHADER, 'hollowApply')

  const edtLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'storage' } },
    ],
  })

  const applyLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'storage' } },
    ],
  })

  const edtPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [edtLayout] })
  const applyPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [applyLayout] })

  const pipeX = device.createComputePipeline({
    layout: edtPipelineLayout,
    compute: { module: modX, entryPoint: 'edtX' },
  })
  const pipeY = device.createComputePipeline({
    layout: edtPipelineLayout,
    compute: { module: modY, entryPoint: 'edtY' },
  })
  const pipeZ = device.createComputePipeline({
    layout: edtPipelineLayout,
    compute: { module: modZ, entryPoint: 'edtZ' },
  })
  const pipeApply = device.createComputePipeline({
    layout: applyPipelineLayout,
    compute: { module: modApply, entryPoint: 'hollowApply' },
  })

  const hollowMasks = async (layers, options = {}) => {
    const cfg = normalizeOptions(layers, options)
    const { width, height, depth, threshold, drainHoles, hollowActive } = cfg

    if (depth === 0) {
      return {
        layers: [],
        stats: { solidBefore: 0, solidAfter: 0, savedPct: 0, gpuMs: 0 },
      }
    }

    const packed = packLayersToBits(layers, width, height, threshold)
    const { bits, totalVoxels, wordCount, solidBefore } = packed

    if (solidBefore === 0) {
      const emptyLayers = new Array(depth)
      const sliceSize = width * height
      for (let z = 0; z < depth; z++) {
        emptyLayers[z] = new Uint8Array(sliceSize)
      }
      return {
        layers: emptyLayers,
        stats: { solidBefore: 0, solidAfter: 0, savedPct: 0, gpuMs: 0 },
      }
    }

    const packedHoles = packDrainHoles(drainHoles)
    const bitBytes = align16(wordCount * 4)
    const distBytes = align16(totalVoxels * 4)
    const holeBytes = align16(packedHoles.data.byteLength)

    const maxBinding = device.limits?.maxStorageBufferBindingSize ?? (128 * 1024 * 1024)
    const maxBuf = device.limits?.maxBufferSize ?? (256 * 1024 * 1024)
    if (
      distBytes > maxBinding || distBytes > maxBuf ||
      bitBytes > maxBinding || bitBytes > maxBuf ||
      holeBytes > maxBinding || holeBytes > maxBuf
    ) {
      throw new Error(`sla hollow GPU buffer (${distBytes} bytes) exceeds device limit`)
    }

    const voxelDispatch = computeDispatch2D(totalVoxels)
    const wordDispatch = computeDispatch2D(wordCount)

    const toDestroy = []
    const createBuf = (size, usage) => {
      const buf = device.createBuffer({ size: align16(size), usage })
      toDestroy.push(buf)
      return buf
    }

    const t0 = performance.now()
    try {
      const paramsBuf = createBuf(PARAMS_BYTES, USAGE_UNIFORM | USAGE_COPY_DST)
      const maskBuf = createBuf(bitBytes, USAGE_STORAGE | USAGE_COPY_DST)
      const distABuf = createBuf(distBytes, USAGE_STORAGE)
      const distBBuf = createBuf(distBytes, USAGE_STORAGE)
      const holesBuf = createBuf(holeBytes, USAGE_STORAGE | USAGE_COPY_DST)
      const outBitsBuf = createBuf(bitBytes, USAGE_STORAGE | USAGE_COPY_SRC)
      const readbackBuf = createBuf(bitBytes, USAGE_COPY_DST | USAGE_MAP_READ)

      const paramsData = packParamsBuffer(
        cfg,
        totalVoxels,
        wordCount,
        packedHoles.count,
        voxelDispatch.strideX,
        wordDispatch.strideX
      )
      device.queue.writeBuffer(paramsBuf, 0, paramsData)
      device.queue.writeBuffer(maskBuf, 0, bits.buffer, bits.byteOffset, bits.byteLength)
      device.queue.writeBuffer(holesBuf, 0, packedHoles.data.buffer, packedHoles.data.byteOffset, packedHoles.data.byteLength)

      const bgX = device.createBindGroup({
        layout: edtLayout,
        entries: [
          { binding: 0, resource: { buffer: paramsBuf } },
          { binding: 1, resource: { buffer: maskBuf } },
          { binding: 2, resource: { buffer: distABuf } },
        ],
      })
      const bgY = device.createBindGroup({
        layout: edtLayout,
        entries: [
          { binding: 0, resource: { buffer: paramsBuf } },
          { binding: 1, resource: { buffer: distABuf } },
          { binding: 2, resource: { buffer: distBBuf } },
        ],
      })
      const bgZ = device.createBindGroup({
        layout: edtLayout,
        entries: [
          { binding: 0, resource: { buffer: paramsBuf } },
          { binding: 1, resource: { buffer: distBBuf } },
          { binding: 2, resource: { buffer: distABuf } },
        ],
      })
      const bgApply = device.createBindGroup({
        layout: applyLayout,
        entries: [
          { binding: 0, resource: { buffer: paramsBuf } },
          { binding: 1, resource: { buffer: maskBuf } },
          { binding: 2, resource: { buffer: distABuf } },
          { binding: 3, resource: { buffer: holesBuf } },
          { binding: 4, resource: { buffer: outBitsBuf } },
        ],
      })

      const encoder = device.createCommandEncoder()

      if (hollowActive) {
        const passX = encoder.beginComputePass()
        passX.setPipeline(pipeX)
        passX.setBindGroup(0, bgX)
        passX.dispatchWorkgroups(voxelDispatch.groupsX, voxelDispatch.groupsY, 1)
        passX.end()

        const passY = encoder.beginComputePass()
        passY.setPipeline(pipeY)
        passY.setBindGroup(0, bgY)
        passY.dispatchWorkgroups(voxelDispatch.groupsX, voxelDispatch.groupsY, 1)
        passY.end()

        const passZ = encoder.beginComputePass()
        passZ.setPipeline(pipeZ)
        passZ.setBindGroup(0, bgZ)
        passZ.dispatchWorkgroups(voxelDispatch.groupsX, voxelDispatch.groupsY, 1)
        passZ.end()
      }

      const passApply = encoder.beginComputePass()
      passApply.setPipeline(pipeApply)
      passApply.setBindGroup(0, bgApply)
      passApply.dispatchWorkgroups(wordDispatch.groupsX, wordDispatch.groupsY, 1)
      passApply.end()

      encoder.copyBufferToBuffer(outBitsBuf, 0, readbackBuf, 0, bitBytes)
      device.queue.submit([encoder.finish()])

      await readbackBuf.mapAsync(MAP_MODE_READ)
      const mapped = new Uint32Array(readbackBuf.getMappedRange().slice(0))
      readbackBuf.unmap()

      const gpuMs = performance.now() - t0
      const unpacked = unpackBitsToLayers(mapped, width, height, depth)

      return {
        layers: unpacked.layers,
        stats: {
          solidBefore,
          solidAfter: unpacked.solidAfter,
          savedPct: computeSavedPct(solidBefore, unpacked.solidAfter),
          gpuMs,
        },
      }
    } finally {
      for (const buf of toDestroy) buf.destroy()
    }
  }

  return {
    hollowMasks,
    dispose() {},
  }
}

/**
 * Run 3D SDF SLA hollowing + drain hole carving on WebGPU when `hollowGpu` or `device` is provided,
 * falling back cleanly to the exact CPU reference on null or error.
 */
export async function hollowSlaLayers({ layers, options, device = null, hollowGpu = null }) {
  if (hollowGpu || device) {
    let ownedRunner = null
    try {
      let runner = hollowGpu
      if (!runner) {
        ownedRunner = await makeSlaHollowGpu(device)
        runner = ownedRunner
      }
      const gpuRes = await runner.hollowMasks(layers, options)
      return {
        layers: gpuRes.layers,
        stats: {
          engine: 'gpu',
          reason: null,
          solidBefore: gpuRes.stats.solidBefore,
          solidAfter: gpuRes.stats.solidAfter,
          savedPct: gpuRes.stats.savedPct,
          gpuMs: gpuRes.stats.gpuMs,
        },
      }
    } catch (err) {
      // Never blindly fall back to CPU when the failure is a memory/buffer size limit (would OOM the tab).
      if (err instanceof RangeError || /exceeds device limit|memory/i.test(String(err?.message ?? ''))) {
        throw err
      }
      const cpuRes = hollowMasksCpu(layers, options)
      let reason = 'WebGPU error'
      if (err && typeof err.message === 'string' && err.message.length > 0) {
        reason = err.message
      }
      return {
        layers: cpuRes.layers,
        stats: {
          engine: 'cpu',
          reason,
          solidBefore: cpuRes.stats.solidBefore,
          solidAfter: cpuRes.stats.solidAfter,
          savedPct: cpuRes.stats.savedPct,
          gpuMs: null,
        },
      }
    } finally {
      if (ownedRunner) ownedRunner.dispose()
    }
  }

  const cpuRes = hollowMasksCpu(layers, options)
  return {
    layers: cpuRes.layers,
    stats: {
      engine: 'cpu',
      reason: 'no WebGPU device',
      solidBefore: cpuRes.stats.solidBefore,
      solidAfter: cpuRes.stats.solidAfter,
      savedPct: cpuRes.stats.savedPct,
      gpuMs: null,
    },
  }
}
