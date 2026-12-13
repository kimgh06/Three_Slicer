import assert from 'node:assert'
import { unzipSync, strFromU8 } from 'three/examples/jsm/libs/fflate.module.js'
import { packageCncExport, verifyExportedNcRoundTrip } from '../src/core/cnc_export.js'
import { write3MFProject, CNC_SETTINGS_MEMBER } from '../src/core/write_3mf.js'
import { parse3MFProject } from '../src/core/parse_3mf.js'
import { defaultCncMachine, defaultCncSetup, defaultCncTool, defaultCncOperation } from '../src/settings/cnc_settings.js'

const machine = defaultCncMachine()
const setup = defaultCncSetup()
const tools = [defaultCncTool({ id: 't1', number: 1 }), defaultCncTool({ id: 't2', number: 2, type: 'drill', diameter: 3 })]

// 1. Blocked export on invalid result
assert.throws(() => packageCncExport({ valid: false, files: [] }, setup, tools, machine), /blocked/)

// 2. Ordered multi-tool ZIP export (A -> B -> A)
const sampleGcode = 'G21\nG90\nG17\nG94\nG54\n; OP 0 face\nM3 S12000\nG0 X0 Y0 Z5\nG1 Z-1 F250\nG1 X10 F800\nM5\nM30\n'
const abaResult = {
  valid: true,
  validationStatus: 'passed',
  files: [
    { name: '01_T1.nc', toolNumber: 1, opIndices: [0], gcode: sampleGcode },
    { name: '02_T2.nc', toolNumber: 2, opIndices: [1], gcode: sampleGcode },
    { name: '03_T1.nc', toolNumber: 1, opIndices: [2], gcode: sampleGcode },
  ],
}
const pkg = packageCncExport(abaResult, setup, tools, machine)
assert.strictEqual(pkg.kind, 'zip')
const unpacked = unzipSync(pkg.bytes)
assert.ok(unpacked['01_T1.nc'] && unpacked['02_T2.nc'] && unpacked['03_T1.nc'] && unpacked['manifest.json'])
const manifest = JSON.parse(strFromU8(unpacked['manifest.json']))
assert.strictEqual(manifest.files.length, 3)
assert.strictEqual(manifest.files[0].requiresManualReReference, false)
assert.strictEqual(manifest.files[1].requiresManualReReference, true)
assert.strictEqual(manifest.files[2].requiresManualReReference, true)

// 3. Round-trip verification catches unsupported command
const badCheck = verifyExportedNcRoundTrip('G21\nG90\nG41 D1\nG1 X10 F500\n')
assert.strictEqual(badCheck.ok, false)

// 4. 3MF CNC project save / reopen round-trip
const settings = {
  printer_technology: 'CNC',
  cnc_machine: machine,
  cnc_setup: setup,
  cnc_tools: tools,
  cnc_ops: [defaultCncOperation('pocket', 't1', 'op1')],
}
const triPositions = new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0])
const bytes3mf = await write3MFProject(
  [{ name: 'part', tris: triPositions, faceCount: 1, plate: 0 }],
  settings,
)
const files3mf = unzipSync(bytes3mf)
assert.ok(files3mf[CNC_SETTINGS_MEMBER], '3MF contains Metadata/three_slicer_cnc.json')
const reopened = await parse3MFProject(bytes3mf)
assert.ok(reopened.project.cncSettings, 'parse3mf restores cncSettings')
assert.strictEqual(reopened.project.cncSettings.schemaVersion, 1)
assert.strictEqual(reopened.project.cncSettings.tools.length, 2)
assert.strictEqual(reopened.project.cncSettings.ops.length, 1)

console.log('cnc_export: ALL OK')
