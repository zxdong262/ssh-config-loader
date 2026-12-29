import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import {
  getResolvedConfig, loadAndConvert, loadSshConfigFromFile, resolveHost,
  sshConfigHostToBookmark, sshConfigToBookmarks
} from '../src/index.js'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'loader-'))
  vi.stubEnv('HOME', dir)
  vi.stubEnv('USERPROFILE', dir)
  mkdirSync(join(dir, '.ssh'))
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

function write (name: string, data: string): string {
  const file = join(dir, name)
  writeFileSync(file, data)
  return file
}

function convert (text: string) {
  return loadAndConvert({ configPath: write('config', text), includeDefaultPaths: false, readIdentityFiles: false })
}

describe('reading configuration files', () => {
  it('handles global options, multi-alias blocks, repeated blocks and negated patterns', () => {
    const bookmarks = convert([
      'ServerAliveInterval 1m30s',
      'Host dev-* !dev-db',
      '  User project',
      '  IdentityFile ~/.ssh/%n',
      'Host dev-app dev-db # production hosts',
      '  HostName %h.example.test',
      '  User operations',
      '  User ignored',
      '  IdentityFile "/path with spaces/#file" # note',
      'Host dev-app',
      '  Port=2222',
      'Host *',
      '  Port 22',
      '  ServerAliveCountMax 4',
      'Host *',
      '  ConnectTimeout 2m'
    ].join('\n'))
    expect(bookmarks).toMatchObject([
      {
        title: 'dev-app', host: 'dev-app.example.test', username: 'project', port: 2222,
        identityFiles: ['~/.ssh/dev-app', '/path with spaces/#file']
      },
      { title: 'dev-db', username: 'operations', port: 22, privateKeyPath: '/path with spaces/#file' }
    ])
    for (const b of bookmarks) {
      expect(b).toMatchObject({ keepaliveInterval: 90000, keepaliveCountMax: 4, readyTimeout: 120000 })
    }
  })

  it('keeps the first value across files and merges extra options without truncating them', () => {
    write('.ssh/config', 'Host shared\n User default\n Port 2222\n Custom 10.2.0.3')
    const configPath = write('custom', 'Host shared\n User first\n Other 10ms')
    const [b] = loadAndConvert({ configPath })
    expect(b).toMatchObject({ username: 'first', port: 2222 })
    expect(b.description).toContain('custom=10.2.0.3')
    expect(b.description).toContain('other=10ms')
  })

  it('preserves significant leading zeros in HostKeyAlias tokens', () => {
    expect(convert('Host foo\n HostKeyAlias 0007\n IdentityFile /keys/%k')[0].privateKeyPath).toBe('/keys/0007')
  })

  it('keeps the parser output in declaration order and safe to pass over IPC', () => {
    const file = write('ordered', 'Host before\nHost dev-* !dev-no\n User dev\nHost dev-no dev-yes\nHost before\n Port 4422')
    const config = structuredClone(loadSshConfigFromFile(file))
    expect(config.hosts.map(h => h.host)).toEqual(['before', 'dev-*', 'dev-no', 'dev-yes'])
    expect(config.hosts[0].port).toBe(4422)
    expect(getResolvedConfig(config.hosts, 'dev-no')?.user).toBeUndefined()
    expect(getResolvedConfig(config.hosts, 'dev-yes')?.user).toBe('dev')
  })

  it('expands relative and quoted includes in lexical order and restores the parent block', () => {
    write('.ssh/20.conf', 'Host server\n User second')
    write('.ssh/10.conf', 'Host server\n User first')
    write('.ssh/options file', 'Port 2222\nHost other\n User unexpected')
    const bookmarks = convert([
      'Include *.conf',
      'Host server',
      '  Include "~/.ssh/options file"',
      '  HostName example.test',
      'Host other',
      '  User separate'
    ].join('\n'))
    expect(bookmarks).toMatchObject([
      { title: 'server', username: 'first', port: 2222, host: 'example.test' },
      { title: 'other', username: 'separate', port: 22 }
    ])
  })

  it('detects recursive includes and tolerates missing patterns', () => {
    write('.ssh/loop', 'Include loop')
    expect(() => convert('Include loop')).toThrow(/Recursive/)
    expect(convert('Include absent-*\nHost ok')).toHaveLength(1)
  })

  it.each(['', '~/.ssh/'])('treats a leading ! as a filename in %s includes and globs', prefix => {
    write('.ssh/!profile', 'Port 2345')
    write('.ssh/!one.conf', 'User from-glob')
    write('.ssh/other.conf', 'IdentityFile unexpected')
    const [b] = convert('Host dest\n Include ' + prefix + '!profile ' + prefix + '!*.conf')
    expect(b).toMatchObject({ port: 2345, username: 'from-glob' })
    expect(b.privateKeyPath).toBeUndefined()
  })

  it('ignores an Include that expands to the config directory', () => {
    expect(convert('Host dest\n Include ~/.ssh/%j\n Port 2201')[0].port).toBe(2201)
  })

  it.skipIf(process.platform === 'win32')('follows symlinks before processing parent directories in includes', () => {
    mkdirSync(join(dir, '.ssh/internal/deep'), { recursive: true })
    symlinkSync('internal/deep', join(dir, '.ssh/current'))
    write('.ssh/internal/settings', 'User intended')
    write('.ssh/settings', 'User wrong')
    const [a, b] = convert('Host a\n Include current/../settings\nHost b\n Include missing/../settings')
    expect([a.username, b.username]).toEqual(['intended', ''])
  })

  it('requires a literal dot for hidden files and directories in Include globs', () => {
    mkdirSync(join(dir, '.ssh', '.hidden'))
    write('.ssh/.hidden/old.conf', 'User ignored')
    write('.ssh/.disabled.conf', 'User disabled')
    write('.ssh/prod.conf', 'User prod')
    const [b] = convert('Host dest\n Include [!0-9]*/*.conf [!0-9]*.conf')
    expect(b.username).toBe('prod')
    expect(convert('Host dest\n Include .*.conf')[0].username).toBe('disabled')
  })

  it('keeps a dot in a bracket class distinct from a literal leading dot', () => {
    mkdirSync(join(dir, '.ssh', '.private'))
    write('.ssh/.private/options', 'User hidden')
    write('.ssh/.extra.conf', 'Port 5555')
    const [a, b] = convert('Host a\n Include [.]*.conf [.]*/*\nHost b\n Include .*.conf .*/options')
    expect(a).toMatchObject({ port: 22, username: '' })
    expect(b).toMatchObject({ port: 5555, username: 'hidden' })
  })

  it('uses bracket expressions exclusively as character classes in Include globs', () => {
    write('.ssh/1.conf', 'Port 2345')
    write('.ssh/2.conf', 'User team')
    write('.ssh/[12].conf', 'IdentityFile unintended')
    const [b] = convert('Host dest\n Include [12].conf')
    expect(b).toMatchObject({ port: 2345, username: 'team' })
    expect(b.privateKeyPath).toBeUndefined()
  })

  it.skipIf(process.platform === 'win32')('matches escaped characters in POSIX includes', () => {
    write('.ssh/prod.conf', 'Port 2211')
    write('.ssh/.hidden', 'User private')
    const [a, b, c] = convert('Host a\n Include *\\.conf\nHost b\n Include prod\\.conf\nHost c\n Include \\.*')
    expect([a.port, b.port, c.username]).toEqual([2211, 2211, 'private'])
  })

  it('preserves HostKeyAlias case while expanding includes and normalizes it for key files', () => {
    write('.ssh/Custom-profile.conf', 'Port 1234')
    const [b] = convert('Host dest\n HostKeyAlias Custom\n Include %k-*.conf\n IdentityFile /keys/%k')
    expect(b).toMatchObject({ port: 1234, privateKeyPath: '/keys/custom' })
  })

  it('expands variables and per-alias tokens in includes and identity settings', () => {
    vi.stubEnv('CONFIG_ROOT', dir)
    vi.stubEnv('MISSING_PATH', undefined)
    write('.ssh/one-ops', 'Port 2376')
    write('.ssh/two-ops', 'Port 2377')
    const [a, b] = convert([
      'Host one two', ' User ops', ' Include "${CONFIG_ROOT}/.ssh/%n-%r"',
      ' IdentityFile ${MISSING_PATH}/missing', ' IdentityFile ${HOME}/key-%r',
      ' CertificateFile ${HOME}/cert-%p', ' IdentityAgent ${HOME}/socket'
    ].join('\n'))
    expect(a).toMatchObject({ port: 2376, privateKeyPath: dir + '/key-ops', certificatePath: dir + '/cert-2376', sshAgent: dir + '/socket' })
    expect(b).toMatchObject({ port: 2377, certificatePath: dir + '/cert-2377' })
    expect(convert('Host one\n IdentityAgent ${SSH_AUTH_SOCK}')[0].sshAgent).toBe('${SSH_AUTH_SOCK}')
    expect(convert('Host one\n IdentityAgent ${MISSING_PATH}/socket')[0].useSshAgent).toBe(false)
  })

  it('resolves static variable includes and rejects tokenized include cycles', () => {
    write('.ssh/aliases', 'Host alias\n User shared')
    expect(convert('Include ${HOME}/.ssh/aliases')[0].username).toBe('shared')
    write('.ssh/loop', 'Include %n')
    expect(() => convert('Host loop\n Include %n')).toThrow(/Recursive/)
  })

  it('expands the last jump alias and uses the correct hostname at each phase', () => {
    const hash = (host: string, port: number) => createHash('sha1')
      .update(hostname() + host + String(port) + 'opsRelay').digest('hex')
    write('.ssh/' + hash('BackEnd.Test', 22), 'Port 2345')
    write('.ssh/Relay', 'IdentityFile /keys/%n/%h/%k/%j/%C')
    const [b] = convert([
      'Host EXAMPLE', ' HostName BackEnd.Test', ' User ops',
      ' ProxyJump first,guest@Relay:2022', ' Include %C %j'
    ].join('\n'))
    expect(b.port).toBe(2345)
    expect(b.privateKeyPath).toBe('/keys/EXAMPLE/backend.test/EXAMPLE/Relay/' + hash('backend.test', 2345))
  })

  it.each([
    ['ssh://guest@Relay:2345/', 'Relay'],
    ['guest@[::1]:2345', '::1'],
    ['guest@relay-%n:2345', 'relay-%n'],
    ['NoNe', '']
  ])('uses the host portion of %s in jump path tokens', (proxy, expected) => {
    const [b] = convert('Host target\n ProxyJump ' + proxy + '\n IdentityFile key-%j')
    expect(b.privateKeyPath).toBe('key-' + expected)
  })

  it('respects Match boundaries, quoted arguments, comments and case-sensitive users', () => {
    const [one, two] = convert([
      'Host "server one" two',
      '  User Alice',
      'Match OriginalHost TWO user=Alice',
      '  Port 2000',
      'Match user=alice',
      '  HostName unexpected',
      'Match exec "ignored command"',
      '  User never',
      '  IdentityFile unexpected',
      'Match all',
      '  ConnectTimeout 2m5s'
    ].join('\n'))
    expect(one).toMatchObject({ host: 'server one', port: 22, readyTimeout: 125000 })
    expect(two).toMatchObject({ host: 'two', port: 2000, readyTimeout: 125000 })
    expect(one.privateKeyPath).toBeUndefined()
    expect(two.privateKeyPath).toBeUndefined()
  })

  it('keeps Match active after an include changes a field used by its condition', () => {
    write('.ssh/redirect', 'HostName destination')
    const [b] = convert('Host alias\nMatch host alias\n Include redirect\n Port 2200')
    expect(b).toMatchObject({ host: 'destination', port: 2200 })
  })

  it('retains equals signs inside an inline Match pattern', () => {
    const [a, b] = convert('Host a\n User foo=bar\nHost b\n User foo\nMatch user=foo=bar\n Port 4444')
    expect([a.port, b.port]).toEqual([4444, 22])
  })

  it('rejects partial numeric values and timer overflow', () => {
    const [b] = convert('Host invalid\n Port 22oops\n Port 4422\n ServerAliveInterval 30w\n ConnectTimeout 12foo\n ServerAliveCountMax 0')
    expect(b.port).toBe(4422)
    expect(b.keepaliveCountMax).toBe(0)
    expect(b.keepaliveInterval).toBeUndefined()
    expect(b.readyTimeout).toBeUndefined()
  })

  it('resolves TCP service names in ports, jump hosts and forwarding endpoints', () => {
    const [other, b] = convert([
      'Host other', 'Host dest', ' Port https', ' ProxyJump relay:https,ssh://ops@[::1]:ssh',
      ' LocalForward http localhost:https', ' RemoteForward [::1]:https', ' DynamicForward localhost:ssh'
    ].join('\n'))
    expect(other.port).toBe(22)
    expect(b.port).toBe(443)
    expect(b.connectionHoppings).toMatchObject([{ host: 'relay', port: 443 }, { host: '::1', port: 22 }])
    expect(b.sshTunnels).toMatchObject([
      { sshTunnel: 'forwardLocalToRemote', sshTunnelLocalPort: 80, sshTunnelRemotePort: 443 },
      { sshTunnel: 'dynamicForward', sshTunnelLocalPort: 22 },
      { sshTunnel: 'remoteDynamicForward', sshTunnelRemotePort: 443 }
    ])
  })

  it('resolves aliases without converting pattern entries into literal destinations', () => {
    const hosts = [{ host: 'a.*', user: 'team' }, { host: 'a.?', port: 2222 }, { host: 'a.b', hostName: 'server' }]
    const defaults = { host: '*', user: 'fallback', serverAliveInterval: 15 }
    expect(resolveHost(hosts, 'a.b')).toBe(hosts[2])
    expect(resolveHost(hosts, 'axb', defaults)).toBe(defaults)
    expect(getResolvedConfig(hosts, 'a.b', defaults)).toMatchObject({
      host: 'a.b', hostName: 'server', user: 'team', port: 2222, serverAliveInterval: 15
    })
    expect(getResolvedConfig(hosts, 'a.c')?.host).toBe('a.c')
    expect(getResolvedConfig([], 'other')).toBeUndefined()
    expect(sshConfigToBookmarks([hosts[2]], { hosts })).toHaveLength(1)
  })

  it.each(['Host prod-*\n User first\nHost *-east', 'Host * !except'])('retains wildcard order for undeclared jumps with %s', rules => {
    const configPath = write('rules', [
      'Host dest', ' ProxyJump prod-east', rules,
      ' Port 2222', ' IdentityFile /keys/east',
      'Host prod-*', ' Port 3333', ' IdentityFile /keys/prod'
    ].join('\n'))
    const config = structuredClone(loadSshConfigFromFile(configPath))
    expect(resolveHost(config.hosts, 'prod-east')).toBe(config.hosts[1])
    expect(getResolvedConfig(config.hosts, 'prod-east')).toMatchObject({
      port: 2222, identityFileList: ['/keys/east', '/keys/prod']
    })
    for (const b of [
      loadAndConvert({ configPath, includeDefaultPaths: false, readIdentityFiles: false })[0],
      sshConfigHostToBookmark(config.hosts[0], { ...config, readIdentityFiles: false })
    ]) {
      expect(b.connectionHoppings).toMatchObject([{ port: 2222, identityFiles: ['/keys/east', '/keys/prod'] }])
    }
  })

  it('interleaves defaults and wildcard sections in serialized manual lookups', () => {
    const configPath = write('ordered', [
      'Host dest', ' ProxyJump edge-us',
      'Host *', ' User central', ' IdentityFile /keys/central',
      'Host edge-*', ' User us', ' IdentityFile /keys/us',
      'Host *', ' Port 2222', ' IdentityFile /keys/shared',
      'Host *-us', ' Port 3333', ' IdentityFile /keys/region',
      'Host *', ' IdentityFile /keys/last'
    ].join('\n'))
    const config = structuredClone(loadSshConfigFromFile(configPath))
    const files = ['/keys/central', '/keys/us', '/keys/shared', '/keys/region', '/keys/last']
    expect(getResolvedConfig(config.hosts, 'edge-us', config.defaults)).toMatchObject({
      user: 'central', port: 2222, identityFileList: files
    })
    for (const b of [
      loadAndConvert({ configPath, includeDefaultPaths: false, readIdentityFiles: false })[0],
      sshConfigHostToBookmark(config.hosts[0], { ...config, readIdentityFiles: false })
    ]) {
      expect(b.connectionHoppings).toMatchObject([{ username: 'central', port: 2222, identityFiles: files }])
    }
  })

  it('retains concrete aliases on a global Host line and uses its settings in file order', () => {
    const configPath = write('aliases', [
      'Host dest', ' ProxyJump relay-eu',
      'Host * common', ' User global', ' IdentityFile /global',
      'Host relay-*', ' User later', ' IdentityFile /later'
    ].join('\n'))
    const config = structuredClone(loadSshConfigFromFile(configPath))
    expect(config.hosts.map(h => h.host)).toEqual(['dest', 'common', 'relay-*'])
    expect(config.defaults?.user).toBe('global')
    for (const b of [
      loadAndConvert({ configPath, includeDefaultPaths: false, readIdentityFiles: false })[0],
      sshConfigHostToBookmark(config.hosts[0], { ...config, readIdentityFiles: false })
    ]) {
      expect(b.connectionHoppings).toMatchObject([{ username: 'global', identityFiles: ['/global', '/later'] }])
    }
  })

  it('only exports wildcard templates with concrete destinations after HostName expansion', () => {
    const bookmarks = sshConfigToBookmarks([
      { host: 'dev-*', hostName: '%h.example.org' },
      { host: 'ops-?', hostName: 'gateway.example.org' },
      { host: 'dev-box' }
    ], { excludeDefaults: false })
    expect(bookmarks.map(b => b.host)).toEqual(['gateway.example.org', 'dev-box.example.org'])
  })
})

describe('bookmark conversion', () => {
  it('uses the credentials for each hop, including explicit user and port overrides', () => {
    const key = write('destination.key', 'test destination key')
    const jumpKey = write('jump.key', 'test jump key')
    const configPath = write('config', [
      'Host gateway',
      '  HostName relay.example.test',
      '  User default',
      '  Port 2200',
      '  IdentityFile "' + jumpKey + '"',
      '  IdentityAgent none',
      'Host destination',
      '  User service',
      '  IdentityFile "' + key + '"',
      '  ProxyJump ops@gateway:4444,ssh://guest@[::1]:2222'
    ].join('\n'))
    const [, b] = loadAndConvert({ configPath, includeDefaultPaths: false })
    expect(b.privateKey).toBe('test destination key')
    expect(b.connectionHoppings).toMatchObject([
      { host: 'relay.example.test', username: 'ops', port: 4444, privateKey: 'test jump key', useSshAgent: false },
      { host: '::1', port: 2222, username: 'guest' }
    ])
    expect(b.connectionHoppings?.[1].privateKey).toBeUndefined()
    expect(b.identityFiles).toBeUndefined()
    expect(b.privateKeyPath).toBeUndefined()
  })

  it('resolves nested jump hosts and detects cycles', () => {
    const [dest] = convert('Host dest\n ProxyJump relay\nHost relay\n ProxyJump entry\nHost entry\n HostName entry.example')
    expect(dest.connectionHoppings?.map(h => h.host)).toEqual(['entry.example', 'relay'])
    expect(() => convert('Host a\n ProxyJump b\nHost b\n ProxyJump a')).toThrow(/Recursive ProxyJump/)
  })

  it('does not reuse the destination user for an unconfigured jump in a file', () => {
    const [b] = convert('Host target\n User service-account\n ProxyJump gateway')
    expect(b.username).toBe('service-account')
    expect(b.connectionHoppings).toMatchObject([{ host: 'gateway', username: '' }])
  })

  it('resolves jump users and identity paths consistently for files and in-memory host lists', () => {
    vi.stubEnv('USER', 'demo')
    const configPath = write('routes', [
      'Host dest', ' User service', ' ProxyJump edge,relay',
      'Host edge relay', ' IdentityFile /keys/%r'
    ].join('\n'))
    const config = loadSshConfigFromFile(configPath)
    const options = { ...config, readIdentityFiles: false }
    for (const b of [
      loadAndConvert({ configPath, includeDefaultPaths: false, readIdentityFiles: false })[0],
      sshConfigHostToBookmark(config.hosts[0], options),
      sshConfigToBookmarks(config.hosts, { readIdentityFiles: false })[0]
    ]) {
      expect(b.username).toBe('service')
      expect(b.connectionHoppings).toMatchObject([
        { username: '', privateKeyPath: '/keys/demo' },
        { username: 'demo', privateKeyPath: '/keys/demo' }
      ])
    }
  })

  it('uses the effective user for downstream logins and leaves the first prompt available', () => {
    vi.stubEnv('USER', 'local-login')
    const [b] = convert([
      'Host dest', ' ProxyJump edge,relay,admin@last', ' IdentityFile /keys/%r',
      'Host relay', ' IdentityFile /keys/%r'
    ].join('\n'))
    expect(b).toMatchObject({ username: 'local-login', privateKeyPath: '/keys/local-login' })
    expect(b.connectionHoppings).toMatchObject([
      { username: '' }, { username: 'local-login', privateKeyPath: '/keys/local-login' }, { username: 'admin' }
    ])
  })

  it('applies each endpoint compression preference independently', () => {
    const [b] = convert([
      'Host dest', ' ProxyJump edge,relay', ' Compression yes',
      'Host edge', ' Compression no', 'Host relay', ' Compression yes'
    ].join('\n'))
    expect(b.compress).toEqual(['zlib@openssh.com', 'none'])
    expect(b.connectionHoppings?.map(h => h.compress)).toEqual([['none'], ['zlib@openssh.com', 'none']])
  })

  it('keeps downstream default identities local and preserves explicit IdentityFile none', () => {
    const [b] = convert('IdentityAgent none\nHost target\n ProxyJump first,middle,last\nHost last\n IdentityFile none')
    expect(b.identityFiles).toContain('~/.ssh/id_ed25519')
    expect(b.identitiesOnly).toBe(false)
    expect(b.connectionHoppings?.[1].identityFiles).toEqual(b.identityFiles)
    expect(b.connectionHoppings?.[2].identityFiles).toEqual([])
  })

  it('retains an empty local identity file as a path on downstream endpoints', () => {
    const key = write('empty.key', '')
    const configPath = write('routes', 'IdentityAgent none\nIdentityFile "' + key + '"\nHost dest\n ProxyJump edge,relay')
    const [dest] = loadAndConvert({ configPath, includeDefaultPaths: false })
    for (const endpoint of [dest, dest.connectionHoppings?.[1]]) {
      expect(endpoint).toMatchObject({ privateKeyPath: key, identityFiles: [key] })
      expect(endpoint?.privateKey).toBeUndefined()
    }
  })

  it('distinguishes a different user on the same jump alias from a cycle', () => {
    const [b] = convert('Host same\n User guest\nMatch originalhost same user guest\n ProxyJump admin@same:2222')
    expect(b.connectionHoppings).toMatchObject([{ host: 'same', username: 'admin', port: 2222 }])
  })

  it('checks every endpoint of a comma-separated jump route for loops', () => {
    expect(() => convert('Host target\n ProxyJump relay,target')).toThrow(/Recursive ProxyJump/)
    expect(() => convert('Host target\n ProxyJump relay,relay')).toThrow(/Recursive ProxyJump/)
    expect(convert('Host target\n ProxyJump relay,target:2222')[0].connectionHoppings).toHaveLength(2)
  })

  it('rejects a direct jump to the effective hostname with the same user and port', () => {
    const prefix = 'Host dest\n HostName Server.Example\n User ops\n Port 2222\n ProxyJump '
    for (const jump of ['ops@server.example:2222', 'edge,ops@server.example:2222', 'server.example:2222']) {
      expect(() => convert(prefix + jump)).toThrow(/Recursive ProxyJump/)
    }
    for (const jump of ['guest@server.example:2222', 'ops@server.example:2200', 'ops@server.example:2222,edge']) {
      expect(convert(prefix + jump)[0].hasHopping).toBe(true)
    }
    expect(() => convert('Host dest\n ProxyJump edge,relay\nHost relay\n HostName edge')).toThrow(/Recursive ProxyJump/)
  })

  it('checks a direct jump against the requested port before resolving the jump alias', () => {
    const [b] = convert([
      'Host dest', ' HostName relay', ' Port 2222', ' User ops', ' ProxyJump relay',
      'Host relay', ' HostName gateway.example', ' Port 2222', ' User ops'
    ].join('\n'))
    expect(b.connectionHoppings).toMatchObject([{ host: 'gateway.example', port: 2222 }])
    expect(() => convert('Host dest\n HostName relay\n ProxyJump relay\nHost relay\n Port 2222'))
      .toThrow(/Recursive ProxyJump/)
  })

  it.each(['none', '/destination.sock'])('isolates jump agents from destination IdentityAgent %s', agent => {
    const [b] = convert('Host target\n IdentityAgent ' + agent + '\n ProxyJump relay,second')
    expect(b.sshAgent).toBe(agent)
    expect(b.connectionHoppings).toMatchObject([
      { host: 'relay', useSshAgent: true, sshAgent: '' },
      { host: 'second', useSshAgent: true, sshAgent: '' }
    ])
  })

  it('omits a proxy command overridden by the preceding jump from the description', () => {
    const b = sshConfigHostToBookmark({ host: 'app', proxyJump: 'first,second' }, {
      hosts: [{ host: 'second', proxyCommand: 'ignored' }]
    })
    expect(b.description).toBeUndefined()
  })

  it('records an unsupported proxy command on the first hop in the bookmark description', () => {
    const [b] = convert('Host target\n ProxyJump gateway\nHost gateway\n ProxyCommand nc %h %p')
    expect(b.description).toContain('Proxy (gateway): nc %h %p')
  })

  it('uses the effective username consistently for Match and path tokens', () => {
    vi.stubEnv('USER', 'local-user')
    const configPath = write('config', [
      'Host test', ' IdentityFile /keys/%r', 'Match user fallback', ' Port 2222',
      'Match user local-user', ' Port 3333'
    ].join('\n'))
    const options = { configPath, includeDefaultPaths: false, readIdentityFiles: false }
    expect(loadAndConvert(options)[0]).toMatchObject({ port: 3333, privateKeyPath: '/keys/local-user' })
    expect(loadAndConvert({ ...options, defaultUsername: '' })[0]).toMatchObject({
      username: '', port: 3333, privateKeyPath: '/keys/local-user'
    })
    expect(loadAndConvert({ ...options, defaultUsername: 'fallback' })[0]).toMatchObject({
      username: 'fallback', port: 2222, privateKeyPath: '/keys/fallback'
    })
  })

  it('supports user names containing @ and tokenized default jump users', () => {
    vi.stubEnv('USER', 'local-user')
    const [b] = convert('Host target\n ProxyJump %r@first,ops@example.com@relay:2222')
    expect(b.connectionHoppings).toMatchObject([
      { host: 'first', username: 'local-user' },
      { host: 'relay', username: 'ops@example.com', port: 2222 }
    ])
  })

  it('uses the jump user, port and alias in Match conditions and file paths', () => {
    const [b] = convert([
      'Host target',
      '  ProxyJump ops@relay-%n:2400',
      'Host relay-*',
      '  HostName %h.example',
      'Match originalhost relay-* user ops',
      '  IdentityFile ~/.ssh/%r-%h-%p'
    ].join('\n'))
    expect(b.connectionHoppings).toMatchObject([{
      host: 'relay-target.example', username: 'ops', port: 2400,
      privateKeyPath: '~/.ssh/ops-relay-target.example-2400'
    }])
  })

  it.each([
    ['ssh://guest;opt@relay:2022', 'guest'],
    ['ssh://guest+ops@relay:2022', 'guest ops'],
    ['ssh://guest%2Bops%3Bteam@relay:2022', 'guest+ops;team'],
    ['guest+ops;opt@relay:2022', 'guest+ops;opt'],
    ['guest:ops@relay:2022', 'guest:ops']
  ])('parses the login name in %s before Match and path expansion', (jump, username) => {
    const [b] = convert('Host target\n ProxyJump ' + jump + '\nMatch user "' + username + '"\n IdentityFile /keys/%r')
    expect(b.connectionHoppings).toMatchObject([{ host: 'relay', port: 2022, username, privateKeyPath: '/keys/' + username }])
  })

  it('resolves includes and paths against the explicit preceding jump of each hop', () => {
    write('.ssh/edge-settings', 'Port 2299')
    const [b] = convert([
      'Host target', ' ProxyJump ops@edge:2200,relay,final',
      'Host relay', ' User team', ' ProxyJump ignored', ' Include %j-settings',
      ' IdentityFile /keys/%j-%n', ' IdentityAgent /sockets/%C',
      'Host final', ' CertificateFile /certs/%j'
    ].join('\n'))
    const hash = createHash('sha1').update(hostname() + 'relay2299teamedge').digest('hex')
    expect(b.connectionHoppings).toMatchObject([
      { host: 'edge', port: 2200 },
      { host: 'relay', port: 2299, privateKeyPath: '/keys/edge-relay', sshAgent: '/sockets/' + hash },
      { host: 'final', certificatePath: '/certs/relay' }
    ])
    const manual = sshConfigHostToBookmark({ host: 'dest', proxyJump: 'edge-%n,relay' }, {
      hosts: [{ host: 'relay', proxyJumpList: ['other'], identityFile: '/keys/%j' }],
      readIdentityFiles: false
    })
    expect(manual.connectionHoppings?.[1].privateKeyPath).toBe('/keys/edge-dest')
  })

  it('passes the expanded jump name to the next hop for includes and key paths', () => {
    write('.ssh/edge-target-settings', 'Port 2500')
    const [b] = convert([
      'Host target', ' ProxyJump edge-%n,relay', 'Host relay',
      ' Include %j-settings', ' IdentityFile /keys/%j-%n'
    ].join('\n'))
    expect(b.connectionHoppings).toMatchObject([
      { host: 'edge-target' },
      { host: 'relay', port: 2500, privateKeyPath: '/keys/edge-target-relay' }
    ])
  })

  it('keeps agent forwarding opt-in and honors explicit compression settings', () => {
    const [a, b, c] = convert([
      'Host a', ' ForwardAgent YES', ' Compression yes',
      'Host b', ' IdentityAgent none', ' ForwardAgent yes', ' Compression no',
      'Host c', ' IdentityAgent /agent'
    ].join('\n'))
    expect(a).toMatchObject({ useSshAgent: true, agentForward: true, compress: ['zlib@openssh.com', 'none'] })
    expect(b).toMatchObject({ useSshAgent: false, agentForward: false, compress: ['none'] })
    expect(c.agentForward).toBeUndefined()
  })

  it('only forwards a named socket when it matches the authentication agent', () => {
    const bookmarks = convert([
      'Host a', ' IdentityAgent /tmp/agent-%h', ' ForwardAgent /tmp/agent-a',
      'Host b', ' IdentityAgent SSH_AUTH_SOCK', ' ForwardAgent $SSH_AUTH_SOCK',
      'Host c', ' IdentityAgent $MY_AGENT', ' ForwardAgent ${MY_AGENT}',
      'Host d', ' IdentityAgent /tmp/first', ' ForwardAgent /tmp/other',
      'Host e', ' IdentityAgent none', ' ForwardAgent $SSH_AUTH_SOCK',
      'Host f', ' IdentityAgent $MY_AGENT', ' ForwardAgent $OTHER_AGENT'
    ].join('\n'))
    expect(bookmarks.map(b => b.agentForward)).toEqual([true, true, true, false, false, false])
    expect(bookmarks[0].sshAgent).toBe('/tmp/agent-a')
  })

  it('resolves a jump through a scoped include even when it has no literal host entry', () => {
    write('.ssh/relay', 'User from-include\nPort 5555')
    const [b] = convert('Host dest\n ProxyJump edge-us\nHost edge-*\n Include relay')
    expect(b.connectionHoppings).toMatchObject([{ host: 'edge-us', username: 'from-include', port: 5555 }])
  })

  it('honors the first active proxy setting in each section', () => {
    const [a, b, c] = convert([
      'Host a', ' ProxyJump NoNe', ' ProxyCommand fallback',
      'Host b', ' ProxyCommand nc -X connect %h %p', ' ProxyJump ignored',
      'Host c', ' ProxyJump jumphost', ' ProxyCommand ignored'
    ].join('\n'))
    expect(a.connectionHoppings).toBeUndefined()
    expect(a.description).toBe('Proxy: fallback')
    expect(b.connectionHoppings).toBeUndefined()
    expect(b.description).toContain('nc -X connect %h %p')
    expect(c.connectionHoppings).toMatchObject([{ host: 'jumphost' }])
    expect(c.description).toBeUndefined()
  })

  it('allows a command after disabled jumps but honors ProxyCommand none across sections', () => {
    const [a, b] = convert([
      'Host a', ' ProxyJump none',
      'Host b', ' ProxyCommand none',
      'Host *', ' ProxyJump relay', ' ProxyCommand fallback %h %p'
    ].join('\n'))
    expect(a.connectionHoppings).toBeUndefined()
    expect(a.description).toBe('Proxy: fallback %h %p')
    expect(b.connectionHoppings).toBeUndefined()
    expect(b.description).toBeUndefined()
  })

  it('treats only a bare ProxyCommand none as disabled', () => {
    const [a, b, c] = convert([
      'Host a', ' ProxyCommand none # note',
      'Host b', ' ProxyCommand "none"',
      'Host c', ' ProxyCommand = NoNe  '
    ].join('\n'))
    expect(a.description).toBe('Proxy: none # note')
    expect(b.description).toBe('Proxy: "none"')
    expect(c.description).toBeUndefined()
  })

  it('keeps a raw ProxyCommand starting with # ahead of a fallback jump', () => {
    const [b] = convert('Host dest\n ProxyCommand #disabled\n ProxyJump fallback')
    expect(b.description).toBe('Proxy: #disabled')
    expect(b.connectionHoppings).toBeUndefined()
  })

  it('strips adjacent comments from ProxyJump without changing other fields', () => {
    const [a, b, c] = convert([
      'Host a', ' User ops#team', ' ProxyJump relay#team',
      'Host b', ' ProxyJump relay:2222#team',
      'Host c', ' ProxyJump edge,ssh://admin@relay:2200#note,ignored',
      'Host relay', ' HostName bastion.example'
    ].join('\n'))
    expect(a.username).toBe('ops#team')
    expect(a.connectionHoppings).toMatchObject([{ host: 'bastion.example' }])
    expect(b.connectionHoppings).toMatchObject([{ host: 'bastion.example', port: 2222 }])
    expect(c.connectionHoppings).toMatchObject([
      { host: 'edge' }, { host: 'bastion.example', port: 2200, username: 'admin' }
    ])
  })

  it.each(['*-eu', '*'])('retains a command after a disabled jump in serialized Host %s', rule => {
    const configPath = write('routes', [
      'Host target', ' ProxyJump relay-eu', 'Host relay-*', ' ProxyJump none',
      'Host ' + rule, ' ProxyJump other', ' ProxyCommand example %h %p', ' ProxyCommand ignored'
    ].join('\n'))
    const config = structuredClone(loadSshConfigFromFile(configPath))
    expect(getResolvedConfig(config.hosts, 'relay-eu', config.defaults)?.proxyCommand).toBe('example %h %p')
    expect(getResolvedConfig(config.hosts, 'other-eu', config.defaults)?.proxyJump).toBe('other')
    expect(getResolvedConfig(config.hosts, 'other-eu', config.defaults)?.proxyCommand).toBeUndefined()
    const manual = sshConfigHostToBookmark(config.hosts[0], { ...config, readIdentityFiles: false })
    const [direct] = loadAndConvert({ configPath, includeDefaultPaths: false, readIdentityFiles: false })
    expect(manual.description).toBe('Proxy (relay-eu): example %h %p')
    expect(manual.description).toBe(direct.description)
  })

  it('keeps public key paths and agent settings separate from forwarding', () => {
    const [b] = convert('Host target\n IdentityFile signer.pub\n IdentityAgent /agent\n IdentitiesOnly yes\n ForwardAgent no')
    expect(b).toMatchObject({
      identityFiles: ['signer.pub'], sshAgent: '/agent', useSshAgent: true, identitiesOnly: true, agentForward: false
    })
    expect(b.privateKey).toBeUndefined()
    expect(b.privateKeyPath).toBeUndefined()
  })

  it('preserves a single quoted path in each endpoint identity list', () => {
    const [b] = convert('Host dest\n ProxyJump relay\n IdentityFile "~/.ssh/key "\nHost relay\n IdentityFile " jump"')
    expect(b).toMatchObject({ privateKeyPath: '~/.ssh/key ', identityFiles: ['~/.ssh/key '] })
    expect(b.connectionHoppings).toMatchObject([{ privateKeyPath: ' jump', identityFiles: [' jump'] }])
  })

  it('honors a single identityFile passed directly and reads multiple certificates', () => {
    const key = write('private', 'placeholder')
    const a = write('a', 'first')
    const b = write('b', 'second')
    const host = { host: 'test', identityFile: key, certificateFileList: [a, b] }
    expect(sshConfigHostToBookmark(host)).toMatchObject({ privateKey: 'placeholder', certificate: 'first\nsecond' })
    expect(sshConfigHostToBookmark(host, { readIdentityFiles: false }).privateKeyPath).toBe(key)
    expect(sshConfigHostToBookmark(host, { readIdentityFiles: false }).privateKey).toBeUndefined()
  })

  it('handles bracketed IPv6 in all four forwarding modes and omits invalid ports', () => {
    const [b] = convert([
      'Host relay',
      ' LocalForward [::1]:8080 [2001:db8::1]:80',
      ' RemoteForward [::1]:9000 [::1]:3000',
      ' DynamicForward [::1]:1080',
      ' RemoteForward [::1]:1081',
      ' DynamicForward 65536',
      ' RemoteForward 1000 host:0'
    ].join('\n'))
    expect(b.sshTunnels).toMatchObject([
      { sshTunnel: 'forwardLocalToRemote', sshTunnelLocalHost: '::1', sshTunnelRemoteHost: '2001:db8::1', sshTunnelRemotePort: 80 },
      { sshTunnel: 'forwardRemoteToLocal', sshTunnelRemoteHost: '::1', sshTunnelRemotePort: 9000, sshTunnelLocalHost: '::1', sshTunnelLocalPort: 3000 },
      { sshTunnel: 'dynamicForward', sshTunnelLocalHost: '::1', sshTunnelLocalPort: 1080 },
      { sshTunnel: 'remoteDynamicForward', sshTunnelRemoteHost: '::1', sshTunnelRemotePort: 1081 }
    ])
  })

  it('honors forwarding restrictions and accumulates forwards without duplicates', () => {
    const [a, b] = convert('Host a\n ClearAllForwardings yes\nHost b\n PermitRemoteOpen none\nHost *\n RemoteForward 1080\n LocalForward 2000 localhost:22\n LocalForward 2000 localhost:22')
    expect(a.sshTunnels).toBeUndefined()
    expect(b.sshTunnels).toMatchObject([{ sshTunnel: 'forwardLocalToRemote' }])
  })

  it('expands forwarding arguments without dropping missing destinations into SOCKS mode', () => {
    vi.stubEnv('LISTEN', '127.0.0.1:4000')
    vi.stubEnv('FWDHOST', 'gateway')
    vi.stubEnv('FWDPORT', '4444')
    vi.stubEnv('MISSING_FWD', undefined)
    const [b] = convert([
      'Host dest',
      ' LocalForward ${LISTEN} ${FWDHOST}:9000',
      ' RemoteForward 5002 ${FWDHOST}:${FWDPORT}',
      ' RemoteForward ${FWDPORT}',
      ' DynamicForward localhost:${FWDPORT}',
      ' RemoteForward 6001 ${MISSING_FWD}',
      ' LocalForward 6002 ${MISSING_FWD}:3030'
    ].join('\n'))
    expect(b.sshTunnels).toMatchObject([
      { sshTunnel: 'forwardLocalToRemote', sshTunnelLocalPort: 4000, sshTunnelRemoteHost: 'gateway' },
      { sshTunnel: 'forwardRemoteToLocal', sshTunnelRemotePort: 5002, sshTunnelLocalHost: 'gateway', sshTunnelLocalPort: 4444 },
      { sshTunnel: 'dynamicForward', sshTunnelLocalPort: 4444 },
      { sshTunnel: 'remoteDynamicForward', sshTunnelRemotePort: 4444 }
    ])
  })

  it('parses without loading identity contents', () => {
    const config = loadSshConfigFromFile(write('ssh', 'Host a\n IdentityFile ~/.ssh/id_rsa'))
    expect(config.hosts[0].identityFileList).toEqual(['~/.ssh/id_rsa'])
  })
})
