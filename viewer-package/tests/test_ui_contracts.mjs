import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'

const SRC_DIR = path.resolve('viewer-package/src')
const UI_DIR = path.join(SRC_DIR, 'ui')

function readAllJsx(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...readAllJsx(full))
    } else if (entry.name.endsWith('.jsx')) {
      out.push({ file: path.relative(SRC_DIR, full), text: fs.readFileSync(full, 'utf8') })
    }
  }
  return out
}

const uiFiles = readAllJsx(UI_DIR)
const allSrcFiles = readAllJsx(SRC_DIR)
const allSourceText = allSrcFiles.map(f => f.text).join('\n')

// 1. Every <NumberField ... /> must pass onCommit and never unsupported onChange/min/max
let numberFieldCount = 0
for (const { file, text } of uiFiles) {
  const matches = text.matchAll(/<NumberField\b([\s\S]*?)\/>/g)
  for (const m of matches) {
    numberFieldCount++
    const props = m[1]
    assert.ok(/\bonCommit\s*=/.test(props), `${file}: <NumberField> is missing required onCommit prop`)
    assert.strictEqual(/\bonChange\s*=/.test(props), false, `${file}: <NumberField> uses unsupported onChange prop (use onCommit)`)
    assert.strictEqual(/\bmin\s*=/.test(props), false, `${file}: <NumberField> uses unsupported min prop (clamp inside onCommit)`)
    assert.strictEqual(/\bmax\s*=/.test(props), false, `${file}: <NumberField> uses unsupported max prop (clamp inside onCommit)`)
  }
}
assert.ok(numberFieldCount >= 10, `expected >= 10 <NumberField> usages, found ${numberFieldCount}`)

// 2. Every core E2E data-testid contract must exist in viewer-package/src
const REQUIRED_TESTIDS = [
  'empty-pick',
  'printer-tech',
  'slice-btn',
  'cnc-dialect',
  'cnc-stock-margin',
  'cnc-stock-material',
  'cnc-op-type-',
  'cnc-op-stepdown-',
  'cnc-op-feed-',
  'cnc-op-preset-',
  'cnc-cut-length',
  'cnc-validation-status',
  'mode-simulate',
  'cnc-sim-bar',
  'cnc-sim-panel',
  'cnc-preview-gcode',
  'cnc-calc-toggle',
  'cnc-op-dup-',
  'support-toggle',
]
for (const id of REQUIRED_TESTIDS) {
  assert.ok(allSourceText.includes(id), `Required E2E data-testid "${id}" not found in viewer-package/src`)
}

// 3. FFF-only controls must not leak into CNC mode via `tech !== 'SLA'`
const printerCard = fs.readFileSync(path.join(UI_DIR, 'PrinterCard.jsx'), 'utf8')
assert.strictEqual(printerCard.includes("tech !== 'SLA' && <Field label=\"Nozzle"), false, 'PrinterCard Nozzle row must be FFF-only')
const viewportSrc = fs.readFileSync(path.join(SRC_DIR, 'Viewport.jsx'), 'utf8')
assert.strictEqual(viewportSrc.includes("fffSupport={tech !== 'SLA'}"), false, 'Viewport fffSupport must be FFF-only')

console.log(`ui_contracts: ALL OK (${numberFieldCount} NumberField usages, ${REQUIRED_TESTIDS.length} testids verified)`)
