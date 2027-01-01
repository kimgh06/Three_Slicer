// GPU-accelerated Auto-Orient test suite (core/orient_gpu.js + core/orient_gpu_shaders.js):
//   [parity]   Synthetic tilted pyramid, overhang L-bracket, and box: CPU fallback matches orient.js
//              bestOrientation; mock WebGPU execution verifies buffer packing, two-pass reduction,
//              custom direction sweeps, and buffer destroy() cleanup.
//   [fallback] device: null and failing fake devices fall back cleanly to CPU with `reason`.
//   [gpu]      Real WebGPU execution via Dawn (ORIENT_GPU_WEBGPU_PATH or `webgpu`) asserting exact
//              direction match with CPU bestOrientation; skips cleanly when absent.
//
// Run: node viewer-package/tests/test_orient_gpu.mjs
import { strict as assert } from 'node:assert'
import { bestOrientation } from '../src/core/orient.js'
import { makeOrientGpu, bestOrientationGpu } from '../src/core/orient_gpu.js'
import {
  ORIENT_EXTREMA_SHADER,
  ORIENT_COST_SHADER,
  ON_BED_MM,
  FACES_BED,
} from '../src/core/orient_gpu_shaders.js'

let passed = 0
let skipped = 0
const ok = (name) => { passed++; console.log('  ok', name) }
const skip = (name) => { skipped++; console.log('  skip', name) }

function appendBox(out, ox, oy, oz, sx, sy, sz) {
  const c = [
    [ox, oy, oz],
    [ox + sx, oy, oz],
    [ox + sx, oy + sy, oz],
    [ox, oy + sy, oz],
    [ox, oy, oz + sz],
    [ox + sx, oy, oz + sz],
    [ox + sx, oy + sy, oz + sz],
    [ox, oy + sy, oz + sz],
  ]
  // Outward-facing CCW triangles
  const faces = [
    [0, 2, 1], [0, 3, 2], // -Z
    [4, 5, 6], [4, 6, 7], // +Z
    [0, 1, 5], [0, 5, 4], // -Y
    [1, 2, 6], [1, 6, 5], // +X
    [2, 3, 7], [2, 7, 6], // +Y
    [3, 0, 4], [3, 4, 7], // -X
  ]
  for (const [i0, i1, i2] of faces) {
    out.push(...c[i0], ...c[i1], ...c[i2])
  }
}

function makeBox(sx, sy, sz) {
  const out = []
  appendBox(out, 0, 0, 0, sx, sy, sz)
  return new Float32Array(out)
}

// Inverted L-bracket: vertical stem + top horizontal overhang bar in +X, so standing as-is
// has a large unsupported ceiling at -Z; laying it flat on -Y or +Z removes the overhang.
function makeOverhangLBracket() {
  const out = []
  appendBox(out, 0, 0, 0, 6, 10, 30)   // tall stem
  appendBox(out, 6, 0, 24, 24, 10, 6)  // cantilevered overhang arm at top
  return new Float32Array(out)
}

// Pyramid with large flat base tilted 35 degrees around X so its base normal is off-axis.
function makeTiltedPyramid() {
  const base = [
    [-15, -15, 0],
    [15, -15, 0],
    [15, 15, 0],
    [-15, 15, 0],
  ]
  const apex = [0, 0, 25]
  const raw = []
  // Base (-Z normal when upright)
  raw.push(base[0], base[2], base[1])
  raw.push(base[0], base[3], base[2])
  // Four side faces (outward normals)
  raw.push(base[0], base[1], apex)
  raw.push(base[1], base[2], apex)
  raw.push(base[2], base[3], apex)
  raw.push(base[3], base[0], apex)

  // Rotate by 145 deg around X so the large base faces mostly +Z (upside down & tilted)
  const rad = 145 * Math.PI / 180
  const cosA = Math.cos(rad)
  const sinA = Math.sin(rad)
  const out = new Float32Array(raw.length * 3)
  for (let i = 0; i < raw.length; i++) {
    const [x, y, z] = raw[i]
    out[i * 3] = x
    out[i * 3 + 1] = y * cosA - z * sinA
    out[i * 3 + 2] = y * sinA + z * cosA
  }
  return out
}

function assertDirectionsMatch(actual, expected, label) {
  if (expected === null) {
    assert.equal(actual, null, `${label}: expected null, got ${JSON.stringify(actual)}`)
    return
  }
  assert.ok(Array.isArray(actual) && actual.length === 3, `${label}: expected 3-vector, got ${JSON.stringify(actual)}`)
  const dot = actual[0] * expected[0] + actual[1] * expected[1] + actual[2] * expected[2]
  assert.ok(dot > 0.9999, `${label}: direction mismatch actual=${actual} expected=${expected} dot=${dot}`)
}

// A lightweight software WebGPU mock device that executes the exact two-pass shader contract
// and tracks buffer creation/destruction so we verify JS orchestration without Dawn.
function makeMockWebGpuDevice() {
  const createdBuffers = []
  const destroyedBuffers = new Set()

  const createBuffer = ({ size, usage }) => {
    const data = new ArrayBuffer(size)
    const buf = {
      size,
      usage,
      _data: data,
      _mapped: false,
      async mapAsync() { buf._mapped = true },
      getMappedRange() { return buf._data },
      unmap() { buf._mapped = false },
      destroy() { destroyedBuffers.add(buf) },
    }
    createdBuffers.push(buf)
    return buf
  }

  const device = {
    createdBuffers,
    destroyedBuffers,
    createShaderModule({ code }) {
      assert.ok(typeof code === 'string' && code.length > 0)
      return {
        code,
        async getCompilationInfo() { return { messages: [] } },
      }
    },
    createBindGroupLayout(desc) { return desc },
    createPipelineLayout(desc) { return desc },
    createComputePipeline(desc) { return desc },
    createBuffer,
    createBindGroup(desc) { return desc },
    createCommandEncoder() {
      const ops = []
      return {
        beginComputePass() {
          let pipeline = null
          let bindGroup = null
          return {
            setPipeline(p) { pipeline = p },
            setBindGroup(_idx, bg) { bindGroup = bg },
            dispatchWorkgroups(gx, gy) { ops.push({ kind: 'dispatch', pipeline, bindGroup, gx, gy }) },
            end() {},
          }
        },
        copyBufferToBuffer(src, srcOff, dst, dstOff, size) {
          ops.push({ kind: 'copy', src, srcOff, dst, dstOff, size })
        },
        finish() { return { ops } },
      }
    },
    queue: {
      writeBuffer(buf, offset, data) {
        let src = null
        if (ArrayBuffer.isView(data)) {
          src = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        } else {
          src = new Uint8Array(data)
        }
        new Uint8Array(buf._data, offset, src.byteLength).set(src)
      },
      submit(cmdBuffers) {
        for (const cmd of cmdBuffers) {
          for (const op of cmd.ops) {
            if (op.kind === 'copy') {
              new Uint8Array(op.dst._data, op.dstOff, op.size).set(
                new Uint8Array(op.src._data, op.srcOff, op.size),
              )
            } else if (op.kind === 'dispatch') {
              const entry = op.pipeline.compute.entryPoint
              const entries = op.bindGroup.entries
              const paramsU32 = new Uint32Array(entries[0].resource.buffer._data)
              const paramsF32 = new Float32Array(entries[0].resource.buffer._data)
              const faceCount = paramsU32[0]
              const dirCount = paramsU32[1]
              const overhangCos = paramsF32[2]
              const onBedMm = paramsF32[3]
              const facesBed = paramsF32[4]
              const facesF32 = new Float32Array(entries[1].resource.buffer._data)
              const dirsF32 = new Float32Array(entries[2].resource.buffer._data)

              if (entry === 'orientExtrema') {
                const outF32 = new Float32Array(entries[3].resource.buffer._data)
                for (let d = 0; d < dirCount; d++) {
                  const dx = dirsF32[d * 4]
                  const dy = dirsF32[d * 4 + 1]
                  const dz = dirsF32[d * 4 + 2]
                  let lo = 3.4028234e+38
                  let hi = -3.4028234e+38
                  for (let f = 0; f < faceCount; f++) {
                    const b = f * 16
                    const h0 = -(facesF32[b + 4] * dx + facesF32[b + 5] * dy + facesF32[b + 6] * dz)
                    const h1 = -(facesF32[b + 8] * dx + facesF32[b + 9] * dy + facesF32[b + 10] * dz)
                    const h2 = -(facesF32[b + 12] * dx + facesF32[b + 13] * dy + facesF32[b + 14] * dz)
                    lo = Math.min(lo, h0, h1, h2)
                    hi = Math.max(hi, h0, h1, h2)
                  }
                  outF32[d * 4] = lo
                  outF32[d * 4 + 1] = hi
                }
              } else if (entry === 'orientCost') {
                const extF32 = new Float32Array(entries[3].resource.buffer._data)
                const outF32 = new Float32Array(entries[4].resource.buffer._data)
                for (let d = 0; d < dirCount; d++) {
                  const dx = dirsF32[d * 4]
                  const dy = dirsF32[d * 4 + 1]
                  const dz = dirsF32[d * 4 + 2]
                  const lowest = extF32[d * 4]
                  let overhang = 0
                  let contact = 0
                  for (let f = 0; f < faceCount; f++) {
                    const b = f * 16
                    const facing = facesF32[b] * dx + facesF32[b + 1] * dy + facesF32[b + 2] * dz
                    if (facing > overhangCos) {
                      const h0 = -(facesF32[b + 4] * dx + facesF32[b + 5] * dy + facesF32[b + 6] * dz)
                      const h1 = -(facesF32[b + 8] * dx + facesF32[b + 9] * dy + facesF32[b + 10] * dz)
                      const h2 = -(facesF32[b + 12] * dx + facesF32[b + 13] * dy + facesF32[b + 14] * dz)
                      const height = Math.min(h0, h1, h2) - lowest
                      const area = facesF32[b + 3]
                      if (height < onBedMm) {
                        if (facing > facesBed) contact += area
                      } else {
                        overhang += area * facing
                      }
                    }
                  }
                  outF32[d * 4] = overhang
                  outF32[d * 4 + 1] = contact
                }
              }
            }
          }
        }
      },
    },
  }
  return device
}

// Sanity-check WGSL shaders do not contain ternary operators or reserved keywords like `meta`
assert.ok(!/\?/.test(ORIENT_EXTREMA_SHADER), 'extrema shader has no ternary')
assert.ok(!/\?/.test(ORIENT_COST_SHADER), 'cost shader has no ternary')
assert.ok(!/\bmeta\b/.test(ORIENT_EXTREMA_SHADER), 'extrema shader avoids reserved keyword meta')
assert.ok(!/\bmeta\b/.test(ORIENT_COST_SHADER), 'cost shader avoids reserved keyword meta')
assert.equal(ON_BED_MM, 0.2)
assert.equal(FACES_BED, 0.995)
ok('shader: WGSL syntax hygiene and constants match orient.js')

const fixtures = [
  ['box (flat)', makeBox(40, 20, 10)],
  ['box (tall)', makeBox(10, 10, 50)],
  ['overhang L-bracket', makeOverhangLBracket()],
  ['tilted pyramid', makeTiltedPyramid()],
]

// [parity] CPU fallback produces identical direction to orient.js bestOrientation
for (const [name, positions] of fixtures) {
  const cpuRef = bestOrientation(positions, 45)
  const fallback = await bestOrientationGpu(positions, { device: null, overhangAngle: 45 })
  assert.equal(fallback.engine, 'cpu')
  assert.ok(typeof fallback.reason === 'string' && fallback.reason.length > 0)
  assertDirectionsMatch(fallback.direction, cpuRef, `cpu fallback ${name}`)
}
ok('parity: CPU fallback matches orient.js bestOrientation on box, L-bracket, and tilted pyramid')

// [parity] Mock WebGPU device verifies full GPU pipeline orchestration, parity, custom sweep, and buffer cleanup
{
  const mockDevice = makeMockWebGpuDevice()
  const runner = await makeOrientGpu(mockDevice)
  for (const [name, positions] of fixtures) {
    const cpuRef = bestOrientation(positions, 45)
    const gpuRes = await bestOrientationGpu(positions, { orientGpu: runner, overhangAngle: 45 })
    assert.equal(gpuRes.engine, 'gpu')
    assert.equal(gpuRes.reason, null)
    assert.ok(gpuRes.candidates >= 6)
    assert.ok(gpuRes.gpuMs >= 0)
    assertDirectionsMatch(gpuRes.direction, cpuRef, `mock gpu ${name}`)
  }

  // Custom 108-direction Fibonacci sphere sweep
  const sweepDirs = []
  const count = 108
  const goldenAngle = Math.PI * (3 - Math.sqrt(5))
  for (let i = 0; i < count; i++) {
    const y = 1 - (i / (count - 1)) * 2
    const radius = Math.sqrt(Math.max(0, 1 - y * y))
    const theta = goldenAngle * i
    sweepDirs.push([Math.cos(theta) * radius, y, Math.sin(theta) * radius])
  }
  const sweepRes = await runner.evaluateDirections(makeTiltedPyramid(), sweepDirs, 45)
  assert.equal(sweepRes.scores.length, count)
  assert.ok(sweepRes.totalArea > 0)

  // Empty positions should return null cleanly without allocating 0-byte buffers
  const emptyRes = await runner.bestOrientation(new Float32Array(0), 45)
  assert.equal(emptyRes.direction, null)
  assert.equal(emptyRes.candidates, 0)

  assert.equal(mockDevice.destroyedBuffers.size, mockDevice.createdBuffers.length, 'all temporary buffers destroyed')
  runner.dispose()
  ok('parity: mock GPU matches CPU on all fixtures, 108-direction sweep works, all buffers destroyed')
}

// [fallback] Failing fake devices fall back cleanly to CPU with reason populated
{
  const pyramid = makeTiltedPyramid()
  const cpuRef = bestOrientation(pyramid, 45)

  // 1. Shader compilation failure
  const compileFailDevice = {
    createShaderModule() {
      return {
        async getCompilationInfo() {
          return { messages: [{ type: 'error', lineNum: 12, message: 'simulated WGSL error' }] }
        },
      }
    },
  }
  const res1 = await bestOrientationGpu(pyramid, { device: compileFailDevice, overhangAngle: 45 })
  assert.equal(res1.engine, 'cpu')
  assert.ok(res1.reason.includes('simulated WGSL error'))
  assertDirectionsMatch(res1.direction, cpuRef, 'compile fail fallback')

  // 2. Runtime buffer creation failure
  const runtimeFailDevice = makeMockWebGpuDevice()
  runtimeFailDevice.createBuffer = () => { throw new Error('device lost during allocation') }
  const res2 = await bestOrientationGpu(pyramid, { device: runtimeFailDevice, overhangAngle: 45 })
  assert.equal(res2.engine, 'cpu')
  assert.ok(res2.reason.includes('device lost during allocation'))
  assertDirectionsMatch(res2.direction, cpuRef, 'runtime fail fallback')

  ok('fallback: null device, shader error, and runtime error fall back cleanly to CPU')
}

// [gpu] Real WebGPU via Dawn (ORIENT_GPU_WEBGPU_PATH or `webgpu`), skip cleanly if absent
let device = null
try {
  let modPath = 'webgpu'
  if (process.env.ORIENT_GPU_WEBGPU_PATH) {
    modPath = process.env.ORIENT_GPU_WEBGPU_PATH
  }
  const mod = await import(modPath)
  const gpu = mod.create([])
  const adapter = await gpu.requestAdapter()
  if (adapter) {
    device = await adapter.requestDevice()
  }
} catch {
  device = null
}

if (!device) {
  skip('gpu: real WebGPU parity (no Dawn/WebGPU device available — CPU path is the contract)')
} else {
  const runner = await makeOrientGpu(device)
  for (const [name, positions] of fixtures) {
    const cpuRef = bestOrientation(positions, 45)
    const gpuRes = await bestOrientationGpu(positions, { orientGpu: runner, overhangAngle: 45 })
    assert.equal(gpuRes.engine, 'gpu')
    assert.equal(gpuRes.reason, null)
    assertDirectionsMatch(gpuRes.direction, cpuRef, `real gpu ${name}`)
  }
  runner.dispose()
  if (typeof device.destroy === 'function') device.destroy()
  ok('gpu: real WebGPU parity matches CPU bestOrientation on all fixtures')
}

let summary = `\ntest_orient_gpu: ${passed} checks passed`
if (skipped > 0) {
  summary = `${summary}, ${skipped} skipped`
}
console.log(summary)
process.exit(0)
