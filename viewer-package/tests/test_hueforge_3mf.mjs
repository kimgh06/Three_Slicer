// HueForge height-based filament changes (Metadata/custom_gcode_per_layer.xml):
//  parse_3mf.js -> model_load.js (plateSettings[plate].layer_tool_changes) -> write_3mf.js round-trip.
import { zipSync, unzipSync, strToU8 } from 'three/examples/jsm/libs/fflate.module.js'
import { parse3MFProject } from '../src/core/parse_3mf.js'
import { write3MFProject } from '../src/core/write_3mf.js'
import { makeModelLoad } from '../src/actions/model_load.js'

let failures = 0
const check = (name, cond, detail = '') => {
  if (cond) {
    console.log('ok  ' + name)
  } else {
    let suffix = ''
    if (detail) suffix = '  — ' + detail
    console.log('FAIL ' + name + suffix)
    failures++
  }
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)

const TETRA_XML = '<object id="1" type="model"><mesh>'
  + '<vertices><vertex x="0" y="0" z="0"/><vertex x="20" y="0" z="0"/><vertex x="0" y="20" z="0"/><vertex x="0" y="0" z="20"/></vertices>'
  + '<triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="1" v3="3"/><triangle v1="0" v2="3" v3="2"/><triangle v1="1" v2="2" v3="3"/></triangles>'
  + '</mesh></object>'

const MODEL_XML = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
 <resources>${TETRA_XML}</resources>
 <build><item objectid="1"/></build>
</model>`

// 7 height-based filament changes (deliberately out of z-order in XML to verify sorting) matching
//  the OrcaSlicer/BambuStudio HueForge schema (JapaneseWave.3mf).
const HUEFORGE_XML = `<?xml version="1.0" encoding="utf-8"?>
<custom_gcodes_per_layer>
<plate>
<plate_info id="1"/>
<layer top_z="1.6000000238418579" type="2" extruder="3" color="#00FFFF" extra="" gcode="tool_change"/>
<layer top_z="1.0399999618530273" type="2" extruder="2" color="#0000FF" extra="" gcode="tool_change"/>
<layer top_z="2.1600000858306885" type="2" extruder="4" color="#FFFFFF" extra="" gcode="tool_change"/>
<layer top_z="1.2799999713897705" type="2" extruder="1" color="#000000" extra="" gcode="tool_change"/>
<layer top_z="1.8400000333786011" type="2" extruder="2" color="#0000FF" extra="" gcode="tool_change"/>
<layer top_z="2.4000000953674316" type="2" extruder="1" color="#000000" extra="" gcode="tool_change"/>
<layer top_z="2.6400001049041748" type="2" extruder="4" color="#FFFFFF" extra="" gcode="tool_change"/>
</plate>
</custom_gcodes_per_layer>`

const EXPECTED_CHANGES = [
  { z: 1.0399999618530273, tool: 1, color: '#0000FF' },
  { z: 1.2799999713897705, tool: 0, color: '#000000' },
  { z: 1.6000000238418579, tool: 2, color: '#00FFFF' },
  { z: 1.8400000333786011, tool: 1, color: '#0000FF' },
  { z: 2.1600000858306885, tool: 3, color: '#FFFFFF' },
  { z: 2.4000000953674316, tool: 0, color: '#000000' },
  { z: 2.6400001049041748, tool: 3, color: '#FFFFFF' },
]

function make3mf(customXml) {
  const files = { '3D/3dmodel.model': strToU8(MODEL_XML) }
  if (customXml !== null) files['Metadata/custom_gcode_per_layer.xml'] = strToU8(customXml)
  return zipSync(files)
}

// 1. Parse all 7 HueForge tool_change entries in sorted z order
const parsed = await parse3MFProject(make3mf(HUEFORGE_XML), 'JapaneseWave')
check('hasCustomGcodePerLayer is true when XML exists', parsed.project.hasCustomGcodePerLayer === true)
check('hasUnsupportedCustomGcode is false when all entries are tool_change', parsed.project.hasUnsupportedCustomGcode === false)
eq('layerToolChanges extracts all 7 sorted {z, tool, color} entries on plate 0', parsed.project.layerToolChanges, { 0: EXPECTED_CHANGES })

// 2. Mixed entries (tool_change + pause) still extract tool changes and flag unsupported
const MIXED_XML = `<?xml version="1.0" encoding="utf-8"?>
<custom_gcodes_per_layer>
<plate>
<plate_info id="2"/>
<layer top_z="0.8" type="2" extruder="2" color="#FF0000" extra="" gcode="tool_change"/>
<layer top_z="1.2" type="3" extruder="0" color="" extra="pause" gcode="M600"/>
</plate>
</custom_gcodes_per_layer>`
const mixed = await parse3MFProject(make3mf(MIXED_XML), 'mixed')
check('mixed XML keeps hasCustomGcodePerLayer true', mixed.project.hasCustomGcodePerLayer === true)
check('mixed XML sets hasUnsupportedCustomGcode true', mixed.project.hasUnsupportedCustomGcode === true)
eq('mixed XML maps plate_info id=2 to plate index 1', mixed.project.layerToolChanges, {
  1: [{ z: 0.8, tool: 1, color: '#FF0000' }],
})

// 3. model_load.js stores layer_tool_changes in plateSettings and suppresses dropped-feature warning
async function loadThroughModelLoad(bytes) {
  const notices = []
  const plateSettingsCalls = []
  const api = {
    addObject: (name) => ({ id: 1, name }),
    placeObjectOnPlate: () => {},
    setPlates: () => false,
    showObjects: () => {},
    setObjectExtruder: () => {},
  }
  const refStart = {
    plateResultsRef: {},
    plateOffsetsRef: {},
    bedRef: { bedW: 256, bedD: 256 },
    plateCountRef: 1,
    selectedPlateRef: 0,
  }
  const deps = new Proxy({
    apiRef: { current: api },
    objectsRef: { current: [] },
    setError: () => {},
    setSliceNotice: (msg) => { if (msg) notices.push(msg) },
    setPlateSettings: (fn) => plateSettingsCalls.push(fn),
  }, {
    get: (target, key) => {
      if (key in target) return target[key]
      if (String(key).endsWith('Ref')) {
        target[key] = { current: refStart[key] ?? null }
        return target[key]
      }
      return () => {}
    },
    has: () => true,
  })
  await makeModelLoad(deps).loadFiles([new File([bytes], 'hueforge.3mf')])
  const plateSettings = plateSettingsCalls.reduce((acc, fn) => {
    if (typeof fn === 'function') return fn(acc)
    return fn
  }, {})
  return { notices, plateSettings }
}

const loadedPure = await loadThroughModelLoad(make3mf(HUEFORGE_XML))
eq('model_load stores layer_tool_changes in plateSettings[0]', loadedPure.plateSettings[0]?.layer_tool_changes, EXPECTED_CHANGES)
check('model_load does NOT warn per-layer custom G-code dropped when all entries are tool_change',
  !loadedPure.notices.some(n => n.includes('per-layer custom G-code')),
  JSON.stringify(loadedPure.notices))

const loadedMixed = await loadThroughModelLoad(make3mf(MIXED_XML))
check('model_load DOES warn when unsupported custom gcode entries exist',
  loadedMixed.notices.some(n => n.includes('per-layer custom G-code')),
  JSON.stringify(loadedMixed.notices))

// 4. write3MFProject round-trips layer_tool_changes to Metadata/custom_gcode_per_layer.xml
const tris = Float32Array.from([
  0, 0, 0, 20, 0, 0, 0, 20, 0,
  0, 0, 0, 0, 20, 0, 0, 0, 20,
])
const written = await write3MFProject(
  [{ id: 1, name: 'wave', extruder: 1, plate: 0, plateOriginX: 0, plateOriginY: 0, tris, faceCount: 2, paint: null }],
  {},
  { bedWidth: 256, bedDepth: 256, plateCount: 1, plateSettings: { 0: { layer_tool_changes: EXPECTED_CHANGES } } },
)
const writtenFiles = unzipSync(written)
check('write3MFProject emits Metadata/custom_gcode_per_layer.xml', 'Metadata/custom_gcode_per_layer.xml' in writtenFiles)
const roundTripped = await parse3MFProject(written, 'roundtrip')
eq('round-tripped layerToolChanges matches original 7 entries', roundTripped.project.layerToolChanges, { 0: EXPECTED_CHANGES })

if (failures) {
  console.log(`\n${failures} FAILED`)
  process.exit(1)
}
console.log('\nHueForge 3MF tests passed')
