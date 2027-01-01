// WGSL compute shaders for GPU-accelerated Auto-Orient multi-orientation search.
// Matches the exact scoring formula of `core/orient.js`:
//   Pass 1 (`orientExtrema`): per-direction parallel reduction for min/max projected height
//     lowest = min(-dot(corner, dir)), highest = max(-dot(corner, dir))
//   Pass 2 (`orientCost`): per-direction parallel reduction for overhang and bed-contact areas
//     facing = dot(normal, dir)
//     if facing > overhangCos:
//       height = min(-dot(corner, dir)) - lowest
//       if height < ON_BED_MM: if facing > FACES_BED -> contact += area
//       else -> overhang += area * facing
//
// Uniformity: `dirIdx` is derived from uniform `wgId` and `params.dirCount`, and every
//  `workgroupBarrier()` executes in strictly uniform control flow (Tint / Naga compliant).

export const ORIENT_WORKGROUP_SIZE = 256
export const ON_BED_MM = 0.2
export const FACES_BED = 0.995
export const CONTACT_WEIGHT = 0.5
export const HEIGHT_WEIGHT = 0.02
export const KEEP_MARGIN = 0.01

const SHARED_STRUCTS = /* wgsl */`
const WG_SIZE: u32 = 256u;
const POS_INF: f32 = 3.4028234e+38;
const NEG_INF: f32 = -3.4028234e+38;

struct Params {
  faceCount: u32,
  dirCount: u32,
  overhangCos: f32,
  onBedMm: f32,
  facesBed: f32,
  pad0: f32,
  pad1: f32,
  pad2: f32,
}

struct Face {
  normalArea: vec4<f32>,
  v0: vec4<f32>,
  v1: vec4<f32>,
  v2: vec4<f32>,
}

struct Extrema {
  minHeight: f32,
  maxHeight: f32,
  pad0: f32,
  pad1: f32,
}

struct CostAccum {
  overhang: f32,
  contact: f32,
  pad0: f32,
  pad1: f32,
}
`

export const ORIENT_EXTREMA_SHADER = /* wgsl */`
${SHARED_STRUCTS}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> faces: array<Face>;
@group(0) @binding(2) var<storage, read> directions: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> extrema: array<Extrema>;

var<workgroup> sMin: array<f32, 256>;
var<workgroup> sMax: array<f32, 256>;

@compute @workgroup_size(256, 1, 1)
fn orientExtrema(
  @builtin(workgroup_id) wgId: vec3<u32>,
  @builtin(local_invocation_id) localId: vec3<u32>,
) {
  let dirIdx = wgId.x + wgId.y * 65535u;
  if (dirIdx >= params.dirCount) {
    return;
  }

  let tid = localId.x;
  let dir = directions[dirIdx].xyz;
  var localMin: f32 = POS_INF;
  var localMax: f32 = NEG_INF;

  var faceIdx: u32 = tid;
  loop {
    if (faceIdx >= params.faceCount) {
      break;
    }
    let f = faces[faceIdx];
    let h0 = -dot(f.v0.xyz, dir);
    let h1 = -dot(f.v1.xyz, dir);
    let h2 = -dot(f.v2.xyz, dir);
    localMin = min(localMin, min(h0, min(h1, h2)));
    localMax = max(localMax, max(h0, max(h1, h2)));
    faceIdx = faceIdx + WG_SIZE;
  }

  sMin[tid] = localMin;
  sMax[tid] = localMax;
  workgroupBarrier();

  var stride: u32 = WG_SIZE >> 1u;
  loop {
    if (stride == 0u) {
      break;
    }
    if (tid < stride) {
      sMin[tid] = min(sMin[tid], sMin[tid + stride]);
      sMax[tid] = max(sMax[tid], sMax[tid + stride]);
    }
    workgroupBarrier();
    stride = stride >> 1u;
  }

  if (tid == 0u) {
    extrema[dirIdx] = Extrema(sMin[0u], sMax[0u], 0.0, 0.0);
  }
}
`

export const ORIENT_COST_SHADER = /* wgsl */`
${SHARED_STRUCTS}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> faces: array<Face>;
@group(0) @binding(2) var<storage, read> directions: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> extrema: array<Extrema>;
@group(0) @binding(4) var<storage, read_write> costs: array<CostAccum>;

var<workgroup> sOverhang: array<f32, 256>;
var<workgroup> sContact: array<f32, 256>;

@compute @workgroup_size(256, 1, 1)
fn orientCost(
  @builtin(workgroup_id) wgId: vec3<u32>,
  @builtin(local_invocation_id) localId: vec3<u32>,
) {
  let dirIdx = wgId.x + wgId.y * 65535u;
  if (dirIdx >= params.dirCount) {
    return;
  }

  let tid = localId.x;
  let dir = directions[dirIdx].xyz;
  let lowest = extrema[dirIdx].minHeight;
  var localOverhang: f32 = 0.0;
  var localContact: f32 = 0.0;

  var faceIdx: u32 = tid;
  loop {
    if (faceIdx >= params.faceCount) {
      break;
    }
    let f = faces[faceIdx];
    let facing = dot(f.normalArea.xyz, dir);
    if (facing > params.overhangCos) {
      let h0 = -dot(f.v0.xyz, dir);
      let h1 = -dot(f.v1.xyz, dir);
      let h2 = -dot(f.v2.xyz, dir);
      let minCornerHeight = min(h0, min(h1, h2));
      let height = minCornerHeight - lowest;
      let area = f.normalArea.w;
      if (height < params.onBedMm) {
        if (facing > params.facesBed) {
          localContact = localContact + area;
        }
      } else {
        localOverhang = localOverhang + area * facing;
      }
    }
    faceIdx = faceIdx + WG_SIZE;
  }

  sOverhang[tid] = localOverhang;
  sContact[tid] = localContact;
  workgroupBarrier();

  var stride: u32 = WG_SIZE >> 1u;
  loop {
    if (stride == 0u) {
      break;
    }
    if (tid < stride) {
      sOverhang[tid] = sOverhang[tid] + sOverhang[tid + stride];
      sContact[tid] = sContact[tid] + sContact[tid + stride];
    }
    workgroupBarrier();
    stride = stride >> 1u;
  }

  if (tid == 0u) {
    costs[dirIdx] = CostAccum(sOverhang[0u], sContact[0u], 0.0, 0.0);
  }
}
`
