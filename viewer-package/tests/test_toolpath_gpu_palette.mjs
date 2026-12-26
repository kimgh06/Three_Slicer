// GPU palette uniform optimization & per-tool filament material shading contract.
//   Run: node viewer-package/tests/test_toolpath_gpu_palette.mjs
import assert from 'node:assert'
import { SEG_VS, SEG_FS } from '../src/core/toolpath_shaders.js'
import { buildSegmentData } from '../src/core/toolpath_segments.js'
import { makeToolpath } from '../src/scene/toolpath_mesh.js'
import { MAX_PAINT_EXTRUDERS } from '../src/core/viewer_defaults.js'
import { FILAMENT_MATERIAL_PRESETS, packToolMaterialVec4 } from '../src/core/filament_materials.js'
import { hexToRgb, TOOL_COLOR } from '../src/core/toolpath_palette.js'

let failures = 0
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok: ${label}`)
  else {
    let suffix = ''
    if (detail) suffix = ' — ' + detail
    console.log(`  FAIL: ${label}${suffix}`)
    failures++
  }
}
const near = (a, b, eps = 1e-5) => Math.abs(a - b) <= eps

// Minimal Three.js mock so we can inspect attribute needsUpdate writes directly.
function makeMockThree() {
  class Vector3 {
    constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z }
    set(x, y, z) { this.x = x; this.y = y; this.z = z; return this }
  }
  class Vector4 {
    constructor(x = 0, y = 0, z = 0, w = 0) { this.x = x; this.y = y; this.z = z; this.w = w }
    set(x, y, z, w) { this.x = x; this.y = y; this.z = z; this.w = w; return this }
  }
  class Sphere {
    constructor(center = new Vector3(), radius = 0) { this.center = center; this.radius = radius }
  }
  class Box3 {
    constructor(min = new Vector3(), max = new Vector3()) { this.min = min; this.max = max }
    getBoundingSphere(target = new Sphere()) {
      target.center.set((this.min.x + this.max.x) / 2, (this.min.y + this.max.y) / 2, (this.min.z + this.max.z) / 2)
      target.radius = Math.hypot(this.max.x - this.min.x, this.max.y - this.min.y, this.max.z - this.min.z) / 2
      return target
    }
    copy(other) { this.min = other.min; this.max = other.max; return this }
    applyMatrix4() { return this }
    distanceToPoint() { return 100 }
  }
  class BufferAttribute {
    constructor(array, itemSize) {
      this.array = array
      this.itemSize = itemSize
      this._needsUpdateCount = 0
    }
    set needsUpdate(v) { if (v) this._needsUpdateCount++ }
    get needsUpdate() { return this._needsUpdateCount > 0 }
  }
  class InstancedBufferAttribute extends BufferAttribute {}
  class BufferGeometry {
    constructor() { this.attributes = {}; this.index = null; this.boundingSphere = null }
    setAttribute(name, attr) { this.attributes[name] = attr }
    setIndex(idx) { this.index = idx }
    setDrawRange(start, count) { this.drawRange = { start, count } }
    dispose() {}
  }
  class InstancedBufferGeometry extends BufferGeometry {
    constructor() { super(); this.instanceCount = 0 }
  }
  class RawShaderMaterial {
    constructor(opts) { Object.assign(this, opts) }
    dispose() {}
  }
  class LineBasicMaterial {
    constructor(opts) { Object.assign(this, opts) }
    dispose() {}
  }
  class Mesh {
    constructor(geometry, material) {
      this.geometry = geometry
      this.material = material
      this.children = []
      this.visible = true
      this.frustumCulled = true
      this.userData = {}
    }
    add(child) { this.children.push(child) }
  }
  class LineSegments extends Mesh {}
  return {
    Vector3, Vector4, Sphere, Box3,
    BufferAttribute, InstancedBufferAttribute,
    BufferGeometry, InstancedBufferGeometry,
    RawShaderMaterial, LineBasicMaterial,
    Mesh, LineSegments,
    GLSL3: '300 es',
    FrontSide: 0,
  }
}

console.log('[gpu-palette: shader declarations]')
for (const token of ['precision highp int;', 'in float iTool;', 'uniform int uUseToolPalette;', 'uniform int uUseToolMaterial;', `uniform vec3 uToolColors[${MAX_PAINT_EXTRUDERS}];`, `uniform vec4 uToolMat[${MAX_PAINT_EXTRUDERS}];`]) {
  check(`SEG_VS declares ${token}`, SEG_VS.includes(token))
}
for (const token of ['precision highp int;', 'uniform int uUseToolMaterial;', 'in vec3 vViewDir;', 'in vec3 vTangent;', 'in vec4 vMat;']) {
  check(`SEG_FS declares ${token}`, SEG_FS.includes(token))
}

const seg = (x0, y0, z, x1, y1, role, tool = 0) => {
  const enc = role + tool * 16
  return [x0, y0, z, enc, x1, y1, z, enc]
}

console.log('\n[gpu-palette: iTool propagated to main mesh and LOD levels, O(1) setToolPalette]')
{
  const THREE = makeMockThree()
  const layers = Array.from({ length: 12 }, (_u, layer) => {
    const z = 0.2 * (layer + 1)
    const tool = layer % 3
    return {
      z,
      paths: Float32Array.from([
        ...seg(0, 0, z, 10, 0, 1, tool),
        ...seg(10, 0, z, 10, 10, 1, (tool + 1) % 3),
      ]),
      widths: Float32Array.from([0.4, 0.4]),
    }
  })
  const data = buildSegmentData(layers, 0.4)
  const ctl = makeToolpath(THREE, data)

  const mainTool = ctl.mesh.geometry.attributes.iTool
  check('main geometry has iTool attribute of length nSeg', !!mainTool && mainTool.array.length === data.nSeg)
  let mainToolsMatch = true
  for (let s = 0; s < data.nSeg; s++) {
    if (mainTool.array[s] !== data.meta.vTool[s * 2]) mainToolsMatch = false
  }
  check('main geometry iTool matches meta.vTool', mainToolsMatch)

  check('every LOD level has iTool attribute', ctl.mesh.children.length > 0 && ctl.mesh.children.every(c => {
    const attr = c.geometry.attributes.iTool
    return !!attr && attr.array.length === c.geometry.instanceCount
  }))

  const colors = ['#ff0000', '#00ff00', '#0000ff']
  const mats = [FILAMENT_MATERIAL_PRESETS.silk, FILAMENT_MATERIAL_PRESETS.matte, FILAMENT_MATERIAL_PRESETS.metallic]
  const handled = ctl.setToolPalette(colors, mats, true)
  const uniforms = ctl.mesh.material.uniforms

  check('setToolPalette returns true when enabled and maxTool < MAX_PAINT_EXTRUDERS', handled === true)
  check('uUseToolPalette and uUseToolMaterial are enabled', uniforms.uUseToolPalette.value === 1 && uniforms.uUseToolMaterial.value === 1)
  check('iColor.needsUpdate was NOT touched on main mesh', ctl.mesh.geometry.attributes.iColor._needsUpdateCount === 0)
  check('iColor.needsUpdate was NOT touched on any LOD level', ctl.mesh.children.every(c => c.geometry.attributes.iColor._needsUpdateCount === 0))

  const r0 = hexToRgb('#ff0000')
  const r1 = hexToRgb('#00ff00')
  const fallback3 = TOOL_COLOR[3 % TOOL_COLOR.length]
  check('uToolColors[0] matches #ff0000', near(uniforms.uToolColors.value[0].x, r0[0]) && near(uniforms.uToolColors.value[0].y, r0[1]) && near(uniforms.uToolColors.value[0].z, r0[2]))
  check('uToolColors[1] matches #00ff00', near(uniforms.uToolColors.value[1].x, r1[0]) && near(uniforms.uToolColors.value[1].y, r1[1]) && near(uniforms.uToolColors.value[1].z, r1[2]))
  check('uToolColors[3] falls back to TOOL_COLOR[3]', near(uniforms.uToolColors.value[3].x, fallback3[0]) && near(uniforms.uToolColors.value[3].y, fallback3[1]) && near(uniforms.uToolColors.value[3].z, fallback3[2]))

  const silkVec = packToolMaterialVec4(FILAMENT_MATERIAL_PRESETS.silk)
  const plaVec = packToolMaterialVec4(FILAMENT_MATERIAL_PRESETS.pla)
  const m0 = uniforms.uToolMat.value[0]
  const m3 = uniforms.uToolMat.value[3]
  check('uToolMat[0] matches silk preset', near(m0.x, silkVec[0]) && near(m0.y, silkVec[1]) && near(m0.z, silkVec[2]) && near(m0.w, silkVec[3]))
  check('uToolMat[3] falls back to pla preset', near(m3.x, plaVec[0]) && near(m3.y, plaVec[1]) && near(m3.z, plaVec[2]) && near(m3.w, plaVec[3]))

  const disabled = ctl.setToolPalette(null, null, false)
  check('setToolPalette(..., false) returns false and disables uniforms',
    disabled === false && uniforms.uUseToolPalette.value === 0 && uniforms.uUseToolMaterial.value === 0)
  ctl.dispose()
}

console.log('\n[gpu-palette: fallback when maxTool >= MAX_PAINT_EXTRUDERS]')
{
  const THREE = makeMockThree()
  const layers = [
    {
      z: 0.2,
      paths: Float32Array.from([
        ...seg(0, 0, 0.2, 10, 0, 1, 0),
        ...seg(10, 0, 0.2, 10, 10, 1, MAX_PAINT_EXTRUDERS),
      ]),
      widths: Float32Array.from([0.4, 0.4]),
    },
  ]
  const data = buildSegmentData(layers, 0.4)
  const ctl = makeToolpath(THREE, data)
  const handled = ctl.setToolPalette(['#ff0000'], [FILAMENT_MATERIAL_PRESETS.silk], true)
  const uniforms = ctl.mesh.material.uniforms
  check('setToolPalette returns false when maxTool >= MAX_PAINT_EXTRUDERS', handled === false)
  check('uniforms stay disabled on fallback', uniforms.uUseToolPalette.value === 0 && uniforms.uUseToolMaterial.value === 0)
  ctl.dispose()
}

if (failures) console.log(`\n${failures} CHECK(S) FAILED`)
else console.log('\nALL TOOLPATH GPU PALETTE CHECKS PASSED')
assert.equal(failures, 0)
