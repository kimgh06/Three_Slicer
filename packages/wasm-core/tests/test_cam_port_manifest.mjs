// Verify every file in packages/wasm-core/cam_port matches its recorded upstream SHA-256 in SOURCE_MANIFEST.json.
// Run: node packages/wasm-core/tests/test_cam_port_manifest.mjs

import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

const root = 'packages/wasm-core/cam_port'
const manifest = JSON.parse(readFileSync(join(root, 'SOURCE_MANIFEST.json'), 'utf8'))
const entries = Object.entries(manifest.files)
assert.ok(entries.length >= 70, `Expected >= 70 manifest entries, got ${entries.length}`)

for (const [rel, meta] of entries) {
  const buf = readFileSync(join(root, rel))
  const sha = createHash('sha256').update(buf).digest('hex')
  assert.strictEqual(sha, meta.upstream_sha256, `Hash mismatch for ${rel}`)
}

console.log(`cam_port_manifest: ALL OK (${entries.length} files verified against commit ${manifest.commit})`)
