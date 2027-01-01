import assert from 'node:assert/strict'
import { buildSegmentData } from '../src/core/toolpath_segments.js'
import { packToolpathBuffers, buildToolpathPayload, collectToolpathTransferables } from '../src/core/toolpath_pack.js'
import { resolveToolpathWorkerCount, runToolpathPool, MAX_TOOLPATH_WORKERS } from '../src/core/toolpath_pool.js'
import { makeToolpath } from '../src/scene/toolpath_mesh.js'

class DummyAttr {
  constructor(array, itemSize) { this.array = array; this.itemSize = itemSize; this.needsUpdate = false }
}
class DummyGeom {
  constructor() { this.attributes = {}; this.instanceCount = 0 }
  setAttribute(k, v) { this.attributes[k] = v }
  setIndex(v) { this.index = v }
  setDrawRange() {}
  dispose() {}
}
class DummyVec {
  constructor(x = 0, y = 0, z = 0, w = 0) { this.x = x; this.y = y; this.z = z; this.w = w }
  set(x, y, z, w) { this.x = x; this.y = y; this.z = z; this.w = w; return this }
  copy(v) { return this.set(v.x, v.y, v.z, v.w) }
  applyMatrix4() { return this }
  distanceToPoint() { return 100 }
}
class DummyBox {
  constructor(min, max) { this.min = min; this.max = max }
  getBoundingSphere(s) { s.center = new DummyVec(); s.radius = 50; return s }
  copy() { return this }
  applyMatrix4() { return this }
}
class DummySphere { constructor(c, r) { this.center = c; this.radius = r } }
class DummyMat { constructor(o) { this.uniforms = o?.uniforms || {} } dispose() {} }
class DummyMesh {
  constructor(g, m) { this.geometry = g; this.material = m; this.children = []; this.userData = {}; this.visible = true; this.frustumCulled = true }
  add(c) { this.children.push(c) }
}
const THREE = {
  BufferAttribute: DummyAttr, InstancedBufferAttribute: DummyAttr,
  BufferGeometry: DummyGeom, InstancedBufferGeometry: DummyGeom,
  Vector3: DummyVec, Vector4: DummyVec, Box3: DummyBox, Sphere: DummySphere,
  RawShaderMaterial: DummyMat, LineBasicMaterial: DummyMat,
  Mesh: DummyMesh, LineSegments: DummyMesh,
  GLSL3: 3, FrontSide: 0,
}

function sampleLayers(scale = 1) {
  const layers = []
  for (let l = 0; l < 10; l++) {
    const z = (l + 1) * 0.2
    const paths = new Float32Array([
      0, 0, z, 1, 10 * scale, 0, z, 1,
      10 * scale, 0, z, 1, 10 * scale, 10 * scale, z, 1,
      10 * scale, 10 * scale, z, 0, 0, 0, z, 0,
    ])
    const widths = new Float32Array([0.42, 0.42, 0])
    layers.push({ z, paths, widths })
  }
  return layers
}

// 1. Prepacked path matches legacy makeToolpath(THREE, buildSegmentData(...)) byte-for-byte
const layers = sampleLayers(1)
const segFull = buildSegmentData(layers, 0.42)
const ctlLegacy = makeToolpath(THREE, segFull)
const payload = buildToolpathPayload(layers, 0.42)
const ctlPacked = makeToolpath(THREE, payload.seg, payload.packed)

for (const attrName of ['iStart', 'iEnd', 'iHW', 'iColor', 'iLayer', 'iJoin', 'iTool']) {
  assert.deepEqual(ctlPacked.mesh.geometry.attributes[attrName].array, ctlLegacy.mesh.geometry.attributes[attrName].array)
}
assert.equal(ctlPacked.mesh.children.length, ctlLegacy.mesh.children.length)
for (let i = 0; i < ctlLegacy.mesh.children.length; i++) {
  for (const attrName of ['iStart', 'iEnd', 'iHW', 'iColor', 'iLayer', 'iJoin', 'iTool']) {
    assert.deepEqual(
      ctlPacked.mesh.children[i].geometry.attributes[attrName].array,
      ctlLegacy.mesh.children[i].geometry.attributes[attrName].array,
    )
  }
}

// 2. Dead per-vertex buffers are dropped from payload.seg
assert.equal(payload.seg.position, null)
assert.equal(payload.seg.hwa, null)
assert.equal(payload.seg.segIndex, null)
assert.equal(payload.seg.nSeg, segFull.nSeg)

// 3. Transferables list contains unique ArrayBuffers including packed outputs
const transfer = collectToolpathTransferables(payload)
assert.equal(new Set(transfer).size, transfer.length)
assert.ok(transfer.includes(payload.packed.iStart.buffer))
assert.ok(transfer.includes(payload.packed.iEnd.buffer))
assert.ok(transfer.includes(payload.seg.travelPos.buffer))
assert.ok(transfer.includes(payload.seg.meta.vType.buffer))

// 4. Worker count sizing
assert.equal(resolveToolpathWorkerCount(0, 8), 0)
assert.equal(resolveToolpathWorkerCount(3, 8), 3)
assert.equal(resolveToolpathWorkerCount(20, 8), 7)
assert.equal(resolveToolpathWorkerCount(20, 32), MAX_TOOLPATH_WORKERS)
assert.equal(resolveToolpathWorkerCount(5, 1), 2)

// 5. Parallel pool distributes across workers and delivers all results
const jobs = [1, 2, 3, 4].map((scale, idx) => ({
  key: idx, layers: sampleLayers(scale), defaultLineWidth: 0.42, opts: {},
}))
let created = 0
let terminated = 0
const seenKeys = []
const pool = runToolpathPool(jobs, {
  cores: 4,
  makeWorker: () => {
    created += 1
    const fake = {
      onmessage: null,
      onerror: null,
      postMessage: (msg) => {
        setTimeout(() => {
          const out = buildToolpathPayload(msg.layers, msg.defaultLineWidth, msg.opts)
          fake.onmessage?.({ data: { id: msg.id, ok: true, payload: out } })
        }, 1)
      },
      terminate: () => { terminated += 1 },
    }
    return fake
  },
  onResult: (job, out) => {
    seenKeys.push(job.key)
    assert.ok(out.packed.iStart.length > 0)
    assert.equal(out.seg.position, null)
  },
})
// Force worker path in Node by temporarily defining globalThis.Worker
assert.ok(pool.done instanceof Promise)
await pool.done
assert.deepEqual(seenKeys.sort(), [0, 1, 2, 3])
assert.equal(created, 0, 'falls back to main thread when globalThis.Worker is absent')

// 6. Explicit Worker global exercises parallel fake workers and terminates them when done
const prevWorker = globalThis.Worker
globalThis.Worker = class FakeWorker {}
try {
  const parallelKeys = []
  let maxInFlight = 0
  let inFlight = 0
  created = 0
  terminated = 0
  const pool2 = runToolpathPool(jobs, {
    cores: 4,
    makeWorker: () => {
      created += 1
      const fake = {
        onmessage: null,
        onerror: null,
        postMessage: (msg) => {
          inFlight += 1
          if (inFlight > maxInFlight) maxInFlight = inFlight
          setTimeout(() => {
            inFlight -= 1
            const out = buildToolpathPayload(msg.layers, msg.defaultLineWidth, msg.opts)
            fake.onmessage?.({ data: { id: msg.id, ok: true, payload: out } })
          }, 5)
        },
        terminate: () => { terminated += 1 },
      }
      return fake
    },
    onResult: (job) => { parallelKeys.push(job.key) },
  })
  await pool2.done
  assert.deepEqual(parallelKeys.sort(), [0, 1, 2, 3])
  assert.equal(created, 3)
  assert.equal(terminated, 3)
  assert.ok(maxInFlight >= 2, `expected parallel dispatch, got maxInFlight=${maxInFlight}`)

  // 7. Erroring last worker drains remaining queue on main thread without hanging
  const recovered = []
  const errors = []
  const pool3 = runToolpathPool(jobs.slice(0, 2), {
    cores: 2,
    makeWorker: () => {
      const fake = {
        onmessage: null,
        onerror: null,
        postMessage: () => {
          setTimeout(() => fake.onerror?.({ message: 'boom' }), 1)
        },
        terminate: () => {},
      }
      return fake
    },
    onResult: (job) => { recovered.push(job.key) },
    onError: (job) => { errors.push(job.key) },
  })
  await pool3.done
  assert.deepEqual(errors, [0])
  assert.deepEqual(recovered, [1])
} finally {
  if (prevWorker === undefined) delete globalThis.Worker
  else globalThis.Worker = prevWorker
}

// 8. packToolpathBuffers works directly for callers that keep seg buffers
const direct = packToolpathBuffers(segFull)
assert.deepEqual(direct.iStart, payload.packed.iStart)

// 9. setLayerRange trims instanceCount to layerSegPrefix[hi + 1]
ctlPacked.setLayerRange(0, 4)
assert.equal(ctlPacked.mesh.geometry.instanceCount, payload.seg.layerSegPrefix[5])
ctlPacked.setLayerRange(0, 9)
assert.equal(ctlPacked.mesh.geometry.instanceCount, payload.seg.nSeg)

console.log('test_toolpath_pool: OK')
