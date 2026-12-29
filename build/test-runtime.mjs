// Keep this standalone so the same checks run in an installed tarball
// consumer without Vite, Vitest or TypeScript on the runtime under test.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as esm from 'ssh-config-loader'

const cjs = createRequire(import.meta.url)('ssh-config-loader')
assert.deepEqual(Object.keys(esm).sort(), Object.keys(cjs).sort())

const home = mkdtempSync(join(tmpdir(), 'loader-runtime-'))
try {
  process.env.HOME = process.env.USERPROFILE = home
  const dir = join(home, '.ssh')
  mkdirSync(dir)
  const configPath = join(dir, 'config')
  writeFileSync(join(dir, 'edge.conf'), 'Host edge\n HostName gateway.test\n Port 2222')
  writeFileSync(configPath, [
    'Include missing *.conf edge.conf/missing edge.conf/subdir/*.conf',
    'Host target',
    '  HostName %h.example.org',
    '  ProxyJump ops@edge',
    '  IdentityFile /keys/%j-%r',
    '  RemoteForward [::1]:9000 localhost:3000',
    'Match originalhost target',
    '  User deploy',
    '  HostKeyAlias test'
  ].join('\n'))

  for (const api of [esm, cjs]) {
    assert.deepEqual(api.loadAndConvert({ includeDefaultPaths: false }), [])
    const [edge, target] = api.loadAndConvert({ configPath, includeDefaultPaths: false, readIdentityFiles: false })
    const [, imported] = await api.loadAndConvertAsync({ configPath, includeDefaultPaths: false, readIdentityFiles: false })
    assert.equal(imported.privateKeyPath, target.privateKeyPath)
    assert.equal(imported.connectionHoppings[0].host, edge.host)
    assert.equal(edge.host, 'gateway.test')
    assert.equal(target.host, 'target.example.org')
    assert.equal(target.privateKeyPath, '/keys/edge-deploy')
    assert.match(target.description, /hostkeyalias=test/)
    const [jump] = target.connectionHoppings
    assert.deepEqual([jump.host, jump.username, jump.port], ['gateway.test', 'ops', 2222])
    const [forward] = target.sshTunnels
    assert.deepEqual([forward.sshTunnelRemoteHost, forward.sshTunnelRemotePort], ['::1', 9000])
    assert.deepEqual([forward.sshTunnelLocalHost, forward.sshTunnelLocalPort], ['localhost', 3000])
  }
  console.log('ESM and CommonJS runtime checks passed on Node.js ' + process.version)
} finally {
  rmSync(home, { recursive: true, force: true })
}
