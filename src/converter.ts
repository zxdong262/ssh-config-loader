import * as fs from 'node:fs'
import * as os from 'node:os'
import { portNumber } from './options.js'
import { getResolvedConfig, isWildcardPattern } from './resolver.js'
import type { SshConfigHost, ElectermBookmarkSsh, ToBookmarkOptions } from './types.js'

export interface SshConfigHostToBookmarkOptions extends ToBookmarkOptions {
  defaults?: SshConfigHost
  /** Additional hosts to consult when resolving patterns and jump hosts. */
  hosts?: SshConfigHost[]
  /** File-backed resolution for jumps, including aliases without a Host entry. */
  resolve?: (alias: string, user?: string) => SshConfigHost
}

function generateId (): string {
  return Date.now().toString() + '-' + Math.random().toString(36).substring(2, 9)
}

function fileContents (file: string): string | undefined {
  const expanded = file.replace(/^~(?=[/\\]|$)/, () => os.homedir())
  try {
    if (fs.statSync(expanded).isFile()) return fs.readFileSync(expanded, 'utf8')
  } catch {
    // Keep paths to keys that are not currently available.
  }
  return undefined
}

function enabled (value?: string): boolean {
  return /^(yes|true)$/i.test(value ?? '')
}

function address (config: SshConfigHost, options: ToBookmarkOptions): {
  host: string
  port: number
  username: string
  expand: (name: string) => string
} {
  const host = (config.hostName ?? config.host).replace(/%[%h]/g, t => t === '%%' ? '%' : config.host)
  const port = config.port ?? options.defaultPort ?? 22
  const username = config.user ?? options.defaultUsername ?? ''
  const tokens: Record<string, string> = { '%': '%', h: host, n: config.host, p: String(port), r: username, d: os.homedir() }
  const expand = (name: string): string => name.replace(/%([%hnprd])/g, (_, key: string) => tokens[key])
  return { host, port, username, expand }
}

function endpoint (config: SshConfigHost, options: ToBookmarkOptions): ElectermBookmarkSsh {
  const { host, port, username, expand } = address(config, options)
  const result: ElectermBookmarkSsh = { type: 'ssh', host, port, username, authType: 'privateKey' }
  const files = (config.identityFileList ?? []).filter(f => f !== 'none' && f !== '').map(expand)
  // Retain the legacy single-key snapshot. Multiple files and public-only
  // agent identities need their paths and declaration order at connection time.
  const first = files.find(file => !file.endsWith('.pub'))
  if (first != null) {
    const key = options.readIdentityFiles !== false && files.length === 1 ? fileContents(first) : undefined
    if (key != null) result.privateKey = key
    else result.privateKeyPath = first
  }
  if (files.length > 1 || (config.identityFileList != null && first == null)) result.identityFiles = files

  const certificates = (config.certificateFileList ?? []).filter(f => f !== 'none' && f !== '').map(expand)
  if (options.readIdentityFiles === false) {
    if (certificates.length > 0) result.certificatePath = certificates[0]
  } else {
    const contents = certificates.map(fileContents).filter(s => s != null && s !== '')
    if (contents.length > 0) result.certificate = contents.join('\n')
  }

  if (config.identityAgent != null && config.identityAgent !== '') {
    result.sshAgent = expand(config.identityAgent)
    result.useSshAgent = !/^none$/i.test(config.identityAgent)
  }
  if (config.identitiesOnly != null) result.identitiesOnly = enabled(config.identitiesOnly)
  else if (config.identityFileList != null) result.identitiesOnly = false
  return result
}

function parseJump (value: string): { alias: string, user?: string, port?: number } {
  const uri = /^ssh:\/\//i.test(value)
  const authority = uri ? value.slice(6).replace(/\/$/, '') : value
  const match = /^(?:([^@:\s/]+)@)?(?:\[([^\]\s]+)\]|([^@:\s/[\]]+))(?::(\d+))?$/.exec(authority)
  const port = match?.[4] == null ? undefined : portNumber(match[4])
  if (match == null || (match[4] != null && port == null)) throw new Error('Invalid ProxyJump target')
  const user = uri && match[1] != null ? decodeURIComponent(match[1]) : match[1]
  return { alias: match[2] ?? match[3], user, port }
}

function jumpHosts (
  target: SshConfigHost,
  options: SshConfigHostToBookmarkOptions
): NonNullable<ElectermBookmarkSsh['connectionHoppings']> {
  const route: NonNullable<ElectermBookmarkSsh['connectionHoppings']> = []
  const visited = new Set([target.host])
  let current = target
  while (true) {
    const jumps = current.proxyJumpList ?? current.proxyJump?.split(',') ?? []
    if (jumps.length === 0 || (jumps.length === 1 && /^none$/i.test(jumps[0]))) return route
    const { expand } = address(current, options)
    const group = jumps.map(value => {
      const { alias, user, port } = parseJump(expand(value.trim()))
      const resolved = options.resolve?.(alias, user) ??
        getResolvedConfig(options.hosts ?? [], alias, options.defaults) ?? { host: alias }
      // File-based jumps resolve independently. Keep the historical username
      // fallback for callers converting an isolated host object.
      const config = {
        ...resolved,
        user: user ?? resolved.user ?? options.defaultUsername ?? (options.resolve == null ? target.user : undefined),
        port: port ?? resolved.port
      }
      const hop = endpoint(config, options)
      const { type, ...fields } = hop
      return { config, fields: { ...fields, id: generateId() } }
    })
    // In a comma-separated chain only the first hop may supply a preceding jump.
    current = group[0].config
    if (visited.has(current.host) || visited.size > 32) throw new Error('Recursive ProxyJump for ' + target.host)
    visited.add(current.host)
    route.unshift(...group.map(entry => entry.fields))
  }
}

function tunnels (config: SshConfigHost): NonNullable<ElectermBookmarkSsh['sshTunnels']> {
  const results: NonNullable<ElectermBookmarkSsh['sshTunnels']> = []
  if (enabled(config.clearAllForwardings)) return results
  for (const forward of config.localForward ?? []) {
    results.push({
      id: generateId(),
      sshTunnel: 'forwardLocalToRemote',
      sshTunnelLocalHost: forward.bindAddress ?? '127.0.0.1',
      sshTunnelLocalPort: forward.port,
      sshTunnelRemoteHost: forward.host,
      sshTunnelRemotePort: forward.hostPort
    })
  }
  for (const forward of config.remoteForward ?? []) {
    results.push({
      id: generateId(),
      sshTunnel: 'forwardRemoteToLocal',
      sshTunnelRemoteHost: forward.bindAddress ?? '127.0.0.1',
      sshTunnelRemotePort: forward.port,
      sshTunnelLocalHost: forward.host,
      sshTunnelLocalPort: forward.hostPort
    })
  }
  for (const forward of config.dynamicForward ?? []) {
    results.push({
      id: generateId(),
      sshTunnel: 'dynamicForward',
      sshTunnelLocalHost: forward.bindAddress ?? '127.0.0.1',
      sshTunnelLocalPort: forward.port
    })
  }
  // A bookmark cannot enforce a PermitRemoteOpen destination allowlist.
  if (config.permitRemoteOpen == null || /^any$/i.test(config.permitRemoteOpen)) {
    for (const forward of config.remoteDynamicForward ?? []) {
      results.push({
        id: generateId(),
        sshTunnel: 'remoteDynamicForward',
        sshTunnelRemoteHost: forward.bindAddress ?? '127.0.0.1',
        sshTunnelRemotePort: forward.port
      })
    }
  }
  return results
}

export function sshConfigHostToBookmark (
  host: SshConfigHost,
  options: SshConfigHostToBookmarkOptions = {}
): ElectermBookmarkSsh {
  const config = getResolvedConfig([host, ...(options.hosts ?? [])], host.host, options.defaults) ?? host
  const bookmark = endpoint(config, options)
  bookmark.title = config.host
  if (config.forwardAgent != null) {
    bookmark.agentForward = enabled(config.forwardAgent) && bookmark.useSshAgent !== false
    if (bookmark.agentForward) bookmark.useSshAgent = true
  }
  if (config.serverAliveInterval != null) bookmark.keepaliveInterval = config.serverAliveInterval * 1000
  if (config.serverAliveCountMax != null) bookmark.keepaliveCountMax = config.serverAliveCountMax
  if (config.connectTimeout != null) bookmark.readyTimeout = config.connectTimeout * 1000
  if (config.compress != null) bookmark.compress = enabled(config.compress) ? ['zlib@openssh.com', 'none'] : ['none']

  const hops = jumpHosts(config, options)
  if (hops.length > 0) {
    bookmark.connectionHoppings = hops
    bookmark.hasHopping = true
  }
  const forwards = tunnels(config)
  if (forwards.length > 0) bookmark.sshTunnels = forwards

  const details: string[] = []
  if (bookmark.host !== config.host) details.push('SSH to ' + bookmark.host)
  if (config.proxyCommand != null && !/^none$/i.test(config.proxyCommand)) details.push('Proxy: ' + config.proxyCommand)
  if (config.controlMaster != null) details.push('ControlMaster: ' + config.controlMaster)
  const extras = Object.entries(config.extraOptions ?? {}).map(([k, v]) => k + '=' + String(v))
  if (extras.length > 0) details.push('Extra: ' + extras.join(', '))
  if (details.length > 0) bookmark.description = details.join(' | ')
  return bookmark
}

export interface SshConfigToBookmarksOptions extends SshConfigHostToBookmarkOptions {
  /** If false, include wildcard entries with a concrete HostName. */
  excludeDefaults?: boolean
}

export function sshConfigToBookmarks (
  hosts: SshConfigHost[],
  options: SshConfigToBookmarksOptions = {}
): ElectermBookmarkSsh[] {
  const context = { ...options, hosts: options.hosts ?? hosts }
  return hosts
    .filter(h => !h.host.startsWith('!') && (options.excludeDefaults === false || !isWildcardPattern(h.host)))
    .filter(h => (h.hostName ?? h.host) !== '' && !isWildcardPattern(h.hostName ?? h.host))
    .map(host => sshConfigHostToBookmark(host, context))
}
