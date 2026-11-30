// Distant plate Octahedral 8-Strip Impostor (GTA 6 silhouette-hugging strip billboard).
// THREE is passed in, matching toolpath_mesh.js's zero-dependency contract.
import {
  IMPOSTOR_GRID, IMPOSTOR_CELL_PX, IMPOSTOR_STRIPS, IMPOSTOR_BAKE_STEP,
  hemiOctDecode, cellIndexForDir, extractStripBounds,
} from '../core/octahedral.js'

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
  let activeCell = -1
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

  const material = new THREE.MeshBasicMaterial({
    transparent: false,
    alphaTest: 0.05,
    side: THREE.DoubleSide,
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
    material.map = rt.texture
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

    // Temporarily render the coarsest LOD mesh into our private bakeScene without disturbing scene state.
    const drawable = pickBakeDrawable()
    const origParent = drawable.parent
    const origVisible = drawable.visible
    const origFrustum = drawable.frustumCulled
    const origPos = drawable.position.clone()
    const origRot = drawable.rotation.clone()

    bakePivot.add(drawable)
    drawable.visible = true
    drawable.frustumCulled = false
    // sourceMesh lives inside a group rotated -PI/2 around X (Z-up kernel -> Y-up Three.js).
    // Apply the same -PI/2 X rotation inside bakePivot so baked views match world Y-up orientation.
    drawable.rotation.set(-Math.PI / 2, 0, 0)
    drawable.position.set(-center.x, -center.z, center.y)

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
    drawable.position.copy(origPos)
    drawable.rotation.copy(origRot)
    drawable.visible = origVisible
    drawable.frustumCulled = origFrustum
    if (origParent) origParent.add(drawable)
    else bakePivot.remove(drawable)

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
      activeCell = -1
    }
    return ready
  }

  function applyCell(gx, gy, index) {
    if (index === activeCell || !stripBounds) return
    activeCell = index
    const bounds = stripBounds[index]
    const invGrid = 1 / gridN
    const uBase = gx * invGrid
    const vBase = gy * invGrid
    for (let s = 0; s < strips; s++) {
      const u0Local = bounds[s * 2]
      const u1Local = bounds[s * 2 + 1]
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

      const u0 = uBase + u0Local * invGrid
      const u1 = uBase + u1Local * invGrid
      const v0 = vBase + v0Local * invGrid
      const v1 = vBase + v1Local * invGrid
      uvArr[uvBase] = u0;     uvArr[uvBase + 1] = v0
      uvArr[uvBase + 2] = u1; uvArr[uvBase + 3] = v0
      uvArr[uvBase + 4] = u1; uvArr[uvBase + 5] = v1
      uvArr[uvBase + 6] = u0; uvArr[uvBase + 7] = v1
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
    const cell = cellIndexForDir(viewDir.x, viewDir.y, viewDir.z, gridN)
    applyCell(cell.gx, cell.gy, cell.index)
    // Billboard orientation: match camera world quaternion in local space of parent group
    if (mesh.parent) {
      mesh.parent.getWorldQuaternion(parentQuat)
      invParentQuat.copy(parentQuat).invert()
      mesh.quaternion.copy(invParentQuat).multiply(camera.quaternion)
    } else {
      mesh.quaternion.copy(camera.quaternion)
    }
  }

  function invalidate() {
    bakedViews = 0
    ready = false
    activeCell = -1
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
