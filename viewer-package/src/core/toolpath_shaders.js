// The toolpath shader pair, GLSL ES 3.0.
//
// Written from viewer/TOOLPATH_SPEC.md §7. The attribute layout is this module's own contract with
// scene/toolpath_mesh.js and nothing else — no consumer outside the two sees it.
//
// One instance per extrusion segment. The template carries only WHICH corner of the bead a vertex is
// (`tpl` = [end, ring]); the segment's real endpoints, size, orientation and colour arrive as per-instance
// attributes, so a plate of millions of segments is one draw call and one small template buffer.
//
// The bead is a four-sided prism swept along the segment: two horizontal corners at +/- half the line width
// and two vertical ones at +/- half the layer height. That shape is what makes a wall read as a wall — a
// flat ribbon cannot show the layer stacking, and a full cylinder costs triangles nobody can see.
//
// Where a segment joins the next one (toolpath_segments.js linkJoins), its two side corners at that end sit on the
// bisector of the two headings, pushed out by 1/cos(half the turn), so both beads end on the same line and share
// the corner's normal: no wedge on the outside of a turn, no corner of a short segment sticking out, no change of
// shade from one segment to the next. A turn past MITER_MAX_TURN keeps the square end, because the miter's reach
// grows without bound towards a full reversal (zigzag infill). The shared normal is only used up to
// SMOOTH_MAX_TURN: the normal is interpolated over the whole segment, so a box corner's 45-degree normal shaded
// every wall of the cabin as a gradient. A sharper turn keeps the miter's position and its own side normal.

// The two joined headings ride in one float, JOIN_STEPS levels each (start * JOIN_STEPS + end), exact below 2^24.
//  A 2pi/4095 step moves a straight continuation's side corner by width * 4e-4 — far below a pixel.
import { MAX_PAINT_EXTRUDERS } from './viewer_defaults.js'

export const JOIN_STEPS = 4096
const MITER_MAX_TURN = 140 * Math.PI / 180
const SMOOTH_MAX_TURN = 45 * Math.PI / 180

const quantizeHeading = (heading) => Math.round((heading + Math.PI) / (2 * Math.PI) * (JOIN_STEPS - 1))

/** The per-instance join attribute from the start and end endpoints' joined headings (radians). */
export function packJoin(startHeading, endHeading) {
  return quantizeHeading(startHeading) * JOIN_STEPS + quantizeHeading(endHeading)
}

export const SEG_VS = `
precision highp float;
precision highp int;

uniform mat4 projectionMatrix;
uniform mat4 modelViewMatrix;
uniform float uLayerLo;
uniform float uLayerHi;
uniform int uUseToolPalette;
uniform int uUseToolMaterial;
uniform vec3 uToolColors[${MAX_PAINT_EXTRUDERS}];
uniform vec4 uToolMat[${MAX_PAINT_EXTRUDERS}]; // [roughness, metalness, anisotropy, fresnel]

in vec2  tpl;       // [end 0|1, ring 0..3]
in vec3  iStart;
in vec3  iEnd;
in vec2  iHW;       // [height, width]
in float iColor;    // r<<16 | g<<8 | b
in float iLayer;
in float iJoin;     // packJoin(start heading, end heading)
in float iTool;     // 0-based tool index per segment

out vec3 vColor;
out vec3 vNormal;
out vec3 vViewDir;
out vec3 vTangent;
out vec4 vMat;

// The colour rides in one float rather than three: it is swapped on every view-type change, and one
// attribute upload beats three. Exact below 2^24, which 0xffffff is.
vec3 unpackColor(float p) {
  float r = floor(p / 65536.0);
  float g = floor(mod(p / 256.0, 256.0));
  float b = mod(p, 256.0);
  return vec3(r, g, b) / 255.0;
}

void main() {
  // Out of range: collapse the whole instance to one point so it rasterizes nothing. A uniform does this
  //  without touching a buffer, which is what keeps dragging the layer slider smooth.
  if (iLayer < uLayerLo - 0.5 || iLayer > uLayerHi + 0.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vColor = vec3(0.0);
    vNormal = vec3(0.0, 0.0, 1.0);
    vViewDir = vec3(0.0, 0.0, 1.0);
    vTangent = vec3(1.0, 0.0, 0.0);
    vMat = vec4(0.55, 0.05, 0.0, 0.0);
    return;
  }

  vec3 axis = iEnd - iStart;
  // A zero-length segment has no direction to orient against; pick one rather than emitting NaN.
  vec2 flat2 = axis.xy;
  vec2 dir = vec2(1.0, 0.0);
  if (length(flat2) > 1e-9) dir = normalize(flat2);
  vec2 ownSide = vec2(-dir.y, dir.x);

  float joinStart = floor(iJoin / ${JOIN_STEPS}.0);
  float joined = joinStart;
  if (tpl.x > 0.5) joined = iJoin - joinStart * ${JOIN_STEPS}.0;
  joined = joined * (6.283185307179586 / ${JOIN_STEPS - 1}.0) - 3.141592653589793;
  vec2 bisector = dir + vec2(cos(joined), sin(joined));
  vec2 side2 = ownSide;
  vec2 facing2 = ownSide;
  if (length(bisector) > 1e-6) {
    vec2 tangent = normalize(bisector);
    vec2 miterSide = vec2(-tangent.y, tangent.x);
    float halfTurnCos = dot(miterSide, ownSide);
    if (halfTurnCos > ${Math.cos(MITER_MAX_TURN / 2)}) side2 = miterSide / halfTurnCos;
    if (halfTurnCos > ${Math.cos(SMOOTH_MAX_TURN / 2)}) facing2 = miterSide;
  }
  vec3 side = vec3(side2, 0.0);
  vec3 facing = vec3(facing2, 0.0);
  vec3 up   = vec3(0.0, 0.0, 1.0);

  float halfHeight = iHW.x * 0.5;
  float halfWidth  = iHW.y * 0.5;

  float ring = tpl.y;
  vec3 offset;
  vec3 normal;
  if (ring < 0.5)      { offset =  side * halfWidth;  normal =  facing; }
  else if (ring < 1.5) { offset =  up   * halfHeight; normal =  up; }
  else if (ring < 2.5) { offset = -side * halfWidth;  normal = -facing; }
  else                 { offset = -up   * halfHeight; normal = -up; }

  vec3 world = mix(iStart, iEnd, tpl.x) + offset;
  vec4 mvPos = modelViewMatrix * vec4(world, 1.0);

  vNormal = normalize(mat3(modelViewMatrix) * normal);
  vViewDir = normalize(-mvPos.xyz);
  vTangent = normalize(mat3(modelViewMatrix) * vec3(dir, 0.0));

  vColor = unpackColor(iColor);
  if (uUseToolPalette == 1 && iTool >= 0.0 && iTool < float(${MAX_PAINT_EXTRUDERS})) {
    vColor = uToolColors[int(iTool + 0.5)];
  }
  vMat = vec4(0.55, 0.05, 0.0, 0.0);
  if (uUseToolMaterial == 1 && iTool >= 0.0 && iTool < float(${MAX_PAINT_EXTRUDERS})) {
    vMat = uToolMat[int(iTool + 0.5)];
  }
  gl_Position = projectionMatrix * mvPos;
}
`

export const SEG_FS = `
precision highp float;
precision highp int;

uniform int uUseToolMaterial;

in vec3 vColor;
in vec3 vNormal;
in vec3 vViewDir;
in vec3 vTangent;
in vec4 vMat;
out vec4 fragColor;

void main() {
  // Front faces only (the material culls the rest), so the normal never needs flipping.
  vec3 n = normalize(vNormal);
  // A single head-on light plus a generous ambient. The point is to read the bead's ROUNDING — which
  //  face is up, which is the side — not to look lit.
  vec3 L = normalize(vec3(0.35, 0.35, 1.0));
  float lambert = max(dot(n, L), 0.0);
  if (uUseToolMaterial == 0) {
    fragColor = vec4(vColor * (0.55 + 0.45 * lambert), 1.0);
    return;
  }

  float roughness = clamp(vMat.x, 0.05, 1.0);
  float metalness = clamp(vMat.y, 0.0, 1.0);
  float anisotropy = clamp(vMat.z, 0.0, 1.0);
  float fresnelAmt = clamp(vMat.w, 0.0, 1.0);

  vec3 V = normalize(vViewDir);
  vec3 H = normalize(L + V);
  vec3 T = normalize(vTangent);

  float ndv = max(dot(n, V), 0.0);
  float ndh = max(dot(n, H), 0.0);

  // Convert sRGB filament hex to linear space so lighting matches Prepare's MeshPhysicalMaterial.
  vec3 baseColor = pow(max(vColor, vec3(0.0)), vec3(2.2));

  // Diffuse: matte has a softer high-roughness response; metallic reduces diffuse and tints specular.
  float diffuseWeight = mix(1.0, 0.35, metalness);
  float ambient = mix(0.26, 0.42, roughness);
  float directDiff = mix(0.74, 0.58, roughness) * lambert;
  vec3 diffuse = baseColor * diffuseWeight * (ambient + directDiff);

  // Blinn-Phong specular lobe controlled by roughness.
  float shininess = mix(96.0, 6.0, roughness * roughness);
  float specStrength = mix(0.45, 0.05, roughness) * (1.0 + metalness * 0.8);
  vec3 specColor = mix(vec3(1.0), baseColor, metalness);
  float specLobe = pow(ndh, shininess) * specStrength;

  // Silk anisotropic highlight along the extruded bead tangent.
  float tdh = dot(T, H);
  float sinTH = sqrt(max(0.0, 1.0 - tdh * tdh));
  float anisoLobe = pow(sinTH, mix(24.0, 6.0, roughness)) * anisotropy * (0.35 + 0.65 * lambert);
  vec3 anisoColor = mix(vec3(1.0), baseColor * 1.15, 0.55);

  // Glossy/translucent Fresnel rim (opaque, no alpha blending).
  float rim = pow(1.0 - ndv, 3.0) * fresnelAmt;
  vec3 rimColor = mix(baseColor * 0.4 + vec3(0.6), vec3(1.0), 0.35);

  vec3 lit = diffuse + specColor * specLobe + anisoColor * anisoLobe + rimColor * rim;
  vec3 srgb = pow(clamp(lit, 0.0, 1.0), vec3(1.0 / 2.2));
  fragColor = vec4(srgb, 1.0);
}
`
