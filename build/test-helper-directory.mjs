import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ComputerUse } from '../lib/core/index.js'
import { AttentionNative } from '../lib/attention-native.js'
import { requirePrivateDesktop } from './private-desktop-test.mjs'

requirePrivateDesktop(import.meta.filename)
const previous = process.cwd()
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-update-lock-'))
const install = path.join(dir, 'Mock Host')
const moved = path.join(dir, 'Mock Host.old')
const cu = new ComputerUse()
const attention = new AttentionNative({ exe: path.join(dir, 'absent.exe'), hostPid: 0, dataDir: dir })
try {
  fs.mkdirSync(install)
  process.chdir(install)
  await Promise.all([cu.call('windows'), attention.start()])
  process.chdir(previous)
  fs.renameSync(install, moved)
  fs.renameSync(moved, install)
  assert.equal(cu.proc.exitCode, null)
  assert.equal(attention.child.exitCode, null)
  assert.equal((await attention.request('probe')).status, 'no-window')
  assert.ok(Array.isArray((await cu.call('windows')).windows))
  console.log('ok helper directory: live worker and attention process allow host directory rename and remain functional')
} finally {
  process.chdir(previous)
  await Promise.all([cu.kill(), attention.close()])
  assert.equal(path.dirname(dir), path.resolve(os.tmpdir()))
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}
