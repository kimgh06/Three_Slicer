import React from 'react'
import { CNC_TOOL_TYPES, defaultCncTool, validateCncTool } from 'three-slicer-viewer/settings'
import { Section, Field } from './Section.jsx'
import NumberField from './NumberField.jsx'

const TOOL_ICON = {
  flat: '[|]',
  ball: '(U)',
  bull: '(_)',
  vbit: '\\/',
  drill: '<|>',
}

// CNC Tool library card: numbered tools, type, diameter, flute/exposed length, shank, tip geometry & validation.
export default function ToolCard({ settings, setSettings }) {
  const tools = settings?.cnc_tools ?? [defaultCncTool()]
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

  return (
    <Section
      title="Tools"
      count={tools.length}
      testId="tool-card"
      actions={<button type="button" onClick={addTool} title="Add tool">+</button>}
    >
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
            <Field label="Flute len (mm)">
              <NumberField
                value={tool.fluteLength}
                step={1}
                onCommit={v => updateTool(idx, { fluteLength: Math.max(1, v) })}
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
    </Section>
  )
}
