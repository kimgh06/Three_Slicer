// The toolpath stream's layout: what the kernel emits and every reader here decodes. TOOLPATH_SPEC.md is the
//  contract; the kernel (C++) and the engine's SLA contour fallback (packages/engine/src/sla_core.js, a standalone
//  worker that cannot import this) hold their own copies of the same numbers.
//
// A segment is STRIDE floats, [x0,y0,z0,enc, x1,y1,z1,enc]. `enc` packs the role and the tool (or operation index
//  under CNC): roles occupy the low 4 bits (0..15), so the upper index rides in the high bits instead of a 9th float
//  (+12.5% on the largest array the viewer holds). Anything reading `enc` must mask it.
//
// Capacity audit: `enc` is stored in a Float32Array (24-bit exact integer significand, max 16,777,215).
//  With TOOL_SHIFT = 4, 20 bits remain in exact float32 range (0..1,048,575). Downstream `meta.vTool` uses
//  Uint16Array for CNC (max 65,535 operations) and Uint8Array for FFF/SLA (max 255 tools).
export const STRIDE = 8
export const ROLE_MASK = 15
export const TOOL_SHIFT = 4
export const MAX_CNC_OP_INDEX = 65535
export const TOOLPATH_FORMAT_FFF = 1
export const TOOLPATH_FORMAT_CNC = 2

export const ROLE = Object.freeze({
  TRAVEL: 0, WALL: 1, SPARSE: 2, SOLID: 3, SKIRT: 4, SUPPORT: 5,
  RAFT: 6,       // the SLA stream puts its pad here, as it puts support trees on SUPPORT
  GAP: 7, THIN: 8, BRIDGE: 9, IRONING: 10, PRIME: 11,
  CUT: 12, PLUNGE: 13, LEAD: 14,
})

export const encodeRole = (role, tool) => role + (tool << TOOL_SHIFT)
export const roleOf = enc => enc & ROLE_MASK
export const toolOf = enc => enc >>> TOOL_SHIFT
