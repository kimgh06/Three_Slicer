// Three.js solid heightfield mesh with vertex colors + 4 side skirts for CNC stock simulation.
// Zero ternary operators per repository rules.

import * as THREE from 'three'

/**
 * Extract world-transformed triangles from `objects` into plate-local kernel Z-up flat Float32Array.
 * `origin` is `{ x, z }` from `platePos(plateIndex)`.
 */
export function extractPlateSetupTriangles(objects, origin = { x: 0, z: 0 }) {
  const originX = Number(origin?.x ?? 0)
  const originZ = Number(origin?.z ?? 0)
  let list = []
  if (Array.isArray(objects)) list = objects

  let totalFloats = 0
  for (const obj of list) {
    if (!obj || obj.negative || obj.visible === false) continue
    const geo = obj.mesh?.geometry
    const pos = geo?.attributes?.position
    if (!pos) continue
    if (geo.index) {
      totalFloats += geo.index.count * 3
    } else {
      totalFloats += pos.count * 3
    }
  }

  const out = new Float32Array(totalFloats)
  const v = new THREE.Vector3()
  let writeIdx = 0

  for (const obj of list) {
    if (!obj || obj.negative || obj.visible === false) continue
    const mesh = obj.mesh
    const geo = mesh?.geometry
    const pos = geo?.attributes?.position
    if (!pos) continue
    mesh.updateWorldMatrix(true, false)
    const mat = mesh.matrixWorld
    const idx = geo.index

    if (idx) {
      for (let i = 0; i < idx.count; i++) {
        v.fromBufferAttribute(pos, idx.getX(i)).applyMatrix4(mat)
        out[writeIdx] = v.x - originX
        out[writeIdx + 1] = originZ - v.z
        out[writeIdx + 2] = v.y
        writeIdx += 3
      }
    } else {
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(mat)
        out[writeIdx] = v.x - originX
        out[writeIdx + 1] = originZ - v.z
        out[writeIdx + 2] = v.y
        writeIdx += 3
      }
    }
  }

  return out
}

function buildHeightfieldGeometry(hf, colors) {
  const { minX, minY, minZ, nx, ny, stepX, stepY, zGrid } = hf
  const topCount = nx * ny
  const frontCount = 2 * nx
  const backCount = 2 * nx
  const leftCount = 2 * ny
  const rightCount = 2 * ny
  const totalVerts = topCount + frontCount + backCount + leftCount + rightCount

  const positions = new Float32Array(totalVerts * 3)
  const vColors = new Float32Array(totalVerts * 3)

  const topTriCount = (nx - 1) * (ny - 1) * 2
  const skirtTriCount = ((nx - 1) * 2 + (ny - 1) * 2) * 2
  const indices = new Uint32Array((topTriCount + skirtTriCount) * 3)

  // Top grid indices
  let ii = 0
  for (let iy = 0; iy < ny - 1; iy++) {
    for (let ix = 0; ix < nx - 1; ix++) {
      const a = iy * nx + ix
      const b = a + 1
      const c = a + nx + 1
      const d = a + nx
      indices[ii] = a
      indices[ii + 1] = b
      indices[ii + 2] = c
      indices[ii + 3] = a
      indices[ii + 4] = c
      indices[ii + 5] = d
      ii += 6
    }
  }

  // Skirt indices
  const frontBase = topCount
  for (let ix = 0; ix < nx - 1; ix++) {
    const t0 = frontBase + ix * 2
    const b0 = t0 + 1
    const t1 = t0 + 2
    const b1 = t0 + 3
    indices[ii] = t0
    indices[ii + 1] = b0
    indices[ii + 2] = b1
    indices[ii + 3] = t0
    indices[ii + 4] = b1
    indices[ii + 5] = t1
    ii += 6
  }

  const backBase = frontBase + frontCount
  for (let ix = 0; ix < nx - 1; ix++) {
    const t0 = backBase + ix * 2
    const b0 = t0 + 1
    const t1 = t0 + 2
    const b1 = t0 + 3
    indices[ii] = t0
    indices[ii + 1] = t1
    indices[ii + 2] = b1
    indices[ii + 3] = t0
    indices[ii + 4] = b1
    indices[ii + 5] = b0
    ii += 6
  }

  const leftBase = backBase + backCount
  for (let iy = 0; iy < ny - 1; iy++) {
    const t0 = leftBase + iy * 2
    const b0 = t0 + 1
    const t1 = t0 + 2
    const b1 = t0 + 3
    indices[ii] = t0
    indices[ii + 1] = t1
    indices[ii + 2] = b1
    indices[ii + 3] = t0
    indices[ii + 4] = b1
    indices[ii + 5] = b0
    ii += 6
  }

  const rightBase = leftBase + leftCount
  for (let iy = 0; iy < ny - 1; iy++) {
    const t0 = rightBase + iy * 2
    const b0 = t0 + 1
    const t1 = t0 + 2
    const b1 = t0 + 3
    indices[ii] = t0
    indices[ii + 1] = b0
    indices[ii + 2] = b1
    indices[ii + 3] = t0
    indices[ii + 4] = b1
    indices[ii + 5] = t1
    ii += 6
  }

  // Initialize XY coordinates
  for (let iy = 0; iy < ny; iy++) {
    const y = minY + iy * stepY
    for (let ix = 0; ix < nx; ix++) {
      const x = minX + ix * stepX
      const pOff = (iy * nx + ix) * 3
      positions[pOff] = x
      positions[pOff + 1] = y
    }
  }

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geo.setAttribute('color', new THREE.BufferAttribute(vColors, 3))
  geo.setIndex(new THREE.BufferAttribute(indices, 1))

  updateHeightfieldBuffers(geo, hf, colors, minX, minY, minZ, stepX, stepY, zGrid)
  return geo
}

function writeSkirtVertex(positions, vColors, vertIdx, x, y, z, colors, cSrcOff) {
  const pOff = vertIdx * 3
  positions[pOff] = x
  positions[pOff + 1] = y
  positions[pOff + 2] = z
  vColors[pOff] = colors[cSrcOff]
  vColors[pOff + 1] = colors[cSrcOff + 1]
  vColors[pOff + 2] = colors[cSrcOff + 2]
}

function updateHeightfieldBuffers(geo, hf, colors) {
  const { minX, minY, minZ, maxX, maxY, nx, ny, stepX, stepY, zGrid } = hf
  const posAttr = geo.attributes.position
  const colAttr = geo.attributes.color
  const positions = posAttr.array
  const vColors = colAttr.array

  const topCount = nx * ny
  for (let iy = 0; iy < ny; iy++) {
    const y = minY + iy * stepY
    for (let ix = 0; ix < nx; ix++) {
      const idx = iy * nx + ix
      const pOff = idx * 3
      positions[pOff] = minX + ix * stepX
      positions[pOff + 1] = y
      positions[pOff + 2] = zGrid[idx]
      vColors[pOff] = colors[pOff]
      vColors[pOff + 1] = colors[pOff + 1]
      vColors[pOff + 2] = colors[pOff + 2]
    }
  }

  // Front (iy = 0)
  let vIdx = topCount
  for (let ix = 0; ix < nx; ix++) {
    const x = minX + ix * stepX
    const cOff = ix * 3
    writeSkirtVertex(positions, vColors, vIdx, x, minY, zGrid[ix], colors, cOff)
    writeSkirtVertex(positions, vColors, vIdx + 1, x, minY, minZ, colors, cOff)
    vIdx += 2
  }

  // Back (iy = ny - 1)
  const backRow = (ny - 1) * nx
  for (let ix = 0; ix < nx; ix++) {
    const x = minX + ix * stepX
    const src = backRow + ix
    const cOff = src * 3
    writeSkirtVertex(positions, vColors, vIdx, x, maxY, zGrid[src], colors, cOff)
    writeSkirtVertex(positions, vColors, vIdx + 1, x, maxY, minZ, colors, cOff)
    vIdx += 2
  }

  // Left (ix = 0)
  for (let iy = 0; iy < ny; iy++) {
    const y = minY + iy * stepY
    const src = iy * nx
    const cOff = src * 3
    writeSkirtVertex(positions, vColors, vIdx, minX, y, zGrid[src], colors, cOff)
    writeSkirtVertex(positions, vColors, vIdx + 1, minX, y, minZ, colors, cOff)
    vIdx += 2
  }

  // Right (ix = nx - 1)
  for (let iy = 0; iy < ny; iy++) {
    const y = minY + iy * stepY
    const src = iy * nx + (nx - 1)
    const cOff = src * 3
    writeSkirtVertex(positions, vColors, vIdx, maxX, y, zGrid[src], colors, cOff)
    writeSkirtVertex(positions, vColors, vIdx + 1, maxX, y, minZ, colors, cOff)
    vIdx += 2
  }

  posAttr.needsUpdate = true
  colAttr.needsUpdate = true
  geo.computeVertexNormals()
  geo.computeBoundingSphere()
}

/**
 * Manage the solid CNC stock simulation mesh in kernel Z-up coordinates.
 */
export function makeCncStockSimMesh(parentGroup, invalidate) {
  const root = new THREE.Group()
  root.rotation.x = -Math.PI / 2
  root.visible = false
  parentGroup.add(root)

  const material = new THREE.MeshLambertMaterial({
    vertexColors: true,
    side: THREE.FrontSide,
  })
  let mesh = null
  let cachedNx = 0
  let cachedNy = 0

  function update(hf, colors, offX = 0, offZ = 0) {
    if (!hf || !colors) {
      hide()
      return
    }
    root.position.set(offX || 0, 0, offZ || 0)

    if (!mesh || cachedNx !== hf.nx || cachedNy !== hf.ny) {
      if (mesh) {
        mesh.geometry.dispose()
        root.remove(mesh)
      }
      const geo = buildHeightfieldGeometry(hf, colors)
      mesh = new THREE.Mesh(geo, material)
      mesh.renderOrder = 1
      root.add(mesh)
      cachedNx = hf.nx
      cachedNy = hf.ny
    } else {
      updateHeightfieldBuffers(mesh.geometry, hf, colors)
    }

    root.visible = true
    invalidate?.()
  }

  function hide() {
    root.visible = false
    invalidate?.()
  }

  function dispose() {
    if (mesh) {
      mesh.geometry.dispose()
      root.remove(mesh)
      mesh = null
    }
    material.dispose()
    parentGroup.remove(root)
    cachedNx = 0
    cachedNy = 0
  }

  return { update, hide, dispose }
}
