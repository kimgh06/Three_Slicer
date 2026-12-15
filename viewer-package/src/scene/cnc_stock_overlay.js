// Three.js overlay for CNC rectangular stock box, WCS origin marker, and fixture exclusion boxes.
// Zero ternary operators per repository rules.

import * as THREE from 'three'

const STOCK_COLOR = 0x4ea8de
const FIXTURE_COLOR = 0xe63946
const AXIS_LEN = 12

function makeBoxOverlay(box, color, opacity) {
  const sx = Math.max(0.01, box.max[0] - box.min[0])
  const sy = Math.max(0.01, box.max[1] - box.min[1])
  const sz = Math.max(0.01, box.max[2] - box.min[2])
  const cx = 0.5 * (box.min[0] + box.max[0])
  const cy = 0.5 * (box.min[1] + box.max[1])
  const cz = 0.5 * (box.min[2] + box.max[2])

  const group = new THREE.Group()
  const boxGeo = new THREE.BoxGeometry(sx, sy, sz)
  const fillMat = new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    opacity,
    depthWrite: false,
  })
  const mesh = new THREE.Mesh(boxGeo, fillMat)
  mesh.position.set(cx, cy, cz)
  mesh.renderOrder = 2

  const edgeGeo = new THREE.EdgesGeometry(boxGeo)
  const edgeMat = new THREE.LineBasicMaterial({ color })
  const edges = new THREE.LineSegments(edgeGeo, edgeMat)
  edges.position.set(cx, cy, cz)
  edges.renderOrder = 3

  group.add(mesh)
  group.add(edges)
  return group
}

function makeWcsMarker(origin) {
  const group = new THREE.Group()
  group.position.set(origin.x, origin.y, origin.z)

  const addAxis = (dx, dy, dz, color) => {
    const geo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(dx, dy, dz),
    ])
    const mat = new THREE.LineBasicMaterial({ color, depthTest: false })
    const line = new THREE.Line(geo, mat)
    line.renderOrder = 12
    group.add(line)
  }
  addAxis(AXIS_LEN, 0, 0, 0xff4d4d)
  addAxis(0, AXIS_LEN, 0, 0x4dff88)
  addAxis(0, 0, AXIS_LEN, 0x4da6ff)

  const dotGeo = new THREE.SphereGeometry(1.2, 12, 12)
  const dotMat = new THREE.MeshBasicMaterial({ color: 0xffd166, depthTest: false })
  const dot = new THREE.Mesh(dotGeo, dotMat)
  dot.renderOrder = 13
  group.add(dot)
  return group
}

function disposeChildren(group) {
  while (group.children.length > 0) {
    const child = group.children[0]
    group.remove(child)
    child.traverse(obj => {
      if (obj.geometry) obj.geometry.dispose()
      if (obj.material) obj.material.dispose()
    })
  }
}

/**
 * Manages the CNC stock, WCS origin, and fixture exclusion overlays in kernel Z-up coordinates.
 */
export function makeCncStockOverlay(parentGroup, invalidate) {
  const root = new THREE.Group()
  root.rotation.x = -Math.PI / 2
  root.visible = false
  parentGroup.add(root)

  function update(payload) {
    disposeChildren(root)
    if (!payload || !payload.visible || !payload.stockBox) {
      root.visible = false
      invalidate?.()
      return
    }
    root.position.set(payload.offX || 0, 0, payload.offZ || 0)
    if (payload.showStockBox !== false) {
      let opacity = 0.14
      if (Number.isFinite(payload.stockOpacity)) opacity = payload.stockOpacity
      root.add(makeBoxOverlay(payload.stockBox, STOCK_COLOR, opacity))
    }
    if (payload.wcsOrigin) {
      root.add(makeWcsMarker(payload.wcsOrigin))
    }
    if (payload.showFixtures !== false) {
      for (const fx of payload.fixtures ?? []) {
        if (fx && fx.min && fx.max) {
          root.add(makeBoxOverlay(fx, FIXTURE_COLOR, 0.22))
        }
      }
    }
    root.visible = true
    invalidate?.()
  }

  function hide() {
    root.visible = false
    invalidate?.()
  }

  function dispose() {
    disposeChildren(root)
    parentGroup.remove(root)
  }

  return { update, hide, dispose }
}
