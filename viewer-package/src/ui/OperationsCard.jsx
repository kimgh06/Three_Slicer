import React from 'react'
import {
  CNC_OP_TYPES,
  defaultCncSetup,
  defaultCncTool,
  defaultCncOperation,
  allowedToolTypesForOp,
  validateCncOperation,
  cncFeedsPreset,
} from 'three-slicer-viewer/settings'
import { Section, Field } from './Section.jsx'
import NumberField from './NumberField.jsx'

const HAS_STEPDOWN = new Set(['face', 'profile', 'pocket', 'rough3d', 'finishWaterline'])
const HAS_STEPOVER = new Set(['face', 'pocket', 'rough3d', 'finishRaster'])
const HAS_ENTRY = new Set(['profile', 'pocket'])
const HAS_ALLOWANCE = new Set(['face', 'profile', 'pocket', 'rough3d'])

// CNC Operations card: ordered list of operations with full per-op kernel parameters & Feeds/Speeds preset.
export default function OperationsCard({ settings, setSettings, activeOpId, onSelectOp }) {
  const tools = settings?.cnc_tools ?? [defaultCncTool()]
  const ops = settings?.cnc_ops ?? [defaultCncOperation('profile', tools[0].id, 'op_1')]
  const machine = settings?.cnc_machine
  const material = settings?.cnc_setup?.stockMaterial ?? defaultCncSetup().stockMaterial

  const setOps = (next) => {
    setSettings?.(prev => ({ ...prev, cnc_ops: next }))
  }
  const addOp = () => {
    const id = `op_${Date.now()}`
    setOps([...ops, defaultCncOperation('pocket', tools[0].id, id)])
  }
  const updateOp = (idx, patch) => {
    setOps(ops.map((op, i) => {
      if (i !== idx) return op
      return { ...op, ...patch }
    }))
  }
  const applyPreset = (idx, op, tool) => {
    const p = cncFeedsPreset(material, tool)
    const patch = { feed: p.feed, plunge: p.plunge, rpm: p.rpm }
    if (HAS_STEPDOWN.has(op.type)) patch.stepdown = p.stepdown
    if (HAS_STEPOVER.has(op.type)) patch.stepover = p.stepover
    updateOp(idx, patch)
  }
  const moveOp = (idx, dir) => {
    const nextIdx = idx + dir
    if (nextIdx < 0 || nextIdx >= ops.length) return
    const copy = ops.slice()
    const item = copy[idx]
    copy[idx] = copy[nextIdx]
    copy[nextIdx] = item
    setOps(copy)
  }
  const removeOp = (idx) => {
    setOps(ops.filter((_, i) => i !== idx))
  }
  const dupOp = (idx) => {
    const src = ops[idx]
    if (!src) return
    const cloned = { ...src, id: `op_${Date.now()}_${idx}` }
    if (Array.isArray(src.tabs)) cloned.tabs = src.tabs.slice()
    const copy = ops.slice()
    copy.splice(idx + 1, 0, cloned)
    setOps(copy)
  }

  return (
    <Section
      title="Operations"
      count={ops.length}
      testId="operations-card"
      actions={<button type="button" onClick={addOp} title="Add operation" data-testid="cnc-add-op">+</button>}
    >
      {ops.map((op, idx) => {
        const allowedTypes = allowedToolTypesForOp(op.type)
        const compatibleTools = tools.filter(t => allowedTypes.includes(t.type))
        const tool = tools.find(t => t.id === op.toolId) ?? null
        const errors = validateCncOperation(op, tool, machine)
        const isActive = activeOpId === op.id
        let rowClass = 'cnc-op-row'
        if (isActive) rowClass = 'cnc-op-row active'
        return (
          <div
            key={op.id}
            className={rowClass}
            onClick={() => onSelectOp?.(op.id)}
          >
            <Field label={`${idx + 1}. ${op.type}`}>
              <input
                type="checkbox"
                checked={op.enabled}
                onChange={e => updateOp(idx, { enabled: e.target.checked })}
              />
              <select
                value={op.type}
                data-testid={`cnc-op-type-${idx}`}
                onChange={e => updateOp(idx, { type: e.target.value })}
              >
                {CNC_OP_TYPES.map(ot => (
                  <option key={ot} value={ot}>{ot}</option>
                ))}
              </select>
              <button type="button" onClick={() => moveOp(idx, -1)} disabled={idx === 0}>↑</button>
              <button type="button" onClick={() => moveOp(idx, 1)} disabled={idx === ops.length - 1}>↓</button>
              <button type="button" data-testid={`cnc-op-dup-${idx}`} onClick={() => dupOp(idx)} title="Duplicate operation">⎘</button>
              <button type="button" onClick={() => removeOp(idx)}>x</button>
            </Field>
            <Field label="Tool">
              <select
                value={op.toolId}
                onChange={e => updateOp(idx, { toolId: e.target.value })}
              >
                {compatibleTools.map(t => (
                  <option key={t.id} value={t.id}>T{t.number} ({t.diameter}mm {t.type})</option>
                ))}
              </select>
              <button
                type="button"
                data-testid={`cnc-op-preset-${idx}`}
                onClick={() => applyPreset(idx, op, tool)}
                title={`Apply ${material} Feeds & Speeds preset`}
              >
                Preset
              </button>
            </Field>
            <Field label="Top / Bottom Z">
              <NumberField value={op.topHeight ?? 0} step={0.5} onCommit={v => updateOp(idx, { topHeight: v })} />
              {op.bottomHeight == null && (
                <button type="button" onClick={() => updateOp(idx, { bottomHeight: -5 })} title="Auto full depth (click to set fixed Z)">Auto</button>
              )}
              {op.bottomHeight != null && (
                <>
                  <NumberField value={op.bottomHeight} step={0.5} onCommit={v => updateOp(idx, { bottomHeight: v })} />
                  <button type="button" onClick={() => updateOp(idx, { bottomHeight: null })} title="Reset to auto full depth">A</button>
                </>
              )}
            </Field>
            {(HAS_STEPDOWN.has(op.type) || HAS_STEPOVER.has(op.type)) && (
              <Field label="Stepdown / over">
                {HAS_STEPDOWN.has(op.type) && (
                  <NumberField
                    value={op.stepdown ?? 1.5}
                    step={0.25}
                    testId={`cnc-op-stepdown-${idx}`}
                    onCommit={v => updateOp(idx, { stepdown: Math.max(0.1, v) })}
                  />
                )}
                {HAS_STEPOVER.has(op.type) && (
                  <NumberField
                    value={op.stepover ?? 2.4}
                    step={0.2}
                    testId={`cnc-op-stepover-${idx}`}
                    onCommit={v => updateOp(idx, { stepover: Math.max(0.1, v) })}
                  />
                )}
              </Field>
            )}
            {op.type === 'profile' && (
              <>
                <Field label="Side">
                  <select value={op.side ?? 'outside'} onChange={e => updateOp(idx, { side: e.target.value })}>
                    <option value="outside">outside</option>
                    <option value="inside">inside</option>
                  </select>
                </Field>
                <Field label="Cut mode">
                  <select value={op.cutMode ?? 'climb'} onChange={e => updateOp(idx, { cutMode: e.target.value })}>
                    <option value="climb">climb</option>
                    <option value="conventional">conventional</option>
                  </select>
                </Field>
                <Field label="Lead R (mm)">
                  <NumberField
                    value={op.leadRadius ?? 0}
                    step={0.5}
                    onCommit={v => updateOp(idx, { leadRadius: Math.max(0, v) })}
                  />
                </Field>
                <Field label="Spring pass" as="label">
                  <input
                    type="checkbox"
                    checked={Boolean(op.finishPass)}
                    onChange={e => updateOp(idx, { finishPass: e.target.checked })}
                  />
                </Field>
                <Field label="Auto tabs">
                  <NumberField
                    value={op.autoTabCount ?? 0}
                    step={1}
                    testId={`cnc-op-tabs-${idx}`}
                    onCommit={v => updateOp(idx, { autoTabCount: Math.max(0, Math.min(16, Math.round(v))) })}
                  />
                  <button
                    type="button"
                    onClick={() => updateOp(idx, { autoTabCount: 4, autoTabWidth: 5, autoTabHeight: 2 })}
                    title="Place 4 evenly spaced holding tabs"
                  >
                    4 tabs
                  </button>
                </Field>
              </>
            )}
            {op.type === 'pocket' && (
              <Field label="Pattern">
                <select value={op.pattern ?? 'offset'} onChange={e => updateOp(idx, { pattern: e.target.value })}>
                  <option value="offset">offset</option>
                  <option value="zigzag">zigzag</option>
                </select>
              </Field>
            )}
            {HAS_ENTRY.has(op.type) && (
              <Field label="Entry">
                <select value={op.entryMode ?? 'plunge'} onChange={e => updateOp(idx, { entryMode: e.target.value })}>
                  <option value="plunge">plunge</option>
                  <option value="ramp">ramp</option>
                  <option value="helix">helix</option>
                </select>
              </Field>
            )}
            {op.type === 'finishRaster' && (
              <Field label="Angle (deg)">
                <NumberField value={op.angle ?? 0} step={15} onCommit={v => updateOp(idx, { angle: v })} />
              </Field>
            )}
            {op.type === 'drill' && (
              <Field label="Peck (mm)">
                <NumberField value={op.peckDepth ?? 2} step={0.5} onCommit={v => updateOp(idx, { peckDepth: Math.max(0, v) })} />
              </Field>
            )}
            {HAS_ALLOWANCE.has(op.type) && (
              <Field label="Stock to leave">
                <NumberField value={op.radialAllowance ?? 0} step={0.1} onCommit={v => updateOp(idx, { radialAllowance: Math.max(0, v) })} />
                <NumberField value={op.axialAllowance ?? 0} step={0.1} onCommit={v => updateOp(idx, { axialAllowance: Math.max(0, v) })} />
              </Field>
            )}
            <Field label="Feed / Plunge">
              <NumberField value={op.feed ?? 800} step={50} testId={`cnc-op-feed-${idx}`} onCommit={v => updateOp(idx, { feed: Math.max(1, v) })} />
              <NumberField value={op.plunge ?? 250} step={25} onCommit={v => updateOp(idx, { plunge: Math.max(1, v) })} />
            </Field>
            <Field label="RPM">
              <NumberField value={op.rpm ?? 12000} step={500} testId={`cnc-op-rpm-${idx}`} onCommit={v => updateOp(idx, { rpm: Math.max(0, v) })} />
            </Field>
            {errors.length > 0 && (
              <div className="cnc-validation-warn">{errors[0]}</div>
            )}
          </div>
        )
      })}
    </Section>
  )
}
