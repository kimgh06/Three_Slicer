import React from 'react'
import { rangeFill } from '../core/range_fill.js'

const SPEED_OPTIONS = [0.5, 1, 2, 5, 10]
const RESOLUTION_OPTIONS = [
  { value: 100, label: '100 (Low)' },
  { value: 140, label: '140 (Med)' },
  { value: 200, label: '200 (High)' },
  { value: 512, label: '512 (Ultra / GPU)' },
]

// CNC stock simulation transport bar: jump/step/play-pause, progress scrubber, playback speed, and grid resolution.
export default function CncSimBar({
  progress = 0,
  playing = false,
  speed = 1,
  resolution = 140,
  gpuSimEngine = null,
  onSeek,
  onTogglePlay,
  onStep,
  onSpeed,
  onResolution,
}) {
  const pct = Math.max(0, Math.min(1, Number(progress) || 0))
  let playLabel = '▶'
  let playTitle = 'Play simulation'
  if (playing) {
    playLabel = '⏸'
    playTitle = 'Pause simulation'
  }

  return (
    <div className="cnc-sim-bar" data-testid="cnc-sim-bar">
      <div className="move-bar" style={{ gap: '4px', flexWrap: 'wrap' }}>
        <button type="button" className="ctl-btn" onClick={() => onSeek?.(0)} title="Jump to start" data-testid="cnc-sim-start">|&lt;&lt;</button>
        <button type="button" className="ctl-btn" onClick={() => onStep?.(-1)} title="Step backward" data-testid="cnc-sim-step-back">&lt;</button>
        <button type="button" className="ctl-btn" onClick={() => onTogglePlay?.()} title={playTitle} data-testid="cnc-sim-play">{playLabel}</button>
        <button type="button" className="ctl-btn" onClick={() => onStep?.(1)} title="Step forward" data-testid="cnc-sim-step-fwd">&gt;</button>
        <button type="button" className="ctl-btn" onClick={() => onSeek?.(1)} title="Jump to end" data-testid="cnc-sim-end">&gt;&gt;|</button>

        <div className="range-slider" style={{ ...rangeFill(0, pct, 1), flex: '1 1 120px' }}>
          <input
            type="range"
            min="0"
            max="1"
            step="0.001"
            value={pct}
            data-testid="cnc-sim-progress"
            title="Simulation progress"
            onChange={e => onSeek?.(Number(e.target.value))}
          />
        </div>

        <select
          value={speed}
          onChange={e => onSpeed?.(Number(e.target.value))}
          title="Simulation playback speed"
          data-testid="cnc-sim-speed"
        >
          {SPEED_OPTIONS.map(s => (
            <option key={s} value={s}>{s}x</option>
          ))}
        </select>

        <select
          value={resolution}
          onChange={e => onResolution?.(Number(e.target.value))}
          title="Stock simulation grid resolution"
          data-testid="cnc-sim-resolution"
        >
          {RESOLUTION_OPTIONS.map(opt => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>

        {gpuSimEngine === 'gpu' && (
          <span
            className="cnc-sim-gpu-badge"
            data-testid="cnc-sim-gpu"
            title="WebGPU-accelerated stock simulation"
            style={{
              fontSize: '10px',
              fontWeight: 600,
              padding: '2px 5px',
              borderRadius: '4px',
              background: 'rgba(46, 204, 113, 0.16)',
              color: '#2ecc71',
              border: '1px solid rgba(46, 204, 113, 0.35)',
              lineHeight: 1.2,
              letterSpacing: '0.04em',
            }}
          >
            GPU
          </span>
        )}
      </div>
    </div>
  )
}
