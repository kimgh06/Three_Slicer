import React from 'react'
import { Section, Field } from './Section.jsx'
import { hms } from './StatsCard.jsx'

const VIS_ITEMS = [
  { key: 'stock', label: 'Stock' },
  { key: 'model', label: 'Model' },
  { key: 'tool', label: 'Tool' },
  { key: 'toolpath', label: 'Toolpath' },
  { key: 'fixture', label: 'Fixture' },
]

const VALIDATION_LABELS = {
  passed: 'Passed',
  failed: 'Collision / Out of travel',
  incomplete: 'Incomplete',
}

// CNC stock simulation visibility toggles and verification summary.
export default function CncSimPanel({
  vis,
  onToggleVis,
  simStats,
  validationStatus = null,
  timeSec = null,
}) {
  const collisionText = VALIDATION_LABELS[validationStatus] ?? (validationStatus || 'Unknown')

  let gougeText = 'None'
  if (simStats && simStats.gougeCells > 0) {
    gougeText = `${simStats.gougeCells} cells (${(simStats.maxGougeMm ?? 0).toFixed(2)} mm)`
  }

  let removedText = '0.00 cm³ (0.0%)'
  let remainingText = '100.0%'
  if (simStats) {
    const removedCm3 = (simStats.removedVolumeMm3 ?? 0) / 1000
    const removedPct = simStats.removedPct ?? 0
    const remainingPct = simStats.remainingPct ?? 100
    removedText = `${removedCm3.toFixed(2)} cm³ (${removedPct.toFixed(1)}%)`
    remainingText = `${remainingPct.toFixed(1)}%`
  }

  let timeText = '—'
  if (Number.isFinite(timeSec) && timeSec > 0) {
    timeText = hms(timeSec)
  }

  return (
    <Section title="Simulation" testId="cnc-sim-panel">
      <div className="cnc-sim-vis">
        {VIS_ITEMS.map(item => {
          const checked = Boolean(vis?.[item.key] ?? true)
          return (
            <Field key={item.key} label={item.label} as="label">
              <input
                type="checkbox"
                checked={checked}
                onChange={() => onToggleVis?.(item.key)}
                data-testid={`cnc-sim-vis-${item.key}`}
              />
            </Field>
          )
        })}
      </div>

      <div className="cnc-sim-summary" data-testid="cnc-sim-summary">
        <div>Collision <b data-testid="cnc-sim-collision">{collisionText}</b></div>
        <div>Gouge <b data-testid="cnc-sim-gouge">{gougeText}</b></div>
        <div>Removed <b data-testid="cnc-sim-removed">{removedText}</b></div>
        <div>Remaining <b data-testid="cnc-sim-remaining">{remainingText}</b></div>
        <div>Est. machining <b data-testid="cnc-sim-time">{timeText}</b></div>
      </div>

      <div className="cnc-sim-legend" data-testid="cnc-sim-legend">
        <span><i className="cnc-sim-swatch cnc-sim-swatch-gouge" />Gouge</span>
        <span><i className="cnc-sim-swatch cnc-sim-swatch-spec" />On-spec</span>
        <span><i className="cnc-sim-swatch cnc-sim-swatch-rest" />Rest</span>
        <span><i className="cnc-sim-swatch cnc-sim-swatch-raw" />Raw</span>
      </div>

      <div className="sc-sub" data-testid="cnc-sim-note">
        Note: 2.5D heightmap simulation does not model undercuts.
      </div>
    </Section>
  )
}
