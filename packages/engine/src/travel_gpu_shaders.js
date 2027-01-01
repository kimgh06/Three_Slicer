// WGSL compute shader for per-layer parallel 2-opt TSP + reversible chain flip optimization.
//
// Each workgroup (64 threads) optimizes one layer independently in workgroup shared memory:
//   - Cooperative load of the layer's initial tour (Morton Z-order from host) into `sTour`.
//   - Each iteration evaluates in parallel:
//       (1) single-chain direction flips for every reversible open chain
//       (2) all (i, j) 2-opt segment reversals across the layer
//   - Deterministic parallel tree reduction selects the single best improving move.
//   - All threads apply the winning reversal/flip in parallel and repeat until convergence or `maxIterations`.
//
// Uniformity: `workgroupUniformLoad` broadcasts the storage-loaded chain count and loop-continue flag
//  so every `workgroupBarrier()` sits in strictly uniform control flow (Tint / Naga compliant).

export const TRAVEL_WORKGROUP_SIZE = 64
export const TRAVEL_MAX_SHARED_CHAINS = 1024

export const TRAVEL_2OPT_SHADER = /* wgsl */`
const WG_SIZE: u32 = 64u;
const MAX_CHAINS: u32 = 1024u;
const FLIP_BIT: u32 = 0x80000000u;
const IDX_MASK: u32 = 0x7fffffffu;

struct Params {
  layerCount: u32,
  maxIterations: u32,
  improveEps: f32,
  pad0: u32,
}

struct LayerRange {
  offset: u32,
  count: u32,
  hasStart: u32,
  pad0: u32,
  startX: f32,
  startY: f32,
  pad1: f32,
  pad2: f32,
}

struct Chain {
  startX: f32,
  startY: f32,
  endX: f32,
  endY: f32,
  reversible: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> ranges: array<LayerRange>;
@group(0) @binding(2) var<storage, read> chains: array<Chain>;
@group(0) @binding(3) var<storage, read_write> tourBuf: array<u32>;

var<workgroup> sTour: array<u32, 1024>;
var<workgroup> sDiffPrefix: array<f32, 1024>;
var<workgroup> redDelta: array<f32, 64>;
var<workgroup> redKind: array<u32, 64>;
var<workgroup> redI: array<u32, 64>;
var<workgroup> redJ: array<u32, 64>;
var<workgroup> wgCount: u32;
var<workgroup> wgOffset: u32;
var<workgroup> wgHasStart: u32;
var<workgroup> wgStartX: f32;
var<workgroup> wgStartY: f32;
var<workgroup> wgHasIrrevOpen: u32;
var<workgroup> wgContinue: u32;
var<workgroup> wgBestKind: u32;
var<workgroup> wgBestI: u32;
var<workgroup> wgBestJ: u32;

fn dist2(ax: f32, ay: f32, bx: f32, by: f32) -> f32 {
  let dx = bx - ax;
  let dy = by - ay;
  return sqrt(dx * dx + dy * dy);
}

fn entryPt(base: u32, packed: u32) -> vec2<f32> {
  let c = chains[base + (packed & IDX_MASK)];
  if ((packed & FLIP_BIT) != 0u) {
    return vec2<f32>(c.endX, c.endY);
  }
  return vec2<f32>(c.startX, c.startY);
}

fn exitPt(base: u32, packed: u32) -> vec2<f32> {
  let c = chains[base + (packed & IDX_MASK)];
  if ((packed & FLIP_BIT) != 0u) {
    return vec2<f32>(c.startX, c.startY);
  }
  return vec2<f32>(c.endX, c.endY);
}

fn flippedPacked(base: u32, packed: u32) -> u32 {
  let c = chains[base + (packed & IDX_MASK)];
  if (c.reversible != 0u) {
    return packed ^ FLIP_BIT;
  }
  return packed;
}

fn isBetter(dA: f32, kA: u32, iA: u32, jA: u32, dB: f32, kB: u32, iB: u32, jB: u32) -> bool {
  if (kA == 0u) { return false; }
  if (kB == 0u) { return true; }
  if (dA < dB - 1e-6) { return true; }
  if (dB < dA - 1e-6) { return false; }
  if (kA != kB) { return kA < kB; }
  if (iA != iB) { return iA < iB; }
  return jA < jB;
}

@compute @workgroup_size(64, 1, 1)
fn optimizeTravel(
  @builtin(workgroup_id) wgId: vec3<u32>,
  @builtin(local_invocation_id) localId: vec3<u32>,
) {
  let layerIdx = wgId.x + wgId.y * 65535u;
  if (layerIdx >= params.layerCount) {
    return;
  }
  let tid = localId.x;

  if (tid == 0u) {
    let r = ranges[layerIdx];
    wgCount = r.count;
    wgOffset = r.offset;
    wgHasStart = r.hasStart;
    wgStartX = r.startX;
    wgStartY = r.startY;
    wgHasIrrevOpen = 0u;
  }
  let n = workgroupUniformLoad(&wgCount);
  if (n <= 1u || n > MAX_CHAINS) {
    return;
  }
  let base = workgroupUniformLoad(&wgOffset);
  let hasStart = workgroupUniformLoad(&wgHasStart);
  let startX = workgroupUniformLoad(&wgStartX);
  let startY = workgroupUniformLoad(&wgStartY);

  // Cooperative load of initial tour + check if any chain is irreversible and open.
  var localIrrev: u32 = 0u;
  for (var k: u32 = tid; k < n; k = k + WG_SIZE) {
    sTour[k] = tourBuf[base + k];
    let c = chains[base + (sTour[k] & IDX_MASK)];
    if (c.reversible == 0u) {
      let dx = c.endX - c.startX;
      let dy = c.endY - c.startY;
      if (dx * dx + dy * dy > 1e-8) {
        localIrrev = 1u;
      }
    }
  }
  redKind[tid] = localIrrev;
  workgroupBarrier();
  if (tid == 0u) {
    var anyIrrev: u32 = 0u;
    for (var t: u32 = 0u; t < WG_SIZE; t = t + 1u) {
      if (redKind[t] != 0u) {
        anyIrrev = 1u;
      }
    }
    wgHasIrrevOpen = anyIrrev;
  }
  let hasIrrevOpen = workgroupUniformLoad(&wgHasIrrevOpen);

  let totalPairs = n * n;

  for (var iter: u32 = 0u; iter < params.maxIterations; iter = iter + 1u) {
    if (hasIrrevOpen != 0u) {
      if (tid == 0u) {
        sDiffPrefix[0] = 0.0;
      }
      for (var k: u32 = tid; k + 1u < n; k = k + WG_SIZE) {
        let oldA = exitPt(base, sTour[k]);
        let oldB = entryPt(base, sTour[k + 1u]);
        let fwdEdge = dist2(oldA.x, oldA.y, oldB.x, oldB.y);
        let revA = flippedPacked(base, sTour[k + 1u]);
        let revB = flippedPacked(base, sTour[k]);
        let newA = exitPt(base, revA);
        let newB = entryPt(base, revB);
        let revEdge = dist2(newA.x, newA.y, newB.x, newB.y);
        sDiffPrefix[k + 1u] = revEdge - fwdEdge;
      }
      workgroupBarrier();
      if (tid == 0u) {
        for (var k: u32 = 1u; k < n; k = k + 1u) {
          sDiffPrefix[k] = sDiffPrefix[k - 1u] + sDiffPrefix[k];
        }
      }
      workgroupBarrier();
    }

    var bestDelta: f32 = 0.0;
    var bestKind: u32 = 0u;
    var bestI: u32 = 0u;
    var bestJ: u32 = 0u;

    // 1. Evaluate single-chain flips (kind = 2)
    for (var i: u32 = tid; i < n; i = i + WG_SIZE) {
      let packed = sTour[i];
      let c = chains[base + (packed & IDX_MASK)];
      if (c.reversible == 0u) {
        continue;
      }
      let curEntry = entryPt(base, packed);
      let curExit = exitPt(base, packed);
      var before: f32 = 0.0;
      var after: f32 = 0.0;
      if (i > 0u) {
        let prevExit = exitPt(base, sTour[i - 1u]);
        before = before + dist2(prevExit.x, prevExit.y, curEntry.x, curEntry.y);
        after = after + dist2(prevExit.x, prevExit.y, curExit.x, curExit.y);
      } else if (hasStart != 0u) {
        before = before + dist2(startX, startY, curEntry.x, curEntry.y);
        after = after + dist2(startX, startY, curExit.x, curExit.y);
      }
      if (i + 1u < n) {
        let nextEntry = entryPt(base, sTour[i + 1u]);
        before = before + dist2(curExit.x, curExit.y, nextEntry.x, nextEntry.y);
        after = after + dist2(curEntry.x, curEntry.y, nextEntry.x, nextEntry.y);
      }
      let delta = after - before;
      if (delta < -params.improveEps) {
        if (isBetter(delta, 2u, i, i, bestDelta, bestKind, bestI, bestJ)) {
          bestDelta = delta;
          bestKind = 2u;
          bestI = i;
          bestJ = i;
        }
      }
    }

    // 2. Evaluate 2-opt segment reversals [i..j] (kind = 1)
    for (var idx: u32 = tid; idx < totalPairs; idx = idx + WG_SIZE) {
      let i = idx / n;
      let j = idx - i * n;
      if (i >= j) {
        continue;
      }
      let entryI = entryPt(base, sTour[i]);
      let exitJ = exitPt(base, sTour[j]);
      let newFirst = flippedPacked(base, sTour[j]);
      let newLast = flippedPacked(base, sTour[i]);
      let newEntryI = entryPt(base, newFirst);
      let newExitJ = exitPt(base, newLast);

      var before: f32 = 0.0;
      var after: f32 = 0.0;
      if (i > 0u) {
        let prevExit = exitPt(base, sTour[i - 1u]);
        before = before + dist2(prevExit.x, prevExit.y, entryI.x, entryI.y);
        after = after + dist2(prevExit.x, prevExit.y, newEntryI.x, newEntryI.y);
      } else if (hasStart != 0u) {
        before = before + dist2(startX, startY, entryI.x, entryI.y);
        after = after + dist2(startX, startY, newEntryI.x, newEntryI.y);
      }
      if (j + 1u < n) {
        let nextEntry = entryPt(base, sTour[j + 1u]);
        before = before + dist2(exitJ.x, exitJ.y, nextEntry.x, nextEntry.y);
        after = after + dist2(newExitJ.x, newExitJ.y, nextEntry.x, nextEntry.y);
      }

      var delta = after - before;
      if (hasIrrevOpen != 0u) {
        delta = delta + (sDiffPrefix[j] - sDiffPrefix[i]);
      }
      if (delta < -params.improveEps) {
        if (isBetter(delta, 1u, i, j, bestDelta, bestKind, bestI, bestJ)) {
          bestDelta = delta;
          bestKind = 1u;
          bestI = i;
          bestJ = j;
        }
      }
    }

    // 3. Parallel workgroup reduction across 64 threads
    redDelta[tid] = bestDelta;
    redKind[tid] = bestKind;
    redI[tid] = bestI;
    redJ[tid] = bestJ;
    workgroupBarrier();

    for (var stride: u32 = WG_SIZE / 2u; stride > 0u; stride = stride / 2u) {
      if (tid < stride) {
        let other = tid + stride;
        if (isBetter(
          redDelta[other], redKind[other], redI[other], redJ[other],
          redDelta[tid], redKind[tid], redI[tid], redJ[tid],
        )) {
          redDelta[tid] = redDelta[other];
          redKind[tid] = redKind[other];
          redI[tid] = redI[other];
          redJ[tid] = redJ[other];
        }
      }
      workgroupBarrier();
    }

    if (tid == 0u) {
      if (redKind[0] != 0u && redDelta[0] < -params.improveEps) {
        wgContinue = 1u;
        wgBestKind = redKind[0];
        wgBestI = redI[0];
        wgBestJ = redJ[0];
      } else {
        wgContinue = 0u;
      }
    }
    let cont = workgroupUniformLoad(&wgContinue);
    if (cont == 0u) {
      break;
    }

    // 4. Apply winning move in parallel
    let moveKind = wgBestKind;
    let moveI = wgBestI;
    let moveJ = wgBestJ;
    if (moveKind == 2u) {
      if (tid == 0u) {
        sTour[moveI] = flippedPacked(base, sTour[moveI]);
      }
    } else if (moveKind == 1u) {
      let span = moveJ - moveI + 1u;
      let half = (span + 1u) / 2u;
      for (var k: u32 = tid; k < half; k = k + WG_SIZE) {
        let a = moveI + k;
        let b = moveJ - k;
        if (a == b) {
          sTour[a] = flippedPacked(base, sTour[a]);
        } else {
          let va = sTour[a];
          let vb = sTour[b];
          sTour[a] = flippedPacked(base, vb);
          sTour[b] = flippedPacked(base, va);
        }
      }
    }
    workgroupBarrier();
  }

  // Cooperative write-back
  for (var k: u32 = tid; k < n; k = k + WG_SIZE) {
    tourBuf[base + k] = sTour[k];
  }
}
`
