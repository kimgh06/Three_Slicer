import assert from 'node:assert'
import {
  CNC_SCHEMA_VERSION,
  printerTechnology,
  defaultCncMachine,
  defaultCncSetup,
  defaultCncTool,
  defaultCncOperation,
  validateCncTool,
  validateCncOperation,
  serializeCncOperation,
  cncOperationDependencyKeys,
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

console.log('cnc_settings: ALL OK')
