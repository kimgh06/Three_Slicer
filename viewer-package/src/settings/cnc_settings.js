// CNC machine, setup, tool, and operation settings helpers, validation, omission, and dependency keys.

export const CNC_SCHEMA_VERSION = 1

export const CNC_TOOL_TYPES = Object.freeze(['flat', 'ball', 'bull', 'vbit', 'drill'])
export const CNC_OP_TYPES = Object.freeze([
  'face', 'profile', 'pocket', 'drill', 'rough3d', 'finishRaster', 'finishWaterline',
])

const OP_FIELDS = {
  face: ['id', 'enabled', 'type', 'toolId', 'topHeight', 'bottomHeight', 'stepdown', 'stepover', 'feed', 'plunge', 'rpm', 'axialAllowance', 'tolerance'],
  profile: ['id', 'enabled', 'type', 'toolId', 'region', 'side', 'direction', 'cutMode', 'finishPass', 'leadRadius', 'topHeight', 'bottomHeight', 'stepdown', 'feed', 'plunge', 'rpm', 'entryMode', 'radialAllowance', 'axialAllowance', 'tabs', 'autoTabCount', 'autoTabWidth', 'autoTabHeight', 'tolerance'],
  pocket: ['id', 'enabled', 'type', 'toolId', 'region', 'pattern', 'topHeight', 'bottomHeight', 'stepdown', 'stepover', 'feed', 'plunge', 'rpm', 'entryMode', 'radialAllowance', 'axialAllowance', 'tolerance'],
  drill: ['id', 'enabled', 'type', 'toolId', 'region', 'topHeight', 'bottomHeight', 'peckDepth', 'plunge', 'rpm'],
  rough3d: ['id', 'enabled', 'type', 'toolId', 'region', 'topHeight', 'bottomHeight', 'stepdown', 'stepover', 'feed', 'plunge', 'rpm', 'radialAllowance', 'axialAllowance', 'tolerance'],
  finishRaster: ['id', 'enabled', 'type', 'toolId', 'region', 'topHeight', 'bottomHeight', 'stepover', 'angle', 'feed', 'plunge', 'rpm', 'tolerance'],
  finishWaterline: ['id', 'enabled', 'type', 'toolId', 'region', 'topHeight', 'bottomHeight', 'stepdown', 'feed', 'plunge', 'rpm', 'tolerance'],
}

const ALLOWED_TOOL_TYPES_BY_OP = {
  face: ['flat', 'bull'],
  profile: ['flat', 'bull', 'ball'],
  pocket: ['flat', 'bull', 'ball'],
  drill: ['drill'],
  rough3d: ['flat', 'bull', 'ball'],
  finishRaster: ['ball', 'bull', 'flat', 'vbit'],
  finishWaterline: ['ball', 'bull', 'flat', 'vbit'],
}

export function defaultCncMachine() {
  return {
    dialect: 'grbl',
    units: 'mm',
    travelMin: [0, 0, -100],
    travelMax: [300, 300, 0],
    rapidRate: 3000,
    maxFeed: 3000,
    minRpm: 1000,
    maxRpm: 24000,
    supportsM6: false,
    toolChangeSeconds: 30,
    spindleDwellSeconds: 1.5,
    startGcode: '',
    endGcode: '',
  }
}

export function defaultCncSetup() {
  return {
    stockMode: 'margin',
    stockMargin: 2,
    stockMargins: { left: 2, right: 2, front: 2, back: 2, top: 2, bottom: 0 },
    stockMaterial: 'aluminum_6061',
    wcsXY: 'front-left',
    wcsZFace: 'top',
    wcsMcsOffset: null,
    clearanceHeight: 10,
    retractHeight: 5,
    feedHeight: 2,
    sacrificialDepth: 0,
    stockOpacity: 0.2,
    showStock: true,
    tolerance: 0.02,
    fixtures: [],
  }
}

export function defaultCncTool(overrides = {}) {
  return {
    id: overrides.id ?? 'tool_1',
    number: overrides.number ?? 1,
    name: overrides.name ?? '6mm Flat End Mill',
    type: overrides.type ?? 'flat',
    diameter: overrides.diameter ?? 6,
    flutes: overrides.flutes ?? 2,
    fluteLength: overrides.fluteLength ?? 20,
    exposedLength: overrides.exposedLength ?? 32,
    shankDiameter: overrides.shankDiameter ?? 6,
    holderDiameter: overrides.holderDiameter ?? 20,
    holderLength: overrides.holderLength ?? 25,
    cornerRadius: overrides.cornerRadius ?? 0,
    vAngle: overrides.vAngle ?? 90,
    centerCutting: overrides.centerCutting ?? true,
  }
}

export function defaultCncOperation(type = 'pocket', toolId = 'tool_1', id = 'op_1') {
  let defaultBottom = null
  if (type === 'face') defaultBottom = -1
  const base = {
    id,
    enabled: true,
    type,
    toolId,
    region: { kind: 'whole' },
    topHeight: 0,
    bottomHeight: defaultBottom,
    feed: 800,
    plunge: 250,
    rpm: 12000,
    tolerance: 0.02,
  }
  if (type === 'face' || type === 'pocket' || type === 'rough3d') {
    base.stepdown = 1.5
    base.stepover = 2.4
  } else if (type === 'profile' || type === 'finishWaterline') {
    base.stepdown = 1.5
  } else if (type === 'finishRaster') {
    base.stepover = 0.5
    base.angle = 0
  } else if (type === 'drill') {
    base.peckDepth = 2
  }
  if (type === 'profile') {
    base.side = 'outside'
    base.entryMode = 'plunge'
    base.tabs = []
  }
  if (type === 'pocket') {
    base.pattern = 'offset'
    base.entryMode = 'plunge'
  }
  return base
}

export function deriveCncParams(settings) {
  const m = settings?.cnc_machine ?? defaultCncMachine()
  const tMin = m.travelMin ?? [0, 0, -100]
  const tMax = m.travelMax ?? [300, 300, 0]
  return {
    dialect: m.dialect ?? 'grbl',
    units: m.units ?? 'mm',
    travel_x: Math.max(10, Number(tMax[0]) - Number(tMin[0])),
    travel_y: Math.max(10, Number(tMax[1]) - Number(tMin[1])),
    travel_z: Math.max(10, Number(tMax[2]) - Number(tMin[2])),
    rapid_rate: Number(m.rapidRate) || 3000,
    supports_m6: Boolean(m.supportsM6),
  }
}

export function allowedToolTypesForOp(opType) {
  return ALLOWED_TOOL_TYPES_BY_OP[opType] ?? []
}

export function validateCncTool(tool) {
  const errors = []
  if (!tool || !CNC_TOOL_TYPES.includes(tool.type)) {
    errors.push('Invalid tool type')
    return errors
  }
  if (!Number.isFinite(tool.number) || tool.number < 0 || !Number.isInteger(tool.number)) {
    errors.push('Tool number must be a non-negative integer')
  }
  if (!Number.isFinite(tool.diameter) || tool.diameter <= 0) {
    errors.push('Cutting diameter must be > 0')
  }
  if (!Number.isFinite(tool.fluteLength) || tool.fluteLength <= 0) {
    errors.push('Flute length must be > 0')
  }
  if (!Number.isFinite(tool.exposedLength) || tool.exposedLength < tool.fluteLength) {
    errors.push('Exposed length must be >= flute length')
  }
  if (!Number.isFinite(tool.shankDiameter) || tool.shankDiameter <= 0) {
    errors.push('Shank diameter must be > 0')
  }
  if (tool.type === 'bull') {
    if (!Number.isFinite(tool.cornerRadius) || tool.cornerRadius <= 0 || tool.cornerRadius >= tool.diameter / 2) {
      errors.push('Bull-nose corner radius must be in (0, diameter / 2)')
    }
  }
  if (tool.type === 'vbit') {
    if (!Number.isFinite(tool.vAngle) || tool.vAngle <= 0 || tool.vAngle >= 180) {
      errors.push('V-bit angle must be in (0, 180) degrees')
    }
  }
  return errors
}

export function validateCncOperation(op, tool, machine) {
  const errors = []
  if (!op || !CNC_OP_TYPES.includes(op.type)) {
    errors.push('Invalid operation type')
    return errors
  }
  if (!tool) {
    errors.push('CNC_TOOL_MISSING: Operation references a missing tool')
    return errors
  }
  const allowedTools = allowedToolTypesForOp(op.type)
  if (!allowedTools.includes(tool.type)) {
    errors.push(`Tool type "${tool.type}" is not supported for operation "${op.type}"`)
  }
  const hasTop = op.topHeight != null
  const hasBot = op.bottomHeight != null
  if ((hasTop && !Number.isFinite(op.topHeight)) || (hasBot && !Number.isFinite(op.bottomHeight)) || (hasTop && hasBot && op.topHeight < op.bottomHeight)) {
    errors.push('topHeight must be >= bottomHeight')
  }
  if (!Number.isFinite(op.rpm) || op.rpm < 0) {
    errors.push('RPM must be finite and non-negative')
  } else if (machine && (op.rpm < machine.minRpm || op.rpm > machine.maxRpm)) {
    errors.push(`RPM ${op.rpm} is outside machine range [${machine.minRpm}, ${machine.maxRpm}]`)
  }
  if (op.type !== 'drill') {
    if (!Number.isFinite(op.feed) || op.feed <= 0) errors.push('Cutting feed must be > 0')
    else if (machine && op.feed > machine.maxFeed) errors.push(`Feed ${op.feed} exceeds machine maxFeed ${machine.maxFeed}`)
  }
  if (op.plunge !== undefined && (!Number.isFinite(op.plunge) || op.plunge <= 0)) {
    errors.push('Plunge feed must be > 0')
  }
  if (op.stepdown !== undefined && (!Number.isFinite(op.stepdown) || op.stepdown <= 0)) {
    errors.push('Stepdown must be > 0')
  }
  if (op.stepover !== undefined && (!Number.isFinite(op.stepover) || op.stepover <= 0 || op.stepover > tool.diameter + 1e-6)) {
    errors.push('Stepover must be in (0, tool.diameter]')
  }
  return errors
}

/** Serialize an operation using the omission rule: only fields applicable to `op.type` are emitted. */
export function serializeCncOperation(op) {
  const allowed = OP_FIELDS[op?.type]
  if (!allowed) return null
  const out = {}
  for (const key of allowed) {
    if (op[key] !== undefined) out[key] = op[key]
  }
  return out
}

/**
 * Compute a versioned dependency key per operation. Editing operation i invalidates i and all later
 * enabled operations; changing tool, setup, stock, WCS, or machine invalidates affected operations.
 */
export function cncOperationDependencyKeys(ops, setup, tools, machine, meshRevision = '0') {
  const toolById = new Map((tools ?? []).map(t => [t.id, t]))
  const baseKey = JSON.stringify({
    v: CNC_SCHEMA_VERSION,
    meshRevision,
    machine,
    setup,
  })
  const keys = []
  let prefixHash = baseKey
  for (let i = 0; i < (ops ?? []).length; i++) {
    const op = ops[i]
    const tool = toolById.get(op.toolId) ?? null
    const opPayload = JSON.stringify({ op: serializeCncOperation(op), tool })
    if (op.enabled) {
      prefixHash = `${prefixHash}|${i}:${opPayload}`
      keys.push(prefixHash)
    } else {
      keys.push(`${prefixHash}|disabled:${i}:${opPayload}`)
    }
  }
  return keys
}
