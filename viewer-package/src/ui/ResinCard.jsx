import React from 'react'
import { deriveSlaParams, settingRaw } from 'three-slicer-viewer/settings'
import { cardScope } from '../core/plate_settings.js'
import ScopeToggle from './ScopeToggle.jsx'
import { Section, Field } from './Section.jsx'
import { resolveCatalog } from '../core/catalog.js'

// Resin (SLA) card — shown in place of the filament card when the printer profile declares SLA: resin has no
//  extruders, colours or prime tower. The values shown are the ones the contour slicer and the SL1 export will
//  actually run with (deriveSlaParams), and edits land on the same settings map every other card writes, so a
//  project save carries them like any other option. Plate scope (the shared Global|Plate switch) binds the
//  whole card to the selected plate's effective map, so an SLA-override plate's exposure/supports/elevation
//  edit lands in ITS override — which is where its slice reads from.
export default function ResinCard({ catalog, settings: globalSettings, setSettings: setGlobalSettings, stats,
  plateSettings, setPlateSettings, plateCount = 1, selectedPlate = 0, settingsScope = 'global', setSettingsScope, onResetPlate = null }) {
  const scoped = cardScope({ settings: globalSettings, setSettings: setGlobalSettings, plateSettings, setPlateSettings, plateCount, selectedPlate, settingsScope })
  const plateScope = scoped.plateScope
  const settings = scoped.settings, setSettings = scoped.setSettings
  const p = deriveSlaParams(settings)
  const write = (key) => (e) => {
    const v = parseFloat(e.target.value)
    if (Number.isFinite(v) && v >= 0) setSettings(s => ({ ...s, [key]: v }))
  }
  const writeBool = (key) => (e) => { const on = !!e.target.checked; setSettings(s => ({ ...s, [key]: on })) }
  const blurOnEnter = (e) => { if (e.key === 'Enter') e.target.blur() }
  const row = (key, value, unit, label, step) => (
    <Field label={label}>
      <span className="sc-bed">
        <input type="number" min="0" step={step} key={`${key}${value}`} defaultValue={value}
          onBlur={write(key)} onKeyDown={blurOnEnter} data-testid={`resin-${key}`} />
        {unit}
      </span>
    </Field>
  )
  // Material picker: the vendor catalog filtered to presets whose compatibility layer height matches the one
  //  in use (upstream's compatible_prints_condition, reduced to a number at extraction). Grouped by type the
  //  way the filament picker groups materials. Picking one applies the exposure family (upstream's layering:
  //  exposure lives in the sla_material preset) and remembers itself under the schema's own id key.
  const picked = String(settingRaw(settings, 'sla_material_settings_id') ?? '')
  const { resinCatalog, resinSettingsFor } = resolveCatalog(catalog)
  const compatible = resinCatalog.filter(r => r.layerHeight == null || Math.abs(r.layerHeight - p.layer_height) < 1e-6)
  const types = [...new Set(compatible.map(r => r.type || 'Other'))].sort()
  const pickMaterial = (name) => {
    const vals = resinSettingsFor(name)
    if (vals) setSettings(s => ({ ...s, ...vals }), plateScope ? Object.keys(vals) : undefined)   // a pick is written whole in plate scope
  }
  const gpuHollow = settings?.gpu_sla_hollow === true
  const rawWall = Number(settings?.gpu_sla_wall_mm)
  let gpuWallMm = 2.0
  if (Number.isFinite(rawWall) && rawWall >= 0.5 && rawWall <= 10) {
    gpuWallMm = rawWall
  }
  const writeWall = (e) => {
    const v = parseFloat(e.target.value)
    if (Number.isFinite(v)) {
      const clamped = Math.min(10, Math.max(0.5, v))
      setSettings(s => ({ ...s, gpu_sla_wall_mm: clamped }))
    }
  }
  return (
    <Section title="Resin" testId="resin-card"
      scope={plateCount > 1 && setSettingsScope && (
        <ScopeToggle plateScope={plateScope} selectedPlate={selectedPlate} onScope={setSettingsScope} onReset={onResetPlate}
          testid="resin-scope-toggle" plateTestid="resin-scope-plate" />
      )}>
      {compatible.length > 0 && (
        <Field label="Material">
          <select value={picked} onChange={e => pickMaterial(e.target.value)}
            data-testid="resin-material"
            title="Resin preset from the upstream vendor bundles — applies its exposure times">
            {!compatible.some(r => r.name === picked) && <option value="">Custom (current values)</option>}
            {types.map(t => (
              <optgroup key={t} label={t}>
                {compatible.filter(r => (r.type || 'Other') === t)
                  .map(r => <option key={r.name} value={r.name}>{r.name.replace(/\s*@.*$/, '')}</option>)}
              </optgroup>
            ))}
          </select>
        </Field>
      )}
      {row('layer_height', p.layer_height, 'mm', 'Layer height', 0.01)}
      {row('initial_layer_height', p.initial_layer_height, 'mm', 'First layer', 0.05)}
      {row('exposure_time', p.exposure_time, 's', 'Exposure', 0.5)}
      {row('initial_exposure_time', p.initial_exposure_time, 's', 'First exposure', 1)}
      {row('faded_layers', p.faded_layers, '', 'Fade layers', 1)}
      <Field label="Display">
        {/* The mm figure is the PRINT AREA — without it on screen, a model judged over-bed against the display
            while a larger printable_area bed is drawn looks like it fits and fails for no visible reason. */}
        <b title="The resin printer's LCD — resolution and physical size, from the printer profile. The physical size is the print area; the pixel grid is what the SL1 export draws on.">
          {p.display_pixels_x}×{p.display_pixels_y} px · {p.display_width}×{p.display_height} mm
        </b>
      </Field>
      <Field label="Supports" as="label" title="Generate grid-pillar supports under overhangs and floating islands (kernel slice_sla) — they render in the preview and rasterize into the SL1 masks">
        <input type="checkbox" checked={p.supports_enable} onChange={writeBool('supports_enable')} data-testid="resin-supports" />
      </Field>
      <Field label="Pad" as="label" title="A flat slab under everything that reaches the plate">
        <input type="checkbox" checked={p.pad_enable} onChange={writeBool('pad_enable')} data-testid="resin-pad" />
      </Field>
      {p.supports_enable && row('support_object_elevation', p.support_object_elevation, 'mm', 'Elevation', 0.5)}
      <Field label="GPU Hollowing" as="label" title="Hollow the exported SL1 volume using 3D SDF distance transform on WebGPU (with CPU fallback)">
        <input type="checkbox" checked={gpuHollow} onChange={writeBool('gpu_sla_hollow')} data-testid="sla-gpu-hollow" />
      </Field>
      {gpuHollow && (
        <Field label="Wall thickness">
          <span className="sc-bed">
            <input type="number" min="0.5" max="10" step="0.5" key={`gpu_sla_wall_mm${gpuWallMm}`} defaultValue={gpuWallMm}
              onBlur={writeWall} onKeyDown={blurOnEnter} data-testid="sla-gpu-wall" />
            mm
          </span>
        </Field>
      )}
      {stats?.sla && (
        <Field label="Resin" data-testid="resin-used"><b>{(stats.resinMl ?? 0).toFixed(1)} ml</b></Field>
      )}
    </Section>
  )
}
