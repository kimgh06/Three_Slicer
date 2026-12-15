// Issue #88 regression test: gap_infill_speed=0, gap_fill_target ('nowhere'|'topbottom'|'everywhere'),
// and filter_out_gap_fill must all be honoured by both classic and arachne wall generators.
import assert from 'node:assert'
import createSlicer from '../../engine/src/slicer_core.js'
import { boxTrianglesWithInwardBottom, trianglesToSTLBytes } from './stl_fixtures.mjs'

// Thin-walled rectangular frame (20x20x4 mm, 1.9 mm wall thickness -> leaves a narrow gap inside walls).
function frameTriangles(outerW, outerD, h, wall) {
  const x0 = -outerW / 2
  const y0 = -outerD / 2
  const x1 = outerW / 2
  const y1 = outerD / 2
  return [
    ...boxTrianglesWithInwardBottom(x0, y0, 0, outerW, wall, h),
    ...boxTrianglesWithInwardBottom(x0, y1 - wall, 0, outerW, wall, h),
    ...boxTrianglesWithInwardBottom(x0, y0 + wall, 0, wall, outerD - 2 * wall, h),
    ...boxTrianglesWithInwardBottom(x1 - wall, y0 + wall, 0, wall, outerD - 2 * wall, h),
  ]
}

const stl = trianglesToSTLBytes(frameTriangles(20, 20, 4, 1.9))
const Module = await createSlicer()

function countGapFills(gcode) {
  let count = 0
  for (const line of gcode.split('\n')) {
    if (line.includes('; gap-fill')) count += 1
  }
  return count
}

function sliceWith(overrides) {
  const params = {
    layer_height: 0.2,
    first_layer_height: 0.2,
    line_width: 0.42,
    wall_loops: 2,
    infill_density: 0.15,
    nozzle_diameter: 0.4,
    filament_diameter: 1.75,
    nozzle_temp: 210,
    bed_temp: 60,
    bed_width: 220,
    bed_depth: 220,
    top_shell_layers: 2,
    bottom_shell_layers: 2,
    gcode_role_tags: true,
    ...overrides,
  }
  return Module.slice(stl, JSON.stringify(params), () => {})
}

for (const wallGen of ['classic', 'arachne']) {
  const rDefault = sliceWith({ wall_generator: wallGen })
  const gapDefault = countGapFills(rDefault.gcode)
  assert.ok(gapDefault > 0, `${wallGen}: default gap_infill_speed=30 emits gap-fill (${gapDefault})`)

  const rZero = sliceWith({ wall_generator: wallGen, gap_infill_speed: [0] })
  const gapZero = countGapFills(rZero.gcode)
  assert.strictEqual(gapZero, 0, `${wallGen}: gap_infill_speed=[0] disables gap-fill`)
  if (wallGen === 'arachne') {
    assert.ok(rZero.stats.time_estimate < rDefault.stats.time_estimate, `${wallGen}: disabling gap-fill reduces print time (${rZero.stats.time_estimate.toFixed(1)}s < ${rDefault.stats.time_estimate.toFixed(1)}s)`)
    assert.ok(rZero.stats.path_segments < rDefault.stats.path_segments, `${wallGen}: disabling gap-fill reduces segments (${rZero.stats.path_segments} < ${rDefault.stats.path_segments})`)
  }

  const rNowhere = sliceWith({ wall_generator: wallGen, gap_fill_target: 'nowhere' })
  assert.strictEqual(countGapFills(rNowhere.gcode), 0, `${wallGen}: gap_fill_target=nowhere disables gap-fill`)

  const rTopBottom = sliceWith({ wall_generator: wallGen, gap_fill_target: 'topbottom' })
  const gapTopBottom = countGapFills(rTopBottom.gcode)
  assert.ok(gapTopBottom < gapDefault, `${wallGen}: gap_fill_target=topbottom emits fewer gap-fills than everywhere (${gapTopBottom} < ${gapDefault})`)
}

// filter_out_gap_fill drops short gap-fill lines in arachne mode too
const rArachneAll = sliceWith({ wall_generator: 'arachne', filter_out_gap_fill: 0 })
const rArachneFiltered = sliceWith({ wall_generator: 'arachne', filter_out_gap_fill: 500 })
assert.ok(countGapFills(rArachneAll.gcode) > 0, 'arachne: filter_out_gap_fill=0 emits gap-fill')
assert.strictEqual(countGapFills(rArachneFiltered.gcode), 0, 'arachne: large filter_out_gap_fill drops short gap-fill segments')

console.log('test_gap_fill: ALL OK')
