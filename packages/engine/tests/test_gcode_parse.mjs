// gcode_parse self-check — (1) synthetic G-code covering every recognized convention, (2) round-trip:
//  slice a cube with the kernel, parse its own G-code back, compare layers/z/extruded length against r.layers.
//   Run: node packages/engine/tests/test_gcode_parse.mjs
import assert from 'node:assert'
// This is a ROUND TRIP across the license boundary — slice with the AGPL kernel, read the result
//  back with the permissive parser — so it stays on the AGPL side. The permissive package must not
//  depend on the kernel, in tests either.
import createSlicer from '../../engine/src/slicer_core.js'
import { parseGcode, resultToolColors, withFilamentColours, previewFromGcode, detectGcodeDialect } from 'three-slicer-viewer/gcode'
import { buildSegmentData } from '../../../viewer-package/src/core/toolpath_segments.js'
import { ROLE, TOOLPATH_FORMAT_CNC, MAX_CNC_OP_INDEX, encodeRole } from '../../../viewer-package/src/core/toolpath_encoding.js'

const ROLE_OF = (v) => v & 15, TOOL_OF = (v) => v >>> 4

// ── (1) synthetic: Orca-style comments, absolute E + G92, tool change, arc, travel ───────────────
const synthetic = `
G90
M82
G28 ; home (before any layer -> travel dropped)
;LAYER_CHANGE
;Z:0.2
;TYPE:Skirt
;WIDTH:0.5
G1 X0 Y0 Z0.2 F9000
G1 X10 Y0 E1.0
G1 X10 Y10 E2.0
G92 E0
;TYPE:Outer wall
G1 X0 Y10 E1.0
T1
G1 X0 Y0 E2.0
;LAYER_CHANGE
;Z:0.4
;TYPE:Sparse infill
G1 Z0.4 F9000
G1 X10 Y0 E3.0
G3 X0 Y10 I-10 J0 E4.0 ; quarter arc ccw, r=10
M83
G1 X0 Y0 E1.5 ; relative E now
`
const s = parseGcode(synthetic)
assert.strictEqual(s.layers.length, 2, `synthetic layer count ${s.layers.length}`)
assert.ok(Math.abs(s.layers[0].z - 0.2) < 1e-6 && Math.abs(s.layers[1].z - 0.4) < 1e-6, 'synthetic layer z')
const roles0 = new Set(), tools0 = new Set()
for (let k = 0; k < s.layers[0].paths.length; k += 8) { roles0.add(ROLE_OF(s.layers[0].paths[k + 3])); tools0.add(TOOL_OF(s.layers[0].paths[k + 3])) }
assert.ok(roles0.has(4) && roles0.has(1), `layer0 roles skirt+wall, got ${[...roles0]}`)
assert.ok(tools0.has(0) && tools0.has(1), `layer0 tools 0 and 1, got ${[...tools0]}`)
assert.deepStrictEqual(s.stats.tools, [0, 1], 'tools seen')
const firstExtrW = [...s.layers[0].widths].find(w => w > 0)   // widths[i]=0 for travels — skip to the first extrusion
assert.ok(Math.abs(firstExtrW - 0.5) < 1e-6, `;WIDTH: honored (got ${firstExtrW})`)
// quarter arc r=10 -> length 5π ≈ 15.708, interpolated into chords; compare summed length
let arcLen = 0
{
  const p = s.layers[1].paths
  for (let k = 0; k < p.length; k += 8) if (ROLE_OF(p[k + 3]) === 2) arcLen += Math.hypot(p[k + 4] - p[k], p[k + 5] - p[k + 1])
}
const expectArc = 10 /*G1*/ + 5 * Math.PI /*G3*/ + 10 /*relative-E G1*/
assert.ok(Math.abs(arcLen - expectArc) / expectArc < 0.01, `arc+linear length ${arcLen.toFixed(3)} ≈ ${expectArc.toFixed(3)}`)
// travel: the Z-only hop at layer 2 start is a travel inside layer 2; pre-layer G28 was dropped
assert.ok(s.stats.travel_segments >= 1, 'travel counted')
const t0 = s.layers[1].paths
assert.ok(ROLE_OF(t0[3]) === 0, 'layer2 starts with the z-move travel')
console.log(`  ok: synthetic (${s.stats.path_segments} extrusions, ${s.stats.travel_segments} travels)`)

// ── (2) round-trip against the kernel ────────────────────────────────────────────────────────────
function makeBoxSTL(sx, sy, sz) {
  const v = [[0,0,0],[sx,0,0],[sx,sy,0],[0,sy,0],[0,0,sz],[sx,0,sz],[sx,sy,sz],[0,sy,sz]]
  const f = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]]
  const buf = Buffer.alloc(84 + f.length * 50)
  buf.writeUInt32LE(f.length, 80)
  let off = 84
  for (const face of f) {
    off += 12
    for (const idx of face) { buf.writeFloatLE(v[idx][0], off); buf.writeFloatLE(v[idx][1], off + 4); buf.writeFloatLE(v[idx][2], off + 8); off += 12 }
    buf.writeUInt16LE(0, off); off += 2
  }
  return buf
}
const params = {
  layer_height: 0.2, first_layer_height: 0.2, line_width: 0.42, wall_loops: 2,
  infill_density: 0.15, nozzle_diameter: 0.4, filament_diameter: 1.75, flow_ratio: 1.0,
  print_speed: 60, first_layer_speed: 20, travel_speed: 150, nozzle_temp: 210, bed_temp: 60,
  top_shell_layers: 4, bottom_shell_layers: 3, skirt_loops: 1, skirt_distance: 2, brim_width: 0,
  retract_length: 0.8, retract_speed: 30, z_hop: 0.4, infill_angle: 45,
}
const Module = await createSlicer()
const r = Module.slice(new Uint8Array(makeBoxSTL(20, 20, 20)), JSON.stringify(params), () => {})
assert.ok(!r.error, `slice error: ${r.error}`)
const g = parseGcode(r.gcode, { filamentDiameter: params.filament_diameter })

assert.strictEqual(g.layers.length, r.layers.length, `layer count parsed ${g.layers.length} vs kernel ${r.layers.length}`)
const extrLen = (paths) => { let L = 0; for (let k = 0; k < paths.length; k += 8) if (ROLE_OF(paths[k + 3]) !== 0) L += Math.hypot(paths[k + 4] - paths[k], paths[k + 5] - paths[k + 1]); return L }
let worst = 0
for (let i = 0; i < r.layers.length; i++) {
  assert.ok(Math.abs(g.layers[i].z - r.layers[i].z) < 2e-3, `layer ${i} z parsed ${g.layers[i].z} vs kernel ${r.layers[i].z}`)
  const a = extrLen(g.layers[i].paths), b = extrLen(r.layers[i].paths)
  const rel = Math.abs(a - b) / Math.max(b, 1e-9)
  worst = Math.max(worst, rel)
  assert.ok(rel < 0.02, `layer ${i} extruded length parsed ${a.toFixed(2)} vs kernel ${b.toFixed(2)} (${(rel * 100).toFixed(2)}%)`)
}
// Role markers are per-run and must not leak. The kernel writes "; skirt" once, for layer 0's skirt, plus a header
//  line "; skirt=1@2.0mm brim=…" that describes settings rather than a feature — both used to stamp the ENTIRE file
//  as skirt (measured in the browser: every layer rendered skirt-green).
const rolesOf = (Ly) => { const s = new Set(); for (let k = 0; k < Ly.paths.length; k += 8) s.add(ROLE_OF(Ly.paths[k + 3])); return s }
const l0roles = rolesOf(g.layers[0])
assert.ok(l0roles.has(4), `layer0 has skirt role, got ${[...l0roles]}`)
for (let i = 1; i < g.layers.length; i++) {
  assert.ok(!rolesOf(g.layers[i]).has(4), `layer ${i} must not inherit layer 0's skirt marker`)
}
// The settings header alone must set nothing (it precedes every layer, so a false positive colours the whole file).
const headerOnly = parseGcode('; skirt=1@2.0mm brim=0.0mm\n;LAYER_CHANGE\n;Z:0.2\nG1 X10 Y0 E1\n')
assert.strictEqual(ROLE_OF(headerOnly.layers[0].paths[3]), 1, 'header "; skirt=…" is not a skirt marker')
const meanW = (Ly) => { let s = 0, n = 0; for (const w of Ly.widths) if (w > 0) { s += w; n++ } return n ? s / n : 0 }
const mid = r.layers.length >> 1
const wRel = Math.abs(meanW(g.layers[mid]) - meanW(r.layers[mid])) / meanW(r.layers[mid])
assert.ok(wRel < 0.25, `mid-layer mean width parsed ${meanW(g.layers[mid]).toFixed(3)} vs kernel ${meanW(r.layers[mid]).toFixed(3)} (${(wRel * 100).toFixed(1)}%)`)
console.log(`  ok: round-trip (${g.layers.length} layers, worst layer length delta ${(worst * 100).toFixed(3)}%, mid width delta ${(wRel * 100).toFixed(1)}%)`)

// ── (3) tag mode: exact role recovery ────────────────────────────────────────────────────────────
// Without tags the kernel states a role only where it writes a free-form marker ("; skirt"), so unmarked runs
//  can only fall back to wall — the check above pins the fallback down. With `emit_pe_tags` every run carries
//  ;_EXTRUSION_ROLE, and then the parsed roles must match the kernel's own per-segment roles exactly.
// pe_strip_tags defaults to true (slicer_core.cpp strips them from the final output), so tag mode has to ask to keep them.
const rTag = Module.slice(new Uint8Array(makeBoxSTL(20, 20, 20)), JSON.stringify({ ...params, emit_pe_tags: true, pe_strip_tags: false }), () => {})
assert.ok(!rTag.error, `tag-mode slice error: ${rTag.error}`)
assert.ok(rTag.gcode.includes(';_EXTRUSION_ROLE:'), 'tag mode emits ;_EXTRUSION_ROLE')
const gTag = parseGcode(rTag.gcode, { filamentDiameter: params.filament_diameter })
const histogram = (layers, pick) => {
  const h = {}
  for (const Ly of layers) for (let k = 0; k < Ly.paths.length; k += 8) {
    const role = ROLE_OF(Ly.paths[k + 3]); if (role === 0) continue
    h[role] = (h[role] ?? 0) + pick(Ly, k)
  }
  return h
}
const lenOf = (Ly, k) => Math.hypot(Ly.paths[k + 4] - Ly.paths[k], Ly.paths[k + 5] - Ly.paths[k + 1])
const hParsed = histogram(gTag.layers, lenOf), hKernel = histogram(rTag.layers, lenOf)
for (const role of Object.keys(hKernel)) {
  const a = hParsed[role] ?? 0, b = hKernel[role]
  assert.ok(Math.abs(a - b) / b < 0.02, `role ${role} length parsed ${a.toFixed(1)} vs kernel ${b.toFixed(1)}`)
}
assert.deepStrictEqual(Object.keys(hParsed).sort(), Object.keys(hKernel).sort(), 'tag mode recovers exactly the kernel roles')
console.log(`  ok: tag mode roles ${Object.keys(hKernel).sort((a, b) => a - b).join(',')} recovered exactly`)

// ── (3) a file's own colours and per-tool filament, and Bambu's firmware T opcodes ──────────────────
//  Without filament_mm_by_tool a multi-tool file stayed on the Feature type view (Viewport's switch reads it), and
//  without the palette the Filament view drew it in the session's colours. T1000/T255 are not tool changes.
const bambu = parseGcode(`; filament_colour = #FF0000;#00ff00FF
; filament_colour_type = 0;0
M83
T1000
;LAYER_CHANGE
;Z:0.2
G1 X0 Y0 Z0.2
G1 X10 Y0 E1
T255
T1
G1 X20 Y0 E2
T65535
`)
assert.deepStrictEqual(bambu.stats.tools, [0, 1], 'opcodes above T254 are not tools')
assert.deepStrictEqual(bambu.stats.filament_mm_by_tool, [1, 2], 'filament per tool')
assert.deepStrictEqual(bambu.stats.colors, ['#FF0000', '#00FF00'], 'filament_colour read, alpha dropped, _type ignored')
const toolsOfFile = new Set(); for (let k = 0; k < bambu.layers[0].paths.length; k += 8) toolsOfFile.add(TOOL_OF(bambu.layers[0].paths[k + 3]))
assert.deepStrictEqual([...toolsOfFile].sort(), [0, 1], 'the T255 after T0 leaves the tool at 0 until T1')
// PrusaSlicer: extruder_colour wins per tool, an empty entry falls back to filament_colour.
const prusa = parseGcode('; extruder_colour = "";"#0000FF"\n; filament_colour = #111111;#222222\nG1 X1 E1\n')
assert.deepStrictEqual(prusa.stats.colors, ['#111111', '#0000FF'], 'extruder_colour over filament_colour per tool')
assert.strictEqual(parseGcode('G1 X1 E1\n').stats.colors, undefined, 'no palette stated -> no colors field')
assert.deepStrictEqual(resultToolColors({ colors: ['#FF0000', null] }, ['#AAAAAA', '#BBBBBB', '#CCCCCC']),
  ['#FF0000', '#BBBBBB', '#CCCCCC'], 'file palette first, session fills holes')
// Export round trip: the kernel writes no palette, the export appends one, a file that has one keeps it.
assert.ok(!/filament_colour/.test(r.gcode), 'the kernel G-code states no palette (golden unchanged)')
const exported = withFilamentColours(r.gcode, ['#123456', '#ABCDEF'])
assert.deepStrictEqual(parseGcode(exported).stats.colors, ['#123456', '#ABCDEF'], 'an exported file reads its colours back')
assert.strictEqual(withFilamentColours(exported, ['#000000']), exported, 'a stated palette is kept')
if (r.gcode.includes('; CONFIG_BLOCK_END')) {
  const block = exported.slice(exported.indexOf('; CONFIG_BLOCK_START'), exported.indexOf('; CONFIG_BLOCK_END'))
  assert.ok(block.includes('; filament_colour = #123456;#ABCDEF'), 'the palette sits inside the config block upstream reads')
}
assert.strictEqual(withFilamentColours('G1 X1', ['#123456']), 'G1 X1\n; filament_colour = #123456\n', 'no block -> appended')
console.log('  ok: file palette, per-tool filament, T>254 opcodes, export round trip')

// ── (3) the preview of a slice is its exported G-code read back, in the slice's own frame ─────────────
// A printer whose bed starts at (20, 10) and whose start G-code extrudes a line in front of the bed: the preview has
//  that line as its own first layer, and every model layer lands where the kernel's stream put it.
{
  const start = 'G1 X30 Y5 Z0.3 F3000\nG1 X80 Y5 E5 F1500'
  const framed = { ...params, gcode_role_tags: true, bed_width: 200, bed_depth: 200, bed_origin_x: 20, bed_origin_y: 10, machine_start_gcode: start,
    placeholder_config: JSON.stringify({ machine_start_gcode: start, printable_area: ['20x10', '220x10', '220x210', '20x210'] }) }
  const sliced = Module.slice(new Uint8Array(makeBoxSTL(20, 20, 4)), JSON.stringify(framed), () => {})
  const { layers: preview, stats: previewStats } = previewFromGcode(sliced.gcode, { center: { x: 120, y: 110 }, filamentDiameter: 1.75, layerHeight: 0.2 })
  const extrusionBox = (layer) => {
    const box = [Infinity, -Infinity, Infinity, -Infinity]
    for (let k = 0; k + 8 <= layer.paths.length; k += 8) {
      if (ROLE_OF(layer.paths[k + 3]) === 0) continue
      for (const [x, y] of [[layer.paths[k], layer.paths[k + 1]], [layer.paths[k + 4], layer.paths[k + 5]]]) {
        box[0] = Math.min(box[0], x); box[1] = Math.max(box[1], x); box[2] = Math.min(box[2], y); box[3] = Math.max(box[3], y)
      }
    }
    return box.map(v => Math.round(v * 100) / 100)
  }
  assert.strictEqual(preview.length, sliced.layers.length + 1, 'the start G-code\'s extrusion is a layer of its own before the model\'s')
  assert.deepStrictEqual(extrusionBox(preview[0]), [30 - 120, 80 - 120, 5 - 110, 5 - 110], 'the start line, in the slice frame')
  const kernelTop = sliced.layers.at(-1), previewTop = preview.at(-1)
  assert.ok(Math.abs(kernelTop.z - previewTop.z) < 1e-6, 'the model layers keep their z')
  assert.deepStrictEqual(extrusionBox(previewTop), extrusionBox(kernelTop), 'and their place: the preview and the kernel stream agree')
  assert.ok(previewStats.filament_mm > sliced.stats.filament_mm + 4.9, 'the figures count the start line too (5 mm of it)')
  console.log('  ok: preview read back from the exported G-code, start line included, in the slice frame')
}

// ── (4) CNC dialect detection, modal parser, arcs, canned cycles, encoding & time estimate ───────
{
  assert.strictEqual(detectGcodeDialect('G0 X0\nM3 S12000\nG1 X10 F500\n', { filename: 'part.nc' }), 'cnc')
  assert.strictEqual(detectGcodeDialect('G1 X10 E1.2\n', { filename: 'part.nc', dialect: 'fff' }), 'fff')
  assert.strictEqual(detectGcodeDialect('(M3 in comment)\nG1 X10 Y10 E0.5\n'), 'fff')
  assert.strictEqual(detectGcodeDialect('G21 G90\nM3 S10000\nG1 Z-2 F200\nG1 X20 F600\n'), 'cnc')

  // GRBL without E, descending pocket, modal continuation, ; OP markers, time estimate
  const grbl = [
    'G21 G90 G17',
    'M3 S12000',
    '; OP 0 Facing',
    'G0 X0 Y0 Z5',
    'G1 Z-1 F300',
    'X20 F600',
    'Y20',
    'X0',
    'Y0',
    '; OP 1 Pocket',
    'G0 Z5',
    'G1 Z-2 F300',
    'X10 Y10 F600',
    'G4 P1.5',
    'M5',
  ].join('\n')
  const cnc = parseGcode(grbl, { dialect: 'cnc', rapidRate: 3000 })
  assert.strictEqual(cnc.formatVersion, TOOLPATH_FORMAT_CNC)
  assert.strictEqual(cnc.layers.length, 2, 'two ; OP sections')
  assert.strictEqual(cnc.incompletePreview, false)
  assert.ok(cnc.stats.path_segments > 0, 'cuts without E are recorded as cut segments')
  assert.strictEqual(ROLE_OF(cnc.layers[0].paths[3]), ROLE.TRAVEL, 'G0 is TRAVEL')
  assert.strictEqual(ROLE_OF(cnc.layers[0].paths[8 + 3]), ROLE.PLUNGE, 'pure -Z G1 is PLUNGE')
  assert.strictEqual(ROLE_OF(cnc.layers[0].paths[16 + 3]), ROLE.CUT, 'modal XY move is CUT')
  assert.ok(cnc.stats.timeEstimate.feed_seconds > 0, 'feed time computed')
  assert.ok(cnc.stats.timeEstimate.rapid_seconds > 0, 'rapid time computed from rapidRate')
  assert.ok(Math.abs(cnc.stats.timeEstimate.dwell_seconds - 1.5) < 1e-6, 'dwell time computed')

  // G91 incremental + G20 inches
  const incInch = parseGcode('G20 G91\nM3 S1000\nG1 X1 Y0 F10\n', { dialect: 'cnc' })
  assert.ok(Math.abs(incInch.layers[0].paths[4] - 25.4) < 1e-4, 'G20 scales 1 inch to 25.4 mm')

  // R-form arc vs I/J arc in G17, plus negative R major arc, G18, G19, and helical arc
  const arcR = parseGcode('G21 G90 G17\nM3\nG0 X10 Y0 Z0\nG3 X0 Y10 R10 F500\n', { dialect: 'cnc' })
  const arcIJ = parseGcode('G21 G90 G17\nM3\nG0 X10 Y0 Z0\nG3 X0 Y10 I-10 J0 F500\n', { dialect: 'cnc' })
  assert.strictEqual(arcR.layers[0].paths.length, arcIJ.layers[0].paths.length, 'R-form and IJ-form match segment count')
  const arcNegR = parseGcode('G21 G90 G17\nM3\nG0 X10 Y0\nG3 X0 Y10 R-10 F500\n', { dialect: 'cnc' })
  assert.ok(arcNegR.stats.cut_length_mm > arcR.stats.cut_length_mm * 2, 'negative R produces major arc')
  const arcG18 = parseGcode('G21 G90 G18\nM3\nG0 X10 Y0 Z0\nG2 X0 Y0 Z10 I-10 K0 F500\n', { dialect: 'cnc' })
  assert.ok(arcG18.stats.cut_length_mm > 15, 'G18 XZ arc')
  const arcG19 = parseGcode('G21 G90 G19\nM3\nG0 X0 Y10 Z0\nG3 X0 Y0 Z10 J-10 K0 F500\n', { dialect: 'cnc' })
  assert.ok(arcG19.stats.cut_length_mm > 15, 'G19 YZ arc')
  const helix = parseGcode('G21 G90 G17\nM3\nG0 X10 Y0 Z0\nG3 X10 Y0 Z-5 I-10 J0 F500\n', { dialect: 'cnc' })
  assert.ok(helix.stats.cut_length_mm > 2 * Math.PI * 10, 'full-circle helical arc')

  // Canned cycles G81 / G83 with repeats L, G98/G99, G80
  const drill = parseGcode('G21 G90\nM3\nG0 X0 Y0 Z10\nG98 G83 X5 Y5 Z-6 R2 Q2 L2 F200\nX15 Y5\nG80\n', { dialect: 'cnc' })
  assert.strictEqual(drill.incompletePreview, false)
  assert.ok(drill.stats.path_segments >= 9, 'G83 pecks expanded into plunge segments')

  // Unknown offset & unsupported commands -> incompletePreview diagnostics
  const bad = parseGcode('G21 G90\nG55\nG41 D1\nM98 P100\nG1 X10 F100\n', { dialect: 'cnc' })
  assert.strictEqual(bad.incompletePreview, true)
  assert.ok(bad.diagnostics.some(d => d.type === 'unknown_offset'), 'G55 without offset diagnosed')
  assert.ok(bad.diagnostics.some(d => d.type === 'unsupported_command' && d.code === 'G41'), 'G41 diagnosed')
  assert.ok(bad.diagnostics.some(d => d.type === 'unsupported_command' && d.code === 'M98'), 'M98 diagnosed')

  // Files without ; OP markers grouped by tool change
  const noMarkers = parseGcode('G21 G90\nT1 M6\nM3\nG1 X10 F300\nT2 M6\nG1 X20 F300\n', { dialect: 'cnc', toolChangeSeconds: 10 })
  assert.strictEqual(noMarkers.operations.length, 2, 'grouped by M6 tool change')
  assert.strictEqual(noMarkers.stats.timeEstimate.tool_change_seconds, 20)

  // buildSegmentData CNC mode supports >255 operations (Uint16Array) and detects overflow
  const op300 = encodeRole(ROLE.CUT, 300)
  const segData = buildSegmentData([{ z: 0, paths: Float32Array.from([0, 0, 0, op300, 10, 0, 0, op300]), widths: Float32Array.from([3]) }], 3, { cnc: true })
  assert.strictEqual(segData.formatVersion, TOOLPATH_FORMAT_CNC)
  assert.strictEqual(segData.meta.vTool[0], 300, 'CNC vTool holds >255 operation index')
  assert.strictEqual(segData.encodingOverflow, false)
  const overflowEnc = encodeRole(ROLE.CUT, MAX_CNC_OP_INDEX + 1)
  const ovData = buildSegmentData([{ z: 0, paths: Float32Array.from([0, 0, 0, overflowEnc, 10, 0, 0, overflowEnc]), widths: Float32Array.from([3]) }], 3, { cnc: true })
  assert.strictEqual(ovData.encodingOverflow, true, 'overflow detected')

  console.log('  ok: CNC dialect, modal state, arcs, G81/G83, diagnostics, encoding & time estimate')
}
console.log('gcode_parse: ALL OK')
