import assert from 'node:assert'
import {
  CNC_SCHEMA_VERSION,
  DEFAULT_VC_BY_MATERIAL,
  printerTechnology,
  defaultCncMachine,
  defaultCncSetup,
  defaultCncTool,
  defaultCncOperation,
  validateCncTool,
  validateCncOperation,
  serializeCncOperation,
  cncOperationDependencyKeys,
  computeCncFeeds,
  serializeToolLibrary,
  parseToolLibrary,
} from '../src/settings/index.js'

assert.strictEqual(CNC_SCHEMA_VERSION, 1)
assert.strictEqual(printerTechnology({ printer_technology: 'CNC' }), 'CNC')
assert.strictEqual(printerTechnology({ printer_technology: 'cnc' }), 'CNC')
assert.strictEqual(printerTechnology({ printer_technology: 'SLA' }), 'SLA')
assert.strictEqual(printerTechnology({}), 'FFF')

const machine = defaultCncMachine()
const setup = defaultCncSetup()
const flatTool = defaultCncTool({ id: 't1', type: 'flat', diameter: 6, fluteLength: 20, exposedLength: 30 })
const drillTool = defaultCncTool({ id: 't2', type: 'drill', diameter: 5, fluteLength: 25, exposedLength: 40 })
assert.deepStrictEqual(validateCncTool(flatTool), [])
assert.ok(validateCncTool(defaultCncTool({ diameter: -1 })).length > 0)
assert.ok(validateCncTool(defaultCncTool({ type: 'bull', diameter: 6, cornerRadius: 3 })).length > 0)
assert.ok(validateCncTool(defaultCncTool({ type: 'vbit', vAngle: 180 })).length > 0)

const pocketOp = defaultCncOperation('pocket', 't1', 'op1')
assert.deepStrictEqual(validateCncOperation(pocketOp, flatTool, machine), [])
assert.ok(validateCncOperation(pocketOp, drillTool, machine).length > 0, 'drill tool disallowed for pocket')
assert.ok(validateCncOperation({ ...pocketOp, feed: -10 }, flatTool, machine).length > 0)
assert.ok(validateCncOperation({ ...pocketOp, rpm: 99999 }, flatTool, machine).length > 0)

// Omission rule: face does not serialize pocket-only 'pattern' or profile-only 'tabs'
const faceWithExtra = { ...defaultCncOperation('face', 't1', 'op_f'), pattern: 'zigzag', tabs: [{ x: 1 }] }
const serializedFace = serializeCncOperation(faceWithExtra)
assert.strictEqual('pattern' in serializedFace, false)
assert.strictEqual('tabs' in serializedFace, false)
assert.strictEqual(serializedFace.type, 'face')

// Dependency key invalidation: editing op 0 invalidates op 0 and op 1
const op2 = defaultCncOperation('profile', 't1', 'op2')
const keysA = cncOperationDependencyKeys([pocketOp, op2], setup, [flatTool], machine, 'rev1')
const keysB = cncOperationDependencyKeys([{ ...pocketOp, stepdown: 2.0 }, op2], setup, [flatTool], machine, 'rev1')
assert.notStrictEqual(keysA[0], keysB[0])
assert.notStrictEqual(keysA[1], keysB[1], 'downstream op invalidated')

// Editing op 1 leaves op 0 untouched
const keysC = cncOperationDependencyKeys([pocketOp, { ...op2, feed: 500 }], setup, [flatTool], machine, 'rev1')
assert.strictEqual(keysA[0], keysC[0], 'upstream op unchanged')
assert.notStrictEqual(keysA[1], keysC[1], 'edited op invalidated')

// New tool & setup defaults
assert.strictEqual(flatTool.flutes, 2)
assert.strictEqual(flatTool.holderDiameter, 20)
assert.strictEqual(flatTool.holderLength, 25)
assert.strictEqual(setup.stockOpacity, 0.2)
assert.strictEqual(setup.showStock, true)

// Vc / fz calculator
assert.strictEqual(DEFAULT_VC_BY_MATERIAL.aluminum_6061, 90)
const calc1 = computeCncFeeds({ diameter: 6, flutes: 2, vc: 120, fz: 0.03 })
const expectedRpm1 = Math.round((1000 * 120) / (Math.PI * 6))
assert.strictEqual(calc1.rpm, expectedRpm1)
assert.strictEqual(calc1.feed, Math.round(expectedRpm1 * 2 * 0.03))
const calcHigh = computeCncFeeds({ diameter: 1, flutes: 2, vc: 500, fz: 0.02 })
assert.strictEqual(calcHigh.rpm, 24000)
const calcLow = computeCncFeeds({ diameter: 100, flutes: 2, vc: 10, fz: 0.05 })
assert.strictEqual(calcLow.rpm, 1000)

// Tool library JSON export/import roundtrip
const jsonLib = serializeToolLibrary([flatTool, drillTool])
const parsedLib = parseToolLibrary(jsonLib)
assert.strictEqual(parsedLib.length, 2)
assert.strictEqual(parsedLib[0].id, 't1')
assert.strictEqual(parsedLib[1].type, 'drill')
assert.throws(() => parseToolLibrary('not json'))
assert.throws(() => parseToolLibrary('{}'))

// Profile P2/P3 fields serialization
const profileFull = {
  ...defaultCncOperation('profile', 't1', 'op_prof'),
  direction: 'ccw',
  cutMode: 'climb',
  finishPass: true,
  leadRadius: 2.5,
  autoTabCount: 4,
  autoTabWidth: 6,
  autoTabHeight: 2,
  stepover: 99, // pocket/face field should be omitted for profile
}
const serializedProfile = serializeCncOperation(profileFull)
assert.strictEqual(serializedProfile.direction, 'ccw')
assert.strictEqual(serializedProfile.cutMode, 'climb')
assert.strictEqual(serializedProfile.finishPass, true)
assert.strictEqual(serializedProfile.leadRadius, 2.5)
assert.strictEqual(serializedProfile.autoTabCount, 4)
assert.strictEqual(serializedProfile.autoTabWidth, 6)
assert.strictEqual(serializedProfile.autoTabHeight, 2)
assert.strictEqual('stepover' in serializedProfile, false)

console.log('cnc_settings: ALL OK')
