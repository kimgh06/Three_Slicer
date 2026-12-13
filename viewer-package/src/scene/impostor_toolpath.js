// Distant plate Octahedral 8-Strip Impostor (GTA 6 silhouette-hugging strip billboard).
// THREE is passed in, matching toolpath_mesh.js's zero-dependency contract.
import {
  IMPOSTOR_GRID, IMPOSTOR_CELL_PX, IMPOSTOR_STRIPS, IMPOSTOR_BAKE_STEP,
  hemiOctDecode, blendCellsForDir, extractStripBounds,
} from '../core/octahedral.js'

const IMPOSTOR_VS = `
precision highp float;

uniform mat4 projectionMatrix;
uniform mat4 modelViewMatrix;

in vec3 position;
in vec2 uv;

out vec2 vLocalUv;

void main() {
  vLocalUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`

const IMPOSTOR_FS = `
precision highp float;

uniform sampler2D uAtlas;
uniform float uInvGrid;
uniform float uHalfTexel;
uniform vec2 uCell0;
uniform vec2 uCell1;
uniform vec2 uCell2;
uniform vec3 uWeights;

in vec2 vLocalUv;
out vec4 fragColor;

void main() {
  // Clamp inside one cell so linear filtering never bleeds across atlas cell borders.
  vec2 localUv = clamp(vLocalUv, vec2(uHalfTexel), vec2(1.0 - uHalfTexel));
  vec4 s0 = texture(uAtlas, (uCell0 + localUv) * uInvGrid);
  vec4 s1 = texture(uAtlas, (uCell1 + localUv) * uInvGrid);
  vec4 s2 = texture(uAtlas, (uCell2 + localUv) * uInvGrid);

  float w0 = uWeights.x;
  float w1 = uWeights.y;
  float w2 = uWeights.z;
  float a = s0.a * w0 + s1.a * w1 + s2.a * w2;
  if (a < 0.25) discard;
  // SEG_FS already writes sRGB into the render target; RawShaderMaterial outputs it verbatim (no double gamma).
  vec3 rgb = (s0.rgb * s0.a * w0 + s1.rgb * s1.a * w1 + s2.rgb * s2.a * w2) / max(a, 1e-4);
  fragColor = vec4(rgb, 1.0);
}
`

/**
 * Builds an incrementally baked hemispherical octahedral impostor for a plate's toolpath mesh.
 * - Baking is time-sliced (`stepBake(renderer, viewsPerStep)`) using the coarsest available LOD child
 *   so the main thread stays responsive (~4ms/frame over ~8 frames for 64 views).
 * - Each view cell stores tight horizontal bounds for 8 strips, trimming empty transparent pixels.
 */
export function createToolpathImpostor(THREE, opts) {
  const {
    sourceMesh,
    localBox,
    gridN = IMPOSTOR_GRID,
    cellSize = IMPOSTOR_CELL_PX,
    strips = IMPOSTOR_STRIPS,
  } = opts

  const center = localBox.getCenter(new THREE.Vector3())
  const sphere = localBox.getBoundingSphere(new THREE.Sphere())
  const radius = Math.max(1, sphere.radius * 1.04)
  const diameter = radius * 2
  const totalViews = gridN * gridN
  const atlasSize = gridN * cellSize

  let rt = null
  let bakedViews = 0
  let ready = false
  let activeTriKey = ''
  let stripBounds = null   // Array of Float32Array(strips * 2), one per cell

  // 8-strip billboard geometry: 4 vertices and 6 indices per strip (max 32 verts / 16 tris).
  const posArr = new Float32Array(strips * 4 * 3)
  const uvArr = new Float32Array(strips * 4 * 2)
  const idxArr = new Uint16Array(strips * 6)
  for (let s = 0; s < strips; s++) {
    const vBase = s * 4
    const iBase = s * 6
    idxArr[iBase] = vBase
    idxArr[iBase + 1] = vBase + 1
    idxArr[iBase + 2] = vBase + 2
    idxArr[iBase + 3] = vBase
    idxArr[iBase + 4] = vBase + 2
    idxArr[iBase + 5] = vBase + 3
  }
  const geometry = new THREE.BufferGeometry()
  const posAttr = new THREE.BufferAttribute(posArr, 3)
  const uvAttr = new THREE.BufferAttribute(uvArr, 2)
  geometry.setAttribute('position', posAttr)
  geometry.setAttribute('uv', uvAttr)
  geometry.setIndex(new THREE.BufferAttribute(idxArr, 1))
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), radius)

  const material = new THREE.RawShaderMaterial({
    vertexShader: IMPOSTOR_VS,
    fragmentShader: IMPOSTOR_FS,
    glslVersion: THREE.GLSL3,
    transparent: false,
    side: THREE.DoubleSide,
    uniforms: {
      uAtlas: { value: null },
      uInvGrid: { value: 1 / gridN },
      uHalfTexel: { value: 0.5 / cellSize },
      uCell0: { value: new THREE.Vector2(0, 0) },
      uCell1: { value: new THREE.Vector2(0, 0) },
      uCell2: { value: new THREE.Vector2(0, 0) },
      uWeights: { value: new THREE.Vector3(1, 0, 0) },
    },
  })

  const mesh = new THREE.Mesh(geometry, material)
  mesh.position.copy(center)
  mesh.visible = false
  mesh.frustumCulled = true

  // Reusable scratch objects to avoid per-frame allocations
  const ortho = new THREE.OrthographicCamera(-radius, radius, radius, -radius, 0.1, radius * 6)
  const bakeScene = new THREE.Scene()
  const bakePivot = new THREE.Group()
  bakeScene.add(bakePivot)
  const prevClearColor = new THREE.Color()
  const prevViewport = new THREE.Vector4()
  const prevScissor = new THREE.Vector4()
  const worldCenter = new THREE.Vector3()
  const viewDir = new THREE.Vector3()
  const parentQuat = new THREE.Quaternion()
  const invParentQuat = new THREE.Quaternion()
  const cameraUp = new THREE.Vector3()

  function pickBakeDrawable() {
    // Prefer the coarsest LOD child (k=4) for ~4x faster vertex-bound baking at identical 256px quality.
    const children = sourceMesh.children
    if (children && children.length > 0) return children[children.length - 1]
    return sourceMesh
  }

  function ensureTarget() {
    if (rt) return
    rt = new THREE.WebGLRenderTarget(atlasSize, atlasSize, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
    })
    material.uniforms.uAtlas.value = rt.texture
    material.needsUpdate = true
  }

  function stepBake(renderer, viewsPerStep = IMPOSTOR_BAKE_STEP) {
    if (ready || !renderer) return ready
    ensureTarget()

    const prevTarget = renderer.getRenderTarget()
    renderer.getClearColor(prevClearColor)
    const prevClearAlpha = renderer.getClearAlpha()
    renderer.getViewport(prevViewport)
    renderer.getScissor(prevScissor)
    const prevScissorTest = renderer.getScissorTest()
    const prevPixelRatio = renderer.getPixelRatio()

    // Temporarily render the coarsest LOD mesh into our private bakeScene without disturbing scene state.
    const drawable = pickBakeDrawable()
    const origParent = drawable.parent
    const origVisible = drawable.visible
    const origFrustum = drawable.frustumCulled
    const origPos = drawable.position.clone()
    const origRot = drawable.rotation.clone()
    const origInstanceCount = drawable.geometry?.instanceCount

    bakePivot.add(drawable)
    drawable.visible = true
    drawable.frustumCulled = false
    if (drawable.geometry && origInstanceCount === 0) {
      drawable.geometry.instanceCount = Infinity
    }
    // sourceMesh lives inside a group rotated -PI/2 around X (Z-up kernel -> Y-up Three.js).
    // Apply the same -PI/2 X rotation inside bakePivot so baked views match world Y-up orientation.
    drawable.rotation.set(-Math.PI / 2, 0, 0)
    drawable.position.set(-center.x, -center.z, center.y)

    // RenderTarget coordinates are in exact texels (not CSS pixels); force pixelRatio = 1 while baking.
    renderer.setPixelRatio(1)
    renderer.setRenderTarget(rt)
    renderer.setScissorTest(true)
    if (bakedViews === 0) {
      renderer.setClearColor(0x000000, 0)
      renderer.setViewport(0, 0, atlasSize, atlasSize)
      renderer.setScissor(0, 0, atlasSize, atlasSize)
      renderer.clear(true, true, false)
    }

    const endView = Math.min(totalViews, bakedViews + viewsPerStep)
    for (let idx = bakedViews; idx < endView; idx++) {
      const gy = Math.floor(idx / gridN)
      const gx = idx % gridN
      const u = (gx + 0.5) / gridN
      const v = (gy + 0.5) / gridN
      const [dx, dy, dz] = hemiOctDecode(u, v)
      ortho.position.set(dx * radius * 2.5, dy * radius * 2.5, dz * radius * 2.5)
      ortho.up.set(0, 1, 0)
      if (dy > 0.999) ortho.up.set(0, 0, -1)
      ortho.lookAt(0, 0, 0)
      ortho.updateMatrixWorld()

      const vx = gx * cellSize
      const vy = gy * cellSize
      renderer.setViewport(vx, vy, cellSize, cellSize)
      renderer.setScissor(vx, vy, cellSize, cellSize)
      renderer.setClearColor(0x000000, 0)
      renderer.clear(true, true, false)
      renderer.render(bakeScene, ortho)
    }
    bakedViews = endView

    // Restore original mesh hierarchy & renderer state immediately
    if (drawable.geometry && origInstanceCount !== undefined) {
      drawable.geometry.instanceCount = origInstanceCount
    }
    drawable.position.copy(origPos)
    drawable.rotation.copy(origRot)
    drawable.visible = origVisible
    drawable.frustumCulled = origFrustum
    if (origParent) origParent.add(drawable)
    else bakePivot.remove(drawable)

    renderer.setPixelRatio(prevPixelRatio)
    renderer.setScissorTest(prevScissorTest)
    renderer.setViewport(prevViewport)
    renderer.setScissor(prevScissor)
    renderer.setRenderTarget(prevTarget)
    renderer.setClearColor(prevClearColor, prevClearAlpha)

    if (bakedViews >= totalViews) {
      const px = new Uint8Array(atlasSize * atlasSize * 4)
      renderer.readRenderTargetPixels(rt, 0, 0, atlasSize, atlasSize, px)
      stripBounds = new Array(totalViews)
      for (let gy = 0; gy < gridN; gy++) {
        for (let gx = 0; gx < gridN; gx++) {
          stripBounds[gy * gridN + gx] = extractStripBounds(px, atlasSize, gx, gy, cellSize, strips)
        }
      }
      ready = true
      activeTriKey = ''
    }
    return ready
  }

  function applyBlend(cells) {
    const c0 = cells[0]
    const c1 = cells[1]
    const c2 = cells[2]
    material.uniforms.uCell0.value.set(c0.gx, c0.gy)
    material.uniforms.uCell1.value.set(c1.gx, c1.gy)
    material.uniforms.uCell2.value.set(c2.gx, c2.gy)
    material.uniforms.uWeights.value.set(c0.weight, c1.weight, c2.weight)

    if (!stripBounds) return
    const triKey = `${c0.index},${c1.index},${c2.index}`
    if (triKey === activeTriKey) return
    activeTriKey = triKey

    const b0 = stripBounds[c0.index]
    const b1 = stripBounds[c1.index]
    const b2 = stripBounds[c2.index]
    for (let s = 0; s < strips; s++) {
      let u0Local = 1
      let u1Local = 0
      const pairOffset = s * 2
      if (b0[pairOffset + 1] > b0[pairOffset]) {
        if (b0[pairOffset] < u0Local) u0Local = b0[pairOffset]
        if (b0[pairOffset + 1] > u1Local) u1Local = b0[pairOffset + 1]
      }
      if (b1[pairOffset + 1] > b1[pairOffset]) {
        if (b1[pairOffset] < u0Local) u0Local = b1[pairOffset]
        if (b1[pairOffset + 1] > u1Local) u1Local = b1[pairOffset + 1]
      }
      if (b2[pairOffset + 1] > b2[pairOffset]) {
        if (b2[pairOffset] < u0Local) u0Local = b2[pairOffset]
        if (b2[pairOffset + 1] > u1Local) u1Local = b2[pairOffset + 1]
      }

      const v0Local = s / strips
      const v1Local = (s + 1) / strips
      const pBase = s * 12
      const uvBase = s * 8
      if (u1Local <= u0Local) {
        // Degenerate empty strip -> zero area, skipped by rasterizer
        for (let k = 0; k < 12; k++) posArr[pBase + k] = 0
        for (let k = 0; k < 8; k++) uvArr[uvBase + k] = 0
        continue
      }
      const x0 = (u0Local - 0.5) * diameter
      const x1 = (u1Local - 0.5) * diameter
      const y0 = (v0Local - 0.5) * diameter
      const y1 = (v1Local - 0.5) * diameter
      posArr[pBase] = x0;     posArr[pBase + 1] = y0; posArr[pBase + 2] = 0
      posArr[pBase + 3] = x1; posArr[pBase + 4] = y0; posArr[pBase + 5] = 0
      posArr[pBase + 6] = x1; posArr[pBase + 7] = y1; posArr[pBase + 8] = 0
      posArr[pBase + 9] = x0; posArr[pBase + 10] = y1; posArr[pBase + 11] = 0

      uvArr[uvBase] = u0Local;     uvArr[uvBase + 1] = v0Local
      uvArr[uvBase + 2] = u1Local; uvArr[uvBase + 3] = v0Local
      uvArr[uvBase + 4] = u1Local; uvArr[uvBase + 5] = v1Local
      uvArr[uvBase + 6] = u0Local; uvArr[uvBase + 7] = v1Local
    }
    posAttr.needsUpdate = true
    uvAttr.needsUpdate = true
  }

  function updateView(camera) {
    if (!ready || !camera) return
    mesh.parent?.updateMatrixWorld?.()
    // World-space center of the impostor
    mesh.getWorldPosition(worldCenter)
    viewDir.subVectors(camera.position, worldCenter).normalize()
    const { cells } = blendCellsForDir(viewDir.x, viewDir.y, viewDir.z, gridN)
    applyBlend(cells)
    // Billboard orientation: match the bake-camera basis (+Z toward camera, +Y up, +X right).
    // Near zenith, use the camera's own screen-up vector to avoid a 180-degree roll flip.
    ortho.position.copy(camera.position)
    if (viewDir.y > 0.995) {
      cameraUp.set(0, 1, 0).applyQuaternion(camera.quaternion)
      ortho.up.copy(cameraUp)
    } else {
      ortho.up.set(0, 1, 0)
    }
    ortho.lookAt(worldCenter)
    if (mesh.parent) {
      mesh.parent.getWorldQuaternion(parentQuat)
      invParentQuat.copy(parentQuat).invert()
      mesh.quaternion.copy(invParentQuat).multiply(ortho.quaternion)
    } else {
      mesh.quaternion.copy(ortho.quaternion)
    }
  }

  function invalidate() {
    bakedViews = 0
    ready = false
    activeTriKey = ''
    stripBounds = null
    mesh.visible = false
  }

  function dispose() {
    invalidate()
    if (rt) { rt.dispose(); rt = null }
    geometry.dispose()
    material.dispose()
  }

  return {
    mesh,
    radius,
    isReady: () => ready,
    stepBake,
    updateView,
    invalidate,
    dispose,
  }
}
