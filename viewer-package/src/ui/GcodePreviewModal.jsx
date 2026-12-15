import React, { useState } from 'react'

const MAX_PREVIEW_LINES = 400

// Modal for inspecting generated CNC G-code (first 400 lines), copying to clipboard, or downloading.
// Zero ternary operators per repository rules.
export default function GcodePreviewModal({ open, onClose, gcode, filename, onDownload }) {
  const [copied, setCopied] = useState(false)
  if (!open) return null

  const text = gcode ?? ''
  const lines = text.split('\n')
  const isTruncated = lines.length > MAX_PREVIEW_LINES
  const previewText = lines.slice(0, MAX_PREVIEW_LINES).join('\n')

  let copyLabel = 'Copy'
  if (copied) copyLabel = 'Copied'

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className="help-overlay" data-testid="cnc-gcode-modal" onClick={onClose}>
      <div className="help-card cnc-gcode-modal-card" onClick={e => e.stopPropagation()}>
        <div className="cnc-gcode-modal-head">
          <h3>{filename ?? 'program.nc'} <span className="muted">({lines.length} lines)</span></h3>
          <div className="cnc-gcode-modal-actions">
            <button type="button" onClick={handleCopy}>{copyLabel}</button>
            <button type="button" onClick={() => onDownload?.()}>Download</button>
            <button type="button" onClick={() => onClose?.()}>Close</button>
          </div>
        </div>
        <pre className="cnc-gcode-preview">{previewText}</pre>
        {isTruncated && (
          <div className="muted">... truncated ({lines.length - MAX_PREVIEW_LINES} more lines)</div>
        )}
      </div>
    </div>
  )
}
