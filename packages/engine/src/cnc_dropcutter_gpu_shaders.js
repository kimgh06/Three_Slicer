// WGSL compute shader for GPU-accelerated CNC 3D Drop-Cutter heightfield generation.
//
// Inspired by GridSpace Raster Path (MIT WebGPU Compute).
// Each thread evaluates one (gx, gy) cutter center (cx, cy) on the toolpath grid against
// triangles overlapping its 8x8 spatial tile, outputting the maximum safe cutter tip Z.
//
// Supported endmill geometries:
//   0 = flat  (radius R)
//   1 = ball  (radius R)
//   2 = bull  (outer radius R, corner fillet radius r, flat inner disk R - r)
//
// Strict WGSL compliance:
//   - All uniform/storage structs are 16-byte aligned.
//   - @workgroup_size(8, 8, 1) matching the 8x8 spatial tile size.
//   - Zero ternary operators, zero reserved keywords, zero out-of-bounds accesses.

export const CNC_DROP_WORKGROUP_X = 8
export const CNC_DROP_WORKGROUP_Y = 8
export const CNC_DROP_TILE_SIZE = 8

export const TOOL_TYPE_FLAT = 0
export const TOOL_TYPE_BALL = 1
export const TOOL_TYPE_BULL = 2

export const CNC_DROP_CUTTER_SHADER = /* wgsl */`
const TOOL_FLAT: u32 = 0u;
const TOOL_BALL: u32 = 1u;
const TOOL_BULL: u32 = 2u;
const TILE_SIZE: u32 = 8u;
const EPS_DET: f32 = 1e-12;
const EPS_NZ: f32 = 1e-7;
const EPS_BARY: f32 = 1e-6;
const INV_PHI: f32 = 0.61803398875;

struct DropParams {
  gridW: u32,
  gridH: u32,
  tilesX: u32,
  toolType: u32,
  originX: f32,
  originY: f32,
  stepX: f32,
  stepY: f32,
  toolRadius: f32,
  cornerRadius: f32,
  zFloor: f32,
  pad0: f32,
}

struct TriangleData {
  v0: vec4<f32>,
  v1: vec4<f32>,
  v2: vec4<f32>,
  bounds: vec4<f32>,
}

@group(0) @binding(0) var<uniform> params: DropParams;
@group(0) @binding(1) var<storage, read> tris: array<TriangleData>;
@group(0) @binding(2) var<storage, read> tileOffsets: array<u32>;
@group(0) @binding(3) var<storage, read> tileTriIndices: array<u32>;
@group(0) @binding(4) var<storage, read_write> heightfield: array<f32>;

fn evalPlaneIfInside(
  qx: f32,
  qy: f32,
  v0: vec3<f32>,
  v1: vec3<f32>,
  v2: vec3<f32>,
  det: f32,
  zFallback: f32,
) -> vec2<f32> {
  let e0x = v1.x - v0.x;
  let e0y = v1.y - v0.y;
  let e1x = v2.x - v0.x;
  let e1y = v2.y - v0.y;
  let dx = qx - v0.x;
  let dy = qy - v0.y;
  let u = (dx * e1y - dy * e1x) / det;
  let v = (e0x * dy - e0y * dx) / det;
  if (u >= -EPS_BARY && v >= -EPS_BARY && (u + v) <= 1.0 + EPS_BARY) {
    let z = v0.z + u * (v1.z - v0.z) + v * (v2.z - v0.z);
    return vec2<f32>(1.0, z);
  }
  return vec2<f32>(0.0, zFallback);
}

fn flatEdgeDrop(
  p: vec3<f32>,
  q: vec3<f32>,
  px: f32,
  py: f32,
  radSq: f32,
  bestIn: f32,
) -> f32 {
  var best = bestIn;
  let dx = q.x - p.x;
  let dy = q.y - p.y;
  let dz = q.z - p.z;
  let a = dx * dx + dy * dy;
  if (a <= EPS_DET) {
    return best;
  }
  let u0 = p.x - px;
  let v0 = p.y - py;
  let b = u0 * dx + v0 * dy;
  let c = u0 * u0 + v0 * v0 - radSq;
  let disc = b * b - a * c;
  if (disc < 0.0) {
    return best;
  }
  let s = sqrt(disc);
  let t1 = (-b - s) / a;
  let t2 = (-b + s) / a;
  if (t1 >= 0.0 && t1 <= 1.0) {
    best = max(best, p.z + t1 * dz);
  }
  if (t2 >= 0.0 && t2 <= 1.0) {
    best = max(best, p.z + t2 * dz);
  }
  return best;
}

fn dropFlatTriangle(
  v0: vec3<f32>,
  v1: vec3<f32>,
  v2: vec3<f32>,
  px: f32,
  py: f32,
  rad: f32,
  bestIn: f32,
) -> f32 {
  var best = bestIn;
  let radSq = rad * rad;

  // 1. Vertices inside disk
  let d0 = (v0.x - px) * (v0.x - px) + (v0.y - py) * (v0.y - py);
  if (d0 <= radSq) {
    best = max(best, v0.z);
  }
  let d1 = (v1.x - px) * (v1.x - px) + (v1.y - py) * (v1.y - py);
  if (d1 <= radSq) {
    best = max(best, v1.z);
  }
  let d2 = (v2.x - px) * (v2.x - px) + (v2.y - py) * (v2.y - py);
  if (d2 <= radSq) {
    best = max(best, v2.z);
  }

  // 2. Edge-circle intersections
  best = flatEdgeDrop(v0, v1, px, py, radSq, best);
  best = flatEdgeDrop(v1, v2, px, py, radSq, best);
  best = flatEdgeDrop(v2, v0, px, py, radSq, best);

  // 3. Triangle face interior: center point + uphill disk boundary point
  let e0 = v1 - v0;
  let e1 = v2 - v0;
  let det = e0.x * e1.y - e0.y * e1.x;
  if (abs(det) > EPS_DET) {
    let hitCenter = evalPlaneIfInside(px, py, v0, v1, v2, det, best);
    if (hitCenter.x > 0.5) {
      best = max(best, hitCenter.y);
    }
    var n = cross(e0, e1);
    let nLen = length(n);
    if (nLen > EPS_DET) {
      n = n / nLen;
      if (n.z < 0.0) {
        n = -n;
      }
      if (n.z > EPS_NZ) {
        let hLen = sqrt(n.x * n.x + n.y * n.y);
        if (hLen > EPS_NZ && rad > 0.0) {
          let hx = px - rad * (n.x / hLen);
          let hy = py - rad * (n.y / hLen);
          let hitUphill = evalPlaneIfInside(hx, hy, v0, v1, v2, det, best);
          if (hitUphill.x > 0.5) {
            best = max(best, hitUphill.y);
          }
        }
      }
    }
  }
  return best;
}

fn ballVertexDrop(v: vec3<f32>, px: f32, py: f32, rad: f32, radSq: f32, bestIn: f32) -> f32 {
  let dx = v.x - px;
  let dy = v.y - py;
  let d2 = dx * dx + dy * dy;
  if (d2 <= radSq) {
    let z = v.z + sqrt(max(0.0, radSq - d2)) - rad;
    return max(bestIn, z);
  }
  return bestIn;
}

fn ballEdgeDrop(
  p: vec3<f32>,
  q: vec3<f32>,
  px: f32,
  py: f32,
  rad: f32,
  radSq: f32,
  bestIn: f32,
) -> f32 {
  let dx = q.x - p.x;
  let dy = q.y - p.y;
  let dz = q.z - p.z;
  let a = dx * dx + dy * dy;
  if (a <= EPS_DET) {
    return bestIn;
  }
  let u0 = p.x - px;
  let v0 = p.y - py;
  let b = u0 * dx + v0 * dy;
  let c = u0 * u0 + v0 * v0;
  let dPerpSq = c - (b * b) / a;
  if (dPerpSq >= radSq) {
    return bestIn;
  }
  let w = dz * sqrt((a * max(0.0, radSq - dPerpSq)) / (a + dz * dz));
  let tOpt = (w - b) / a;
  if (tOpt > 0.0 && tOpt < 1.0) {
    let ux = u0 + tOpt * dx;
    let vy = v0 + tOpt * dy;
    let d2 = ux * ux + vy * vy;
    if (d2 <= radSq) {
      let z = (p.z + tOpt * dz) + sqrt(max(0.0, radSq - d2)) - rad;
      return max(bestIn, z);
    }
  }
  return bestIn;
}

fn dropBallTriangle(
  v0: vec3<f32>,
  v1: vec3<f32>,
  v2: vec3<f32>,
  px: f32,
  py: f32,
  rad: f32,
  bestIn: f32,
) -> f32 {
  var best = bestIn;
  let radSq = rad * rad;

  // 1. Vertex drops
  best = ballVertexDrop(v0, px, py, rad, radSq, best);
  best = ballVertexDrop(v1, px, py, rad, radSq, best);
  best = ballVertexDrop(v2, px, py, rad, radSq, best);

  // 2. Exact analytical edge drops
  best = ballEdgeDrop(v0, v1, px, py, rad, radSq, best);
  best = ballEdgeDrop(v1, v2, px, py, rad, radSq, best);
  best = ballEdgeDrop(v2, v0, px, py, rad, radSq, best);

  // 3. Exact face interior drop (plane + sphere normal offset)
  let e0 = v1 - v0;
  let e1 = v2 - v0;
  let det = e0.x * e1.y - e0.y * e1.x;
  if (abs(det) > EPS_DET) {
    var n = cross(e0, e1);
    let nLen = length(n);
    if (nLen > EPS_DET) {
      n = n / nLen;
      if (n.z < 0.0) {
        n = -n;
      }
      if (n.z > EPS_NZ) {
        let cxPt = px - rad * n.x;
        let cyPt = py - rad * n.y;
        let hit = evalPlaneIfInside(cxPt, cyPt, v0, v1, v2, det, best);
        if (hit.x > 0.5) {
          let tipZ = hit.y + rad * (n.z - 1.0);
          best = max(best, tipZ);
        }
      }
    }
  }
  return best;
}

fn bullPointZ(
  x: f32,
  y: f32,
  z: f32,
  px: f32,
  py: f32,
  rFlat: f32,
  rCorner: f32,
  rad: f32,
  bestIn: f32,
) -> f32 {
  let dx = x - px;
  let dy = y - py;
  let d = sqrt(dx * dx + dy * dy);
  if (d <= rFlat) {
    return max(bestIn, z);
  }
  if (d <= rad) {
    let dr = d - rFlat;
    let tipZ = z + sqrt(max(0.0, rCorner * rCorner - dr * dr)) - rCorner;
    return max(bestIn, tipZ);
  }
  return bestIn;
}

fn bullEdgeDrop(
  p: vec3<f32>,
  q: vec3<f32>,
  px: f32,
  py: f32,
  rFlat: f32,
  rCorner: f32,
  rad: f32,
  bestIn: f32,
) -> f32 {
  var best = bestIn;
  let dx = q.x - p.x;
  let dy = q.y - p.y;
  let dz = q.z - p.z;
  let a = dx * dx + dy * dy;
  if (a <= EPS_DET) {
    return best;
  }
  let u0 = p.x - px;
  let v0 = p.y - py;
  let b = u0 * dx + v0 * dy;
  let c = u0 * u0 + v0 * v0 - rad * rad;
  let disc = b * b - a * c;
  if (disc < 0.0) {
    return best;
  }
  let s = sqrt(disc);
  let tMin = max(0.0, (-b - s) / a);
  let tMax = min(1.0, (-b + s) / a);
  if (tMin >= tMax) {
    return best;
  }

  // Coarse 8-interval scan over [tMin, tMax]
  let span = tMax - tMin;
  var bestT = tMin;
  var bestVal = -1e30;
  for (var i: u32 = 0u; i <= 8u; i = i + 1u) {
    let ti = tMin + span * (f32(i) / 8.0);
    let zi = bullPointZ(p.x + ti * dx, p.y + ti * dy, p.z + ti * dz, px, py, rFlat, rCorner, rad, -1e30);
    if (zi > bestVal) {
      bestVal = zi;
      bestT = ti;
    }
  }
  best = max(best, bestVal);

  // Golden-section refinement around bestT
  let stepT = span / 8.0;
  var lo = max(tMin, bestT - stepT);
  var hi = min(tMax, bestT + stepT);
  var x1 = hi - INV_PHI * (hi - lo);
  var x2 = lo + INV_PHI * (hi - lo);
  var f1 = bullPointZ(p.x + x1 * dx, p.y + x1 * dy, p.z + x1 * dz, px, py, rFlat, rCorner, rad, -1e30);
  var f2 = bullPointZ(p.x + x2 * dx, p.y + x2 * dy, p.z + x2 * dz, px, py, rFlat, rCorner, rad, -1e30);
  for (var iter: u32 = 0u; iter < 5u; iter = iter + 1u) {
    if (f1 < f2) {
      lo = x1;
      x1 = x2;
      f1 = f2;
      x2 = lo + INV_PHI * (hi - lo);
      f2 = bullPointZ(p.x + x2 * dx, p.y + x2 * dy, p.z + x2 * dz, px, py, rFlat, rCorner, rad, -1e30);
    } else {
      hi = x2;
      x2 = x1;
      f2 = f1;
      x1 = hi - INV_PHI * (hi - lo);
      f1 = bullPointZ(p.x + x1 * dx, p.y + x1 * dy, p.z + x1 * dz, px, py, rFlat, rCorner, rad, -1e30);
    }
  }
  best = max(best, max(f1, f2));
  return best;
}

fn dropBullTriangle(
  v0: vec3<f32>,
  v1: vec3<f32>,
  v2: vec3<f32>,
  px: f32,
  py: f32,
  rad: f32,
  rCorner: f32,
  bestIn: f32,
) -> f32 {
  if (rCorner <= 1e-6) {
    return dropFlatTriangle(v0, v1, v2, px, py, rad, bestIn);
  }
  if (rCorner >= rad - 1e-6) {
    return dropBallTriangle(v0, v1, v2, px, py, rad, bestIn);
  }
  let rFlat = rad - rCorner;
  var best = dropFlatTriangle(v0, v1, v2, px, py, rFlat, bestIn);

  // 1. Vertex drops on toroidal fillet
  best = bullPointZ(v0.x, v0.y, v0.z, px, py, rFlat, rCorner, rad, best);
  best = bullPointZ(v1.x, v1.y, v1.z, px, py, rFlat, rCorner, rad, best);
  best = bullPointZ(v2.x, v2.y, v2.z, px, py, rFlat, rCorner, rad, best);

  // 2. Edge drops on toroidal fillet
  best = bullEdgeDrop(v0, v1, px, py, rFlat, rCorner, rad, best);
  best = bullEdgeDrop(v1, v2, px, py, rFlat, rCorner, rad, best);
  best = bullEdgeDrop(v2, v0, px, py, rFlat, rCorner, rad, best);

  // 3. Exact face interior drop on toroidal fillet
  let e0 = v1 - v0;
  let e1 = v2 - v0;
  let det = e0.x * e1.y - e0.y * e1.x;
  if (abs(det) > EPS_DET) {
    var n = cross(e0, e1);
    let nLen = length(n);
    if (nLen > EPS_DET) {
      n = n / nLen;
      if (n.z < 0.0) {
        n = -n;
      }
      if (n.z > EPS_NZ) {
        let hLen = sqrt(n.x * n.x + n.y * n.y);
        if (hLen > EPS_NZ) {
          let offset = rFlat + rCorner * hLen;
          let cxPt = px - offset * (n.x / hLen);
          let cyPt = py - offset * (n.y / hLen);
          let hit = evalPlaneIfInside(cxPt, cyPt, v0, v1, v2, det, best);
          if (hit.x > 0.5) {
            let tipZ = hit.y + rCorner * (n.z - 1.0);
            best = max(best, tipZ);
          }
        }
      }
    }
  }
  return best;
}

@compute @workgroup_size(8, 8, 1)
fn dropCutter(@builtin(global_invocation_id) globalId: vec3<u32>) {
  let gx = globalId.x;
  let gy = globalId.y;
  if (gx >= params.gridW || gy >= params.gridH) {
    return;
  }

  let px = params.originX + f32(gx) * params.stepX;
  let py = params.originY + f32(gy) * params.stepY;
  let rad = params.toolRadius;
  let rCorner = params.cornerRadius;
  let toolType = params.toolType;

  let tx = gx / TILE_SIZE;
  let ty = gy / TILE_SIZE;
  let tileIdx = ty * params.tilesX + tx;
  let triStart = tileOffsets[tileIdx];
  let triEnd = tileOffsets[tileIdx + 1u];

  var bestZ = params.zFloor;

  for (var i: u32 = triStart; i < triEnd; i = i + 1u) {
    let triIdx = tileTriIndices[i];
    let tri = tris[triIdx];

    // AABB + Z-height early cull
    let triMinX = tri.v0.w;
    let triMaxX = tri.v1.w;
    let triMinY = tri.v2.w;
    let triMaxY = tri.bounds.x;
    let triMaxZ = tri.bounds.y;

    if (triMaxZ <= bestZ) {
      continue;
    }
    if (px + rad < triMinX || px - rad > triMaxX || py + rad < triMinY || py - rad > triMaxY) {
      continue;
    }

    let v0 = tri.v0.xyz;
    let v1 = tri.v1.xyz;
    let v2 = tri.v2.xyz;

    if (toolType == TOOL_FLAT) {
      bestZ = dropFlatTriangle(v0, v1, v2, px, py, rad, bestZ);
    } else if (toolType == TOOL_BALL) {
      bestZ = dropBallTriangle(v0, v1, v2, px, py, rad, bestZ);
    } else {
      bestZ = dropBullTriangle(v0, v1, v2, px, py, rad, rCorner, bestZ);
    }
  }

  heightfield[gy * params.gridW + gx] = bestZ;
}
`
