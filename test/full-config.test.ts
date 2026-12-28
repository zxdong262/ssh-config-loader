import { it, expect } from 'vitest'
import * as path from 'node:path'
import { loadAndConvert } from '../src/index.js'

it('converts the full config without reading or exporting personal keys', () => {
  const bookmarks = loadAndConvert({
    configPath: path.join(__dirname, 'full-config'),
    includeDefaultPaths: false,
    defaultUsername: 'defaultuser',
    readIdentityFiles: false
  })
  const find = (title: string) => bookmarks.find(b => b.title === title)

  expect(find('dev-server1')).toMatchObject({
    type: 'ssh', host: 'dev1.example.com', username: 'developer', port: 2222,
    keepaliveInterval: 60000, keepaliveCountMax: 3
  })
  expect(find('multiple-identities')?.identityFiles).toEqual([
    '~/.ssh/id_rsa', '~/.ssh/id_ed25519', '~/.ssh/id_ecdsa'
  ])
  expect(find('with-certificate')).toMatchObject({
    privateKeyPath: './test/id_ed25519_test', certificatePath: './test/id_ed25519_test-cert.pub'
  })
  expect(bookmarks.every(b => b.privateKey == null && b.certificate == null)).toBe(true)
  expect(find('multi-forward')?.sshTunnels?.map(t => t.sshTunnel)).toEqual([
    'forwardLocalToRemote', 'forwardRemoteToLocal', 'dynamicForward'
  ])
})
