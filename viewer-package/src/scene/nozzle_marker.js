import * as THREE from 'three'
import { THEME } from '../core/theme.js'

const BASE_HEIGHT = 1
const SCREEN_FRACTION = 0.055
const COLOR = THEME.nozzle
const FLUTE_COLOR = '#e2a93b'
const SHANK_COLOR = '#adb5bd'
const COLLET_COLOR = '#495057'
const HOLDER_COLOR = '#868e96'

function makeFffConeMesh(opacity, onBeforeRenderFn) {
  const geo = new THREE.ConeGeometry(BASE_HEIGHT * 0.32, BASE_HEIGHT, 20)
    .rotateX(-Math.PI / 2)
    .translate(0, 0, BASE_HEIGHT / 2)
  const mat = new THREE.MeshBasicMaterial({
    color: COLOR,
    transparent: opacity < 1,
    opacity,
    depthTest: false,
    depthWrite: false,
  })
  const mesh = new THREE.Mesh(geo, mat)
  mesh.renderOrder = 10
  mesh.frustumCulled = false
  if (onBeforeRenderFn) mesh.onBeforeRender = onBeforeRenderFn
  return mesh
}

function addPartMesh(parent, geo, color, opacity, renderOrder) {
  const mat = new THREE.MeshLambertMaterial({
    color,
    transparent: opacity < 1,
    opacity,
    depthWrite: opacity >= 1,
  })
  const mesh = new THREE.Mesh(geo, mat)
  mesh.renderOrder = renderOrder
  mesh.frustumCulled = false
  parent.add(mesh)
  return mesh
}

function buildCncToolAssembly(tool, baseOpacity) {
  const assembly = new THREE.Group()
  const r = Math.max(0.25, (Number(tool.diameter) || 6) / 2)
  const fluteLen = Math.max(1, Number(tool.fluteLength) || r * 6)
  const exposedLen = Math.max(fluteLen, Number(tool.exposedLength) || fluteLen + 10)
  const shankR = Math.max(0.25, (Number(tool.shankDiameter) || Number(tool.diameter) || 6) / 2)
  const type = tool.type ?? 'flat'

  // 1. Cutting flute (0 .. fluteLen)
  if (type === 'ball') {
    const sphereR = Math.min(r, fluteLen)
    const tipGeo = new THREE.SphereGeometry(sphereR, 20, 12, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2)
      .rotateX(Math.PI / 2)
      .translate(0, 0, sphereR)
    addPartMesh(assembly, tipGeo, FLUTE_COLOR, baseOpacity, 8)
    const cylH = fluteLen - sphereR
    if (cylH > 0.05) {
      const cylGeo = new THREE.CylinderGeometry(r, r, cylH, 20)
        .rotateX(Math.PI / 2)
        .translate(0, 0, sphereR + cylH / 2)
      addPartMesh(assembly, cylGeo, FLUTE_COLOR, baseOpacity, 8)
    }
  } else if (type === 'bull') {
    const cr = Math.max(0.05, Math.min(r * 0.95, Number(tool.cornerRadius) || r * 0.2))
    const flatR = Math.max(0.05, r - cr)
    const bevelGeo = new THREE.CylinderGeometry(r, flatR, cr, 20)
      .rotateX(Math.PI / 2)
      .translate(0, 0, cr / 2)
    addPartMesh(assembly, bevelGeo, FLUTE_COLOR, baseOpacity, 8)
    const cylH = fluteLen - cr
    if (cylH > 0.05) {
      const cylGeo = new THREE.CylinderGeometry(r, r, cylH, 20)
        .rotateX(Math.PI / 2)
        .translate(0, 0, cr + cylH / 2)
      addPartMesh(assembly, cylGeo, FLUTE_COLOR, baseOpacity, 8)
    }
  } else if (type === 'vbit' || type === 'drill') {
    let defaultAngle = 118
    if (type === 'vbit') defaultAngle = 90
    const angleDeg = Math.max(5, Math.min(175, Number(tool.vAngle) || defaultAngle))
    const halfRad = (angleDeg * Math.PI) / 360
    const tipH = Math.min(fluteLen, r / Math.tan(halfRad))
    const tipGeo = new THREE.ConeGeometry(r, tipH, 20)
      .rotateX(-Math.PI / 2)
      .translate(0, 0, tipH / 2)
    addPartMesh(assembly, tipGeo, FLUTE_COLOR, baseOpacity, 8)
    const cylH = fluteLen - tipH
    if (cylH > 0.05) {
      const cylGeo = new THREE.CylinderGeometry(r, r, cylH, 20)
        .rotateX(Math.PI / 2)
        .translate(0, 0, tipH + cylH / 2)
      addPartMesh(assembly, cylGeo, FLUTE_COLOR, baseOpacity, 8)
    }
  } else {
    const fluteGeo = new THREE.CylinderGeometry(r, r, fluteLen, 20)
      .rotateX(Math.PI / 2)
      .translate(0, 0, fluteLen / 2)
    addPartMesh(assembly, fluteGeo, FLUTE_COLOR, baseOpacity, 8)
  }

  // 2. Shank (fluteLen .. exposedLen)
  const shankLen = exposedLen - fluteLen
  if (shankLen > 0.05) {
    const shankGeo = new THREE.CylinderGeometry(shankR, shankR, shankLen, 20)
      .rotateX(Math.PI / 2)
      .translate(0, 0, fluteLen + shankLen / 2)
    addPartMesh(assembly, shankGeo, SHANK_COLOR, baseOpacity, 8)
  }

  // 3. Semi-transparent collet nut + tapered spindle holder above exposedLen
  const nutR = Math.max(shankR * 1.6, 8)
  const nutH = Math.max(10, nutR * 1.1)
  const nutGeo = new THREE.CylinderGeometry(nutR, nutR * 0.92, nutH, 6)
    .rotateX(Math.PI / 2)
    .translate(0, 0, exposedLen + nutH / 2)
  addPartMesh(assembly, nutGeo, COLLET_COLOR, 0.45 * baseOpacity, 9)

  const holderRBottom = nutR * 1.05
  const holderRTop = nutR * 1.7
  const holderH = Math.max(18, nutR * 1.8)
  const holderGeo = new THREE.CylinderGeometry(holderRTop, holderRBottom, holderH, 20)
    .rotateX(Math.PI / 2)
    .translate(0, 0, exposedLen + nutH + holderH / 2)
  addPartMesh(assembly, holderGeo, HOLDER_COLOR, 0.35 * baseOpacity, 9)

  return assembly
}

function disposeObjectTree(obj) {
  if (!obj) return
  obj.traverse(child => {
    if (child.geometry) child.geometry.dispose()
    if (child.material) child.material.dispose()
  })
}

function toolKeyOf(tool) {
  if (!tool) return ''
  return [
    tool.type ?? 'flat',
    tool.diameter ?? '',
    tool.fluteLength ?? '',
    tool.exposedLength ?? '',
    tool.shankDiameter ?? '',
    tool.cornerRadius ?? '',
    tool.vAngle ?? '',
  ].join(':')
}

export function makeNozzleMarker(toolpathGroup, invalidate) {
  let group = null
  let current = null
  let ghost = null
  let activeToolKey = ''

  const eye = new THREE.Vector3()
  const here = new THREE.Vector3()

  function scaleFffMesh(renderer, scene, camera) {
    if (activeToolKey) return
    camera.getWorldPosition(eye)
    for (const marker of [current, ghost]) {
      if (!marker || !marker.visible) continue
      marker.getWorldPosition(here)
      const d = eye.distanceTo(here)
      let span = (camera.top - camera.bottom) / (camera.zoom || 1)
      if (camera.isPerspectiveCamera) {
        span = 2 * d * Math.tan((camera.fov * Math.PI / 180) / 2)
      }
      const s = Math.max(1e-3, SCREEN_FRACTION * span / BASE_HEIGHT)
      marker.scale.setScalar(s)
    }
  }

  function buildMarker(tool, opacity, isCurrent) {
    if (!tool) {
      let fn = null
      if (isCurrent) fn = scaleFffMesh
      const mesh = makeFffConeMesh(opacity, fn)
      mesh.visible = false
      return mesh
    }
    const assembly = buildCncToolAssembly(tool, opacity)
    assembly.visible = false
    return assembly
  }

  function ensure(tool = null) {
    const key = toolKeyOf(tool)
    if (group && key === activeToolKey) return

    if (group) {
      disposeObjectTree(current)
      disposeObjectTree(ghost)
      group.remove(current)
      group.remove(ghost)
      current = buildMarker(tool, 1, true)
      ghost = buildMarker(tool, 0.28, false)
      group.add(current)
      group.add(ghost)
      activeToolKey = key
      return
    }

    activeToolKey = key
    group = new THREE.Group()
    group.rotation.x = -Math.PI / 2
    current = buildMarker(tool, 1, true)
    ghost = buildMarker(tool, 0.28, false)
    group.add(current)
    group.add(ghost)
    toolpathGroup.add(group)
  }

  function set(payload) {
    if (!payload || !payload.current) {
      hide()
      return
    }
    ensure(payload.tool ?? null)
    group.position.set(payload.offX || 0, 0, payload.offZ || 0)
    current.position.set(payload.current[0], payload.current[1], payload.current[2])
    current.visible = true

    const end = payload.end
    const apart = end && (
      Math.abs(end[0] - payload.current[0]) > 1e-3
      || Math.abs(end[1] - payload.current[1]) > 1e-3
      || Math.abs(end[2] - payload.current[2]) > 1e-3
    )
    if (apart) {
      ghost.position.set(end[0], end[1], end[2])
      ghost.visible = true
    } else {
      ghost.visible = false
    }
    invalidate()
  }

  function hide() {
    if (!group) return
    current.visible = false
    ghost.visible = false
    invalidate()
  }

  function dispose() {
    if (!group) return
    disposeObjectTree(current)
    disposeObjectTree(ghost)
    group.parent?.remove(group)
    group = null
    current = null
    ghost = null
    activeToolKey = ''
  }

  return { set, hide, dispose }
}
