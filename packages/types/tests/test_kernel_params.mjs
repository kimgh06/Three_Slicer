// Guards the kernel-parameter reference in engine/PARAMS.md.
//
// Two failure modes, both silent without this: the kernel gains a parameter and the table stops being the full
// contract, or a parameter stops being reachable from a setting and nothing tells a reader what it now is. The
// table itself is generated, so the first is a staleness check; the second needs the prose classification below
// the table to keep naming every unreachable parameter.
//   run: node packages/types/test_kernel_params.mjs
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = join(dirname(fileURLToPath(import.meta.url)), '..')   // the package root, one above tests/
let failures = 0
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok: ${label}`)
  else { console.log(`  FAIL: ${label}${detail ? ' — ' + detail : ''}`); failures++ }
}

console.log('\n[kernel params: the table is current]')
try {
  execFileSync(process.execPath, [join(here, 'gen_kernel_params.mjs'), '--check'], { stdio: 'pipe' })
  check('engine/PARAMS.md matches the generator', true)
} catch (err) {
  check('engine/PARAMS.md matches the generator', false,
    String(err.stderr ?? err.message).trim() || 'run `node packages/types/gen_kernel_params.mjs`')
}

console.log('\n[kernel params: every unreachable parameter is classified]')
const readme = readFileSync(join(here, '..', 'engine', 'PARAMS.md'), 'utf8')
const table = readme.slice(readme.indexOf('KERNEL-PARAMS:BEGIN'), readme.indexOf('KERNEL-PARAMS:END'))
const rows = [...table.matchAll(/^\| `([a-z0-9_]+)` \|[^|]*\|[^|]*\| (—|`[^|]*) \|/gm)]
const unreachable = rows.filter(row => row[2] === '—').map(row => row[1])

check('the table has rows', rows.length > 100, `${rows.length} rows`)
check('some parameters are reachable only by hand', unreachable.length > 0)

// The prose section lives BELOW the generated block, so it is hand-written and can fall behind on purpose-built
//  additions. Every `—` row has to appear in it by name.
// Bounded at the next top-level heading: the sections after it discuss reachable parameters by name
//  (`support_filament` under Materials), which the reverse check below would otherwise read as a stale claim.
const proseStart = readme.indexOf('## The parameters no setting reaches')
const proseEnd = readme.indexOf('\n## ', proseStart)
const prose = readme.slice(proseStart, proseEnd < 0 ? undefined : proseEnd)
const unclassified = unreachable.filter(key => !prose.includes(`\`${key}\``))
check('every `—` parameter is named in "The parameters no setting reaches"',
  unclassified.length === 0, unclassified.join(' '))

// The reverse: a parameter that becomes reachable should leave the prose, or the prose claims you cannot set
//  something you now can.
const reachable = new Set(rows.filter(row => row[2] !== '—').map(row => row[1]))
const stale = [...prose.matchAll(/`([a-z0-9_]+)`/g)].map(m => m[1]).filter(key => reachable.has(key))
check('the prose names no parameter that a setting now reaches', stale.length === 0, [...new Set(stale)].join(' '))

console.log('\n[kernel params: ignored-key reporting]')
const { deriveKernelParams, ignoredKernelSettings, kernelSettingKeys, applyPreset } = await import('../../engine/src/settings.js')
const fromKeys = new Set(rows.filter(row => row[2] !== '—')
  .flatMap(row => [...row[2].matchAll(/`([a-z0-9_]+)`/g)].map(m => m[1])))
check('kernelSettingKeys matches the table\'s distinct From-setting column',
  kernelSettingKeys.length === fromKeys.size && kernelSettingKeys.every(k => fromKeys.has(k)),
  `${kernelSettingKeys.length} generated vs ${fromKeys.size} in the table`)
check('a consumed key is not reported ignored', ignoredKernelSettings({ wall_loops: 3 }).length === 0)
check('support_type is consumed (tree routing)',
  !ignoredKernelSettings({ support_type: 'tree(auto)' }).length
  && deriveKernelParams({ support_type: 'tree(auto)' }).support_style === 'tree')
// The tree style reaches the kernel: slim / strong / hybrid run upstream's TreeSupport, organic (the kernel default, and
//  what a tree type on 'default' resolves to upstream) is left out so an organic slice keeps its exact parameter set.
check('support_style tree_slim / tree_strong / tree_hybrid set tree_style',
  ['slim', 'strong', 'hybrid'].every(style => deriveKernelParams({ support_style: `tree_${style}` }).tree_style === style))
check('organic, default and grid send no tree_style',
  ['organic', 'default', 'grid'].every(style => !('tree_style' in deriveKernelParams({ support_style: style }))))
check('an unconsumed key is reported', ignoredKernelSettings({ spaghetti_detector: true }).includes('spaghetti_detector'))
check('null map reports nothing', ignoredKernelSettings(null).length === 0)

console.log('\n[settings: infill patterns the kernel lacks (issue 80)]')
const { KERNEL_PATTERNS } = await import('../../engine/src/settings.js')
const { KERNEL_INFILL_PATTERNS } = await import('../../engine/src/warnings.js')
// The engine's Node-safe copy feeds result.warnings, the settings one feeds the panel and ignoredKernelSettings.
check('the engine warning list and the settings list agree',
  JSON.stringify([...KERNEL_INFILL_PATTERNS].sort()) === JSON.stringify([...KERNEL_PATTERNS].sort()))
check('lightning is reported ignored', ignoredKernelSettings({ sparse_infill_pattern: 'lightning' }).includes('sparse_infill_pattern'))
check('...and derives to rectilinear', deriveKernelParams({ sparse_infill_pattern: 'lightning' }).sparse_infill_pattern === 'rectilinear')
check('the cubic family reaches the kernel', ['cubic', 'adaptivecubic', 'quartercubic', 'supportcubic']
  .every(pattern => deriveKernelParams({ sparse_infill_pattern: pattern }).sparse_infill_pattern === pattern))
check('gyroid is not reported', !ignoredKernelSettings({ sparse_infill_pattern: 'gyroid' }).length)

console.log('\n[settings: applyPreset clear-then-merge]')
const abs = { chamber_temperature: [60], nozzle_temperature: [255] }
const pla = { nozzle_temperature: [220] }
const materialKeys = ['chamber_temperature', 'nozzle_temperature']
const applied = applyPreset({ layer_height: 0.2, ...abs }, pla, materialKeys)
check('the previous pick\'s leftover keys are cleared', !('chamber_temperature' in applied))
check('the new preset and unrelated keys survive', applied.nozzle_temperature[0] === 220 && applied.layer_height === 0.2)
check('a null preset applies nothing', applyPreset({ ...abs }, null, materialKeys).chamber_temperature[0] === 60)

console.log(failures ? `\n${failures} CHECK(S) FAILED\n` : '\nALL KERNEL-PARAM CHECKS PASSED\n')
process.exit(failures ? 1 : 0)
