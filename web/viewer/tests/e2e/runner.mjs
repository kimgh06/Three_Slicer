// Standalone Playwright UI & WebGL E2E runner for Three Slicer (`npm run test:ui`).
// Starts `vite preview` against `web/viewer/dist`, runs FFF/SLA/CNC E2E + WebGL invariants, and cleans up.
// Zero ternary operators per repository rules.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'
import { runFffE2e } from './e2e_fff.mjs'
import { runSlaE2e } from './e2e_sla.mjs'
import { runCncE2e } from './e2e_cnc.mjs'
import { runPlatesUxE2e } from './e2e_plates_ux.mjs'

const PORT = Number(process.env.UI_TEST_PORT || 4179)
const BASE_URL = `http://127.0.0.1:${PORT}`

async function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url)
      if (res.ok) return
    } catch {
      // retry
    }
    await new Promise(r => setTimeout(r, 250))
  }
  throw new Error(`Preview server at ${url} did not respond within ${timeoutMs} ms`)
}

async function main() {
  const distDir = path.resolve('web/viewer/dist')
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error('web/viewer/dist is missing — run `npm run build -w three-slicer-web` first')
  }

  const server = spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], {
    cwd: path.resolve('web/viewer'),
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let browser = null
  try {
    await waitForServer(`${BASE_URL}/slice`)
    browser = await chromium.launch({
      headless: true,
      args: [
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
      ],
    })
    console.log(`[test:ui] running against ${BASE_URL}/slice`)
    await runFffE2e(browser, BASE_URL)
    await runSlaE2e(browser, BASE_URL)
    await runCncE2e(browser, BASE_URL)
    await runPlatesUxE2e(browser, BASE_URL)
    console.log('ALL UI E2E TESTS PASSED')
  } finally {
    if (browser) await browser.close()
    server.kill('SIGTERM')
  }
}

main().catch(err => {
  console.error('[test:ui] FAILED:', err)
  process.exit(1)
})
