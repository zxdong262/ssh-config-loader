import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadAndConvertAsync, type AsyncImportOptions } from '../src/index.js'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'loader-async-'))
  vi.stubEnv('HOME', dir)
  vi.stubEnv('USERPROFILE', dir)
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

function convert (lines: string[], options: AsyncImportOptions = {}) {
  const configPath = join(dir, 'config')
  writeFileSync(configPath, lines.join('\n'))
  return loadAndConvertAsync({ configPath, includeDefaultPaths: false, readIdentityFiles: false, ...options })
}

describe('async file import', () => {
  it('combines tagged, final, negated and repeated Match conditions in order', async () => {
    const [app] = await convert([
      'Host app', '  HostName %h.Example', '  Tag Admin', '  RemoteForward 9000',
      'Match !final originalhost APP', '  User alice',
      'Match originalhost z* originalhost *pp', '  IdentityFile unrelated.pub',
      'Match tagged admin', '  IdentityFile wrong-case.pub',
      'Match tagged=Admin host APP.EXAMPLE user alice', '  IdentityFile first.pub',
      'Match final', 'Host app.example', '  IdentitiesOnly yes',
      "  IdentityFile 'dir with spaces/key.pub'", '  RemoteForward 9000'
    ])
    expect(app).toMatchObject({
      username: 'alice', host: 'app.example', identitiesOnly: true,
      identityFiles: ['first.pub', 'dir with spaces/key.pub'],
      sshTunnels: [{ sshTunnel: 'remoteDynamicForward', sshTunnelRemotePort: 9000 }]
    })
  })

  it('keeps the original hostname when only the final pass sets HostName', async () => {
    const [app] = await convert([
      'Host app', 'Match final originalhost app', '  HostName destination.example', '  User final',
      'Host destination.example', '  Port 2222'
    ])
    expect(app).toMatchObject({ title: 'app', host: 'app', port: 22, username: 'final' })
  })

  it('uses the normalized hostname in final-pass Include paths', async () => {
    writeFileSync(join(dir, 'frag-app.example'), 'ProxyCommand helper %h')
    const rows = await convert([
      'Host App', '  HostName %h.Example', 'Match final', '  Include "' + join(dir, 'frag-%h') + '"'
    ])
    expect(rows).toEqual([])
  })

  it('uses per-hop session types and URI overrides during includes and token expansion', async () => {
    writeFileSync(join(dir, 'relay-2222'), 'IdentityFile /keys/%n-%r-%p-%j')
    const [target] = await convert([
      'Host target', '  HostName 127.0.0.1', '  CanonicalizeHostname yes',
      '  ProxyJump first,ssh://alice%40domain@relay:2222/',
      'Host relay', '  Include "' + join(dir, '%n-%p') + '"', '  ProxyCommand ignored',
      'Match canonical originalhost target', '  User remote',
      'Match sessiontype shell !command rsync', '  IdentityFile shell.pub',
      'Match sessiontype none', '  IdentityFile forwarding.pub'
    ])
    expect(target).toMatchObject({
      username: 'remote', identityFiles: ['shell.pub'],
      connectionHoppings: [
        { host: 'first', identityFiles: ['forwarding.pub'] },
        { host: 'relay', username: 'alice@domain', port: 2222, identityFiles: ['/keys/relay-alice@domain-2222-first', 'forwarding.pub'] }
      ]
    })
  })

  it('skips only affected aliases and routes without running commands', async () => {
    const marker = join(dir, 'ran')
    const onSkip = vi.fn()
    const rows = await convert([
      'Host direct', '  ProxyJump None', '  ProxyCommand unused',
      'Host blocked', '  ProxyCommand helper %h',
      'Host dynamic', 'Host via', '  ProxyJump dynamic',
      'Host other', '  ProxyJump blocked', 'Host loop', '  ProxyJump loop',
      'Host malformed', '  ProxyJump ssh://%QQ@relay',
      'Match exec "touch ' + marker + '" originalhost dynamic', '  IdentitiesOnly yes',
      'Host good'
    ], { onSkip, useOpenSSH: true })
    expect(rows.map(b => b.title)).toEqual(['direct', 'good'])
    expect(onSkip.mock.calls.map(([alias]) => alias)).toEqual(['blocked', 'dynamic', 'via', 'other', 'loop', 'malformed'])
    expect(existsSync(marker)).toBe(false)
  })

  it('discovers aliases from active tokenized includes in declaration order', async () => {
    writeFileSync(join(dir, 'frag-22'), 'Host from-frag\n Port 2022')
    const rows = await convert(['Host seed', 'Host *', '  Include "' + join(dir, 'frag-%p') + '"'])
    expect(rows.map(b => [b.title, b.port])).toEqual([['seed', 22], ['from-frag', 2022]])
  })

  it('rejects commands before canonicalization and after a final pass', async () => {
    const onSkip = vi.fn()
    const rows = await convert([
      'Host private', '  ProxyCommand helper %h', '  CanonicalizeHostname yes',
      'Host second', 'Match final originalhost second', '  ProxyCommand helper %h'
    ], { onSkip })
    expect(rows).toEqual([])
    expect(onSkip.mock.calls).toEqual([
      ['private', 'Requires ProxyCommand for private'], ['second', 'Requires ProxyCommand for second']
    ])
  })

  it('does not forward the agent when an unresolved rule may disable it', async () => {
    const rows = await convert([
      'Host app other', 'Match exec "true" originalhost app', '  ForwardAgent no',
      'Host *', '  ForwardAgent yes'
    ])
    expect(rows.map(b => b.agentForward)).toEqual([false, true])
  })

  it('preserves per-hop timers and accepts tokenized jump ports with %j and %C', async () => {
    const [app] = await convert([
      'Host app', '  Port 2222', '  ProxyJump first,ssh://%r@relay:%p',
      '  IdentityFile /keys/%j', '  IdentityAgent /sock/%C', '  CertificateFile /cert/%j',
      'Host relay', '  ServerAliveInterval 5', '  ServerAliveCountMax 7', '  ConnectTimeout 9'
    ], { defaultUsername: 'operator' })
    expect(app).toMatchObject({
      privateKeyPath: '/keys/relay', certificateFiles: ['/cert/relay'], sshAgent: expect.stringMatching(/^\/sock\/[a-f0-9]{40}$/),
      connectionHoppings: [
        { host: 'first' },
        { host: 'relay', username: 'operator', port: 2222, keepaliveInterval: 5000, keepaliveCountMax: 7, readyTimeout: 9000 }
      ]
    })
  })

  it('requires opt-in for native probes and never assumes unknown restrictions are absent', async () => {
    const rows = await convert([
      'Host canonical', '  CanonicalizeHostname yes',
      'Host limited', '  RemoteForward 9000',
      'Match localnetwork 127.0.0.0/8 originalhost limited', '  PermitRemoteOpen none',
      'Host other', 'Match version "*" originalhost other', '  IdentityAgent none',
      'Host safe'
    ])
    expect(rows.map(b => b.title)).toEqual(['safe'])
  })

  it('keeps expanded certificate paths and leaves private keys unread on every endpoint', async () => {
    const key = join(dir, 'key')
    writeFileSync(key, 'private')
    const [target] = await convert([
      'Host target', '  ProxyJump relay', 'Host *', '  IdentityFile "' + key + '"',
      '  CertificateFile /cert/%n', '  CertificateFile /cert/%n-2', '  IdentityAgent /tmp/%%-%n'
    ])
    const hop = target.connectionHoppings?.[0]
    for (const endpoint of [target, hop]) {
      expect(endpoint?.privateKey).toBeUndefined()
      expect(endpoint?.privateKeyPath).toBe(key)
      expect(endpoint?.certificateFiles).toEqual(['/cert/' + endpoint?.host, '/cert/' + endpoint?.host + '-2'])
      expect(endpoint?.sshAgent).toBe('/tmp/%-' + endpoint?.host)
    }
  })

  it('applies destination restrictions and ClearAllForwardings to resolved tunnels', async () => {
    const rows = await convert([
      'Host open limited cleared', '  RemoteForward 9000', '  RemoteForward [::1]:9001',
      '  RemoteForward 9002 localhost:3000', '  RemoteForward 0', '  RemoteForward /tmp/remote.sock',
      '  DynamicForward 1080', '  LocalForward 8000 localhost:80',
      'Host open', '  PermitRemoteOpen any', 'Host limited', '  PermitRemoteOpen intranet:80',
      'Host cleared', '  ClearAllForwardings yes'
    ])
    const tcp = ['forwardLocalToRemote', 'forwardRemoteToLocal', 'dynamicForward']
    expect(rows.map(b => b.sshTunnels?.map(t => t.sshTunnel))).toEqual([
      [...tcp, 'remoteDynamicForward', 'remoteDynamicForward'], tcp, undefined
    ])
  })
})
