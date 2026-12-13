// Hemisphere octahedral mapping and 8-strip silhouette-hugging bounds for distant plate impostors.
// Pure math (no Three.js dependency) so it is unit-tested directly in Node.

export const IMPOSTOR_GRID = 8         // 8x8 = 64 upper-hemisphere views
export const IMPOSTOR_CELL_PX = 256    // 256x256 per cell -> 2048x2048 atlas (16 MB RGBA)
export const IMPOSTOR_STRIPS = 8       // 8 horizontal silhouette-hugging strips per billboard
export const IMPOSTOR_MAX_PX = 260     // projected sphere diameter (px) below which impostor activates
export const IMPOSTOR_BAKE_STEP = 8    // views baked per frame during incremental time-sliced bake

/**
 * Maps a unit direction (dx, dy, dz) in the upper hemisphere (dy >= 0) to octahedral UV in [0, 1]^2.
 * Directions below the horizon are clamped to dy = 0 so the plate always selects a valid rim view.
 */
export function hemiOctEncode(dx, dy, dz) {
  let y = dy
  if (y < 0) y = 0
  const sum = Math.abs(dx) + y + Math.abs(dz)
  if (sum <= 1e-8) return [0.5, 0.5]
  const px = dx / sum
  const pz = dz / sum
  const u = (px + pz) * 0.5 + 0.5
  const v = (px - pz) * 0.5 + 0.5
  return [
    Math.max(0, Math.min(1, u)),
    Math.max(0, Math.min(1, v)),
  ]
}

/**
 * Inverse of hemiOctEncode: maps octahedral UV in [0, 1]^2 to a unit direction [dx, dy, dz] with dy >= 0.
 */
export function hemiOctDecode(u, v) {
  const x = u * 2 - 1
  const z = v * 2 - 1
  const px = (x + z) * 0.5
  const pz = (x - z) * 0.5
  const py = Math.max(0.02, 1.0 - Math.abs(px) - Math.abs(pz))
  const len = Math.hypot(px, py, pz)
  return [px / len, py / len, pz / len]
}

/**
 * Nearest baked grid cell { gx, gy, index } for an upper-hemisphere view direction.
 */
export function cellIndexForDir(dx, dy, dz, gridN = IMPOSTOR_GRID) {
  const [u, v] = hemiOctEncode(dx, dy, dz)
  let gx = Math.floor(u * gridN)
  let gy = Math.floor(v * gridN)
  if (gx < 0) gx = 0
  if (gx >= gridN) gx = gridN - 1
  if (gy < 0) gy = 0
  if (gy >= gridN) gy = gridN - 1
  return { gx, gy, index: gy * gridN + gx }
}

/**
 * Scans the alpha channel of one baked cell inside an RGBA atlas and computes tight horizontal
 * [uMin, uMax] bounds (normalized to [0, 1] within the cell) for each of the `strips` horizontal bands.
 * Empty strips get [0, 0]. Non-empty strips are padded by 1 texel on each side for linear filtering.
 */
export function extractStripBounds(rgba, atlasSize, gx, gy, cellSize, strips = IMPOSTOR_STRIPS) {
  const out = new Float32Array(strips * 2)
  const stripH = cellSize / strips
  const baseX = gx * cellSize
  const baseY = gy * cellSize
  for (let s = 0; s < strips; s++) {
    const y0 = Math.floor(s * stripH)
    const y1 = Math.floor((s + 1) * stripH)
    let minCol = cellSize
    let maxCol = -1
    for (let ly = y0; ly < y1; ly++) {
      const rowOffset = ((baseY + ly) * atlasSize + baseX) * 4
      for (let lx = 0; lx < cellSize; lx++) {
        if (rgba[rowOffset + lx * 4 + 3] > 0) {
          if (lx < minCol) minCol = lx
          if (lx > maxCol) maxCol = lx
        }
      }
    }
    if (maxCol >= minCol) {
      const padMin = Math.max(0, minCol - 1)
      const padMax = Math.min(cellSize, maxCol + 2)
      out[s * 2] = padMin / cellSize
      out[s * 2 + 1] = padMax / cellSize
    }
  }
  return out
}

/**
 * Fraction of the full square billboard area covered by the tight 8-strip bounds (0..1).
 */
export function stripAreaRatio(bounds) {
  const strips = bounds.length / 2
  if (strips <= 0) return 0
  let sum = 0
  for (let s = 0; s < strips; s++) {
    const w = bounds[s * 2 + 1] - bounds[s * 2]
    if (w > 0) sum += w
  }
  return sum / strips
}
