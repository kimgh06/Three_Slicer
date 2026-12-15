import React, { useRef, useState } from 'react'
import {
  CNC_TOOL_TYPES,
  DEFAULT_VC_BY_MATERIAL,
  computeCncFeeds,
  defaultCncSetup,
  defaultCncTool,
  parseToolLibrary,
  serializeToolLibrary,
  validateCncTool,
} from 'three-slicer-viewer/settings'
import { Section, Field } from './Section.jsx'
import NumberField from './NumberField.jsx'

const TOOL_ICON = {
  flat: '[|]',
  ball: '(U)',
  bull: '(_)',
  vbit: '\\/',
  drill: '<|>',
}

// CNC Tool library card: numbered tools, type, diameter, flutes, flute/exposed length, shank, tip geometry, Vc/fz calculator & JSON library I/O.
export default function ToolCard({ settings, setSettings }) {
  const tools = settings?.cnc_tools ?? [defaultCncTool()]
  const material = settings?.cnc_setup?.stockMaterial ?? defaultCncSetup().stockMaterial
  const [calcOpen, setCalcOpen] = useState(false)
  const [calcToolId, setCalcToolId] = useState(tools[0]?.id ?? 'tool_1')
  const [vc, setVc] = useState(DEFAULT_VC_BY_MATERIAL[material] ?? 100)
  const [fz, setFz] = useState(0.03)
  const [ioError, setIoError] = useState(null)
  const fileInputRef = useRef(null)

  const setTools = (next) => {
    setSettings?.(prev => ({ ...prev, cnc_tools: next }))
  }
  const addTool = () => {
    const num = tools.length + 1
    setTools([...tools, defaultCncTool({ id: `tool_${Date.now()}`, number: num, name: `Tool ${num}` })])
  }
  const updateTool = (idx, patch) => {
    setTools(tools.map((t, i) => {
      if (i !== idx) return t
      return { ...t, ...patch }
    }))
  }
  const removeTool = (idx) => {
    if (tools.length <= 1) return
    setTools(tools.filter((_, i) => i !== idx))
  }

  const exportLibrary = () => {
    setIoError(null)
    const json = serializeToolLibrary(tools)
    const blob = new Blob([json], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'cnc-tools.json'
    a.click()
    URL.revokeObjectURL(url)
  }

  const onImportFile = async (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    try {
      const text = await file.text()
      const imported = parseToolLibrary(text)
      if (imported.length === 0) {
        setIoError('Tool library file contained no valid tools')
        return
      }
      setIoError(null)
      setTools(imported)
    } catch (err) {
      setIoError(err?.message ?? 'Failed to import tool library')
    }
  }

  const calcTool = tools.find(t => t.id === calcToolId) ?? tools[0]
  const calcResult = computeCncFeeds({
    diameter: calcTool?.diameter ?? 6,
    flutes: calcTool?.flutes ?? 2,
    vc,
    fz,
  })

  const applyCalcToOps = () => {
    if (!calcTool) return
    setSettings?.(prev => {
      const ops = prev?.cnc_ops ?? []
      const nextOps = ops.map(op => {
        if (op.toolId !== calcTool.id) return op
        return { ...op, rpm: calcResult.rpm, feed: calcResult.feed }
      })
      return { ...prev, cnc_ops: nextOps }
    })
  }

  return (
    <Section
      title="Tools"
      count={tools.length}
      testId="tool-card"
      actions={
        <>
          <button type="button" onClick={exportLibrary} title="Export tool library JSON" data-testid="cnc-tools-export">Export</button>
          <button type="button" onClick={() => fileInputRef.current?.click()} title="Import tool library JSON" data-testid="cnc-tools-import">Import</button>
          <button type="button" onClick={addTool} title="Add tool">+</button>
        </>
      }
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        style={{ display: 'none' }}
        onChange={onImportFile}
      />
      {ioError && <div className="cnc-validation-warn">{ioError}</div>}
      {tools.map((tool, idx) => {
        const errors = validateCncTool(tool)
        return (
          <div key={tool.id} className="cnc-tool-row">
            <Field label={`T${tool.number} ${TOOL_ICON[tool.type] ?? ''}`}>
              <select
                value={tool.type}
                onChange={e => updateTool(idx, { type: e.target.value })}
              >
                {CNC_TOOL_TYPES.map(tt => (
                  <option key={tt} value={tt}>{tt}</option>
                ))}
              </select>
              {tools.length > 1 && (
                <button type="button" onClick={() => removeTool(idx)} title="Remove tool">x</button>
              )}
            </Field>
            <Field label="Diameter (mm)">
              <NumberField
                value={tool.diameter}
                step={0.5}
                onCommit={v => updateTool(idx, { diameter: Math.max(0.1, v) })}
              />
            </Field>
            <Field label="Flutes">
              <NumberField
                value={tool.flutes ?? 2}
                step={1}
                onCommit={v => updateTool(idx, { flutes: Math.max(1, Math.min(8, Math.round(v))) })}
              />
            </Field>
            <Field label="Shank Ø (mm)">
              <NumberField
                value={tool.shankDiameter ?? tool.diameter}
                step={0.5}
                onCommit={v => updateTool(idx, { shankDiameter: Math.max(0.1, v) })}
              />
            </Field>
            <Field label="Flute len (mm)">
              <NumberField
                value={tool.fluteLength}
                step={1}
                onCommit={v => updateTool(idx, { fluteLength: Math.max(1, v) })}
              />
            </Field>
            <Field label="Exposed len (mm)">
              <NumberField
                value={tool.exposedLength ?? 32}
                step={1}
                onCommit={v => updateTool(idx, { exposedLength: Math.max(1, v) })}
              />
            </Field>
            <Field label="Center cutting" as="label">
              <input
                type="checkbox"
                checked={tool.centerCutting !== false}
                data-testid={`cnc-tool-center-cutting-${idx}`}
                onChange={e => updateTool(idx, { centerCutting: e.target.checked })}
              />
            </Field>
            {tool.type === 'bull' && (
              <Field label="Corner R (mm)">
                <NumberField
                  value={tool.cornerRadius}
                  step={0.1}
                  onCommit={v => updateTool(idx, { cornerRadius: Math.max(0.05, v) })}
                />
              </Field>
            )}
            {tool.type === 'vbit' && (
              <Field label="V angle (deg)">
                <NumberField
                  value={tool.vAngle}
                  step={5}
                  onCommit={v => updateTool(idx, { vAngle: Math.max(5, Math.min(175, v)) })}
                />
              </Field>
            )}
            {errors.length > 0 && (
              <div className="cnc-validation-warn">{errors[0]}</div>
            )}
          </div>
        )
      })}
      <div className="cnc-calc-section">
        <Field label="Calculator">
          <button
            type="button"
            data-testid="cnc-calc-toggle"
            onClick={() => setCalcOpen(v => !v)}
          >
            Vc / fz Calculator
          </button>
        </Field>
        {calcOpen && calcTool && (
          <div className="cnc-calc-body" data-testid="cnc-calc-body">
            <Field label="Tool">
              <select
                value={calcTool.id}
                onChange={e => setCalcToolId(e.target.value)}
              >
                {tools.map(t => (
                  <option key={t.id} value={t.id}>T{t.number} ({t.diameter}mm, {t.flutes ?? 2}F)</option>
                ))}
              </select>
            </Field>
            <Field label="Vc (m/min)">
              <NumberField
                value={vc}
                step={10}
                onCommit={v => setVc(Math.max(1, v))}
              />
            </Field>
            <Field label="fz (mm/tooth)">
              <NumberField
                value={fz}
                step={0.005}
                onCommit={v => setFz(Math.max(0.001, v))}
              />
            </Field>
            <Field label="Computed">
              <span data-testid="cnc-calc-result">{calcResult.rpm} RPM / {calcResult.feed} mm/min</span>
              <button
                type="button"
                data-testid="cnc-calc-apply"
                onClick={applyCalcToOps}
                title="Apply computed RPM and Feed to operations using this tool"
              >
                Apply to ops
              </button>
            </Field>
          </div>
        )}
      </div>
    </Section>
  )
}
