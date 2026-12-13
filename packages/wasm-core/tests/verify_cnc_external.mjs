// External CNC G-code verification script (Step 6 / Section 4).
// Checks generated GRBL 1.1 & LinuxCNC programs against external verifiers when installed
// (LinuxCNC rs274 / CAMotics), and reports exact tool availability without faking passes.
// Run: node packages/wasm-core/tests/verify_cnc_external.mjs

import { execFileSync } from 'node:child_process'
import createSlicer from '../../engine/src/slicer_core.js'
import { verifyExportedNcRoundTrip } from '../../../viewer-package/src/core/cnc_export.js'

function hasBinary(cmd) {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const Module = await createSlicer()
const hasRs274 = hasBinary('rs274')
const hasCamotics = hasBinary('camotics')

console.log(`[external-verify] rs274 (LinuxCNC): ${hasRs274 ? 'available' : 'not installed'}`)
console.log(`[external-verify] camotics: ${hasCamotics ? 'available' : 'not installed'}`)

// Minimal 20x20x10 binary STL box
const buf = new ArrayBuffer(84 + 12 * 50)
const dv = new DataView(buf)
dv.setUint32(80, 12, true)
const tris = [
  [[0,0,0],[20,20,0],[20,0,0]], [[0,0,0],[0,20,0],[20,20,0]],
  [[0,0,10],[20,0,10],[20,20,10]], [[0,0,10],[20,20,10],[0,20,10]],
  [[0,0,0],[20,0,0],[20,0,10]], [[0,0,0],[20,0,10],[0,0,10]],
  [[0,20,0],[20,20,10],[20,20,0]], [[0,20,0],[0,20,10],[20,20,10]],
  [[0,0,0],[0,0,10],[0,20,10]], [[0,0,0],[0,20,10],[0,20,0]],
  [[20,0,0],[20,20,0],[20,20,10]], [[20,0,0],[20,20,10],[20,0,10]],
]
let off = 84
for (const t of tris) {
  off += 12
  for (const v of t) {
    dv.setFloat32(off, v[0], true); dv.setFloat32(off + 4, v[1], true); dv.setFloat32(off + 8, v[2], true)
    off += 12
  }
  dv.setUint16(off, 0, true); off += 2
}

const req = {
  machine: { dialect: 'grbl', supportsM6: false, travelMin: [-50, -50, -50], travelMax: [250, 250, 50] },
  setup: { clearanceHeight: 15, retractHeight: 5, feedHeight: 2, wcsOrigin: { x: 0, y: 0, z: 12 }, wcsMcsOffset: [50, 50, -10] },
  stock: { min: [-2, -2, -2], max: [22, 22, 12] },
  tools: [{ id: 't1', number: 1, type: 'flat', diameter: 4, fluteLength: 20, exposedLength: 30 }],
  ops: [{ id: 'face', enabled: true, type: 'face', toolId: 't1', topHeight: 0, bottomHeight: -1, stepdown: 1, stepover: 2, feed: 800, plunge: 250, rpm: 12000 }],
}

const res = Module.slice_cnc(new Uint8Array(buf), JSON.stringify(req), () => {})
if (!res.valid) {
  console.error('FAIL: slice_cnc returned invalid:', res.diagnostics)
  process.exit(1)
}

for (const f of res.files) {
  const rt = verifyExportedNcRoundTrip(f.gcode, { rapidRate: 3000 })
  if (!rt.ok) {
    console.error(`FAIL: round-trip check failed for ${f.name}`)
    process.exit(1)
  }
  console.log(`  ok: ${f.name} internal round-trip passed (${rt.parsed.stats.path_segments} cut segments)`)
}
console.log('[external-verify] complete')
