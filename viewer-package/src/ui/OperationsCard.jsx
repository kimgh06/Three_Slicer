import React from 'react'
import {
  CNC_OP_TYPES,
  defaultCncTool,
  defaultCncOperation,
  allowedToolTypesForOp,
  validateCncOperation,
} from 'three-slicer-viewer/settings'
import { Section, Field } from './Section.jsx'
import NumberField from './NumberField.jsx'

// CNC Operations card: ordered list of operations (add, reorder, enable, edit, validate).
export default function OperationsCard({ settings, setSettings, activeOpId, onSelectOp }) {
  const tools = settings?.cnc_tools ?? [defaultCncTool()]
  const ops = settings?.cnc_ops ?? [defaultCncOperation('profile', tools[0].id, 'op_1')]
  const machine = settings?.cnc_machine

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

  return (
    <Section
      title="Operations"
      count={ops.length}
      testId="operations-card"
      actions={<button type="button" onClick={addOp} title="Add operation">+</button>}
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
                onChange={e => updateOp(idx, { type: e.target.value })}
              >
                {CNC_OP_TYPES.map(ot => (
                  <option key={ot} value={ot}>{ot}</option>
                ))}
              </select>
              <button type="button" onClick={() => moveOp(idx, -1)} disabled={idx === 0}>↑</button>
              <button type="button" onClick={() => moveOp(idx, 1)} disabled={idx === ops.length - 1}>↓</button>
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
            <Field label="Feed / RPM">
              <NumberField value={op.feed ?? 800} step={50} onCommit={v => updateOp(idx, { feed: Math.max(1, v) })} />
              <NumberField value={op.rpm ?? 12000} step={500} onCommit={v => updateOp(idx, { rpm: Math.max(0, v) })} />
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
