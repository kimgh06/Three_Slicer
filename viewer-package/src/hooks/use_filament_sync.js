import { useEffect, useRef } from 'react'
import { filamentMaterialsFromSettings } from '../core/filament_materials.js'
import { MAX_PAINT_EXTRUDERS, UNKNOWN_COLOR } from '../core/viewer_defaults.js'

const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i])

function normalizeColourList(raw) {
  if (!Array.isArray(raw) || !raw.length) return null
  return raw.slice(0, MAX_PAINT_EXTRUDERS).map(entry => {
    if (typeof entry === 'string' && entry.trim()) return entry.trim()
    return UNKNOWN_COLOR
  })
}

/**
 * Keeps Prepare/Preview filament material presets and reverse `settings.filament_colour` edits in sync
 * without adding extra state churn to Viewport.
 */
export function useFilamentSync({
  settings, extruderColors, extruderColorsRef, setExtruderColors,
  apiRef, recolorPaintOverlays, applyViewColors,
}) {
  const materials = filamentMaterialsFromSettings(settings, extruderColors.length)
  const filamentMaterialsRef = useRef(materials)
  filamentMaterialsRef.current = materials

  const materialKeys = materials.map(m => m.key)
  const seenMaterialKeysRef = useRef(materialKeys)
  useEffect(() => {
    const prev = seenMaterialKeysRef.current
    seenMaterialKeysRef.current = materialKeys
    if (sameList(prev, materialKeys)) return
    apiRef.current?.recolorObjects()
    applyViewColors?.()
  }, [settings?.filament_type, settings?.filament_settings_id, extruderColors.length])   // eslint-disable-line react-hooks/exhaustive-deps

  // Reverse sync: when `<SettingsPanel/>` or a host edits `settings.filament_colour` directly, adopt it into
  //  `extruderColors` and repaint Prepare bodies, paint overlays, and Preview toolpaths immediately.
  useEffect(() => {
    const incoming = normalizeColourList(settings?.filament_colour)
    if (!incoming) return
    if (sameList(incoming, extruderColorsRef.current)) return
    setExtruderColors(incoming)
    apiRef.current?.recolorObjects()
    recolorPaintOverlays?.()
    applyViewColors?.()
  }, [settings?.filament_colour])   // eslint-disable-line react-hooks/exhaustive-deps

  return filamentMaterialsRef
}
