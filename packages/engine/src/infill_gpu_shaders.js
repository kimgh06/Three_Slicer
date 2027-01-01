// WGSL compute shader for massively parallel scanline infill line-polygon clipping across all layers.
//
// Each GPU thread processes one (layer, angle-family, scanline) task:
//   1. Iterates over the layer's polygon edges and rotates endpoints into the scanline frame (u, v).
//   2. Evaluates half-open analytical intersections against v = lineV, storing u-hits in a thread-private
//      array (max 64 hits per scanline; sets hitOverflow flag on overflow for clean CPU fallback).
//   3. Sorts hits ascending with insertion sort.
//   4. Pairs interior spans (hits[2k], hits[2k + 1]), rotates endpoints back to world (x, y), and writes
//      into the global output buffer via an atomic counter (clamping safely on capacity overflow and
//      recording segOverflow so the host can retry with exact capacity or fall back to CPU).
//
// Strict WGSL compliance:
//   - All uniform/storage structs are 16-byte aligned.
//   - @workgroup_size(64, 1, 1).
//   - Zero ternary operators, zero out-of-bounds accesses.

export const INFILL_WORKGROUP_SIZE = 64
export const INFILL_MAX_HITS = 64

export const INFILL_CLIP_SHADER = /* wgsl */`
const MAX_HITS: u32 = 64u;

struct Params {
  taskCount: u32,
  maxSegments: u32,
  strideX: u32,
  minSegLen: f32,
}

struct ScanTask {
  layerIdx: u32,
  edgeStart: u32,
  edgeCount: u32,
  pad0: u32,
  lineV: f32,
  cosT: f32,
  sinT: f32,
  pad1: f32,
}

struct Edge {
  ax: f32,
  ay: f32,
  bx: f32,
  by: f32,
}

struct Counters {
  segmentCount: atomic<u32>,
  segOverflow: atomic<u32>,
  hitOverflow: atomic<u32>,
  pad0: u32,
}

struct OutSegment {
  x0: f32,
  y0: f32,
  x1: f32,
  y1: f32,
  layerIdx: u32,
  taskIdx: u32,
  pairIdx: u32,
  pad0: u32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> tasks: array<ScanTask>;
@group(0) @binding(2) var<storage, read> edges: array<Edge>;
@group(0) @binding(3) var<storage, read_write> counters: Counters;
@group(0) @binding(4) var<storage, read_write> outSegments: array<OutSegment>;

@compute @workgroup_size(64, 1, 1)
fn clipInfill(@builtin(global_invocation_id) globalId: vec3<u32>) {
  let tid = globalId.x + globalId.y * params.strideX;
  if (tid >= params.taskCount) {
    return;
  }

  let task = tasks[tid];
  let lineV = task.lineV;
  let cosT = task.cosT;
  let sinT = task.sinT;

  var hits: array<f32, 64>;
  var hitCount: u32 = 0u;

  for (var i: u32 = 0u; i < task.edgeCount; i = i + 1u) {
    let e = edges[task.edgeStart + i];
    let va = -e.ax * sinT + e.ay * cosT;
    let vb = -e.bx * sinT + e.by * cosT;
    let crossesUp = (va <= lineV) && (vb > lineV);
    let crossesDown = (vb <= lineV) && (va > lineV);
    if (crossesUp || crossesDown) {
      if (hitCount >= MAX_HITS) {
        atomicStore(&counters.hitOverflow, 1u);
        return;
      }
      let ua = e.ax * cosT + e.ay * sinT;
      let ub = e.bx * cosT + e.by * sinT;
      let denom = vb - va;
      let t = (lineV - va) / denom;
      hits[hitCount] = ua + t * (ub - ua);
      hitCount = hitCount + 1u;
    }
  }

  if (hitCount < 2u) {
    return;
  }

  // Insertion sort ascending on hits[0 .. hitCount - 1]
  for (var i: u32 = 1u; i < hitCount; i = i + 1u) {
    let key = hits[i];
    var j = i;
    loop {
      if (j == 0u) {
        break;
      }
      if (hits[j - 1u] <= key) {
        break;
      }
      hits[j] = hits[j - 1u];
      j = j - 1u;
    }
    hits[j] = key;
  }

  let pairCount = hitCount / 2u;
  for (var p: u32 = 0u; p < pairCount; p = p + 1u) {
    let u0 = hits[p * 2u];
    let u1 = hits[p * 2u + 1u];
    if (u1 - u0 > params.minSegLen) {
      let outIdx = atomicAdd(&counters.segmentCount, 1u);
      if (outIdx < params.maxSegments) {
        let x0 = u0 * cosT - lineV * sinT;
        let y0 = u0 * sinT + lineV * cosT;
        let x1 = u1 * cosT - lineV * sinT;
        let y1 = u1 * sinT + lineV * cosT;
        outSegments[outIdx] = OutSegment(x0, y0, x1, y1, task.layerIdx, tid, p, 0u);
      } else {
        atomicStore(&counters.segOverflow, 1u);
      }
    }
  }
}
`
