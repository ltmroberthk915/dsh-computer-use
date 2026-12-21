// One reviewed, non-interactive behavior gate for source and packed artifacts.
// Tests requiring real input or unisolated desktop hooks are listed explicitly.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'

/**
 * The package.json of an installed dependency, resolved exactly as Node would from `packageRoot`.
 *
 * `require.resolve.paths` yields the real candidate directories (nested first, then every hoisted
 * parent node_modules up the tree); `require.resolve(name + '/package.json')` then confirms which
 * one the runtime would actually load — not merely which directory happens to exist. Returns
 * undefined when the dependency is not installed at all, so the caller can fail loudly instead of
 * silently borrowing a copy from somewhere else.
 */
function resolveInstalled (requireFrom, name) {
  try {
    const manifest = requireFrom.resolve(`${name}/package.json`)
    if (fs.existsSync(manifest)) return manifest
  } catch { /* a package without an exported ./package.json falls back to the path walk below */ }
  for (const dir of requireFrom.resolve.paths(name) ?? []) {
    const manifest = path.join(dir, name, 'package.json')
    if (fs.existsSync(manifest)) return manifest
  }
  return undefined
}

const sourceRoot = path.resolve(import.meta.dirname, '..')
const packageIndex = process.argv.indexOf('--package')
const packageRoot = packageIndex >= 0 ? path.resolve(process.argv[packageIndex + 1] || '') : null
if (packageIndex >= 0 && !process.argv[packageIndex + 1]) throw Error('--package needs an unpacked package path')
const run = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-behavior-'))
const logs = path.join(run, 'logs'); fs.mkdirSync(logs)
let root = sourceRoot
if (packageRoot) {
  if (!fs.existsSync(path.join(packageRoot, 'package.json'))) throw Error('not an unpacked package')
  root = path.join(run, 'package')
  fs.cpSync(packageRoot, root, { recursive: true, filter: p => path.basename(p) !== 'node_modules' })
  fs.mkdirSync(path.join(root, 'build'), { recursive: true })
  // Only test code comes from the checkout; every lib/skill/script under test
  // comes from the actual archive. Never replace packed product code with source.
  for (const item of fs.readdirSync(path.join(sourceRoot, 'build'), { withFileTypes: true })) {
    if (item.isFile() && (/\.(mjs|cs)$/.test(item.name) || item.name === 'key-command-cases.json'))
      fs.copyFileSync(path.join(sourceRoot, 'build', item.name), path.join(root, 'build', item.name))
  }
  fs.cpSync(path.join(sourceRoot, 'build/fixtures'), path.join(root, 'build/fixtures'), { recursive: true })
  // The mirror this gate runs from is a copy, so its bare imports would resolve from the WRONG
  // place. Resolve each DECLARED runtime dependency the way Node itself would from the real
  // package location, then link that exact directory into the mirror. Only the package's own
  // install tree is used — never the source checkout, never a global or a user cache — so the
  // gate verifies the dependencies that were actually installed with the package, whether they
  // are nested inside it or hoisted to a parent node_modules.
  const declared = Object.keys(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies ?? {})
  if (declared.length) {
    const requireFromPackage = createRequire(path.join(packageRoot, 'package.json'))
    for (const name of declared) {
      const manifest = resolveInstalled(requireFromPackage, name)
      if (!manifest) throw Error(`the package declares "${name}" but it is not installed in the package's own tree.\n` +
        `Install the package's dependencies before verifying it:\n  npm install  (in ${packageRoot})`)
      const to = path.join(root, 'node_modules', name)
      fs.mkdirSync(path.dirname(to), { recursive: true })
      // A junction needs an absolute target and needs no elevation on Windows, unlike a file symlink.
      fs.symlinkSync(path.dirname(manifest), to, 'junction')
    }
  }
}
const excluded = {
  'test-route-binding.mjs': 'offline lab-only check requires a separately recorded route and provider',
  'test-turn-deadline.mjs': 'offline benchmark harness check requires the private queue host, outside the shipped plugin',
  'test-evidence-native.mjs': 'requires actual foreground SendInput and keyboard delivery; a never-activated private desktop cannot prove this physical-input property',
  'test-approval-attention.mjs': 'alias imports test-attention.mjs, which is already run directly',
}
const reviewed = new Set([
  'desktop-modes', 'cua-plus', 'ocr-image',
  'approved-read', 'quiet-worker', 'strict-standalone', 'uia-exact-window', 'visible-document', 'covered-document-limit',
  'action-feedback', 'agent-pointer', 'argument-recovery', 'approval-attribution', 'approval-channel', 'ask-invariants', 'ask-merge', 'ask-orphan', 'ask-release',
  'attention-native', 'attention', 'audit-completion', 'batch-coverage', 'buildusermessage', 'bundled-skill', 'client-export',
  // Browser and reference partitions. Each is a pure Node test that starts no window, dispatches
  // no input and touches no desktop, so it runs inside this gate:
  //   browser-bridge  the real bridge over its own loopback port, driven by a synthetic WebSocket
  //                   client (no browser, no extension, no CDP relay)
  //   browser-host    the URL gate, citation grants, page-access guard and tool policy against a
  //                   fake bridge and a fake Page
  //   browser-client  the settings client bundle evaluated in a vm with a fake shell
  //   reference-*     file/app candidate projection and the reference host, against fixtures
  // Only browser-bridge needs installed packages (ws, playwright-core). Under --package they are
  // resolved from the package's OWN install tree by Node's resolver (nested or hoisted), never
  // taken from this checkout; see the copy block above.
  'browser-bridge', 'browser-host', 'browser-client',
  'reference-apps', 'reference-folders', 'reference-host',
  'coactive', 'compact-feedback', 'control-targets', 'core-system-recovery', 'cursor', 'cycle-completion',
  'cycle-no-timeout', 'cycle-open', 'desktop-acceptance-io', 'desktop-ownership', 'drag-options', 'evidence-protocol',
  'exit-coherence', 'feedback-cache-integration', 'feedback-policy', 'glow-pump', 'glow-visual', 'handoff-continuation',
  'handoff-lock', 'handoff-runtime', 'handoff-watchdog', 'host-gate', 'human-handoff', 'indicator-hold', 'input-stamp', 'key-command',
  'kickoff-focus', 'leave-timer', 'mcp-contracts', 'mcp-execution', 'modifier-vk', 'monitor-lifetime', 'native-hardening', 'native-respawn',
  'native-runtime', 'native-fault-lifecycle', 'observation-archive', 'observations', 'op-classification', 'pointer-lease', 'policy', 'preparation',
  // The passive-read pair. `passive-owner` is a pure source/regex guard that starts nothing.
  // `passive-owner-native` re-executes itself on the repository private non-input desktop
  // (requirePrivateDesktop, exactly like uia-native and the other native cases below) and runs two
  // real workers against the test-private DSH_COMPUTER_USE_OWNER_FILE; it dispatches no input beyond
  // the `dryRun` shape that the ownership gate answers before dispatch. Measured: ~3 s, 8 assertions.
  'passive-owner', 'passive-owner-native',
  'release-channel', 'renders', 'root-integration', 'session-identity', 'skill-gate', 'steer-message-shape',
  'task-rules', 'terminal-cleanup', 'timeout-branch', 'turnend-agent', 'turnend-rootagent',
  'ui-geometry', 'uia-budget', 'uia-read-timeout', 'uia-native', 'uia-targets-native', 'verification-region', 'window-management-key',
  // UIA feature coverage (CUA-IMPL-1123). Each of these establishes its own isolation:
  // uia-feature and uia-public-smoke call requirePrivateDesktop (private non-input desktop, verified
  // child desktop, test-private STOP/EXITED/OWNER/AUDIT); uia-tool-contract drives only the
  // registered tool bodies against a recording core and starts no worker or window.
  'uia-feature', 'uia-public-smoke', 'uia-tool-contract',
  'window-screenshot', 'worker-retirement', 'window-snapshot', 'helper-directory', 'official-cua', 'official-stop-native',
].map(name => `test-${name}.mjs`))
const files = fs.readdirSync(path.join(root, 'build')).filter(name => /^test-.+\.mjs$/.test(name)).sort()
const unreviewed = files.filter(name => !reviewed.has(name) && !excluded[name])
if (unreviewed.length) throw Error('Review desktop isolation and add new tests to the gate: ' + unreviewed.join(', '))
const results = []
for (const name of files) {
  if (excluded[name]) { results.push({ name, status: 'excluded', reason: excluded[name] }); continue }
  const state = path.join(run, 'state', name); fs.mkdirSync(state, { recursive: true })
  // Keep generated renders private to this run. Existing previews can be open
  // in a viewer, or belong to a read-only checkout or a concurrent test.
  const env = { ...process.env, DSH_HOME: state, LOCALAPPDATA: path.join(state, 'local'),
    DSH_CU_VISUAL_OUTPUT: path.join(state, 'renders'),
    DSH_COMPUTER_USE_STOP_FILE: path.join(state, 'STOP'), DSH_COMPUTER_USE_EXIT_FILE: path.join(state, 'EXITED'),
    DSH_COMPUTER_USE_OWNER_FILE: path.join(state, 'owner'), DSH_COMPUTER_USE_AUDIT_LOG: path.join(state, 'worker-audit.log') }
  delete env.DSH_CU_NATIVE_RELEASE_LEG; delete env.DSH_CU_DESKTOP_TESTS
  const started = Date.now(), log = path.join(logs, name + '.log')
  const stream = fs.createWriteStream(log)
  const result = await new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(root, 'build', name)], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let tail = '', timedOut = false
    const consume = b => { stream.write(b); tail = (tail + b.toString()).slice(-5000) }
    child.stdout.on('data', consume); child.stderr.on('data', consume)
    const timer = setTimeout(() => { timedOut = true; child.kill() }, 240_000)
    child.once('error', error => { clearTimeout(timer); stream.end(); resolve({ status: 'failed', error: error.message, log }) })
    child.once('close', code => {
      clearTimeout(timer); stream.end()
      resolve({ status: code === 0 && !timedOut ? 'passed' : 'failed', code, timedOut, log,
        ...(code === 0 ? {} : { error: tail }), subcasesSkipped: /\bSKIP\b/.test(tail) })
    })
  })
  results.push({ name, ...result, elapsedMs: Date.now() - started })
  console.log(`${result.status}: ${name}${result.subcasesSkipped ? ' (optional subcases excluded; see log)' : ''}`)
  if (result.status === 'failed') console.log(result.error)
}
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const sourceHash = createHash('sha256').update(fs.readFileSync(path.join(root, 'lib/core/worker.cs'))).digest('hex')
const report = { package: pkg.name, version: pkg.version, packageRoot, testedRoot: root, sourceHash,
  generatedAt: new Date().toISOString(), passed: results.filter(r => r.status === 'passed').length,
  failed: results.filter(r => r.status === 'failed').length, excluded: results.filter(r => r.status === 'excluded').length, results }
const reportPath = path.join(run, 'report.json'); fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify({ report: reportPath, passed: report.passed, failed: report.failed, excluded: report.excluded }))
if (report.failed) process.exitCode = 1
