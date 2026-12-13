// Unit tests for hemisphere octahedral mapping and 8-strip silhouette bounds.
//   Run: node viewer-package/tests/test_octahedral_impostor.mjs
import assert from 'node:assert'
import {
  IMPOSTOR_GRID, IMPOSTOR_STRIPS,
  hemiOctEncode, hemiOctDecode, cellIndexForDir, extractStripBounds, stripAreaRatio,
} from '../src/core/octahedral.js'

let failures = 0
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok: ${label}`)
  else {
    let suffix = ''
    if (detail) suffix = ' — ' + detail
    console.log(`  FAIL: ${label}${suffix}`)
    failures++
  }
}

console.log('[octahedral: encode/decode roundtrip over upper hemisphere]')
let maxErr = 0
for (let gy = 0; gy < IMPOSTOR_GRID; gy++) {
  for (let gx = 0; gx < IMPOSTOR_GRID; gx++) {
    const u = (gx + 0.5) / IMPOSTOR_GRID
    const v = (gy + 0.5) / IMPOSTOR_GRID
    const [dx, dy, dz] = hemiOctDecode(u, v)
    const len = Math.hypot(dx, dy, dz)
    const [u2, v2] = hemiOctEncode(dx, dy, dz)
    const err = Math.max(Math.abs(u - u2), Math.abs(v - v2), Math.abs(len - 1))
    if (err > maxErr) maxErr = err
  }
}
check('roundtrip error < 0.02 across 8x8 hemisphere grid', maxErr < 0.02, `maxErr=${maxErr.toFixed(4)}`)

console.log('\n[octahedral: cellIndexForDir stays in bounds even below horizon]')
let allInBounds = true
for (const [dx, dy, dz] of [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, -1, 0], [0.5, -0.3, 0.5]]) {
  const c = cellIndexForDir(dx, dy, dz, IMPOSTOR_GRID)
  if (c.gx < 0 || c.gx >= IMPOSTOR_GRID || c.gy < 0 || c.gy >= IMPOSTOR_GRID || c.index !== c.gy * IMPOSTOR_GRID + c.gx) {
    allInBounds = false
  }
}
check('all directions map to valid cell indices', allInBounds)

console.log('\n[octahedral: 8-strip silhouette bounds trim transparent pixels]')
{
  const cellSize = 64
  const atlasSize = 128
  const rgba = new Uint8Array(atlasSize * atlasSize * 4)
  // Paint a narrow tree-like tapered triangle in cell (gx=1, gy=0): wide at bottom, narrow at top
  const gx = 1, gy = 0
  for (let ly = 0; ly < cellSize; ly++) {
    const halfW = Math.max(2, Math.floor((1 - ly / cellSize) * 18))
    const cx = cellSize / 2
    for (let lx = cx - halfW; lx <= cx + halfW; lx++) {
      const idx = ((gy * cellSize + ly) * atlasSize + (gx * cellSize + lx)) * 4
      rgba[idx + 3] = 255
    }
  }
  const bounds = extractStripBounds(rgba, atlasSize, gx, gy, cellSize, IMPOSTOR_STRIPS)
  const ratio = stripAreaRatio(bounds)
  const bottomW = bounds[1] - bounds[0]
  const topW = bounds[(IMPOSTOR_STRIPS - 1) * 2 + 1] - bounds[(IMPOSTOR_STRIPS - 1) * 2]
  check('bottom strip wider than top strip', bottomW > topW, `bottom=${bottomW.toFixed(2)} top=${topW.toFixed(2)}`)
  check('8-strip area significantly smaller than full quad', ratio < 0.5, `ratio=${ratio.toFixed(3)}`)
}

console.log('\n[octahedral: empty cell yields zero area]')
{
  const rgba = new Uint8Array(64 * 64 * 4)
  const bounds = extractStripBounds(rgba, 64, 0, 0, 32, IMPOSTOR_STRIPS)
  check('empty cell area ratio is 0', stripAreaRatio(bounds) === 0)
}

if (failures) console.log(`\n${failures} CHECK(S) FAILED`)
else console.log('\nALL OCTAHEDRAL IMPOSTOR CHECKS PASSED')
assert.equal(failures, 0)
