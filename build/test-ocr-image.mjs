// Exercise the shipped worker using only synthetic pixels on a private non-input desktop.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { ComputerUse } from '../lib/core/index.js'
import { requirePrivateDesktop } from './private-desktop-test.mjs'

requirePrivateDesktop(import.meta.filename)

// Generate images entirely in memory using the Windows inbox System.Drawing assembly.
const data = execFileSync(path.join(process.env.WINDIR, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
  ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Drawing
    $bmp = [Drawing.Bitmap]::new(600, 150)
    $g = [Drawing.Graphics]::FromImage($bmp)
    $font = [Drawing.Font]::new('Arial', 60, [Drawing.FontStyle]::Bold, [Drawing.GraphicsUnit]::Pixel)
    try {
      $g.Clear([Drawing.Color]::White)
      $g.TextRenderingHint = [Drawing.Text.TextRenderingHint]::AntiAliasGridFit
      $g.DrawString('784156', $font, [Drawing.Brushes]::Black, 110, 32)
      foreach ($format in [Drawing.Imaging.ImageFormat]::Png, [Drawing.Imaging.ImageFormat]::Jpeg, [Drawing.Imaging.ImageFormat]::Bmp) {
        $stream = [IO.MemoryStream]::new()
        try {
          $bmp.Save($stream, $format)
          [Convert]::ToBase64String($stream.ToArray())
        } finally { $stream.Dispose() }
      }
    } finally { $font.Dispose(); $g.Dispose(); $bmp.Dispose() }
  `], { encoding: 'utf8', windowsHide: true, timeout: 30000 }).trim().split(/\r?\n/)
assert.equal(data.length, 3)
const [png, jpeg, bmp] = data
const cu = new ComputerUse()
const read = args => cu.call('ocrImage', { image: png, width: 600, height: 150, ...args }, 30000)
try {
  for (const image of [png, jpeg]) {
    const result = await read({ image })
    assert.deepEqual(result.region, [0, 0, 600, 150])
    assert.equal(result.scale, 2)
    assert.ok(result.language)
    assert.match(result.text.replace(/\s/g, ''), /784156/)
    const words = result.lines.flatMap(line => line.words)
    assert.ok(words.length)
    for (const { x, y, w, h } of words) {
      assert.ok(x > 100 && y > 25 && w > 0 && h > 0 && x + w <= 400 && y + h <= 120,
        'recognized words use original image coordinates')
    }
  }
  for (const fields of [{ width: 0 }, { height: -1 }, { width: '600' }, { width: 600.5 },
    { width: 601 }, { height: 151 }, { width: 4096, height: 4097 }]) {
    await assert.rejects(read(fields), /OCR_IMAGE_SIZE/)
  }
  for (const fields of [{ path: 'unused.png' }, { hwnd: 1 }, { x: 55 }, { scale: 1 }]) {
    await assert.rejects(read(fields), /OCR_IMAGE_ARGUMENTS/)
  }
  await assert.rejects(read({ image: bmp }), /OCR_IMAGE_FORMAT/)
  await assert.rejects(read({ image: '' }), /OCR_IMAGE_DATA/)
  await assert.rejects(read({ image: '!!!!' }), /OCR_IMAGE_DATA/)
  await assert.rejects(read({ image: png.slice(0, 16) }), /OCR_IMAGE_DATA/)
  // 8 MiB and 8 MiB + 1 both require the same number of base64 characters.
  await assert.rejects(read({ image: Buffer.alloc(8 * 1024 * 1024 + 1).toString('base64') }), /OCR_IMAGE_DATA: decoded image exceeds/)
  assert.equal(fs.existsSync(process.env.DSH_COMPUTER_USE_OWNER_FILE), false, 'no desktop lease')
  assert.equal(fs.existsSync(process.env.DSH_COMPUTER_USE_AUDIT_LOG), false, 'no actuation')
  assert.equal((await cu.call('ping')).pong, true, 'worker survives malformed images')
  console.log('ok test-ocr-image — PNG/JPEG text and coordinates, size and format checks, no desktop lease')
} finally {
  await cu.kill()
}
