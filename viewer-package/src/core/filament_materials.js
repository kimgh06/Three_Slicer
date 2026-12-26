// Filament visual material presets for Prepare (Three.js PBR) and Preview (custom toolpath shader).
//
// Single owner of the material classification and shading parameters so both screens agree on how each
// filament type looks (PLA, Matte, Silk, PETG, Translucent, Carbon Fiber, Metallic). Derived from the
// existing `filament_type` and `filament_settings_id` settings — no extra schema keys required.

export const FILAMENT_MATERIAL_PRESETS = Object.freeze({
  pla: Object.freeze({
    key: 'pla',
    roughness: 0.55,
    metalness: 0.05,
    clearcoat: 0.0,
    clearcoatRoughness: 0.4,
    sheen: 0.0,
    anisotropy: 0.0,
    fresnel: 0.0,
    opacity: 1.0,
  }),
  matte: Object.freeze({
    key: 'matte',
    roughness: 0.90,
    metalness: 0.0,
    clearcoat: 0.0,
    clearcoatRoughness: 0.8,
    sheen: 0.0,
    anisotropy: 0.0,
    fresnel: 0.0,
    opacity: 1.0,
  }),
  silk: Object.freeze({
    key: 'silk',
    roughness: 0.25,
    metalness: 0.45,
    clearcoat: 0.6,
    clearcoatRoughness: 0.2,
    sheen: 0.35,
    anisotropy: 0.85,
    fresnel: 0.25,
    opacity: 1.0,
  }),
  petg: Object.freeze({
    key: 'petg',
    roughness: 0.22,
    metalness: 0.05,
    clearcoat: 0.85,
    clearcoatRoughness: 0.12,
    sheen: 0.0,
    anisotropy: 0.0,
    fresnel: 0.35,
    opacity: 1.0,
  }),
  translucent: Object.freeze({
    key: 'translucent',
    roughness: 0.18,
    metalness: 0.02,
    clearcoat: 0.9,
    clearcoatRoughness: 0.08,
    sheen: 0.0,
    anisotropy: 0.0,
    fresnel: 0.65,
    opacity: 0.72,
  }),
  cf: Object.freeze({
    key: 'cf',
    roughness: 0.88,
    metalness: 0.12,
    clearcoat: 0.0,
    clearcoatRoughness: 0.8,
    sheen: 0.15,
    anisotropy: 0.2,
    fresnel: 0.0,
    opacity: 1.0,
  }),
  metallic: Object.freeze({
    key: 'metallic',
    roughness: 0.28,
    metalness: 0.82,
    clearcoat: 0.25,
    clearcoatRoughness: 0.2,
    sheen: 0.0,
    anisotropy: 0.15,
    fresnel: 0.2,
    opacity: 1.0,
  }),
})

const MATERIAL_RULES = [
  { pattern: /\b(translucent|transparent|clear)\b/, key: 'translucent' },
  { pattern: /\bsilk\b/, key: 'silk' },
  { pattern: /\bmatte\b/, key: 'matte' },
  { pattern: /(-cf\b|-gf\b|\bcarbon\b|\bcf\b|\bglass\s*fiber\b)/, key: 'cf' },
  { pattern: /\b(metallic|metal|bronze|copper|steel)\b/, key: 'metallic' },
  { pattern: /\bpetg\b/, key: 'petg' },
]

/** Classify a filament slot from its `filament_type` and optional `filament_settings_id` label. */
export function classifyFilamentMaterial(filamentType, filamentName = '') {
  const combined = `${String(filamentType ?? '')} ${String(filamentName ?? '')}`.toLowerCase()
  for (const rule of MATERIAL_RULES) {
    if (rule.pattern.test(combined)) return FILAMENT_MATERIAL_PRESETS[rule.key]
  }
  return FILAMENT_MATERIAL_PRESETS.pla
}

/** Pack a material preset into [roughness, metalness, anisotropy, fresnel] for the Preview GPU shader uniform. */
export function packToolMaterialVec4(preset) {
  const m = preset ?? FILAMENT_MATERIAL_PRESETS.pla
  return [m.roughness, m.metalness, m.anisotropy, m.fresnel]
}

/** Derive per-slot material presets from a settings map (`filament_type` + `filament_settings_id`). */
export function filamentMaterialsFromSettings(settings, slotCount = 0) {
  const rawTypes = settings?.filament_type
  const rawNames = settings?.filament_settings_id
  let types = []
  if (Array.isArray(rawTypes)) types = rawTypes
  else if (typeof rawTypes === 'string' && rawTypes) types = [rawTypes]
  let names = []
  if (Array.isArray(rawNames)) names = rawNames
  else if (typeof rawNames === 'string' && rawNames) names = [rawNames]
  const count = Math.max(slotCount, types.length, names.length, 1)
  const out = []
  for (let i = 0; i < count; i++) {
    out.push(classifyFilamentMaterial(types[i] ?? types[0], names[i] ?? ''))
  }
  return out
}
