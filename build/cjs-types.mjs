import { copyFileSync, readdirSync, writeFileSync } from 'node:fs'

// The declaration files use relative imports. Give CommonJS consumers
// the same declarations under their own package scope.
writeFileSync('dist/cjs/package.json', '{"type":"commonjs"}\n')
for (const name of readdirSync('dist/esm')) {
  if (name.endsWith('.d.ts')) copyFileSync('dist/esm/' + name, 'dist/cjs/' + name)
}
