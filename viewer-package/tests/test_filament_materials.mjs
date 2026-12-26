// Unit tests for core/filament_materials.js.
//   Run: node viewer-package/tests/test_filament_materials.mjs
import assert from 'node:assert/strict'
import {
  FILAMENT_MATERIAL_PRESETS,
  classifyFilamentMaterial,
  packToolMaterialVec4,
  filamentMaterialsFromSettings,
} from '../src/core/filament_materials.js'

let passed = 0
function test(name, fn) {
  fn()
  console.log(`  ok: ${name}`)
  passed++
}

console.log('[filament_materials: classifyFilamentMaterial]')
test('PLA maps to pla preset', () => {
  assert.equal(classifyFilamentMaterial('PLA'), FILAMENT_MATERIAL_PRESETS.pla)
  assert.equal(classifyFilamentMaterial('PLA', 'Generic PLA'), FILAMENT_MATERIAL_PRESETS.pla)
})

test('Matte PLA maps to matte preset', () => {
  assert.equal(classifyFilamentMaterial('PLA', 'Bambu PLA Matte'), FILAMENT_MATERIAL_PRESETS.matte)
  assert.equal(classifyFilamentMaterial('PLA Matte'), FILAMENT_MATERIAL_PRESETS.matte)
})

test('Silk PLA maps to silk preset', () => {
  assert.equal(classifyFilamentMaterial('PLA', 'Generic PLA Silk'), FILAMENT_MATERIAL_PRESETS.silk)
  assert.equal(classifyFilamentMaterial('Silk PLA'), FILAMENT_MATERIAL_PRESETS.silk)
})

test('PETG maps to petg preset', () => {
  assert.equal(classifyFilamentMaterial('PETG'), FILAMENT_MATERIAL_PRESETS.petg)
  assert.equal(classifyFilamentMaterial('PETG', 'Generic PETG'), FILAMENT_MATERIAL_PRESETS.petg)
})

test('Translucent PETG / Clear maps to translucent preset', () => {
  const preset = classifyFilamentMaterial('PETG', 'Bambu PETG Translucent')
  assert.equal(preset, FILAMENT_MATERIAL_PRESETS.translucent)
  assert.ok(preset.opacity < 1.0)
  assert.equal(classifyFilamentMaterial('PLA', 'Clear PLA'), FILAMENT_MATERIAL_PRESETS.translucent)
  assert.equal(classifyFilamentMaterial('Transparent PETG'), FILAMENT_MATERIAL_PRESETS.translucent)
})

test('PLA-CF / Carbon Fiber maps to cf preset', () => {
  assert.equal(classifyFilamentMaterial('PLA-CF'), FILAMENT_MATERIAL_PRESETS.cf)
  assert.equal(classifyFilamentMaterial('PETG', 'PETG-CF'), FILAMENT_MATERIAL_PRESETS.cf)
  assert.equal(classifyFilamentMaterial('PLA', 'Carbon Fiber PLA'), FILAMENT_MATERIAL_PRESETS.cf)
  assert.equal(classifyFilamentMaterial('PA', 'PA-GF'), FILAMENT_MATERIAL_PRESETS.cf)
  assert.equal(classifyFilamentMaterial('PA', 'Glass Fiber Nylon'), FILAMENT_MATERIAL_PRESETS.cf)
})

test('Metallic / Bronze maps to metallic preset', () => {
  assert.equal(classifyFilamentMaterial('PLA', 'Metallic PLA'), FILAMENT_MATERIAL_PRESETS.metallic)
  assert.equal(classifyFilamentMaterial('PLA', 'Bronze PLA'), FILAMENT_MATERIAL_PRESETS.metallic)
  assert.equal(classifyFilamentMaterial('PLA', 'Copper Fill'), FILAMENT_MATERIAL_PRESETS.metallic)
  assert.equal(classifyFilamentMaterial('PLA', 'Steel PLA'), FILAMENT_MATERIAL_PRESETS.metallic)
})

test('unknown and empty inputs fall back to pla preset', () => {
  assert.equal(classifyFilamentMaterial(''), FILAMENT_MATERIAL_PRESETS.pla)
  assert.equal(classifyFilamentMaterial(null, null), FILAMENT_MATERIAL_PRESETS.pla)
  assert.equal(classifyFilamentMaterial(undefined), FILAMENT_MATERIAL_PRESETS.pla)
  assert.equal(classifyFilamentMaterial('ABS', 'Generic ABS'), FILAMENT_MATERIAL_PRESETS.pla)
  assert.equal(classifyFilamentMaterial('TPU', '95A'), FILAMENT_MATERIAL_PRESETS.pla)
})

console.log('\n[filament_materials: packToolMaterialVec4]')
test('returns finite 4-element arrays for all presets and nullish fallback', () => {
  for (const preset of Object.values(FILAMENT_MATERIAL_PRESETS)) {
    const vec = packToolMaterialVec4(preset)
    assert.equal(Array.isArray(vec), true)
    assert.equal(vec.length, 4)
    for (const v of vec) assert.equal(Number.isFinite(v), true)
    assert.deepEqual(vec, [preset.roughness, preset.metalness, preset.anisotropy, preset.fresnel])
  }
  assert.deepEqual(packToolMaterialVec4(null), packToolMaterialVec4(FILAMENT_MATERIAL_PRESETS.pla))
  assert.deepEqual(packToolMaterialVec4(undefined), packToolMaterialVec4(FILAMENT_MATERIAL_PRESETS.pla))
})

console.log('\n[filament_materials: filamentMaterialsFromSettings]')
test('handles arrays of filament_type and filament_settings_id', () => {
  const result = filamentMaterialsFromSettings({
    filament_type: ['PLA', 'PETG', 'PLA', 'PLA-CF'],
    filament_settings_id: ['Generic PLA', 'Bambu PETG Translucent', 'Silk Gold', 'PLA-CF Black'],
  })
  assert.deepEqual(result, [
    FILAMENT_MATERIAL_PRESETS.pla,
    FILAMENT_MATERIAL_PRESETS.translucent,
    FILAMENT_MATERIAL_PRESETS.silk,
    FILAMENT_MATERIAL_PRESETS.cf,
  ])
})

test('handles single string settings', () => {
  assert.deepEqual(
    filamentMaterialsFromSettings({ filament_type: 'PETG' }),
    [FILAMENT_MATERIAL_PRESETS.petg],
  )
  assert.deepEqual(
    filamentMaterialsFromSettings({ filament_type: 'PLA', filament_settings_id: 'Bambu PLA Matte' }),
    [FILAMENT_MATERIAL_PRESETS.matte],
  )
})

test('handles empty or missing settings', () => {
  assert.deepEqual(filamentMaterialsFromSettings({}), [FILAMENT_MATERIAL_PRESETS.pla])
  assert.deepEqual(filamentMaterialsFromSettings(null), [FILAMENT_MATERIAL_PRESETS.pla])
  assert.deepEqual(filamentMaterialsFromSettings(undefined), [FILAMENT_MATERIAL_PRESETS.pla])
})

test('pads to slotCount', () => {
  assert.deepEqual(
    filamentMaterialsFromSettings({ filament_type: ['PETG'] }, 3),
    [FILAMENT_MATERIAL_PRESETS.petg, FILAMENT_MATERIAL_PRESETS.petg, FILAMENT_MATERIAL_PRESETS.petg],
  )
  assert.deepEqual(
    filamentMaterialsFromSettings({ filament_type: ['PLA', 'PETG'] }, 4),
    [
      FILAMENT_MATERIAL_PRESETS.pla,
      FILAMENT_MATERIAL_PRESETS.petg,
      FILAMENT_MATERIAL_PRESETS.pla,
      FILAMENT_MATERIAL_PRESETS.pla,
    ],
  )
  assert.deepEqual(
    filamentMaterialsFromSettings({}, 2),
    [FILAMENT_MATERIAL_PRESETS.pla, FILAMENT_MATERIAL_PRESETS.pla],
  )
})

console.log(`\nALL ${passed} FILAMENT MATERIAL TESTS PASSED`)
