// WGSL compute shaders for GPU-accelerated 2D Polygon Offsetting & Distance Field / Voronoi (JFA+1).
//
// Pipeline per batched layer set (all layers packed into a 3D dispatch (gridW, gridH, layerCount)):
//   1. OFFSET_INIT_SHADER : rasterizes layer contour segments onto the 2D grid — computes exact closest-point
//                           seed coordinates on boundary cells AND ray-casting even-odd inside/outside sign.
//   2. OFFSET_JFA_SHADER  : Jump Flooding Algorithm (Rong & Tan 2006/2007) ping-pong pass with step sizes
//                           maxDim/2, ..., 1 plus a +1 error-reduction pass (JFA+1), propagating nearest
//                           boundary segment / exact closest point across the grid in O(log N) passes.
//   3. OFFSET_SDF_SHADER  : evaluates signed Euclidean distance sdf(x, y) (< 0 inside, > 0 outside), builds
//                           the multi-wall inward offset bitmask (w/2, 3w/2, ...), and flags medial-axis /
//                           Voronoi ridge cells (Arachne skeleton precursor).
//   4. OFFSET_MS_SHADER   : GPU Marching Squares + compacted segment & Voronoi output via atomicAdd, so the
//                           host never reads back the full multi-MB SDF grid.
//
// All storage and uniform structs are strictly 16-byte aligned.

export const OFFSET_WORKGROUP_SIZE = 8
export const OFFSET_INVALID_SEG = 0xffffffff

const COMMON_STRUCTS = /* wgsl */ `
const INVALID_SEG: u32 = 0xffffffffu;

struct OffsetParams {
  gridW: u32,
  gridH: u32,
  layerCount: u32,
  stepSize: u32,
  cellSize: f32,
  seedRadius: f32,
  ridgeMinDist: f32,
  ridgeCosMax: f32,
  wallLoops: u32,
  lineWidth: f32,
  firstOffset: f32,
  stepOffset: f32,
};

struct LayerMeta {
  originX: f32,
  originY: f32,
  segStart: u32,
  segEnd: u32,
};

struct Segment {
  x0: f32,
  y0: f32,
  x1: f32,
  y1: f32,
};

struct JfaCell {
  seedX: f32,
  seedY: f32,
  segId: u32,
  inside: u32,
};

struct SdfCell {
  sdf: f32,
  offsetMask: u32,
  voronoi: u32,
  segId: u32,
};

struct MsSegment {
  x0: f32,
  y0: f32,
  x1: f32,
  y1: f32,
  layer: u32,
  wallLoop: u32,
  fromEdge: u32,
  toEdge: u32,
};

struct VoronoiCell {
  x: f32,
  y: f32,
  radius: f32,
  layer: u32,
};

struct MsCounters {
  segCount: atomic<u32>,
  overflow: atomic<u32>,
  voronoiCount: atomic<u32>,
  pad0: u32,
};

fn closestPointOnSegment(px: f32, py: f32, seg: Segment) -> vec2<f32> {
  let dx = seg.x1 - seg.x0;
  let dy = seg.y1 - seg.y0;
  let lenSq = dx * dx + dy * dy;
  var t: f32 = 0.0;
  if (lenSq > 1e-12) {
    t = clamp(((px - seg.x0) * dx + (py - seg.y0) * dy) / lenSq, 0.0, 1.0);
  }
  return vec2<f32>(seg.x0 + t * dx, seg.y0 + t * dy);
}
`

export const OFFSET_INIT_SHADER = /* wgsl */ `
${COMMON_STRUCTS}

@group(0) @binding(0) var<uniform> params: OffsetParams;
@group(0) @binding(1) var<storage, read> layers: array<LayerMeta>;
@group(0) @binding(2) var<storage, read> segments: array<Segment>;
@group(0) @binding(3) var<storage, read_write> jfaOut: array<JfaCell>;

@compute @workgroup_size(8, 8, 1)
fn init(@builtin(global_invocation_id) gid: vec3<u32>) {
  let gx = gid.x;
  let gy = gid.y;
  let layer = gid.z;
  if (gx >= params.gridW || gy >= params.gridH || layer >= params.layerCount) {
    return;
  }

  let layerInfo = layers[layer];
  let cx = layerInfo.originX + (f32(gx) + 0.5) * params.cellSize;
  let cy = layerInfo.originY + (f32(gy) + 0.5) * params.cellSize;

  let r = params.seedRadius;
  let rSq = r * r;
  var bestDistSq: f32 = 1e30;
  var bestX: f32 = 0.0;
  var bestY: f32 = 0.0;
  var bestSeg: u32 = INVALID_SEG;
  var crossings: u32 = 0u;

  var s: u32 = layerInfo.segStart;
  loop {
    if (s >= layerInfo.segEnd) {
      break;
    }
    let seg = segments[s];

    // Ray-casting parity along +X from (cx, cy)
    let above0 = seg.y0 > cy;
    let above1 = seg.y1 > cy;
    if (above0 != above1) {
      let t = (cy - seg.y0) / (seg.y1 - seg.y0);
      let ix = seg.x0 + t * (seg.x1 - seg.x0);
      if (ix > cx) {
        crossings = crossings + 1u;
      }
    }

    // Boundary cell seed check (AABB-culled)
    let minX = min(seg.x0, seg.x1) - r;
    let maxX = max(seg.x0, seg.x1) + r;
    let minY = min(seg.y0, seg.y1) - r;
    let maxY = max(seg.y0, seg.y1) + r;
    if (cx >= minX && cx <= maxX && cy >= minY && cy <= maxY) {
      let cp = closestPointOnSegment(cx, cy, seg);
      let ex = cx - cp.x;
      let ey = cy - cp.y;
      let dSq = ex * ex + ey * ey;
      if (dSq <= rSq && dSq < bestDistSq) {
        bestDistSq = dSq;
        bestX = cp.x;
        bestY = cp.y;
        bestSeg = s;
      }
    }

    s = s + 1u;
  }

  let planeStride = params.gridW * params.gridH;
  let idx = layer * planeStride + gy * params.gridW + gx;
  jfaOut[idx] = JfaCell(bestX, bestY, bestSeg, crossings & 1u);
}
`

export const OFFSET_JFA_SHADER = /* wgsl */ `
${COMMON_STRUCTS}

@group(0) @binding(0) var<uniform> params: OffsetParams;
@group(0) @binding(1) var<storage, read> layers: array<LayerMeta>;
@group(0) @binding(2) var<storage, read> segments: array<Segment>;
@group(0) @binding(3) var<storage, read> jfaIn: array<JfaCell>;
@group(0) @binding(4) var<storage, read_write> jfaOut: array<JfaCell>;

@compute @workgroup_size(8, 8, 1)
fn jfa(@builtin(global_invocation_id) gid: vec3<u32>) {
  let gx = gid.x;
  let gy = gid.y;
  let layer = gid.z;
  if (gx >= params.gridW || gy >= params.gridH || layer >= params.layerCount) {
    return;
  }

  let layerInfo = layers[layer];
  let cx = layerInfo.originX + (f32(gx) + 0.5) * params.cellSize;
  let cy = layerInfo.originY + (f32(gy) + 0.5) * params.cellSize;

  let planeStride = params.gridW * params.gridH;
  let base = layer * planeStride;
  let idx = base + gy * params.gridW + gx;
  let selfCell = jfaIn[idx];

  var bestSeg: u32 = selfCell.segId;
  var bestX: f32 = selfCell.seedX;
  var bestY: f32 = selfCell.seedY;
  var bestDistSq: f32 = 1e30;
  if (bestSeg != INVALID_SEG) {
    let ex = cx - bestX;
    let ey = cy - bestY;
    bestDistSq = ex * ex + ey * ey;
  }

  let step = i32(params.stepSize);
  let w = i32(params.gridW);
  let h = i32(params.gridH);

  var dy: i32 = -1;
  loop {
    if (dy > 1) {
      break;
    }
    let ny = i32(gy) + dy * step;
    if (ny >= 0 && ny < h) {
      var dx: i32 = -1;
      loop {
        if (dx > 1) {
          break;
        }
        if (dx != 0 || dy != 0) {
          let nx = i32(gx) + dx * step;
          if (nx >= 0 && nx < w) {
            let nIdx = base + u32(ny) * params.gridW + u32(nx);
            let cand = jfaIn[nIdx];
            if (cand.segId != INVALID_SEG) {
              let cp = closestPointOnSegment(cx, cy, segments[cand.segId]);
              let ex = cx - cp.x;
              let ey = cy - cp.y;
              let dSq = ex * ex + ey * ey;
              if (dSq < bestDistSq) {
                bestDistSq = dSq;
                bestX = cp.x;
                bestY = cp.y;
                bestSeg = cand.segId;
              }
            }
          }
        }
        dx = dx + 1;
      }
    }
    dy = dy + 1;
  }

  jfaOut[idx] = JfaCell(bestX, bestY, bestSeg, selfCell.inside);
}
`

export const OFFSET_SDF_SHADER = /* wgsl */ `
${COMMON_STRUCTS}

@group(0) @binding(0) var<uniform> params: OffsetParams;
@group(0) @binding(1) var<storage, read> layers: array<LayerMeta>;
@group(0) @binding(2) var<storage, read> jfaIn: array<JfaCell>;
@group(0) @binding(3) var<storage, read_write> sdfOut: array<SdfCell>;

@compute @workgroup_size(8, 8, 1)
fn sdfPass(@builtin(global_invocation_id) gid: vec3<u32>) {
  let gx = gid.x;
  let gy = gid.y;
  let layer = gid.z;
  if (gx >= params.gridW || gy >= params.gridH || layer >= params.layerCount) {
    return;
  }

  let planeStride = params.gridW * params.gridH;
  let base = layer * planeStride;
  let idx = base + gy * params.gridW + gx;
  let cell = jfaIn[idx];

  if (cell.segId == INVALID_SEG) {
    sdfOut[idx] = SdfCell(1e9, 0u, 0u, INVALID_SEG);
    return;
  }

  let layerInfo = layers[layer];
  let cx = layerInfo.originX + (f32(gx) + 0.5) * params.cellSize;
  let cy = layerInfo.originY + (f32(gy) + 0.5) * params.cellSize;

  let dx = cell.seedX - cx;
  let dy = cell.seedY - cy;
  let dist = sqrt(dx * dx + dy * dy);

  var sdf: f32 = dist;
  if (cell.inside == 1u) {
    sdf = -dist;
  }

  var offsetMask: u32 = 0u;
  let loopCap = min(params.wallLoops, 31u);
  var w: u32 = 0u;
  loop {
    if (w >= loopCap) {
      break;
    }
    let threshold = -(params.firstOffset + f32(w) * params.stepOffset);
    if (sdf <= threshold) {
      offsetMask = offsetMask | (1u << w);
    }
    w = w + 1u;
  }

  // Medial-axis / Voronoi ridge detection for interior cells
  var voronoi: u32 = 0u;
  if (cell.inside == 1u && dist > params.cellSize * 0.5) {
    let invDist = 1.0 / max(dist, 1e-6);
    let vx = dx * invDist;
    let vy = dy * invDist;
    let minSep = max(params.ridgeMinDist, dist * 0.75);

    var nOffsets = array<vec2<i32>, 4>(
      vec2<i32>(1, 0),
      vec2<i32>(-1, 0),
      vec2<i32>(0, 1),
      vec2<i32>(0, -1)
    );
    var k: u32 = 0u;
    loop {
      if (k >= 4u) {
        break;
      }
      let nx = i32(gx) + nOffsets[k].x;
      let ny = i32(gy) + nOffsets[k].y;
      if (nx >= 0 && nx < i32(params.gridW) && ny >= 0 && ny < i32(params.gridH)) {
        let nIdx = base + u32(ny) * params.gridW + u32(nx);
        let nc = jfaIn[nIdx];
        if (nc.inside == 1u && nc.segId != INVALID_SEG && nc.segId != cell.segId) {
          let sx = cell.seedX - nc.seedX;
          let sy = cell.seedY - nc.seedY;
          let sep = sqrt(sx * sx + sy * sy);
          if (sep >= minSep) {
            let ncx = layerInfo.originX + (f32(nx) + 0.5) * params.cellSize;
            let ncy = layerInfo.originY + (f32(ny) + 0.5) * params.cellSize;
            let ndx = nc.seedX - ncx;
            let ndy = nc.seedY - ncy;
            let nDist = sqrt(ndx * ndx + ndy * ndy);
            if (nDist > 1e-6) {
              let nvx = ndx / nDist;
              let nvy = ndy / nDist;
              let cosAngle = vx * nvx + vy * nvy;
              if (cosAngle <= params.ridgeCosMax) {
                voronoi = 1u;
              }
            }
          }
        }
      }
      k = k + 1u;
    }
  }

  sdfOut[idx] = SdfCell(sdf, offsetMask, voronoi, cell.segId);
}
`

export const OFFSET_MS_SHADER = /* wgsl */ `
${COMMON_STRUCTS}

@group(0) @binding(0) var<uniform> params: OffsetParams;
@group(0) @binding(1) var<storage, read> layers: array<LayerMeta>;
@group(0) @binding(2) var<storage, read> sdfIn: array<SdfCell>;
@group(0) @binding(3) var<storage, read_write> counters: MsCounters;
@group(0) @binding(4) var<storage, read_write> msSegments: array<MsSegment>;
@group(0) @binding(5) var<storage, read_write> voronoiOut: array<VoronoiCell>;

fn msInterp(a: f32, b: f32, va: f32, vb: f32) -> f32 {
  let denom = va - vb;
  var t: f32 = 0.5;
  if (abs(denom) > 1e-12) {
    t = clamp(va / denom, 0.0, 1.0);
  }
  return a + t * (b - a);
}

fn msEdgeKey(gx: u32, gy: u32, gridW: u32, e: u32) -> u32 {
  if (e == 0u) {
    return 2u * (gy * gridW + gx);
  }
  if (e == 1u) {
    return 2u * (gy * gridW + gx + 1u) + 1u;
  }
  if (e == 2u) {
    return 2u * ((gy + 1u) * gridW + gx);
  }
  return 2u * (gy * gridW + gx) + 1u;
}

fn msEdgePoint(x0: f32, y0: f32, x1: f32, y1: f32, v0: f32, v1: f32, v2: f32, v3: f32, e: u32) -> vec2<f32> {
  if (e == 0u) {
    return vec2<f32>(msInterp(x0, x1, v0, v1), y0);
  }
  if (e == 1u) {
    return vec2<f32>(x1, msInterp(y0, y1, v1, v2));
  }
  if (e == 2u) {
    return vec2<f32>(msInterp(x1, x0, v2, v3), y1);
  }
  return vec2<f32>(x0, msInterp(y1, y0, v3, v0));
}

fn emitMsSegment(
  gx: u32,
  gy: u32,
  layer: u32,
  wallLoop: u32,
  x0: f32,
  y0: f32,
  x1: f32,
  y1: f32,
  v0: f32,
  v1: f32,
  v2: f32,
  v3: f32,
  eFrom: u32,
  eTo: u32,
  maxSegs: u32
) {
  let slot = atomicAdd(&counters.segCount, 1u);
  if (slot < maxSegs) {
    let pFrom = msEdgePoint(x0, y0, x1, y1, v0, v1, v2, v3, eFrom);
    let pTo = msEdgePoint(x0, y0, x1, y1, v0, v1, v2, v3, eTo);
    let kFrom = msEdgeKey(gx, gy, params.gridW, eFrom);
    let kTo = msEdgeKey(gx, gy, params.gridW, eTo);
    msSegments[slot] = MsSegment(pFrom.x, pFrom.y, pTo.x, pTo.y, layer, wallLoop, kFrom, kTo);
  } else {
    atomicStore(&counters.overflow, 1u);
  }
}

@compute @workgroup_size(8, 8, 1)
fn msPass(@builtin(global_invocation_id) gid: vec3<u32>) {
  let gx = gid.x;
  let gy = gid.y;
  let layer = gid.z;
  if (gx + 1u >= params.gridW || gy + 1u >= params.gridH || layer >= params.layerCount) {
    return;
  }

  let layerInfo = layers[layer];
  let planeStride = params.gridW * params.gridH;
  let base = layer * planeStride;
  let row0 = base + gy * params.gridW;
  let row1 = base + (gy + 1u) * params.gridW;

  let c0 = sdfIn[row0 + gx];
  let x0 = layerInfo.originX + (f32(gx) + 0.5) * params.cellSize;
  let y0 = layerInfo.originY + (f32(gy) + 0.5) * params.cellSize;

  // Compact Voronoi / medial-axis ridge cells so host never reads back sdfOut
  if (c0.voronoi != 0u) {
    let maxVor = arrayLength(&voronoiOut);
    let vSlot = atomicAdd(&counters.voronoiCount, 1u);
    if (vSlot < maxVor) {
      voronoiOut[vSlot] = VoronoiCell(x0, y0, abs(c0.sdf), layer);
    }
  }

  let s0 = c0.sdf;
  let s1 = sdfIn[row0 + gx + 1u].sdf;
  let s2 = sdfIn[row1 + gx + 1u].sdf;
  let s3 = sdfIn[row1 + gx].sdf;

  let sMin = min(min(s0, s1), min(s2, s3));
  let sMax = max(max(s0, s1), max(s2, s3));
  let x1 = x0 + params.cellSize;
  let y1 = y0 + params.cellSize;
  let maxSegs = arrayLength(&msSegments);
  let loopCap = min(params.wallLoops, 31u);

  var w: u32 = 0u;
  loop {
    if (w >= loopCap) {
      break;
    }
    let offsetMm = params.firstOffset + f32(w) * params.stepOffset;
    if (sMin + offsetMm < 0.0 && sMax + offsetMm >= 0.0) {
      let v0 = s0 + offsetMm;
      let v1 = s1 + offsetMm;
      let v2 = s2 + offsetMm;
      let v3 = s3 + offsetMm;

      var mask: u32 = 0u;
      if (v0 < 0.0) { mask = mask | 1u; }
      if (v1 < 0.0) { mask = mask | 2u; }
      if (v2 < 0.0) { mask = mask | 4u; }
      if (v3 < 0.0) { mask = mask | 8u; }

      var e0a: u32 = 99u;
      var e0b: u32 = 99u;
      var e1a: u32 = 99u;
      var e1b: u32 = 99u;

      if (mask == 1u) {
        e0a = 0u; e0b = 3u;
      } else if (mask == 2u) {
        e0a = 1u; e0b = 0u;
      } else if (mask == 3u) {
        e0a = 1u; e0b = 3u;
      } else if (mask == 4u) {
        e0a = 2u; e0b = 1u;
      } else if (mask == 5u) {
        let vc = 0.25 * (v0 + v1 + v2 + v3);
        if (vc < 0.0) {
          e0a = 0u; e0b = 1u; e1a = 2u; e1b = 3u;
        } else {
          e0a = 0u; e0b = 3u; e1a = 2u; e1b = 1u;
        }
      } else if (mask == 6u) {
        e0a = 2u; e0b = 0u;
      } else if (mask == 7u) {
        e0a = 2u; e0b = 3u;
      } else if (mask == 8u) {
        e0a = 3u; e0b = 2u;
      } else if (mask == 9u) {
        e0a = 0u; e0b = 2u;
      } else if (mask == 10u) {
        let vc = 0.25 * (v0 + v1 + v2 + v3);
        if (vc < 0.0) {
          e0a = 1u; e0b = 2u; e1a = 3u; e1b = 0u;
        } else {
          e0a = 1u; e0b = 0u; e1a = 3u; e1b = 2u;
        }
      } else if (mask == 11u) {
        e0a = 1u; e0b = 2u;
      } else if (mask == 12u) {
        e0a = 3u; e0b = 1u;
      } else if (mask == 13u) {
        e0a = 0u; e0b = 1u;
      } else if (mask == 14u) {
        e0a = 3u; e0b = 0u;
      }

      if (e0a < 4u) {
        emitMsSegment(gx, gy, layer, w, x0, y0, x1, y1, v0, v1, v2, v3, e0a, e0b, maxSegs);
      }
      if (e1a < 4u) {
        emitMsSegment(gx, gy, layer, w, x0, y0, x1, y1, v0, v1, v2, v3, e1a, e1b, maxSegs);
      }
    }
    w = w + 1u;
  }
}
`
