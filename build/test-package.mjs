import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const require = createRequire(import.meta.url)

// Use the package's self-reference so tsc checks both exports conditions.
const dir = mkdtempSync('dist/consumer-')
try {
  const files = ['mts', 'cts'].map(ext => {
    const file = join(dir, 'consumer.' + ext)
    writeFileSync(file, `
      import { loadAndConvert, loadAndConvertAsync, type AsyncImportOptions, type ElectermBookmarkSsh } from 'ssh-config-loader'
      const options: AsyncImportOptions = { useOpenSSH: false, readIdentityFiles: false }
      const imported: Promise<ElectermBookmarkSsh[]> = loadAndConvertAsync(options)
      const result: ElectermBookmarkSsh[] = loadAndConvert({ includeDefaultPaths: false })
    `)
    return file
  })
  execFileSync(process.execPath, [
    require.resolve('typescript/bin/tsc'), '--noEmit', '--strict', '--target', 'es2021',
    '--module', 'node16', '--moduleResolution', 'node16', ...files
  ], { stdio: 'inherit' })
} finally {
  rmSync(dir, { recursive: true, force: true })
}
