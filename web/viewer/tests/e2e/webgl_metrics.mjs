// Pure-Node PNG decoder and structural WebGL canvas pixel analyzer (zero extra dependencies).
// Zero ternary operators per repository rules.

import zlib from 'node:zlib'

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/** Decode an 8-bit RGB or RGBA PNG Buffer into `{ width, height, rgba }`. */
export function decodePng(buf) {
  if (buf.length < 24 || buf[0] !== 137 || buf[1] !== 80 || buf[2] !== 78 || buf[3] !== 71) {
    throw new Error('Invalid PNG signature')
  }
  let width = 0
  let height = 0
  let colorType = 6
  const idatChunks = []
  let offset = 8
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset)
    const type = buf.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    if (type === 'IHDR') {
      width = buf.readUInt32BE(dataStart)
      height = buf.readUInt32BE(dataStart + 4)
      colorType = buf[dataStart + 9]
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataStart + len))
    } else if (type === 'IEND') {
      break
    }
    offset = dataStart + len + 4
  }
  let bpp = 4
  if (colorType === 2) bpp = 3
  const raw = zlib.inflateSync(Buffer.concat(idatChunks))
  const stride = width * bpp
  const recon = new Uint8Array(height * stride)
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]
    const srcRow = y * (stride + 1) + 1
    const dstRow = y * stride
    for (let x = 0; x < stride; x++) {
      const v = raw[srcRow + x]
      let left = 0
      if (x >= bpp) left = recon[dstRow + x - bpp]
      let up = 0
      if (y > 0) up = recon[dstRow - stride + x]
      let ul = 0
      if (x >= bpp && y > 0) ul = recon[dstRow - stride + x - bpp]
      let out = v
      if (f === 1) out = (v + left) & 255
      else if (f === 2) out = (v + up) & 255
      else if (f === 3) out = (v + ((left + up) >> 1)) & 255
      else if (f === 4) out = (v + paeth(left, up, ul)) & 255
      recon[dstRow + x] = out
    }
  }
  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = recon[i * bpp]
    rgba[i * 4 + 1] = recon[i * bpp + 1]
    rgba[i * 4 + 2] = recon[i * bpp + 2]
    let a = 255
    if (bpp === 4) a = recon[i * bpp + 3]
    rgba[i * 4 + 3] = a
  }
  return { width, height, rgba }
}

/**
 * Analyze a WebGL viewport PNG screenshot for structural invariants:
 * foreground pixel ratio, normalized centroid & bbox, and role color buckets.
 */
export function analyzeCanvasPng(pngBuf) {
  const { width, height, rgba } = decodePng(pngBuf)
  const total = width * height
  // Estimate background RGB from the top-left corner pixel
  const bgR = rgba[0]
  const bgG = rgba[1]
  const bgB = rgba[2]

  let fgCount = 0
  let sumX = 0
  let sumY = 0
  let minX = width
  let maxX = 0
  let minY = height
  let maxY = 0
  let bluePixels = 0
  let yellowPixels = 0
  let orangePixels = 0

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4
      const r = rgba[o]
      const g = rgba[o + 1]
      const b = rgba[o + 2]
      const diff = Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB)
      if (diff > 36) {
        fgCount++
        sumX += x
        sumY += y
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
        if (b > 130 && b > r + 35) bluePixels++
        if (r > 170 && g > 140 && b < 110) yellowPixels++
        if (r > 175 && g > 65 && g < 160 && b < 95) orangePixels++
      }
    }
  }

  let centroidX = 0.5
  let centroidY = 0.5
  let bbox = null
  if (fgCount > 0) {
    centroidX = (sumX / fgCount) / width
    centroidY = (sumY / fgCount) / height
    bbox = {
      minX: minX / width,
      maxX: maxX / width,
      minY: minY / height,
      maxY: maxY / height,
    }
  }

  return {
    width,
    height,
    fgCount,
    fgRatio: fgCount / Math.max(1, total),
    centroidX,
    centroidY,
    bbox,
    bluePixels,
    yellowPixels,
    orangePixels,
  }
}
