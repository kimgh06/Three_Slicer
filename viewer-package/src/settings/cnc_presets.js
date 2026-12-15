// Material x Tool Feeds & Speeds presets for desktop 3-axis CNC milling.
// Zero ternary operators per repository rules.

export const CNC_MATERIALS = Object.freeze([
  { id: 'plywood_mdf', label: 'Plywood / MDF' },
  { id: 'acrylic', label: 'Acrylic (PMMA)' },
  { id: 'pom_delrin', label: 'POM / Delrin' },
  { id: 'aluminum_6061', label: 'Aluminum 6061' },
])

const MATERIAL_BASE = {
  plywood_mdf:   { rpm: 16000, feedPerMm: 220, plungeRatio: 0.35, stepdownRatio: 0.50, stepoverRatio: 0.45 },
  acrylic:       { rpm: 14000, feedPerMm: 160, plungeRatio: 0.30, stepdownRatio: 0.35, stepoverRatio: 0.40 },
  pom_delrin:    { rpm: 14000, feedPerMm: 180, plungeRatio: 0.30, stepdownRatio: 0.40, stepoverRatio: 0.40 },
  aluminum_6061: { rpm: 12000, feedPerMm: 110, plungeRatio: 0.25, stepdownRatio: 0.20, stepoverRatio: 0.35 },
}

const DIAGNOSTIC_HINTS = {
  CNC_DEPTH_EXCEEDS_FLUTE: 'Increase tool Flute len or raise operation Bottom Z.',
  CNC_STOCK_TOO_SMALL: 'Increase Stock Margin so stock bounds contain the model.',
  CNC_FIXTURE_COLLISION: 'Raise Clearance/Retract Z or move fixture exclusion box.',
  CNC_OUT_OF_ENVELOPE: 'Reduce part size or verify machine travel / WCS offset.',
  CNC_TOOL_MISSING: 'Assign a valid tool from the Tools card.',
  CNC_UNSAFE_TRANSFER: 'Ensure Clearance Z >= Retract Z >= Top Z >= Bottom Z.',
  CNC_WCS_UNVERIFIED: 'Confirm physical WCS-to-MCS offset on the controller before running.',
  CNC_WORKHOLDING_UNVERIFIED: 'Add holding tabs or fixture clamps to secure the cut part.',
  CNC_SPOILBOARD_UNVERIFIED: 'Set sacrificial spoilboard depth or raise Bottom Z above stock bottom.',
  CNC_NON_CENTER_PLUNGE: 'Use ramp or helix entry for non-center-cutting tools.',
  CNC_HOLDER_COLLISION: 'Increase Exposed len or raise Bottom Z so the tool holder clears stock.',
  CNC_SHANK_COLLISION: 'Increase Flute len or use a reduced-shank / equal-diameter tool.',
  CNC_GOUGE_DETECTED: 'Check axial allowance and tool radius against part geometry.',
}

/**
 * Compute conservative desktop-CNC Feeds & Speeds for a given material and tool diameter.
 */
export function cncFeedsPreset(materialId, tool) {
  const base = MATERIAL_BASE[materialId] ?? MATERIAL_BASE.aluminum_6061
  const dia = Math.max(1, Number(tool?.diameter) || 6)
  const feed = Math.round(Math.min(2400, Math.max(120, base.feedPerMm * Math.sqrt(dia) * 2.2)) / 10) * 10
  const plunge = Math.round(Math.max(60, feed * base.plungeRatio) / 10) * 10
  const stepdown = Math.max(0.25, Math.round(dia * base.stepdownRatio * 4) / 4)
  const stepover = Math.max(0.2, Math.round(dia * base.stepoverRatio * 10) / 10)
  return {
    rpm: base.rpm,
    feed,
    plunge,
    stepdown,
    stepover,
  }
}

/** Human-readable remediation hint for a CNC diagnostic code. */
export function cncDiagnosticHint(code) {
  return DIAGNOSTIC_HINTS[code] ?? ''
}
