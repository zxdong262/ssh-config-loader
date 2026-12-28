import { defineConfig } from 'vite'
import { resolve } from 'path'

export default defineConfig({
  build: {
    target: 'node16',
    lib: {
      entry: resolve(__dirname, '../src/index.ts'),
      name: 'SshConfigLoader',
      formats: ['es'],
      fileName: 'index'
    },
    outDir: 'dist/esm',
    emptyOutDir: true,
    rollupOptions: {
      external: ['node:fs', 'node:path', 'node:os', 'node:process', 'node:crypto', 'minimatch']
    }
  },
  resolve: {
    conditions: ['import', 'module']
  }
})
