import React from 'react'
import { rangeFill } from '../core/range_fill.js'

// The move scrub + playback bar, rendered inside the Preview card right under the layer slider:
// the layer slider picks WHICH layers are shown, MoveBar walks the nozzle through them — manually or via
// Play/Pause (10s default at 1x, with quick speed presets and a free numeric speed multiplier input).
export default function MoveBar({ value, max, point, onScrub, playback = null }) {
  const at = value ?? max
  let playClass = 'ctl-btn play-btn'
  let playLabel = '▶ Play'
  let playTitle = 'Play preview (10s at 1×)'
  if (playback?.playing) {
    playClass = 'ctl-btn play-btn on'
    playLabel = '⏸ Pause'
    playTitle = 'Pause playback'
  }
  return (
    <>
      <div className="move-head">
        <label>Move <b data-testid="move-at">{at.toLocaleString()}</b> / {max.toLocaleString()}
          {point && (
            <span className="muted" data-testid="move-point">
              {' '}X {point[0].toFixed(1)} Y {point[1].toFixed(1)} Z {point[2].toFixed(2)}
            </span>
          )}
        </label>
        <button className="ctl-btn" disabled={value == null} data-testid="move-reset"
          title="Show the whole layer again" onClick={() => onScrub(null)}>Full</button>
      </div>
      <div className="move-bar" data-testid="move-bar">
        <div className="range-slider" style={rangeFill(0, at, max)}>
          <input type="range" min="0" max={Math.max(0, max)} value={at} data-testid="move-range"
            title="How far into the top shown layer the nozzle has got"
            onChange={e => onScrub(Number(e.target.value))} />
        </div>
      </div>
      {playback && (
        <div className="play-row" data-testid="preview-playback">
          <button type="button" className={playClass} data-testid="preview-play-btn"
            disabled={max <= 0} title={playTitle} onClick={playback.onTogglePlay}>
            {playLabel}
          </button>
          <div className="play-presets" role="group" aria-label="Playback speed presets">
            {playback.presets.map(preset => {
              let chipClass = 'play-chip'
              if (Math.abs(playback.speed - preset) < 1e-6) chipClass = 'play-chip on'
              return (
                <button key={preset} type="button" className={chipClass}
                  onClick={() => playback.onSpeedSelect(preset)} title={`Set playback speed to ${preset}×`}>
                  {preset}×
                </button>
              )
            })}
          </div>
          <label className="play-speed-wrap" title="Custom playback speed multiplier (any positive number; 1× = 10s)">
            <input type="text" inputMode="decimal" className="play-speed-input" data-testid="preview-speed-input"
              value={playback.speedText} onChange={e => playback.onSpeedInput(e.target.value)}
              onBlur={() => playback.onSpeedSelect(playback.speed)} aria-label="Playback speed multiplier" />
            <span>×</span>
          </label>
        </div>
      )}
    </>
  )
}
