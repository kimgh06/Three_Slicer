// GPU-accelerated Auto-Orient multi-orientation search.
// Matches the exact scoring formula and candidate generation of `core/orient.js`, running
//  per-direction extrema and overhang/contact reductions in parallel on WebGPU.
//
// The GPUDevice is injected by the caller; this module never touches DOM or browser globals
//  so it stays runnable under Node (with Dawn or CPU fallback).
import { bestOrientation as bestOrientationCpu } from './orient.js'
import {
  ORIENT_EXTREMA_SHADER,
  ORIENT_COST_SHADER,
  ON_BED_MM,
  FACES_BED,
  CONTACT_WEIGHT,
  HEIGHT_WEIGHT,
  KEEP_MARGIN,
} from './orient_gpu_shaders.js'

// Numeric WebGPU constants (named globals exist in browsers/workers, not on bare Node globalThis).
const BUFFER = { MAP_READ: 0x1, COPY_SRC: 0x4, COPY_DST: 0x8, UNIFORM: 0x40, STORAGE: 0x80 }
const SHADER_STAGE_COMPUTE = 0x4
const MAP_MODE_READ = 0x1
const MAX_WORKGROUPS_PER_DIMENSION = 65535

const MAX_SAMPLED_FACES = 200000
const CANDIDATES = 24
const BED_ROUNDING = 1e-3
const DOWN_AXIS = [0, 0, -1]
const AXIS_DIRECTIONS = [[0, 0, -1], [0, 0, 1], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]]

function nowMs() {
  if (globalThis.performance && typeof globalThis.performance.now === 'function') {
    return globalThis.performance.now()
  }
  return Date.now()
}

function facesOf(positions) {
  if (!positions || positions.length < 9) return []
  const count = Math.floor(positions.length / 9)
  const stride = Math.max(1, Math.ceil(count / MAX_SAMPLED_FACES))
  const faces = []
  for (let face = 0; face < count; face += stride) {
    const at = face * 9
    const ax = positions[at]
    const ay = positions[at + 1]
    const az = positions[at + 2]
    const bx = positions[at + 3]
    const by = positions[at + 4]
    const bz = positions[at + 5]
    const cx = positions[at + 6]
    const cy = positions[at + 7]
    const cz = positions[at + 8]
    const ux = bx - ax
    const uy = by - ay
    const uz = bz - az
    const vx = cx - ax
    const vy = cy - ay
    const vz = cz - az
    const nx = uy * vz - uz * vy
    const ny = uz * vx - ux * vz
    const nz = ux * vy - uy * vx
    const length = Math.hypot(nx, ny, nz)
    if (length === 0) continue
    faces.push({
      normal: [nx / length, ny / length, nz / length],
      area: (length / 2) * stride,
      corners: [[ax, ay, az], [bx, by, bz], [cx, cy, cz]],
    })
  }
  return faces
}

function candidateDirections(faces) {
  const byDirection = new Map()
  for (const face of faces) {
    const key = face.normal.map(value => Math.round(value / BED_ROUNDING)).join()
    const held = byDirection.get(key)
    if (held) {
      held.area += face.area
    } else {
      byDirection.set(key, { direction: face.normal, area: face.area })
    }
  }
  const largest = [...byDirection.values()]
    .sort((a, b) => b.area - a.area)
    .slice(0, CANDIDATES)
    .map(entry => entry.direction)
  return [...AXIS_DIRECTIONS, ...largest]
}

function packFaces(faces) {
  const data = new Float32Array(faces.length * 16)
  for (let i = 0; i < faces.length; i++) {
    const f = faces[i]
    const base = i * 16
    data[base] = f.normal[0]
    data[base + 1] = f.normal[1]
    data[base + 2] = f.normal[2]
    data[base + 3] = f.area
    data[base + 4] = f.corners[0][0]
    data[base + 5] = f.corners[0][1]
    data[base + 6] = f.corners[0][2]
    data[base + 7] = 0
    data[base + 8] = f.corners[1][0]
    data[base + 9] = f.corners[1][1]
    data[base + 10] = f.corners[1][2]
    data[base + 11] = 0
    data[base + 12] = f.corners[2][0]
    data[base + 13] = f.corners[2][1]
    data[base + 14] = f.corners[2][2]
    data[base + 15] = 0
  }
  return data
}

function packDirections(directions) {
  const data = new Float32Array(directions.length * 4)
  for (let i = 0; i < directions.length; i++) {
    const d = directions[i]
    const base = i * 4
    data[base] = d[0]
    data[base + 1] = d[1]
    data[base + 2] = d[2]
    data[base + 3] = 0
  }
  return data
}

async function compileShader(device, code, label) {
  const module = device.createShaderModule({ code })
  if (typeof module.getCompilationInfo === 'function') {
    const info = await module.getCompilationInfo()
    const failure = info.messages.find(message => message.type === 'error')
    if (failure) {
      throw new Error(`orient GPU ${label} shader: line ${failure.lineNum}: ${failure.message}`)
    }
  }
  return module
}

/**
 * Compile the WGSL auto-orient compute pipelines on a WebGPU `GPUDevice`.
 * @param {GPUDevice} device
 * @returns {Promise<{ evaluateDirections(positions, directions, overhangAngle?): Promise<object>, bestOrientation(positions, overhangAngle?, directions?): Promise<object>, dispose(): void }>}
 */
export async function makeOrientGpu(device) {
  if (!device) throw new Error('makeOrientGpu requires a WebGPU device')

  const extremaModule = await compileShader(device, ORIENT_EXTREMA_SHADER, 'extrema')
  const costModule = await compileShader(device, ORIENT_COST_SHADER, 'cost')

  const extremaLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'storage' } },
    ],
  })

  const costLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'storage' } },
    ],
  })

  const extremaPipeline = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [extremaLayout] }),
    compute: { module: extremaModule, entryPoint: 'orientExtrema' },
  })

  const costPipeline = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [costLayout] }),
    compute: { module: costModule, entryPoint: 'orientCost' },
  })

  const evaluateFaces = async (faces, directions, overhangAngle = 45) => {
    if (!faces.length || !directions || !directions.length) {
      return { scores: [], totalArea: 0, faceCount: faces.length, gpuMs: 0 }
    }

    let totalArea = 0
    for (let i = 0; i < faces.length; i++) totalArea += faces[i].area
    const sqrtArea = Math.sqrt(totalArea)
    const overhangCos = Math.cos((90 - overhangAngle) * Math.PI / 180)

    const faceCount = faces.length
    const dirCount = directions.length
    const faceData = packFaces(faces)
    const dirData = packDirections(directions)

    const paramsAB = new ArrayBuffer(32)
    const paramsU32 = new Uint32Array(paramsAB)
    const paramsF32 = new Float32Array(paramsAB)
    paramsU32[0] = faceCount
    paramsU32[1] = dirCount
    paramsF32[2] = overhangCos
    paramsF32[3] = ON_BED_MM
    paramsF32[4] = FACES_BED
    paramsF32[5] = 0
    paramsF32[6] = 0
    paramsF32[7] = 0

    const resultBytes = dirCount * 16
    let paramsBuf = null
    let facesBuf = null
    let dirsBuf = null
    let extremaBuf = null
    let costsBuf = null
    let extremaReadBuf = null
    let costsReadBuf = null
    const started = nowMs()

    try {
      paramsBuf = device.createBuffer({ size: 32, usage: BUFFER.UNIFORM | BUFFER.COPY_DST })
      facesBuf = device.createBuffer({ size: faceData.byteLength, usage: BUFFER.STORAGE | BUFFER.COPY_DST })
      dirsBuf = device.createBuffer({ size: dirData.byteLength, usage: BUFFER.STORAGE | BUFFER.COPY_DST })
      extremaBuf = device.createBuffer({
        size: resultBytes,
        usage: BUFFER.STORAGE | BUFFER.COPY_SRC,
      })
      costsBuf = device.createBuffer({
        size: resultBytes,
        usage: BUFFER.STORAGE | BUFFER.COPY_SRC,
      })
      extremaReadBuf = device.createBuffer({
        size: resultBytes,
        usage: BUFFER.MAP_READ | BUFFER.COPY_DST,
      })
      costsReadBuf = device.createBuffer({
        size: resultBytes,
        usage: BUFFER.MAP_READ | BUFFER.COPY_DST,
      })

      device.queue.writeBuffer(paramsBuf, 0, paramsAB)
      device.queue.writeBuffer(facesBuf, 0, faceData)
      device.queue.writeBuffer(dirsBuf, 0, dirData)

      const extremaBindGroup = device.createBindGroup({
        layout: extremaLayout,
        entries: [
          { binding: 0, resource: { buffer: paramsBuf } },
          { binding: 1, resource: { buffer: facesBuf } },
          { binding: 2, resource: { buffer: dirsBuf } },
          { binding: 3, resource: { buffer: extremaBuf } },
        ],
      })

      const costBindGroup = device.createBindGroup({
        layout: costLayout,
        entries: [
          { binding: 0, resource: { buffer: paramsBuf } },
          { binding: 1, resource: { buffer: facesBuf } },
          { binding: 2, resource: { buffer: dirsBuf } },
          { binding: 3, resource: { buffer: extremaBuf } },
          { binding: 4, resource: { buffer: costsBuf } },
        ],
      })

      let groupsX = dirCount
      let groupsY = 1
      if (groupsX > MAX_WORKGROUPS_PER_DIMENSION) {
        groupsY = Math.ceil(groupsX / MAX_WORKGROUPS_PER_DIMENSION)
        groupsX = MAX_WORKGROUPS_PER_DIMENSION
      }

      const encoder = device.createCommandEncoder()

      const pass1 = encoder.beginComputePass()
      pass1.setPipeline(extremaPipeline)
      pass1.setBindGroup(0, extremaBindGroup)
      pass1.dispatchWorkgroups(groupsX, groupsY, 1)
      pass1.end()

      const pass2 = encoder.beginComputePass()
      pass2.setPipeline(costPipeline)
      pass2.setBindGroup(0, costBindGroup)
      pass2.dispatchWorkgroups(groupsX, groupsY, 1)
      pass2.end()

      encoder.copyBufferToBuffer(extremaBuf, 0, extremaReadBuf, 0, resultBytes)
      encoder.copyBufferToBuffer(costsBuf, 0, costsReadBuf, 0, resultBytes)
      device.queue.submit([encoder.finish()])

      await Promise.all([
        extremaReadBuf.mapAsync(MAP_MODE_READ),
        costsReadBuf.mapAsync(MAP_MODE_READ),
      ])

      const extremaOut = new Float32Array(new Float32Array(extremaReadBuf.getMappedRange()))
      const costsOut = new Float32Array(new Float32Array(costsReadBuf.getMappedRange()))
      extremaReadBuf.unmap()
      costsReadBuf.unmap()

      const gpuMs = nowMs() - started
      const scores = new Array(dirCount)
      for (let d = 0; d < dirCount; d++) {
        const base = d * 4
        const minHeight = extremaOut[base]
        const maxHeight = extremaOut[base + 1]
        const overhang = costsOut[base]
        const contact = costsOut[base + 1]
        const cost = overhang - CONTACT_WEIGHT * contact + HEIGHT_WEIGHT * (maxHeight - minHeight) * sqrtArea
        scores[d] = {
          direction: directions[d],
          cost,
          overhang,
          contact,
          minHeight,
          maxHeight,
        }
      }

      return { scores, totalArea, faceCount, gpuMs }
    } finally {
      if (paramsBuf) paramsBuf.destroy()
      if (facesBuf) facesBuf.destroy()
      if (dirsBuf) dirsBuf.destroy()
      if (extremaBuf) extremaBuf.destroy()
      if (costsBuf) costsBuf.destroy()
      if (extremaReadBuf) extremaReadBuf.destroy()
      if (costsReadBuf) costsReadBuf.destroy()
    }
  }

  const evaluateDirections = async (positions, directions, overhangAngle = 45) => {
    const faces = facesOf(positions)
    return evaluateFaces(faces, directions, overhangAngle)
  }

  const bestOrientation = async (positions, overhangAngle = 45, customDirections = null) => {
    const faces = facesOf(positions)
    if (!faces.length) {
      return { direction: null, candidates: 0, gpuMs: 0, scores: [] }
    }

    let directions = null
    let hasPrependedBaseline = false
    if (customDirections && customDirections.length) {
      directions = [DOWN_AXIS, ...customDirections]
      hasPrependedBaseline = true
    } else {
      directions = candidateDirections(faces)
    }

    const { scores, totalArea, gpuMs } = await evaluateFaces(faces, directions, overhangAngle)
    if (!scores.length) {
      return { direction: null, candidates: 0, gpuMs, scores: [] }
    }

    const current = scores[0].cost
    let best = null
    let bestCost = current
    let startIdx = 0
    if (hasPrependedBaseline) startIdx = 1

    for (let i = startIdx; i < scores.length; i++) {
      if (scores[i].cost < bestCost) {
        best = scores[i].direction
        bestCost = scores[i].cost
      }
    }

    if (current - bestCost < KEEP_MARGIN * totalArea) {
      best = null
    }

    let candidateCount = scores.length
    let outScores = scores
    if (hasPrependedBaseline) {
      candidateCount = scores.length - 1
      outScores = scores.slice(1)
    }

    return { direction: best, candidates: candidateCount, gpuMs, scores: outScores }
  }

  const dispose = () => {}
  return { evaluateDirections, bestOrientation, dispose }
}

/**
 * Run GPU-accelerated auto-orient when `device` or `orientGpu` is provided, falling back
 *  cleanly to CPU `bestOrientation` from `core/orient.js` on null or error.
 * @param {Float32Array|number[]} positions model-frame triangle soup, nine floats per face
 * @param {{ device?: GPUDevice|null, overhangAngle?: number, orientGpu?: object|null, directions?: number[][]|null }} [options]
 * @returns {Promise<{ direction: number[]|null, engine: 'gpu'|'cpu', reason: string|null, gpuMs: number, candidates: number }>}
 */
export async function bestOrientationGpu(positions, options = {}) {
  const device = options.device ?? null
  const overhangAngle = options.overhangAngle ?? 45
  const orientGpu = options.orientGpu ?? null
  const directions = options.directions ?? null

  if (!orientGpu && !device) {
    const direction = bestOrientationCpu(positions, overhangAngle)
    return {
      direction,
      engine: 'cpu',
      reason: 'no WebGPU device',
      gpuMs: 0,
      candidates: 0,
    }
  }

  let runner = orientGpu
  let createdRunner = false
  try {
    if (!runner) {
      runner = await makeOrientGpu(device)
      createdRunner = true
    }
    const result = await runner.bestOrientation(positions, overhangAngle, directions)
    return {
      direction: result.direction,
      engine: 'gpu',
      reason: null,
      gpuMs: result.gpuMs,
      candidates: result.candidates,
    }
  } catch (err) {
    const reason = err?.message ?? String(err)
    const direction = bestOrientationCpu(positions, overhangAngle)
    return {
      direction,
      engine: 'cpu',
      reason,
      gpuMs: 0,
      candidates: 0,
    }
  } finally {
    if (createdRunner && runner) runner.dispose()
  }
}
