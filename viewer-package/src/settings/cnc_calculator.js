// CNC cutting speed (Vc) / chipload (fz) calculator and JSON tool library serialization.
// Zero ternary operators per repository rules.

import { defaultCncTool } from './cnc_settings.js'

export const DEFAULT_VC_BY_MATERIAL = Object.freeze({
  plywood_mdf: 180,
  acrylic: 120,
  pom_delrin: 150,
  aluminum_6061: 90,
})

/**
 * Compute spindle RPM (clamped to [1000, 24000]) and cutting feed (mm/min) from Vc (m/min) and fz (mm/tooth).
 */
export function computeCncFeeds({ diameter, flutes = 2, vc = 100, fz = 0.03 } = {}) {
  const d = Math.max(0.1, Number(diameter) || 6)
  const f = Math.max(1, Number(flutes) || 2)
  const cuttingSpeed = Math.max(1, Number(vc) || 100)
  const chipload = Math.max(0.001, Number(fz) || 0.03)
  const rawRpm = Math.round((1000 * cuttingSpeed) / (Math.PI * d))
  const rpm = Math.max(1000, Math.min(24000, rawRpm))
  const feed = Math.round(rpm * f * chipload)
  return { rpm, feed }
}

/**
 * Serialize a CNC tool library array to formatted JSON.
 */
export function serializeToolLibrary(tools) {
  let list = []
  if (Array.isArray(tools)) list = tools
  return JSON.stringify({ schemaVersion: 1, tools: list }, null, 2)
}

/**
 * Parse a CNC tool library JSON string (supports `{ tools: [...] }` or a bare array).
 */
export function parseToolLibrary(jsonText) {
  if (typeof jsonText !== 'string' || !jsonText.trim()) {
    throw new Error('Tool library JSON is empty')
  }
  const parsed = JSON.parse(jsonText)
  let rawList = null
  if (Array.isArray(parsed)) {
    rawList = parsed
  } else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.tools)) {
    rawList = parsed.tools
  }
  if (!rawList) {
    throw new Error('Invalid tool library JSON: expected a tools array')
  }
  const tools = []
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i]
    if (!item || typeof item !== 'object') continue
    tools.push(defaultCncTool({
      id: item.id ?? `tool_${i + 1}`,
      number: item.number ?? i + 1,
      ...item,
    }))
  }
  return tools
}
