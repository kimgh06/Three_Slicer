// WGSL compute shader for exact 13-axis SAT Triangle-AABB collision detection.
// Each GPU thread tests one triangle against all `boxCount` AABBs, accumulating per-box hit counts
// via `atomicAdd(&boxHits[b], 1u)` and total hit count at `boxHits[boxCount]`.

export const COLLISION_WORKGROUP_SIZE = 64
export const COLLISION_SAT_EPS = 1e-6

export const COLLISION_SAT_SHADER = /* wgsl */ `
struct Params {
  triCount: u32,
  boxCount: u32,
  strideX: u32,
  eps: f32,
}

struct BoxData {
  center: vec4<f32>,
  halfExtents: vec4<f32>,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> triPositions: array<f32>;
@group(0) @binding(2) var<storage, read> boxes: array<BoxData>;
@group(0) @binding(3) var<storage, read_write> boxHits: array<atomic<u32>>;

fn satAxis(
  axis: vec3<f32>,
  v0: vec3<f32>,
  v1: vec3<f32>,
  v2: vec3<f32>,
  h: vec3<f32>,
  eps: f32
) -> bool {
  let q0 = dot(axis, v0);
  let q1 = dot(axis, v1);
  let q2 = dot(axis, v2);
  let r = h.x * abs(axis.x) + h.y * abs(axis.y) + h.z * abs(axis.z);
  let lo = min(q0, min(q1, q2));
  let hi = max(q0, max(q1, q2));
  if (lo > r + eps || hi < -r - eps) {
    return false;
  }
  return true;
}

fn triIntersectsBox(
  p0: vec3<f32>,
  p1: vec3<f32>,
  p2: vec3<f32>,
  c: vec3<f32>,
  h: vec3<f32>,
  eps: f32
) -> bool {
  let v0 = p0 - c;
  let v1 = p1 - c;
  let v2 = p2 - c;

  // 1. Three AABB face normals (X, Y, Z)
  if (min(v0.x, min(v1.x, v2.x)) > h.x + eps || max(v0.x, max(v1.x, v2.x)) < -h.x - eps) {
    return false;
  }
  if (min(v0.y, min(v1.y, v2.y)) > h.y + eps || max(v0.y, max(v1.y, v2.y)) < -h.y - eps) {
    return false;
  }
  if (min(v0.z, min(v1.z, v2.z)) > h.z + eps || max(v0.z, max(v1.z, v2.z)) < -h.z - eps) {
    return false;
  }

  let e0 = v1 - v0;
  let e1 = v2 - v1;
  let e2 = v0 - v2;

  // 2. Triangle face normal
  let triNormal = cross(e0, e1);
  let nr = h.x * abs(triNormal.x) + h.y * abs(triNormal.y) + h.z * abs(triNormal.z);
  let nd = dot(triNormal, v0);
  if (abs(nd) > nr + eps) {
    return false;
  }

  // 3. Nine edge cross-product axes (u_i x e_j)
  if (!satAxis(vec3<f32>(0.0, -e0.z, e0.y), v0, v1, v2, h, eps)) { return false; }
  if (!satAxis(vec3<f32>(e0.z, 0.0, -e0.x), v0, v1, v2, h, eps)) { return false; }
  if (!satAxis(vec3<f32>(-e0.y, e0.x, 0.0), v0, v1, v2, h, eps)) { return false; }

  if (!satAxis(vec3<f32>(0.0, -e1.z, e1.y), v0, v1, v2, h, eps)) { return false; }
  if (!satAxis(vec3<f32>(e1.z, 0.0, -e1.x), v0, v1, v2, h, eps)) { return false; }
  if (!satAxis(vec3<f32>(-e1.y, e1.x, 0.0), v0, v1, v2, h, eps)) { return false; }

  if (!satAxis(vec3<f32>(0.0, -e2.z, e2.y), v0, v1, v2, h, eps)) { return false; }
  if (!satAxis(vec3<f32>(e2.z, 0.0, -e2.x), v0, v1, v2, h, eps)) { return false; }
  if (!satAxis(vec3<f32>(-e2.y, e2.x, 0.0), v0, v1, v2, h, eps)) { return false; }

  return true;
}

@compute @workgroup_size(64, 1, 1)
fn testTriBoxes(@builtin(global_invocation_id) gid: vec3<u32>) {
  let triIdx = gid.y * params.strideX + gid.x;
  if (triIdx >= params.triCount) {
    return;
  }

  let base = triIdx * 9u;
  let p0 = vec3<f32>(triPositions[base + 0u], triPositions[base + 1u], triPositions[base + 2u]);
  let p1 = vec3<f32>(triPositions[base + 3u], triPositions[base + 4u], triPositions[base + 5u]);
  let p2 = vec3<f32>(triPositions[base + 6u], triPositions[base + 7u], triPositions[base + 8u]);

  var localHits: u32 = 0u;
  let count = params.boxCount;
  for (var b: u32 = 0u; b < count; b = b + 1u) {
    let boxItem = boxes[b];
    if (triIntersectsBox(p0, p1, p2, boxItem.center.xyz, boxItem.halfExtents.xyz, params.eps)) {
      atomicAdd(&boxHits[b], 1u);
      localHits = localHits + 1u;
    }
  }
  if (localHits > 0u) {
    atomicAdd(&boxHits[count], localHits);
  }
}
`
