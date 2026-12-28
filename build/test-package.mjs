import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const esm = await import('ssh-config-loader')
const cjs = require('ssh-config-loader')
assert.deepEqual(Object.keys(esm).sort(), Object.keys(cjs).sort())
for (const api of [esm, cjs]) {
  assert.deepEqual(api.loadAndConvert({ includeDefaultPaths: false }), [])
}

// Use the package's self-reference so tsc checks both exports conditions.
const dir = mkdtempSync('dist/consumer-')
try {
  const files = ['mts', 'cts'].map(ext => {
    const file = join(dir, 'consumer.' + ext)
    writeFileSync(file, `
      import { loadAndConvert, type ElectermBookmarkSsh } from 'ssh-config-loader'
      const result: ElectermBookmarkSsh[] = loadAndConvert({ includeDefaultPaths: false })
    `)
    return file
  })
  execFileSync(process.execPath, [
    require.resolve('typescript/bin/tsc'), '--noEmit', '--strict', '--target', 'es2022',
    '--module', 'node16', '--moduleResolution', 'node16', ...files
  ], { stdio: 'inherit' })
} finally {
  rmSync(dir, { recursive: true, force: true })
}
