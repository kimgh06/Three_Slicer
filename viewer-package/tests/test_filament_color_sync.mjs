// Filament colour mutations stay in sync across object bodies, paint overlays, and toolpath preview.
//   Run: node viewer-package/tests/test_filament_color_sync.mjs
import assert from 'node:assert'
import * as THREE from 'three'
import { makeFilamentColors } from '../src/actions/filament_colors.js'
import { makeSupportPaint, PAINT_STATE_ENFORCER, PAINT_STATE_BLOCKER } from '../src/actions/support_paint.js'
import { paintStateColor } from '../src/core/paint_colors.js'
import { readBack } from '../src/core/exported_preview.js'
import { toolOf } from '../src/core/toolpath_encoding.js'

function makeFilamentFixture(initialColors) {
  const extruderColorsRef = { current: [...initialColors] }
  let settings = {}
  const calls = []
  const objectsRef = { current: [{ id: 1, extruder: 1 }, { id: 2, extruder: 2 }] }
  const clipboardRef = { current: null }
  const setExtruderColors = (next) => {
    if (typeof next === 'function') extruderColorsRef.current = next(extruderColorsRef.current)
    else extruderColorsRef.current = next
  }
  const setSettings = (updater) => {
    if (typeof updater === 'function') settings = updater(settings)
    else settings = updater
  }
  const apiRef = {
    current: {
      recolorObjects() { calls.push('recolorObjects') },
      setObjectExtruder(id, extruder) {
        const target = objectsRef.current.find(object => object.id === id)
        if (target) target.extruder = extruder
      },
    },
  }
  const actions = makeFilamentColors({
    extruderColorsRef,
    setExtruderColors,
    setSettings,
    apiRef,
    objectsRef,
    clipboardRef,
    refreshObjects() { calls.push('refreshObjects') },
    applyViewColors() { calls.push('applyViewColors') },
    recolorPaintOverlays() { calls.push('recolorPaintOverlays') },
    selectFilament() { calls.push('selectFilament') },
  })
  return { actions, calls, extruderColorsRef, getSettings: () => settings }
}

// ---- makeFilamentColors: setExtColor syncs objects, paint overlays, preview, and settings ----
{
  const { actions, calls, extruderColorsRef, getSettings } = makeFilamentFixture(['#112233', '#445566'])
  actions.setExtColor(1, '#abcdef')
  assert.deepEqual(extruderColorsRef.current, ['#112233', '#abcdef'])
  assert.deepEqual(getSettings().filament_colour, ['#112233', '#abcdef'])
  assert.ok(calls.includes('recolorObjects'), 'setExtColor calls recolorObjects')
  assert.ok(calls.includes('recolorPaintOverlays'), 'setExtColor calls recolorPaintOverlays')
  assert.ok(calls.includes('applyViewColors'), 'setExtColor calls applyViewColors')
}

// ---- makeFilamentColors: removeFilament syncs objects, paint overlays, preview, and settings ----
{
  const { actions, calls, extruderColorsRef, getSettings } = makeFilamentFixture(['#112233', '#445566', '#778899'])
  actions.removeFilament(1)
  assert.deepEqual(extruderColorsRef.current, ['#112233', '#778899'])
  assert.deepEqual(getSettings().filament_colour, ['#112233', '#778899'])
  assert.ok(calls.includes('recolorObjects'), 'removeFilament calls recolorObjects')
  assert.ok(calls.includes('recolorPaintOverlays'), 'removeFilament calls recolorPaintOverlays')
  assert.ok(calls.includes('applyViewColors'), 'removeFilament calls applyViewColors')
}

// ---- makeFilamentColors: replaceAll syncs objects, paint overlays, preview, and settings ----
{
  const { actions, calls, extruderColorsRef, getSettings } = makeFilamentFixture(['#112233'])
  actions.replaceAll(['#ff0000', '#00ff00'])
  assert.deepEqual(extruderColorsRef.current, ['#ff0000', '#00ff00'])
  assert.deepEqual(getSettings().filament_colour, ['#ff0000', '#00ff00'])
  assert.ok(calls.includes('recolorObjects'), 'replaceAll calls recolorObjects')
  assert.ok(calls.includes('recolorPaintOverlays'), 'replaceAll calls recolorPaintOverlays')
  assert.ok(calls.includes('applyViewColors'), 'replaceAll calls applyViewColors')
}

// ---- makeSupportPaint: recolorPaintOverlays updates existing overlay meshes, stored overlays, and invalidates ----
{
  const extruderColorsRef = { current: ['#112233', '#445566'] }
  const mesh1 = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color: '#112233' }))
  const mesh2 = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color: '#445566' }))
  const paintOverlayRef = { current: new Map([[PAINT_STATE_ENFORCER, mesh1], [PAINT_STATE_BLOCKER, mesh2]]) }

  // Unheld object with stored color paint (1 triangle, state 2 = hex '8') to verify refreshStoredOverlays runs too.
  const unheldObject = {
    id: 2,
    plate: 1,
    localPos: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    mesh: new THREE.Object3D(),
    paint: { color: new Map([[0, '8']]) },
  }
  let invalidations = 0
  const paint = makeSupportPaint({
    three: { current: { objectsGroup: { add() {}, remove() {} }, invalidate() { invalidations++ } } },
    objectsRef: { current: [unheldObject] },
    apiRef: { current: { paintClipPlanes: () => null } },
    getWorker: () => null,
    selectedPlateRef: { current: 0 },
    selectorGeomRef: { current: { kind: 'color', members: [{ id: 1, faceCount: 1 }] } },
    paintXformRef: { current: null },
    paintOverlayRef,
    paintModeRef: { current: 'off' },
    materialExtruderRef: { current: 0 },
    extruderColorsRef,
    setError() {},
    setPaintModeState() {},
    setPaintCounts() {},
    setPaintStateCounts() {},
    setSliceNotice() {},
    paintStateCountsRef: { current: {} },
  })

  // Change extruder colours and recolor paint overlays.
  extruderColorsRef.current = ['#ff00aa', '#00ccff']
  paint.recolorPaintOverlays()

  const expected1 = new THREE.Color(paintStateColor(PAINT_STATE_ENFORCER, true, extruderColorsRef.current)).getHex()
  const expected2 = new THREE.Color(paintStateColor(PAINT_STATE_BLOCKER, true, extruderColorsRef.current)).getHex()
  assert.equal(mesh1.material.color.getHex(), expected1, 'held overlay mesh for state 1 updates to new filament 1 color')
  assert.equal(mesh2.material.color.getHex(), expected2, 'held overlay mesh for state 2 updates to new filament 2 color')
  assert.equal(unheldObject.mesh.children.length, 1, 'stored paint overlay rebuilt on unheld object')
  assert.equal(unheldObject.mesh.children[0].material.color.getHex(), expected2, 'stored paint overlay uses new filament 2 color')
  assert.ok(invalidations >= 1, 'recolorPaintOverlays invalidates the renderer')
}

// ── 3. readBack preserves single_tool for single-filament non-T1 plates ───────
{
  const gcode = '; LAYER 0 Z0.200\nG1 X0 Y0 Z0.2 E0\nG1 X10 Y0 E0.5\n'
  const out = readBack({ gcode, layers: [{ z: 0.2, paths: new Float32Array(8), widths: new Float32Array(1) }], stats: {} }, { single_tool: 1, bed_width: 200, bed_depth: 200 })
  assert.equal(toolOf(out.layers[0].paths[3]), 1, 'readBack stamps segments with single_tool=1 (T2)')
  assert.equal(out.stats.filament_mm_by_tool[0], 0, 'T1 has 0 mm on a T2-only plate')
  assert.ok(out.stats.filament_mm_by_tool[1] > 0, 'T2 carries the extruded filament mm')
}

console.log('\nALL FILAMENT COLOR SYNC CHECKS PASSED\n')
