// GPU-accelerated 2.5D CNC stock removal simulation (GridSpace Raster Path) with CPU fallback.
// Pure core module: runs under Node with zero DOM, React, renderer, or AGPL dependencies.
// Zero ternary operators per repository rules.

import { ROLE } from './toolpath_encoding.js'
import {
  createStockHeightfield,
  carveMove,
  computeComparisonColors,
} from './cnc_stock_sim.js'
import {
  CNC_SIM_WORKGROUP_X,
  CNC_SIM_WORKGROUP_Y,
  CNC_TOOL_TYPE,
  CNC_CARVE_SHADER,
  CNC_COMPARE_SHADER,
} from './cnc_stock_sim_gpu_shaders.js'

const SHADER_STAGE_COMPUTE = 0x0004
const USAGE_MAP_READ = 0x0001
const USAGE_COPY_SRC = 0x0004
const USAGE_COPY_DST = 0x0008
const USAGE_UNIFORM = 0x0040
const USAGE_STORAGE = 0x0080
const MAP_MODE_READ = 0x0001

const CARVE_PARAMS_BYTES = 48
const COMPARE_PARAMS_BYTES = 16
const MOVE_BYTES = 48
const MOVE_STRIDE_U32 = 12

function align16(bytes) {
  return Math.max(16, Math.ceil(bytes / 16) * 16)
}

function resolveGridGeometry(stockBox, maxDim = 140, gridW = null, gridH = null) {
  const minX = Number(stockBox?.min?.[0] ?? 0)
  const minY = Number(stockBox?.min?.[1] ?? 0)
  const minZ = Number(stockBox?.min?.[2] ?? 0)
  const maxX = Math.max(minX + 1e-3, Number(stockBox?.max?.[0] ?? minX + 10))
  const maxY = Math.max(minY + 1e-3, Number(stockBox?.max?.[1] ?? minY + 10))
  const maxZ = Math.max(minZ + 1e-3, Number(stockBox?.max?.[2] ?? minZ + 10))

  const sizeX = maxX - minX
  const sizeY = maxY - minY

  let nx = 0
  let ny = 0
  if (Number.isFinite(gridW) && gridW >= 4 && Number.isFinite(gridH) && gridH >= 4) {
    nx = Math.round(gridW)
    ny = Math.round(gridH)
  } else {
    const dim = Math.max(4, Math.round(Number(maxDim) || 140))
    if (sizeX >= sizeY) {
      nx = dim
      ny = Math.max(4, Math.round(dim * (sizeY / sizeX)))
    } else {
      ny = dim
      nx = Math.max(4, Math.round(dim * (sizeX / sizeY)))
    }
  }

  const stepX = sizeX / (nx - 1)
  const stepY = sizeY / (ny - 1)

  return {
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
    gridW: nx,
    gridH: ny,
    stepX,
    stepY,
  }
}

function encodeToolParams(tool) {
  const r = Math.max(0.05, (Number(tool?.diameter) || 6) / 2)
  const typeName = tool?.type ?? 'flat'
  const toolType = CNC_TOOL_TYPE[typeName] ?? CNC_TOOL_TYPE.flat
  let tipParam = 0

  if (toolType === CNC_TOOL_TYPE.bull) {
    tipParam = Math.max(0, Math.min(r, Number(tool?.cornerRadius) || 0))
  } else if (toolType === CNC_TOOL_TYPE.vbit) {
    const angleDeg = Math.max(1, Math.min(179, Number(tool?.vAngle) || 90))
    const halfRad = (angleDeg * Math.PI) / 360
    tipParam = 1 / Math.tan(halfRad)
  } else if (toolType === CNC_TOOL_TYPE.drill) {
    const angleDeg = Math.max(1, Math.min(179, Number(tool?.vAngle) || 118))
    const halfRad = (angleDeg * Math.PI) / 360
    tipParam = 1 / Math.tan(halfRad)
  }

  return { r, tipParam, toolType }
}

/**
 * Pack cutting moves (excluding `ROLE.TRAVEL`) into a 48-byte-aligned ArrayBuffer matching WGSL `MoveData`.
 */
function packMoves(moves, defaultTool = null) {
  if (!Array.isArray(moves) || moves.length === 0) {
    return { count: 0, buffer: new ArrayBuffer(0) }
  }

  const active = []
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i]
    if (!m) continue
    if (m.role === ROLE.TRAVEL) continue
    const tMax = Math.max(0, Math.min(1, Number(m.tEnd ?? 1)))
    if (tMax <= 0) continue
    active.push({ m, tMax })
  }

  const count = active.length
  if (count === 0) {
    return { count: 0, buffer: new ArrayBuffer(0) }
  }

  const buffer = new ArrayBuffer(count * MOVE_BYTES)
  const f32 = new Float32Array(buffer)
  const u32 = new Uint32Array(buffer)

  for (let i = 0; i < count; i++) {
    const { m, tMax } = active[i]
    const x0 = Number(m.x0) || 0
    const y0 = Number(m.y0) || 0
    const z0 = Number(m.z0) || 0
    const ex = x0 + ((Number(m.x1) || 0) - x0) * tMax
    const ey = y0 + ((Number(m.y1) || 0) - y0) * tMax
    const ez = z0 + ((Number(m.z1) || 0) - z0) * tMax

    const tool = m.tool ?? defaultTool
    const { r, tipParam, toolType } = encodeToolParams(tool)

    const off = i * MOVE_STRIDE_U32
    f32[off + 0] = x0
    f32[off + 1] = y0
    f32[off + 2] = z0
    f32[off + 3] = ex
    f32[off + 4] = ey
    f32[off + 5] = ez
    f32[off + 6] = r
    f32[off + 7] = tipParam
    u32[off + 8] = toolType
    u32[off + 9] = 0
    u32[off + 10] = 0
    u32[off + 11] = 0
  }

  return { count, buffer }
}

function packCarveParams(geom, moveCount) {
  const buf = new ArrayBuffer(CARVE_PARAMS_BYTES)
  const u32 = new Uint32Array(buf)
  const f32 = new Float32Array(buf)
  u32[0] = geom.gridW
  u32[1] = geom.gridH
  u32[2] = moveCount
  u32[3] = 0
  f32[4] = geom.minX
  f32[5] = geom.minY
  f32[6] = geom.stepX
  f32[7] = geom.stepY
  f32[8] = geom.minZ
  f32[9] = 0
  f32[10] = 0
  f32[11] = 0
  return buf
}

function packCompareParams(gridW, gridH, tolerance) {
  const buf = new ArrayBuffer(COMPARE_PARAMS_BYTES)
  const u32 = new Uint32Array(buf)
  const f32 = new Float32Array(buf)
  u32[0] = gridW
  u32[1] = gridH
  f32[2] = tolerance
  f32[3] = 0
  return buf
}

async function compileShader(device, code, label) {
  const module = device.createShaderModule({ code })
  if (typeof module.getCompilationInfo === 'function') {
    const info = await module.getCompilationInfo()
    const failure = info.messages.find(message => message.type === 'error')
    if (failure) {
      throw new Error(`cnc stock sim GPU ${label} shader: line ${failure.lineNum}: ${failure.message}`)
    }
  }
  return module
}

function copyModelZ(target, source, cells) {
  if (!source || source.length < cells) return
  if (typeof source.subarray === 'function') {
    target.set(source.subarray(0, cells))
  } else {
    target.set(source.slice(0, cells))
  }
}

function runCpuSimulation({ stockBox, moves, tool, maxDim, gridW, gridH, modelZ, tolerance }) {
  const geom = resolveGridGeometry(stockBox, maxDim, gridW, gridH)
  let hf = null
  if (Number.isFinite(gridW) && gridW >= 4 && Number.isFinite(gridH) && gridH >= 4) {
    const count = geom.gridW * geom.gridH
    const zGrid = new Float32Array(count)
    const modelZArr = new Float32Array(count)
    const touched = new Uint8Array(count)
    zGrid.fill(geom.maxZ)
    modelZArr.fill(geom.minZ)
    hf = {
      minX: geom.minX,
      minY: geom.minY,
      minZ: geom.minZ,
      maxX: geom.maxX,
      maxY: geom.maxY,
      maxZ: geom.maxZ,
      nx: geom.gridW,
      ny: geom.gridH,
      stepX: geom.stepX,
      stepY: geom.stepY,
      zGrid,
      modelZ: modelZArr,
      touched,
    }
  } else {
    hf = createStockHeightfield(stockBox, maxDim)
  }

  const cells = hf.nx * hf.ny
  copyModelZ(hf.modelZ, modelZ, cells)

  let carvedCount = 0
  if (Array.isArray(moves)) {
    for (let i = 0; i < moves.length; i++) {
      const m = moves[i]
      if (!m) continue
      if (m.role === ROLE.TRAVEL) continue
      const tEnd = m.tEnd ?? 1
      if (m.tool || !tool) {
        carveMove(hf, m, tEnd)
      } else {
        carveMove(hf, { ...m, tool }, tEnd)
      }
      carvedCount = carvedCount + 1
    }
  }

  let colors = null
  if (modelZ && modelZ.length >= cells) {
    colors = computeComparisonColors(hf, tolerance)
  }

  return {
    zGrid: hf.zGrid,
    touched: hf.touched,
    colors,
    gridW: hf.nx,
    gridH: hf.ny,
    cells,
    carvedCount,
  }
}

/**
 * Compile the CNC 2.5D stock removal and comparison WGSL shaders on `device` and return a reusable runner.
 * @param {GPUDevice} device
 */
export async function makeCncStockSimGpu(device) {
  const carveModule = await compileShader(device, CNC_CARVE_SHADER, 'carve')
  const compareModule = await compileShader(device, CNC_COMPARE_SHADER, 'compare')

  const carveBgl = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'storage' } },
      { binding: 3, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'storage' } },
    ],
  })

  const compareBgl = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'storage' } },
    ],
  })

  const carvePipeline = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [carveBgl] }),
    compute: { module: carveModule, entryPoint: 'carveMoves' },
  })

  const comparePipeline = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [compareBgl] }),
    compute: { module: compareModule, entryPoint: 'compareStock' },
  })

  /**
   * Create a persistent GPU heightfield session with resident `zGrid`, `touched`, and `modelZ` buffers.
   */
  const createSession = ({ stockBox, gridW = null, gridH = null, maxDim = 140, modelZ = null }) => {
    const geom = resolveGridGeometry(stockBox, maxDim, gridW, gridH)
    const cells = geom.gridW * geom.gridH
    const gridBytes = align16(cells * 4)

    const maxBinding = device.limits?.maxStorageBufferBindingSize ?? (128 * 1024 * 1024)
    const maxBuf = device.limits?.maxBufferSize ?? (256 * 1024 * 1024)
    if (gridBytes > maxBinding || gridBytes > maxBuf) {
      throw new Error(`cnc stock sim GPU heightfield (${gridBytes} bytes) exceeds device limit`)
    }

    const zGridBuf = device.createBuffer({
      size: gridBytes,
      usage: USAGE_STORAGE | USAGE_COPY_SRC | USAGE_COPY_DST,
    })
    const touchedBuf = device.createBuffer({
      size: gridBytes,
      usage: USAGE_STORAGE | USAGE_COPY_SRC | USAGE_COPY_DST,
    })
    const modelZBuf = device.createBuffer({
      size: gridBytes,
      usage: USAGE_STORAGE | USAGE_COPY_DST,
    })

    const initZ = new Float32Array(cells)
    initZ.fill(geom.maxZ)
    const initTouched = new Uint32Array(cells)
    const initModelZ = new Float32Array(cells)
    initModelZ.fill(geom.minZ)
    copyModelZ(initModelZ, modelZ, cells)

    device.queue.writeBuffer(zGridBuf, 0, initZ)
    device.queue.writeBuffer(touchedBuf, 0, initTouched)
    device.queue.writeBuffer(modelZBuf, 0, initModelZ)

    const groupsX = Math.ceil(geom.gridW / CNC_SIM_WORKGROUP_X)
    const groupsY = Math.ceil(geom.gridH / CNC_SIM_WORKGROUP_Y)
    let disposed = false

    const ensureAlive = () => {
      if (disposed) {
        throw new Error('cnc stock sim GPU session has been disposed')
      }
    }

    const reset = () => {
      ensureAlive()
      device.queue.writeBuffer(zGridBuf, 0, initZ)
      device.queue.writeBuffer(touchedBuf, 0, initTouched)
    }

    const carveMoves = async (moves, defaultTool = null) => {
      ensureAlive()
      const packed = packMoves(moves, defaultTool)
      if (packed.count === 0) {
        return { carvedMoves: 0, gpuMs: 0 }
      }

      const limitBytes = Math.min(maxBinding, maxBuf)
      const maxMovesPerBatch = Math.max(1, Math.floor(limitBytes / MOVE_BYTES))
      const t0 = performance.now()
      let offsetMoves = 0

      while (offsetMoves < packed.count) {
        const batchCount = Math.min(maxMovesPerBatch, packed.count - offsetMoves)
        const batchByteOffset = offsetMoves * MOVE_BYTES
        const batchByteLength = batchCount * MOVE_BYTES
        const moveBufSize = align16(batchByteLength)

        const toDestroy = []
        try {
          const paramsBuf = device.createBuffer({
            size: CARVE_PARAMS_BYTES,
            usage: USAGE_UNIFORM | USAGE_COPY_DST,
          })
          toDestroy.push(paramsBuf)

          const movesBuf = device.createBuffer({
            size: moveBufSize,
            usage: USAGE_STORAGE | USAGE_COPY_DST,
          })
          toDestroy.push(movesBuf)

          device.queue.writeBuffer(paramsBuf, 0, packCarveParams(geom, batchCount))
          device.queue.writeBuffer(movesBuf, 0, packed.buffer, batchByteOffset, batchByteLength)

          const bindGroup = device.createBindGroup({
            layout: carveBgl,
            entries: [
              { binding: 0, resource: { buffer: paramsBuf } },
              { binding: 1, resource: { buffer: movesBuf } },
              { binding: 2, resource: { buffer: zGridBuf } },
              { binding: 3, resource: { buffer: touchedBuf } },
            ],
          })

          const encoder = device.createCommandEncoder()
          const pass = encoder.beginComputePass()
          pass.setPipeline(carvePipeline)
          pass.setBindGroup(0, bindGroup)
          pass.dispatchWorkgroups(groupsX, groupsY, 1)
          pass.end()
          device.queue.submit([encoder.finish()])
        } finally {
          for (const buf of toDestroy) buf.destroy()
        }

        offsetMoves = offsetMoves + batchCount
      }

      if (typeof device.queue.onSubmittedWorkDone === 'function') {
        await device.queue.onSubmittedWorkDone()
      }

      return {
        carvedMoves: packed.count,
        gpuMs: performance.now() - t0,
      }
    }

    const readHeightfield = async () => {
      ensureAlive()
      const toDestroy = []
      try {
        const zReadBuf = device.createBuffer({
          size: gridBytes,
          usage: USAGE_COPY_DST | USAGE_MAP_READ,
        })
        toDestroy.push(zReadBuf)

        const tReadBuf = device.createBuffer({
          size: gridBytes,
          usage: USAGE_COPY_DST | USAGE_MAP_READ,
        })
        toDestroy.push(tReadBuf)

        const encoder = device.createCommandEncoder()
        encoder.copyBufferToBuffer(zGridBuf, 0, zReadBuf, 0, gridBytes)
        encoder.copyBufferToBuffer(touchedBuf, 0, tReadBuf, 0, gridBytes)
        device.queue.submit([encoder.finish()])

        await Promise.all([
          zReadBuf.mapAsync(MAP_MODE_READ),
          tReadBuf.mapAsync(MAP_MODE_READ),
        ])

        const zFull = new Float32Array(zReadBuf.getMappedRange().slice(0))
        zReadBuf.unmap()
        const tFull = new Uint32Array(tReadBuf.getMappedRange().slice(0))
        tReadBuf.unmap()

        const zGrid = zFull.slice(0, cells)
        const touched = new Uint8Array(cells)
        for (let i = 0; i < cells; i++) {
          if (tFull[i] !== 0) touched[i] = 1
        }

        return {
          zGrid,
          touched,
          gridW: geom.gridW,
          gridH: geom.gridH,
          minX: geom.minX,
          minY: geom.minY,
          minZ: geom.minZ,
          maxX: geom.maxX,
          maxY: geom.maxY,
          maxZ: geom.maxZ,
          stepX: geom.stepX,
          stepY: geom.stepY,
        }
      } finally {
        for (const buf of toDestroy) buf.destroy()
      }
    }

    const compareColors = async (tolerance = 0.25) => {
      ensureAlive()
      const colorFloats = cells * 3
      const colorBytes = align16(colorFloats * 4)
      if (colorBytes > maxBinding || colorBytes > maxBuf) {
        throw new Error(`cnc stock sim GPU colors buffer (${colorBytes} bytes) exceeds device limit`)
      }

      const toDestroy = []
      try {
        const paramsBuf = device.createBuffer({
          size: COMPARE_PARAMS_BYTES,
          usage: USAGE_UNIFORM | USAGE_COPY_DST,
        })
        toDestroy.push(paramsBuf)

        const colorsBuf = device.createBuffer({
          size: colorBytes,
          usage: USAGE_STORAGE | USAGE_COPY_SRC,
        })
        toDestroy.push(colorsBuf)

        const readBuf = device.createBuffer({
          size: colorBytes,
          usage: USAGE_COPY_DST | USAGE_MAP_READ,
        })
        toDestroy.push(readBuf)

        device.queue.writeBuffer(paramsBuf, 0, packCompareParams(geom.gridW, geom.gridH, Number(tolerance) || 0.25))

        const bindGroup = device.createBindGroup({
          layout: compareBgl,
          entries: [
            { binding: 0, resource: { buffer: paramsBuf } },
            { binding: 1, resource: { buffer: zGridBuf } },
            { binding: 2, resource: { buffer: modelZBuf } },
            { binding: 3, resource: { buffer: touchedBuf } },
            { binding: 4, resource: { buffer: colorsBuf } },
          ],
        })

        const encoder = device.createCommandEncoder()
        const pass = encoder.beginComputePass()
        pass.setPipeline(comparePipeline)
        pass.setBindGroup(0, bindGroup)
        pass.dispatchWorkgroups(groupsX, groupsY, 1)
        pass.end()
        encoder.copyBufferToBuffer(colorsBuf, 0, readBuf, 0, colorBytes)
        device.queue.submit([encoder.finish()])

        await readBuf.mapAsync(MAP_MODE_READ)
        const mapped = new Float32Array(readBuf.getMappedRange().slice(0))
        readBuf.unmap()

        return mapped.slice(0, colorFloats)
      } finally {
        for (const buf of toDestroy) buf.destroy()
      }
    }

    const dispose = () => {
      if (disposed) return
      disposed = true
      zGridBuf.destroy()
      touchedBuf.destroy()
      modelZBuf.destroy()
    }

    return {
      gridW: geom.gridW,
      gridH: geom.gridH,
      carveMoves,
      readHeightfield,
      compareColors,
      reset,
      dispose,
    }
  }

  /**
   * One-shot stock simulation on GPU, disposing all buffers in `finally`.
   */
  const simulateStock = async ({
    stockBox,
    moves,
    tool = null,
    maxDim = 140,
    gridW = null,
    gridH = null,
    modelZ = null,
    tolerance = 0.25,
  }) => {
    const t0 = performance.now()
    const session = createSession({ stockBox, gridW, gridH, maxDim, modelZ })
    try {
      const carveRes = await session.carveMoves(moves, tool)
      const hf = await session.readHeightfield()
      let colors = null
      const cells = hf.gridW * hf.gridH
      if (modelZ && modelZ.length >= cells) {
        colors = await session.compareColors(tolerance)
      }
      return {
        zGrid: hf.zGrid,
        touched: hf.touched,
        colors,
        gridW: hf.gridW,
        gridH: hf.gridH,
        carvedMoves: carveRes.carvedMoves,
        gpuMs: performance.now() - t0,
      }
    } finally {
      session.dispose()
    }
  }

  return {
    createSession,
    simulateStock,
    dispose() {},
  }
}

/**
 * Simulate CNC 2.5D stock removal on GPU when `device` or `simGpu` is supplied,
 * falling back cleanly to CPU (`cnc_stock_sim.js`) on null or error.
 */
export async function simulateCncStock({
  stockBox,
  moves,
  tool = null,
  maxDim = 140,
  gridW = null,
  gridH = null,
  modelZ = null,
  tolerance = 0.25,
  device = null,
  simGpu = null,
}) {
  let moveCount = 0
  if (Array.isArray(moves)) {
    moveCount = moves.length
  }

  if (simGpu || device) {
    let ownedRunner = null
    try {
      let runner = simGpu
      if (!runner) {
        ownedRunner = await makeCncStockSimGpu(device)
        runner = ownedRunner
      }
      const gpuRes = await runner.simulateStock({
        stockBox,
        moves,
        tool,
        maxDim,
        gridW,
        gridH,
        modelZ,
        tolerance,
      })
      return {
        zGrid: gpuRes.zGrid,
        touched: gpuRes.touched,
        colors: gpuRes.colors,
        gridW: gpuRes.gridW,
        gridH: gpuRes.gridH,
        stats: {
          engine: 'gpu',
          reason: null,
          cells: gpuRes.gridW * gpuRes.gridH,
          moveCount,
          gpuMs: gpuRes.gpuMs,
        },
      }
    } catch (err) {
      const cpuRes = runCpuSimulation({ stockBox, moves, tool, maxDim, gridW, gridH, modelZ, tolerance })
      let reason = 'WebGPU error'
      if (err && typeof err.message === 'string' && err.message.length > 0) {
        reason = err.message
      }
      return {
        zGrid: cpuRes.zGrid,
        touched: cpuRes.touched,
        colors: cpuRes.colors,
        gridW: cpuRes.gridW,
        gridH: cpuRes.gridH,
        stats: {
          engine: 'cpu',
          reason,
          cells: cpuRes.cells,
          moveCount,
          gpuMs: null,
        },
      }
    } finally {
      if (ownedRunner) ownedRunner.dispose()
    }
  }

  const cpuRes = runCpuSimulation({ stockBox, moves, tool, maxDim, gridW, gridH, modelZ, tolerance })
  return {
    zGrid: cpuRes.zGrid,
    touched: cpuRes.touched,
    colors: cpuRes.colors,
    gridW: cpuRes.gridW,
    gridH: cpuRes.gridH,
    stats: {
      engine: 'cpu',
      reason: 'no WebGPU device',
      cells: cpuRes.cells,
      moveCount,
      gpuMs: null,
    },
  }
}
