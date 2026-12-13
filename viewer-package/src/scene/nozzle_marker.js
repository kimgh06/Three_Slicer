import * as THREE from 'three'
import { THEME } from '../core/theme.js'

const BASE_HEIGHT = 1
const SCREEN_FRACTION = 0.055
const COLOR = THEME.nozzle

function makeToolGeometry(tool) {
  if (!tool) {
    return new THREE.ConeGeometry(BASE_HEIGHT * 0.32, BASE_HEIGHT, 20)
      .rotateX(-Math.PI / 2)
      .translate(0, 0, BASE_HEIGHT / 2)
  }
  const r = Math.max(0.25, (Number(tool.diameter) || 3.175) / 2)
  const h = Math.max(2, Number(tool.fluteLength) || r * 4)
  if (tool.type === 'vbit' || tool.type === 'drill') {
    const tipH = Math.min(h * 0.5, r * 1.5)
    return new THREE.ConeGeometry(r, tipH, 20)
      .rotateX(-Math.PI / 2)
      .translate(0, 0, tipH / 2)
  }
  if (tool.type === 'ball') {
    const cylH = Math.max(0.5, h - r)
    return new THREE.CylinderGeometry(r, r, cylH, 20)
      .rotateX(Math.PI / 2)
      .translate(0, 0, r + cylH / 2)
  }
  return new THREE.CylinderGeometry(r, r, h, 20)
    .rotateX(Math.PI / 2)
    .translate(0, 0, h / 2)
}

function makeCone(opacity, tool = null) {
  const geo = makeToolGeometry(tool)
  const mat = new THREE.MeshBasicMaterial({
    color: COLOR, transparent: opacity < 1, opacity,
    depthTest: false, depthWrite: false,
  })
  const mesh = new THREE.Mesh(geo, mat)
  mesh.renderOrder = 10
  mesh.frustumCulled = false
  mesh.visible = false
  return mesh
}

export function makeNozzleMarker(toolpathGroup, invalidate) {
  let group = null, current = null, ghost = null, activeToolKey = ''

  function ensure(tool = null) {
    let key = ''
    if (tool) key = `${tool.type}:${tool.diameter}:${tool.fluteLength}`
    if (group && key === activeToolKey) return
    if (group) {
      current.geometry.dispose()
      ghost.geometry.dispose()
      current.geometry = makeToolGeometry(tool)
      ghost.geometry = makeToolGeometry(tool)
      activeToolKey = key
      return
    }
    activeToolKey = key
    group = new THREE.Group()
    group.rotation.x = -Math.PI / 2
    current = makeCone(1, tool)
    ghost = makeCone(0.28, tool)
    group.add(current); group.add(ghost)
    const eye = new THREE.Vector3(), here = new THREE.Vector3()
    current.onBeforeRender = (renderer, scene, camera) => {
      if (activeToolKey) {
        current.scale.setScalar(1)
        ghost.scale.setScalar(1)
        return
      }
      camera.getWorldPosition(eye)
      for (const mesh of [current, ghost]) {
        if (!mesh.visible) continue
        mesh.getWorldPosition(here)
        const d = eye.distanceTo(here)
        let span = (camera.top - camera.bottom) / (camera.zoom || 1)
        if (camera.isPerspectiveCamera) span = 2 * d * Math.tan((camera.fov * Math.PI / 180) / 2)
        const s = Math.max(1e-3, SCREEN_FRACTION * span / BASE_HEIGHT)
        mesh.scale.setScalar(s)
      }
    }
    toolpathGroup.add(group)
  }

  function set(payload) {
    if (!payload || !payload.current) { hide(); return }
    ensure(payload.tool ?? null)
    group.position.set(payload.offX || 0, 0, payload.offZ || 0)
    current.position.set(payload.current[0], payload.current[1], payload.current[2])
    current.visible = true
    const end = payload.end
    const apart = end && (Math.abs(end[0] - payload.current[0]) > 1e-3
                       || Math.abs(end[1] - payload.current[1]) > 1e-3
                       || Math.abs(end[2] - payload.current[2]) > 1e-3)
    if (apart) { ghost.position.set(end[0], end[1], end[2]); ghost.visible = true }
    else ghost.visible = false
    invalidate()
  }

  function hide() {
    if (!group) return
    current.visible = false; ghost.visible = false
    invalidate()
  }

  function dispose() {
    if (!group) return
    for (const mesh of [current, ghost]) { mesh.geometry.dispose(); mesh.material.dispose() }
    group.parent?.remove(group)
    group = current = ghost = null
  }

  return { set, hide, dispose }
}
