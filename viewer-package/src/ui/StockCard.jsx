import React from 'react'
import { WCS_XY_KEYS, WCS_Z_FACES } from '../core/cnc_setup.js'
import { defaultCncSetup, CNC_MATERIALS } from 'three-slicer-viewer/settings'
import { Section, Field } from './Section.jsx'
import NumberField from './NumberField.jsx'

// CNC Stock & Setup card: stock mode/margins, material, WCS origin (9 XY x top/bottom), heights & tolerance.
export default function StockCard({ settings, setSettings }) {
  const setup = settings?.cnc_setup ?? defaultCncSetup()
  const updateSetup = (patch) => {
    setSettings?.(prev => ({
      ...prev,
      cnc_setup: { ...(prev?.cnc_setup ?? defaultCncSetup()), ...patch },
    }))
  }

  return (
    <Section title="Stock & Setup" testId="stock-card">
      <Field label="Stock Mode">
        <select
          value={setup.stockMode}
          onChange={e => updateSetup({ stockMode: e.target.value })}
        >
          <option value="margin">Fit to model (+margin)</option>
          <option value="explicit">Explicit box</option>
        </select>
      </Field>
      {setup.stockMode === 'margin' && (
        <Field label="Margin (mm)">
          <NumberField
            value={setup.stockMargin}
            step={0.5}
            testId="cnc-stock-margin"
            onCommit={v => updateSetup({ stockMargin: Math.max(0, v) })}
          />
        </Field>
      )}
      <Field label="Material">
        <select
          value={setup.stockMaterial}
          data-testid="cnc-stock-material"
          onChange={e => updateSetup({ stockMaterial: e.target.value })}
        >
          {CNC_MATERIALS.map(m => (
            <option key={m.id} value={m.id}>{m.label}</option>
          ))}
        </select>
      </Field>
      <Field label="WCS Origin XY">
        <select
          value={setup.wcsXY}
          onChange={e => updateSetup({ wcsXY: e.target.value })}
        >
          {WCS_XY_KEYS.map(key => (
            <option key={key} value={key}>{key}</option>
          ))}
        </select>
      </Field>
      <Field label="WCS Origin Z">
        <select
          value={setup.wcsZFace}
          onChange={e => updateSetup({ wcsZFace: e.target.value })}
        >
          {WCS_Z_FACES.map(face => (
            <option key={face} value={face}>{face}</option>
          ))}
        </select>
      </Field>
      <Field label="Clearance Z (mm)">
        <NumberField
          value={setup.clearanceHeight}
          step={1}
          onCommit={v => updateSetup({ clearanceHeight: v })}
        />
      </Field>
      <Field label="Retract Z (mm)">
        <NumberField
          value={setup.retractHeight}
          step={1}
          onCommit={v => updateSetup({ retractHeight: v })}
        />
      </Field>
      <Field label="Sacrificial Z (mm)">
        <NumberField
          value={setup.sacrificialDepth ?? 0}
          step={0.5}
          onCommit={v => updateSetup({ sacrificialDepth: Math.max(0, v) })}
        />
      </Field>
      <Field label="Show Stock" as="label">
        <input
          type="checkbox"
          checked={setup.showStock ?? true}
          onChange={e => updateSetup({ showStock: e.target.checked })}
        />
      </Field>
      <Field label="Stock Opacity">
        <NumberField
          value={setup.stockOpacity ?? 0.2}
          step={0.05}
          onCommit={v => updateSetup({ stockOpacity: Math.max(0.05, Math.min(0.8, v)) })}
        />
      </Field>
      <Field label="Tolerance (mm)">
        <NumberField
          value={setup.tolerance}
          step={0.005}
          onCommit={v => updateSetup({ tolerance: Math.max(0.001, v) })}
        />
      </Field>
    </Section>
  )
}
