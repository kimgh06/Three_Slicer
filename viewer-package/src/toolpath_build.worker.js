// Toolpath buffer builder worker: layers -> SegmentData (minus redundant position/hwa/segIndex) + packed GPU/LOD arrays.
// The main thread keeps ownership of `layers` (structured-clone copy in), while the worker transfers back
// every output TypedArray buffer with zero copy so multi-plate preview builds run across cores.
import { buildToolpathPayload, collectToolpathTransferables } from './core/toolpath_pack.js'

self.onmessage = ({ data }) => {
  const { id, layers, defaultLineWidth, opts } = data
  try {
    const payload = buildToolpathPayload(layers, defaultLineWidth, opts)
    const transfer = collectToolpathTransferables(payload)
    self.postMessage({ id, ok: true, payload }, transfer)
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) })
  }
}
