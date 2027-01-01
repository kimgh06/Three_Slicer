// WGSL compute shaders for exact 3-pass separable bounded 3D Euclidean Distance Transform
// (Felzenszwalb & Huttenlocher / bounded window) + SLA hollowing and cylindrical drain hole carving.
//
// Pass 1 (edtX):        bit-packed 3D mask -> X-axis squared distance (f32)
// Pass 2 (edtY):        X squared distance -> XY squared distance (f32)
// Pass 3 (edtZ):        XY squared distance -> XYZ squared distance (f32)
// Pass 4 (hollowApply): mask + XYZ squared distance + drain holes -> bit-packed hollowed mask (u32)

export const SLA_HOLLOW_WORKGROUP_SIZE = 64
export const SLA_HOLLOW_INF_DIST_SQ = 1e20

const HOLLOW_PARAMS_WGSL = /* wgsl */ `
struct HollowParams {
  width: u32,
  height: u32,
  depth: u32,
  strideX: u32,

  dx: f32,
  dy: f32,
  dz: f32,
  wallThicknessSq: f32,

  originX: f32,
  originY: f32,
  originZ: f32,
  holeCount: u32,

  maxStepsX: u32,
  maxStepsY: u32,
  maxStepsZ: u32,
  totalVoxels: u32,

  applyStrideX: u32,
  wordCount: u32,
  hollowActive: u32,
  pad0: u32,
}
`

export const SLA_HOLLOW_EDT_X_SHADER = /* wgsl */ `
${HOLLOW_PARAMS_WGSL}

@group(0) @binding(0) var<uniform> params: HollowParams;
@group(0) @binding(1) var<storage, read> maskBits: array<u32>;
@group(0) @binding(2) var<storage, read_write> distOut: array<f32>;

fn isSolid(idx: u32) -> bool {
  let word = maskBits[idx >> 5u];
  let bit = idx & 31u;
  return ((word >> bit) & 1u) != 0u;
}

@compute @workgroup_size(64, 1, 1)
fn edtX(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.y * params.strideX + gid.x;
  if (idx >= params.totalVoxels) {
    return;
  }

  if (!isSolid(idx)) {
    distOut[idx] = 0.0;
    return;
  }

  let w = params.width;
  let x = idx % w;
  let rowBase = idx - x;
  let dx = params.dx;
  let maxSteps = params.maxStepsX;

  var best: f32 = 1e20;
  for (var s: u32 = 1u; s <= maxSteps; s = s + 1u) {
    var hitAir = false;
    if (x < s) {
      hitAir = true;
    } else if (!isSolid(rowBase + (x - s))) {
      hitAir = true;
    }

    if (!hitAir) {
      if (x + s >= w) {
        hitAir = true;
      } else if (!isSolid(rowBase + (x + s))) {
        hitAir = true;
      }
    }

    if (hitAir) {
      let dist = f32(s) * dx;
      best = dist * dist;
      break;
    }
  }

  distOut[idx] = best;
}
`

export const SLA_HOLLOW_EDT_Y_SHADER = /* wgsl */ `
${HOLLOW_PARAMS_WGSL}

@group(0) @binding(0) var<uniform> params: HollowParams;
@group(0) @binding(1) var<storage, read> distIn: array<f32>;
@group(0) @binding(2) var<storage, read_write> distOut: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn edtY(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.y * params.strideX + gid.x;
  if (idx >= params.totalVoxels) {
    return;
  }

  let w = params.width;
  let h = params.height;
  let sliceSize = w * h;
  let rem = idx % sliceSize;
  let x = rem % w;
  let y = rem / w;
  let sliceBase = idx - rem;
  let dy = params.dy;
  let maxSteps = i32(params.maxStepsY);

  var best: f32 = distIn[idx];
  if (best <= 0.0) {
    distOut[idx] = 0.0;
    return;
  }

  let yi = i32(y);
  let hi = i32(h);
  for (var sy: i32 = -maxSteps; sy <= maxSteps; sy = sy + 1) {
    if (sy == 0) {
      continue;
    }
    let ny = yi + sy;
    let stepDist = f32(sy) * dy;
    let stepSq = stepDist * stepDist;
    var baseDistSq: f32 = 0.0;
    if (ny >= 0 && ny < hi) {
      baseDistSq = distIn[sliceBase + u32(ny) * w + x];
    }
    let cand = baseDistSq + stepSq;
    if (cand < best) {
      best = cand;
    }
  }

  distOut[idx] = best;
}
`

export const SLA_HOLLOW_EDT_Z_SHADER = /* wgsl */ `
${HOLLOW_PARAMS_WGSL}

@group(0) @binding(0) var<uniform> params: HollowParams;
@group(0) @binding(1) var<storage, read> distIn: array<f32>;
@group(0) @binding(2) var<storage, read_write> distOut: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn edtZ(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.y * params.strideX + gid.x;
  if (idx >= params.totalVoxels) {
    return;
  }

  let w = params.width;
  let h = params.height;
  let d = params.depth;
  let sliceSize = w * h;
  let rem = idx % sliceSize;
  let z = idx / sliceSize;
  let dz = params.dz;
  let maxSteps = i32(params.maxStepsZ);

  var best: f32 = distIn[idx];
  if (best <= 0.0) {
    distOut[idx] = 0.0;
    return;
  }

  let zi = i32(z);
  let di = i32(d);
  for (var sz: i32 = -maxSteps; sz <= maxSteps; sz = sz + 1) {
    if (sz == 0) {
      continue;
    }
    let nz = zi + sz;
    let stepDist = f32(sz) * dz;
    let stepSq = stepDist * stepDist;
    var baseDistSq: f32 = 0.0;
    if (nz >= 0 && nz < di) {
      baseDistSq = distIn[u32(nz) * sliceSize + rem];
    }
    let cand = baseDistSq + stepSq;
    if (cand < best) {
      best = cand;
    }
  }

  distOut[idx] = best;
}
`

export const SLA_HOLLOW_APPLY_SHADER = /* wgsl */ `
${HOLLOW_PARAMS_WGSL}

struct DrainHole {
  startAndRadiusSq: vec4<f32>,
  endAndPad: vec4<f32>,
}

@group(0) @binding(0) var<uniform> params: HollowParams;
@group(0) @binding(1) var<storage, read> maskBits: array<u32>;
@group(0) @binding(2) var<storage, read> distSqBuf: array<f32>;
@group(0) @binding(3) var<storage, read> drainHoles: array<DrainHole>;
@group(0) @binding(4) var<storage, read_write> outBits: array<u32>;

fn pointInDrainHole(p: vec3<f32>, hole: DrainHole) -> bool {
  let a = hole.startAndRadiusSq.xyz;
  let b = hole.endAndPad.xyz;
  let rSq = hole.startAndRadiusSq.w;
  let ab = b - a;
  let ap = p - a;
  let abLenSq = dot(ab, ab);
  var t: f32 = 0.0;
  if (abLenSq > 1e-12) {
    t = clamp(dot(ap, ab) / abLenSq, 0.0, 1.0);
  }
  let closest = a + ab * t;
  let diff = p - closest;
  return dot(diff, diff) <= rSq;
}

@compute @workgroup_size(64, 1, 1)
fn hollowApply(@builtin(global_invocation_id) gid: vec3<u32>) {
  let wordIdx = gid.y * params.applyStrideX + gid.x;
  if (wordIdx >= params.wordCount) {
    return;
  }

  let srcWord = maskBits[wordIdx];
  if (srcWord == 0u) {
    outBits[wordIdx] = 0u;
    return;
  }

  let w = params.width;
  let h = params.height;
  let sliceSize = w * h;
  let baseVoxel = wordIdx << 5u;
  let totalVoxels = params.totalVoxels;
  let wallSq = params.wallThicknessSq;
  let hollowOn = params.hollowActive != 0u;
  let holeCount = params.holeCount;

  var dstWord: u32 = 0u;
  for (var bit: u32 = 0u; bit < 32u; bit = bit + 1u) {
    if (((srcWord >> bit) & 1u) == 0u) {
      continue;
    }
    let idx = baseVoxel + bit;
    if (idx >= totalVoxels) {
      break;
    }

    if (hollowOn && distSqBuf[idx] > wallSq) {
      continue;
    }

    var carved = false;
    if (holeCount > 0u) {
      let rem = idx % sliceSize;
      let z = idx / sliceSize;
      let y = rem / w;
      let x = rem % w;
      let p = vec3<f32>(
        params.originX + (f32(x) + 0.5) * params.dx,
        params.originY + (f32(y) + 0.5) * params.dy,
        params.originZ + (f32(z) + 0.5) * params.dz
      );
      for (var hi: u32 = 0u; hi < holeCount; hi = hi + 1u) {
        if (pointInDrainHole(p, drainHoles[hi])) {
          carved = true;
          break;
        }
      }
    }

    if (!carved) {
      dstWord = dstWord | (1u << bit);
    }
  }

  outBits[wordIdx] = dstWord;
}
`
