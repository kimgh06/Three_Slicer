// The toolpath scene objects: one instanced mesh for the extrusions, one LineSegments for the travels.
//
// Written from viewer/TOOLPATH_SPEC.md §4. THREE is PASSED IN, never imported — that is what guarantees the
// consumer's own three.js instance is used, and it is why this module has no dependency of its own and can
// be consumed from a page that already has three loaded.
import { SEG_VS, SEG_FS, packJoin } from '../core/toolpath_shaders.js'
import { THEME } from '../core/theme.js'
import { CNC_RAPID_COLOR, TOOL_COLOR, hexToRgb } from '../core/toolpath_palette.js'
import { MAX_PAINT_EXTRUDERS } from '../core/viewer_defaults.js'
import { FILAMENT_MATERIAL_PRESETS, packToolMaterialVec4 } from '../core/filament_materials.js'
import { LOD_LEVELS, baseLayerTop, decimateLayers, typicalLayerHeight, projectedPixels, chooseLevel } from '../core/toolpath_lod.js'
import { moveCursor, topMoveLayer } from '../core/toolpath_segments.js'

// The bead template: a four-corner ring at each end of the segment, so 8 vertices.
//  tpl = [which end (0 = start, 1 = end), which ring corner (0 = +side, 1 = +up, 2 = -side, 3 = -up)]
export const TEMPLATE_TPL = new Float32Array([
  0, 0,  0, 1,  0, 2,  0, 3,     // start ring
  1, 0,  1, 1,  1, 2,  1, 3,     // end ring
])

/** The 24 indices that skin the four sides of the prism. Caps are omitted on purpose: consecutive beads
 *  butt against each other, so a cap is either hidden or coincident, and 8 more triangles per segment on a
 *  million-segment plate is not free. Generated rather than written out, so the winding cannot drift. */
export const VERTEX_DATA = (() => {
  const idx = []
  for (let ring = 0; ring < 4; ring++) {
    const a = ring, b = (ring + 1) % 4          // start ring
    const c = 4 + ((ring + 1) % 4), d = 4 + ring // end ring, same two corners
    idx.push(a, b, c, a, c, d)
  }
  return idx
})()

/**
 * data -> { mesh, travLines, setLayerRange, setVisibleLayers, setTravelVisible, setColors, dispose,
 *           nSeg, layerCount }
 *
 * Per-instance attributes are read out of the per-vertex buffers in pairs: vertices 2s and 2s+1 are the two
 * endpoints of segment s. Height, width, orientation and colour are constant along a segment, so they come
 * from the first of the pair; the joined heading is per endpoint, so it is packed from both.
 */
export function makeToolpath(THREE, data) {
  const { nSeg, nV, position, hwa, travelPos, travelPrefix, layerCount, meta } = data

  const iStart = new Float32Array(nSeg * 3)
  const iEnd = new Float32Array(nSeg * 3)
  const iHW = new Float32Array(nSeg * 2)
  const iColor = new Float32Array(nSeg)
  const iLayer = new Float32Array(nSeg)
  const iJoin = new Float32Array(nSeg)
  const iTool = new Float32Array(nSeg)
  const vTool = meta?.vTool
  let maxTool = 0

  for (let s = 0; s < nSeg; s++) {
    const a = (s * 2) * 4, b = (s * 2 + 1) * 4
    iStart[s * 3] = position[a]; iStart[s * 3 + 1] = position[a + 1]; iStart[s * 3 + 2] = position[a + 2]
    iEnd[s * 3] = position[b]; iEnd[s * 3 + 1] = position[b + 1]; iEnd[s * 3 + 2] = position[b + 2]
    iHW[s * 2] = hwa[a]; iHW[s * 2 + 1] = hwa[a + 1]
    iColor[s] = hwa[a + 3]                       // the feature-view colour, until setColors replaces it
    iLayer[s] = meta.vLayer[s * 2]
    iJoin[s] = packJoin(hwa[a + 2], hwa[b + 2])
    let tool = 0
    if (vTool) tool = vTool[s * 2]
    iTool[s] = tool
    if (tool > maxTool) maxTool = tool
  }

  const geometry = new THREE.InstancedBufferGeometry()
  geometry.setAttribute('tpl', new THREE.BufferAttribute(TEMPLATE_TPL, 2))
  geometry.setIndex(VERTEX_DATA)
  geometry.setAttribute('iStart', new THREE.InstancedBufferAttribute(iStart, 3))
  geometry.setAttribute('iEnd', new THREE.InstancedBufferAttribute(iEnd, 3))
  geometry.setAttribute('iHW', new THREE.InstancedBufferAttribute(iHW, 2))
  const colorAttr = new THREE.InstancedBufferAttribute(iColor, 1)
  geometry.setAttribute('iColor', colorAttr)
  geometry.setAttribute('iLayer', new THREE.InstancedBufferAttribute(iLayer, 1))
  geometry.setAttribute('iJoin', new THREE.InstancedBufferAttribute(iJoin, 1))
  geometry.setAttribute('iTool', new THREE.InstancedBufferAttribute(iTool, 1))
  geometry.instanceCount = nSeg
  // The instances move themselves in the vertex shader, so the template's own tiny bounds are meaningless
  //  to the frustum culler — it would cull the whole plate the moment the template's origin left the view.
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), (data.maxAbs || 1) * 2)

  const defaultMat = packToolMaterialVec4(FILAMENT_MATERIAL_PRESETS.pla)
  const material = new THREE.RawShaderMaterial({
    vertexShader: SEG_VS,
    fragmentShader: SEG_FS,
    glslVersion: THREE.GLSL3,
    // Every face of the template winds outward (test_toolpath_contract.mjs), so a back face is only ever the
    //  inside of a bead seen through its open end. Drawing those doubled the GPU time of a frame: measured on a
    //  14.6M-segment scene (6 plates, M5 Pro, DPR 2), 53.6 -> 29.4 ms with back faces culled.
    side: THREE.FrontSide,
    uniforms: {
      uLayerLo: { value: 0 },
      uLayerHi: { value: Math.max(0, layerCount - 1) },
      uUseToolPalette: { value: 0 },
      uUseToolMaterial: { value: 0 },
      uToolColors: {
        value: Array.from({ length: MAX_PAINT_EXTRUDERS }, (_v, t) => {
          const c = TOOL_COLOR[t % TOOL_COLOR.length]
          return new THREE.Vector3(c[0], c[1], c[2])
        }),
      },
      uToolMat: {
        value: Array.from({ length: MAX_PAINT_EXTRUDERS }, () =>
          new THREE.Vector4(defaultMat[0], defaultMat[1], defaultMat[2], defaultMat[3])),
      },
    },
  })

  const mesh = new THREE.Mesh(geometry, material)
  mesh.frustumCulled = false

  // The coarse levels (core/toolpath_lod.js): one instanced mesh per k, children of `mesh` so a consumer that adds
  //  `mesh` to its scene has them too. They stay hidden until updateLod picks one; the full mesh then draws no
  //  instances (three.js skips a draw of 0 instances) rather than being hidden, which would hide its children.
  const baseTop = baseLayerTop(meta.vType, meta.vLayer)
  const levels = LOD_LEVELS.map((k) => {
    const { source, layers } = decimateLayers(s => iLayer[s], nSeg, k, baseTop)
    const n = source.length
    const lStart = new Float32Array(n * 3), lEnd = new Float32Array(n * 3), lHW = new Float32Array(n * 2)
    const lColor = new Float32Array(n), lLayer = new Float32Array(n), lJoin = new Float32Array(n)
    const lTool = new Float32Array(n)
    for (let j = 0; j < n; j++) {
      const s = source[j], height = iHW[s * 2]
      const drop = (layers[j] - 1) * height / 2    // the bead covers its group, so its centre moves down
      lStart[j * 3] = iStart[s * 3]; lStart[j * 3 + 1] = iStart[s * 3 + 1]; lStart[j * 3 + 2] = iStart[s * 3 + 2] - drop
      lEnd[j * 3] = iEnd[s * 3]; lEnd[j * 3 + 1] = iEnd[s * 3 + 1]; lEnd[j * 3 + 2] = iEnd[s * 3 + 2] - drop
      lHW[j * 2] = height * layers[j]; lHW[j * 2 + 1] = iHW[s * 2 + 1]
      lColor[j] = iColor[s]; lLayer[j] = iLayer[s]; lJoin[j] = iJoin[s]; lTool[j] = iTool[s]
    }
    const levelGeometry = new THREE.InstancedBufferGeometry()
    levelGeometry.setAttribute('tpl', geometry.attributes.tpl)
    levelGeometry.setIndex(geometry.index)
    levelGeometry.setAttribute('iStart', new THREE.InstancedBufferAttribute(lStart, 3))
    levelGeometry.setAttribute('iEnd', new THREE.InstancedBufferAttribute(lEnd, 3))
    levelGeometry.setAttribute('iHW', new THREE.InstancedBufferAttribute(lHW, 2))
    const levelColorAttr = new THREE.InstancedBufferAttribute(lColor, 1)
    levelGeometry.setAttribute('iColor', levelColorAttr)
    levelGeometry.setAttribute('iLayer', new THREE.InstancedBufferAttribute(lLayer, 1))
    levelGeometry.setAttribute('iJoin', new THREE.InstancedBufferAttribute(lJoin, 1))
    levelGeometry.setAttribute('iTool', new THREE.InstancedBufferAttribute(lTool, 1))
    levelGeometry.instanceCount = n
    const levelMesh = new THREE.Mesh(levelGeometry, material)
    levelMesh.frustumCulled = false
    levelMesh.visible = false
    mesh.add(levelMesh)
    return { k, mesh: levelMesh, source, colors: lColor, colorAttr: levelColorAttr }
  })
  let level = 1, fullRange = true
  const showLevel = (k) => {
    if (k === level) return
    level = k
    for (const entry of levels) entry.mesh.visible = entry.k === k
    geometry.instanceCount = 0
    if (k === 1) geometry.instanceCount = nSeg
  }
  const layerHeight = typicalLayerHeight(s => iHW[s * 2], nSeg)
  const localBox = data.bbox && new THREE.Box3(new THREE.Vector3(...data.bbox.min), new THREE.Vector3(...data.bbox.max))
  // A plate off screen is skipped by three's own frustum test. An instanced geometry's bounds would come from its bead
  //  template, a few millimetres wide, so the plate's segment box is given instead, grown by the widest bead. Drawing
  //  every plate cost 16.0 ms a frame zoomed onto one of 28 (Hylian Shield, M5 Pro, DPR 2); skipping the other 27, 1.4 ms.
  if (localBox) {
    const bounds = localBox.getBoundingSphere(new THREE.Sphere())
    let widest = 0
    for (let s = 0; s < nSeg; s++) widest = Math.max(widest, iHW[s * 2], iHW[s * 2 + 1])
    bounds.radius += widest * LOD_LEVELS[LOD_LEVELS.length - 1]   // a coarse bead stands for its whole group of layers
    for (const drawn of [mesh, ...levels.map(entry => entry.mesh)]) {
      drawn.geometry.boundingSphere = bounds
      drawn.frustumCulled = true
    }
  }
  const worldBox = new THREE.Box3()
  /** Picks the level for this frame from how tall one layer is on screen at the plate's NEAREST point, so a plate
   *  the camera is close to anywhere stays detailed there. A cut layer range always draws full detail. */
  const updateLod = (camera, viewportPixels) => {
    if (!fullRange || !localBox || !camera?.isPerspectiveCamera) { showLevel(1); return }
    worldBox.copy(localBox).applyMatrix4(mesh.matrixWorld)
    showLevel(chooseLevel(projectedPixels(layerHeight, worldBox.distanceToPoint(camera.position), camera.fov, viewportPixels)))
  }
  mesh.userData.updateLod = updateLod

  const travGeometry = new THREE.BufferGeometry()
  travGeometry.setAttribute('position', new THREE.BufferAttribute(travelPos, 3))
  let travColor = THEME.travel
  let travOpacity = 0.6
  if (data.cnc) {
    travColor = CNC_RAPID_COLOR
    travOpacity = 0.78
  }
  const travMaterial = new THREE.LineBasicMaterial({ color: travColor, transparent: true, opacity: travOpacity })
  const travLines = new THREE.LineSegments(travGeometry, travMaterial)
  travLines.visible = false
  travLines.frustumCulled = false

  let shownLo = 0, shownHi = Math.max(0, layerCount - 1)
  const setLayerRange = (lo, hi) => {
    const top = Math.max(0, layerCount - 1)
    const l = Math.max(0, Math.min(lo | 0, top))
    const h = Math.max(l, Math.min(hi | 0, top))
    shownLo = l; shownHi = h
    if (level === 1) geometry.instanceCount = nSeg   // a move cut (setMoveRange) ends with the range it was made in
    material.uniforms.uLayerLo.value = l
    material.uniforms.uLayerHi.value = h
    fullRange = l === 0 && h === top
    if (!fullRange) showLevel(1)
    // Travels ARE stored in layer order, so a draw range is exact here and costs nothing — no need to pay
    //  for a second shader just to hide them.
    const from = travelPrefix[l] * 2
    const to = travelPrefix[h + 1] * 2
    travGeometry.setDrawRange(from, Math.max(0, to - from))
  }
  setLayerRange(0, layerCount - 1)

  // The move scrub (use_move_scrub.js): the top shown layer drawn up to its move `at`, extrusions and travels in the
  //  order they are printed, so the bar walks the nozzle through the layer. Both lists are stored in layer and print
  //  order, so the cut is a count on each. null draws the whole range again. Returns moveCursor's answer with the
  //  layer it walked. The renderer that replaced the ported one had left this and `data` out, and the bar read 0 / 0.
  const setMoveRange = (at) => {
    if (at == null) { setLayerRange(shownLo, shownHi); return null }
    const layer = topMoveLayer(data, shownLo, shownHi)
    const cursor = moveCursor(data, layer, at)
    fullRange = false
    showLevel(1)
    geometry.instanceCount = data.layerSegPrefix[layer] + cursor.segCount
    const from = travelPrefix[shownLo] * 2
    travGeometry.setDrawRange(from, Math.max(0, (travelPrefix[layer] + cursor.travCount) * 2 - from))
    return { ...cursor, layer }
  }

  const setToolPalette = (colorsHexArray, materialsPresetArray, enabled) => {
    if (!enabled || maxTool >= MAX_PAINT_EXTRUDERS) {
      material.uniforms.uUseToolPalette.value = 0
      material.uniforms.uUseToolMaterial.value = 0
      return false
    }
    const toolColors = material.uniforms.uToolColors.value
    const toolMats = material.uniforms.uToolMat.value
    for (let t = 0; t < MAX_PAINT_EXTRUDERS; t++) {
      let rgb = TOOL_COLOR[t % TOOL_COLOR.length]
      if (colorsHexArray && colorsHexArray[t]) rgb = hexToRgb(colorsHexArray[t])
      toolColors[t].set(rgb[0], rgb[1], rgb[2])
      const packed = packToolMaterialVec4(materialsPresetArray?.[t] ?? FILAMENT_MATERIAL_PRESETS.pla)
      toolMats[t].set(packed[0], packed[1], packed[2], packed[3])
    }
    material.uniforms.uUseToolPalette.value = 1
    material.uniforms.uUseToolMaterial.value = 1
    return true
  }

  return {
    mesh,
    travLines,
    setLayerRange,
    setMoveRange,
    setToolPalette,
    data,
    setVisibleLayers: (n) => setLayerRange(0, (n | 0) - 1),
    setTravelVisible: (visible) => { travLines.visible = !!visible },
    /** Accepts either compact Float32Array(nSeg) from computeSegmentColors or legacy Float32Array(nV*4)
     *  from computeColors (packed value in .r). One instance takes its segment's color. */
    setColors: (color) => {
      if (!color) return
      if (color.length === nSeg) {
        iColor.set(color)
      } else if (color.length >= nV * 4) {
        for (let s = 0; s < nSeg; s++) iColor[s] = color[(s * 2) * 4]
      } else {
        return
      }
      colorAttr.needsUpdate = true
      for (const entry of levels) {
        for (let j = 0; j < entry.source.length; j++) entry.colors[j] = iColor[entry.source[j]]
        entry.colorAttr.needsUpdate = true
      }
    },
    /** Call once per frame before rendering; viewportPixels is the drawing buffer's height. */
    updateLod,
    lodLevel: () => level,
    isFullRange: () => fullRange,
    dispose: () => {
      for (const entry of levels) entry.mesh.geometry.dispose()
      geometry.dispose(); material.dispose()
      travGeometry.dispose(); travMaterial.dispose()
    },
    nSeg,
    layerCount,
  }
}
