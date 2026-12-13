// CNC export packaging: ordered multi-tool ZIP + job manifest + round-trip verification.
// Zero ternary operators per repository rules.

import { zipSync, strToU8 } from 'three/examples/jsm/libs/fflate.module.js'
import { parseCncGcode } from './cnc_gcode_parse.js'

export function buildCncJobManifest(result, setup, tools, machine) {
  const toolByNum = new Map((tools ?? []).map(t => [t.number, t]))
  const files = (result?.files ?? []).map((f, idx) => {
    const tool = toolByNum.get(f.toolNumber) ?? null
    return {
      order: idx + 1,
      name: f.name,
      toolNumber: f.toolNumber ?? null,
      tool,
      opIndices: f.opIndices ?? [],
      requiresManualReReference: idx > 0 && !(machine?.supportsM6),
    }
  })
  return {
    schemaVersion: 1,
    dialect: machine?.dialect ?? 'grbl',
    supportsM6: Boolean(machine?.supportsM6),
    wcsXY: setup?.wcsXY ?? 'front-left',
    wcsZFace: setup?.wcsZFace ?? 'top',
    wcsMcsOffset: setup?.wcsMcsOffset ?? null,
    validationStatus: result?.validationStatus ?? 'incomplete',
    files,
    operatorNote: 'Verify work origin (WCS), tool stickout, and clamping before running any exported NC file.',
  }
}

/**
 * Reparse serialized NC output to verify no unsupported/invalid commands survived post-processing.
 */
export function verifyExportedNcRoundTrip(gcode, opts = {}) {
  const parsed = parseCncGcode(gcode, { ...opts, dialect: 'cnc' })
  const unsupported = parsed.diagnostics.filter(d => d.type === 'unsupported_command')
  const ok = !parsed.incompletePreview && unsupported.length === 0 && parsed.stats.path_segments > 0
  return { ok, parsed, unsupported }
}

/**
 * Package validated CNC kernel output for export.
 * Single-file jobs return `{ kind: 'single', filename, bytes }`.
 * Multi-file jobs return `{ kind: 'zip', filename, bytes, manifest }`.
 */
export function packageCncExport(result, setup, tools, machine) {
  if (!result || !result.valid) {
    throw new Error('CNC export blocked: toolpaths are missing or failed safety validation')
  }
  const files = result.files ?? []
  if (files.length === 0) {
    throw new Error('CNC export blocked: no NC files produced')
  }
  for (const f of files) {
    const check = verifyExportedNcRoundTrip(f.gcode, { rapidRate: machine?.rapidRate })
    if (!check.ok) {
      throw new Error(`CNC_UNSUPPORTED_COMMAND: round-trip check failed on ${f.name}`)
    }
  }
  if (files.length === 1) {
    return {
      kind: 'single',
      filename: files[0].name,
      bytes: strToU8(files[0].gcode),
    }
  }
  const manifest = buildCncJobManifest(result, setup, tools, machine)
  const zipEntries = {
    'manifest.json': strToU8(JSON.stringify(manifest, null, 2) + '\n'),
  }
  for (const f of files) {
    zipEntries[f.name] = strToU8(f.gcode)
  }
  return {
    kind: 'zip',
    filename: 'cnc_job.zip',
    bytes: zipSync(zipEntries, { level: 3 }),
    manifest,
  }
}
