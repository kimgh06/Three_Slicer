// WGSL compute shaders for GPU-accelerated 2.5D CNC stock removal simulation (GridSpace Raster Path).
// Pure core module: zero DOM, React, renderer, or AGPL dependencies.
// Zero ternary operators per repository rules.

export const CNC_SIM_WORKGROUP_X = 8
export const CNC_SIM_WORKGROUP_Y = 8

export const CNC_TOOL_TYPE = {
  flat: 0,
  ball: 1,
  bull: 2,
  vbit: 3,
  drill: 4,
}

export const CNC_CARVE_SHADER = /* wgsl */ `
const TOOL_FLAT: u32 = 0u;
const TOOL_BALL: u32 = 1u;
const TOOL_BULL: u32 = 2u;
const TOOL_VBIT: u32 = 3u;
const TOOL_DRILL: u32 = 4u;
const BIG_Z: f32 = 1.0e30;

struct CarveParams {
  gridW: u32,
  gridH: u32,
  moveCount: u32,
  pad0: u32,
  minX: f32,
  minY: f32,
  stepX: f32,
  stepY: f32,
  minZ: f32,
  pad1: f32,
  pad2: f32,
  pad3: f32,
}

struct MoveData {
  x0: f32,
  y0: f32,
  z0: f32,
  x1: f32,
  y1: f32,
  z1: f32,
  toolRadius: f32,
  tipParam: f32,
  toolType: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

@group(0) @binding(0) var<uniform> params: CarveParams;
@group(0) @binding(1) var<storage, read> moveList: array<MoveData>;
@group(0) @binding(2) var<storage, read_write> zGrid: array<f32>;
@group(0) @binding(3) var<storage, read_write> touched: array<u32>;

fn toolProfileOffsetZ(toolType: u32, r: f32, tipParam: f32, d: f32) -> f32 {
  if (d > r + 1.0e-6) {
    return BIG_Z;
  }
  let dc = clamp(d, 0.0, r);
  if (toolType == TOOL_FLAT) {
    return 0.0;
  }
  if (toolType == TOOL_BALL) {
    return r - sqrt(max(0.0, r * r - dc * dc));
  }
  if (toolType == TOOL_BULL) {
    let flatR = r - tipParam;
    if (dc <= flatR) {
      return 0.0;
    }
    let dr = dc - flatR;
    return tipParam - sqrt(max(0.0, tipParam * tipParam - dr * dr));
  }
  if (toolType == TOOL_VBIT || toolType == TOOL_DRILL) {
    return dc * tipParam;
  }
  return 0.0;
}

@compute @workgroup_size(8, 8, 1)
fn carveMoves(@builtin(global_invocation_id) gid: vec3<u32>) {
  let ix = gid.x;
  let iy = gid.y;
  if (ix >= params.gridW || iy >= params.gridH) {
    return;
  }

  let idx = iy * params.gridW + ix;
  let px = params.minX + f32(ix) * params.stepX;
  let py = params.minY + f32(iy) * params.stepY;
  let minZ = params.minZ;

  var bestZ = zGrid[idx];
  var wasTouched = touched[idx];

  let count = params.moveCount;
  for (var mi: u32 = 0u; mi < count; mi = mi + 1u) {
    let mv = moveList[mi];
    let r = mv.toolRadius;
    let rPad = r + 1.0e-6;

    let bx0 = min(mv.x0, mv.x1) - rPad;
    let bx1 = max(mv.x0, mv.x1) + rPad;
    if (px < bx0 || px > bx1) {
      continue;
    }
    let by0 = min(mv.y0, mv.y1) - rPad;
    let by1 = max(mv.y0, mv.y1) + rPad;
    if (py < by0 || py > by1) {
      continue;
    }

    let dx = mv.x1 - mv.x0;
    let dy = mv.y1 - mv.y0;
    let dz = mv.z1 - mv.z0;
    let lenSq = dx * dx + dy * dy;
    let rSq = r * r;
    let isFlat = mv.toolType == TOOL_FLAT;
    let hasSlope = abs(dz) > 1.0e-6;

    var cutZ = BIG_Z;

    if (lenSq < 1.0e-12) {
      let d = length(vec2<f32>(px - mv.x0, py - mv.y0));
      if (d <= rPad) {
        let offZ = toolProfileOffsetZ(mv.toolType, r, mv.tipParam, d);
        if (offZ < BIG_Z * 0.5) {
          cutZ = min(mv.z0, mv.z1) + offZ;
        }
      }
    } else {
      let fx = mv.x0 - px;
      let fy = mv.y0 - py;
      let u = -(fx * dx + fy * dy) / lenSq;
      let uClamped = clamp(u, 0.0, 1.0);
      let dClosest = length(vec2<f32>(fx + dx * uClamped, fy + dy * uClamped));

      if (dClosest <= rPad) {
        if (isFlat && !hasSlope) {
          cutZ = mv.z0;
        } else {
          let b = 2.0 * (fx * dx + fy * dy);
          let c = fx * fx + fy * fy - rSq;
          let disc = b * b - 4.0 * lenSq * c;
          if (disc >= 0.0) {
            let sqrtD = sqrt(disc);
            let inv2Len = 0.5 / lenSq;
            let tLo = max(0.0, (-b - sqrtD) * inv2Len);
            let tHi = min(1.0, (-b + sqrtD) * inv2Len);
            if (tLo <= tHi) {
              if (isFlat) {
                var tBest = tLo;
                if (dz < 0.0) {
                  tBest = tHi;
                }
                cutZ = mv.z0 + dz * tBest;
              } else {
                for (var s: u32 = 0u; s <= 4u; s = s + 1u) {
                  let ts = tLo + (tHi - tLo) * (f32(s) * 0.25);
                  let ds = length(vec2<f32>(fx + dx * ts, fy + dy * ts));
                  let offS = toolProfileOffsetZ(mv.toolType, r, mv.tipParam, ds);
                  if (offS < BIG_Z * 0.5) {
                    let zCand = mv.z0 + dz * ts + offS;
                    if (zCand < cutZ) {
                      cutZ = zCand;
                    }
                  }
                }
                let offClosest = toolProfileOffsetZ(mv.toolType, r, mv.tipParam, dClosest);
                if (offClosest < BIG_Z * 0.5) {
                  let zClosest = mv.z0 + dz * uClamped + offClosest;
                  if (zClosest < cutZ) {
                    cutZ = zClosest;
                  }
                }
              }
            }
          } else {
            let offClosest = toolProfileOffsetZ(mv.toolType, r, mv.tipParam, dClosest);
            if (offClosest < BIG_Z * 0.5) {
              cutZ = mv.z0 + dz * uClamped + offClosest;
            }
          }
        }
      }
    }

    if (cutZ < BIG_Z * 0.5) {
      let clamped = max(minZ, cutZ);
      if (clamped < bestZ) {
        bestZ = clamped;
        wasTouched = 1u;
      }
    }
  }

  zGrid[idx] = bestZ;
  touched[idx] = wasTouched;
}
`

export const CNC_COMPARE_SHADER = /* wgsl */ `
struct CompareParams {
  gridW: u32,
  gridH: u32,
  tolerance: f32,
  pad0: f32,
}

@group(0) @binding(0) var<uniform> params: CompareParams;
@group(0) @binding(1) var<storage, read> zGrid: array<f32>;
@group(0) @binding(2) var<storage, read> modelZ: array<f32>;
@group(0) @binding(3) var<storage, read> touched: array<u32>;
@group(0) @binding(4) var<storage, read_write> colors: array<f32>;

@compute @workgroup_size(8, 8, 1)
fn compareStock(@builtin(global_invocation_id) gid: vec3<u32>) {
  let ix = gid.x;
  let iy = gid.y;
  if (ix >= params.gridW || iy >= params.gridH) {
    return;
  }

  let idx = iy * params.gridW + ix;
  let z = zGrid[idx];
  let mz = modelZ[idx];
  let tol = params.tolerance;

  var r: f32 = 0.56;
  var g: f32 = 0.66;
  var b: f32 = 0.58;

  if (z < mz - tol) {
    r = 0.92;
    g = 0.22;
    b = 0.22;
  } else if (z <= mz + tol) {
    r = 0.18;
    g = 0.78;
    b = 0.35;
  } else if (touched[idx] != 0u) {
    r = 0.22;
    g = 0.52;
    b = 0.92;
  }

  let cOff = idx * 3u;
  colors[cOff + 0u] = r;
  colors[cOff + 1u] = g;
  colors[cOff + 2u] = b;
}
`
