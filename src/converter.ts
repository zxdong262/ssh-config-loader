import * as fs from 'node:fs'
import * as os from 'node:os'
import { address, effectiveHostName, effectiveUser, parseJump, UnresolvedHost } from './expansion.js'
import { getResolvedConfig, isWildcardPattern } from './resolver.js'
import type { SshConfigHost, ElectermBookmarkSsh, ToBookmarkOptions } from './types.js'

export interface SshConfigHostToBookmarkOptions extends ToBookmarkOptions {
  defaults?: SshConfigHost
  /** Additional hosts to consult when resolving patterns and jump hosts. */
  hosts?: SshConfigHost[]
  /** File-backed resolution for jumps, including aliases without a Host entry. */
  resolve?: (alias: string, user?: string, port?: number, previousJump?: string) => SshConfigHost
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

function agentSetting (value: string, expandPath: (text: string) => string | undefined): string | undefined {
  // Bare agent variables are resolved by Electerm at connection time.
  return /^\$(?:\w+|\{\w+\})$/.test(value) ? value : expandPath(value)
}

function socketName (setting: string): string {
  return setting.replace(/^\$\{(\w+)\}$/, (_, name: string) => '$' + name)
    .replace(/^~(?=[/\\]|$)/, () => os.homedir())
}

function forwardAgent (config: SshConfigHost, bookmark: ElectermBookmarkSsh, options: ToBookmarkOptions): boolean {
  const setting = config.forwardAgent
  if (bookmark.useSshAgent === false || setting == null || /^(no|false|none)$/i.test(setting)) return false
  if (enabled(setting)) return true
  // Electerm can forward only its authentication agent. Compare live
  // variables by name so a change of environment cannot switch agents.
  const socket = agentSetting(setting, address(config, options).expandPath)
  const auth = bookmark.sshAgent == null || bookmark.sshAgent === 'SSH_AUTH_SOCK' ? '$SSH_AUTH_SOCK' : bookmark.sshAgent
  return socket != null && socket !== '' && socketName(socket) === socketName(auth)
}

function endpoint (config: SshConfigHost, options: ToBookmarkOptions): ElectermBookmarkSsh {
  const { host, port, username, expandPath } = address(config, options)
  const result: ElectermBookmarkSsh = { type: 'ssh', host, port, username, authType: 'privateKey' }
  if (config.serverAliveInterval != null) result.keepaliveInterval = config.serverAliveInterval * 1000
  if (config.serverAliveCountMax != null) result.keepaliveCountMax = config.serverAliveCountMax
  if (config.connectTimeout != null) result.readyTimeout = config.connectTimeout * 1000

  if (config.compress != null) result.compress = enabled(config.compress) ? ['zlib@openssh.com', 'none'] : ['none']
  const paths = (names: string[] = []): string[] => names.map(expandPath)
    .filter((f): f is string => f != null && f !== 'none' && f !== '')
  const files = paths(config.identityFileList)
  // Retain the legacy single-key snapshot. Multiple files and public-only
  // agent identities need their paths and declaration order at connection time.
  const first = files.find(file => !file.endsWith('.pub'))
  if (first != null) {
    const key = options.readIdentityFiles !== false && files.length === 1 ? fileContents(first) : undefined
    if (key != null && key.trim() !== '') result.privateKey = key
    else result.privateKeyPath = first
  }
  // Electerm preserves quoted whitespace only for paths in the SSH list.
  if (config.identityFileList != null && result.privateKey == null) result.identityFiles = files

  const certificates = paths(config.certificateFileList)
  if (options.readIdentityFiles === false) {
    if (certificates.length > 0) {
      result.certificatePath = certificates[0]
      result.certificateFiles = certificates
    }
  } else {
    const contents = certificates.map(fileContents).filter(s => s != null && s !== '')
    if (contents.length > 0) result.certificate = contents.join('\n')
  }

  if (config.identityAgent != null && config.identityAgent !== '') {
    const socket = agentSetting(config.identityAgent, expandPath)
    result.sshAgent = socket == null || socket === '' ? 'none' : socket
    result.useSshAgent = !/^none$/i.test(result.sshAgent)
  }
  if (config.identitiesOnly != null) result.identitiesOnly = enabled(config.identitiesOnly)
  else if (config.identityFileList != null) result.identitiesOnly = false
  return result
}

interface JumpRequest {
  alias: string
  user?: string
  port?: number
  previousJump?: string
}

// Suspend at each lookup so both sync and async imports can use the same
// chain, override and cycle rules. Convert only after the route is complete.
export function * jumpRoute (
  target: SshConfigHost,
  options: SshConfigHostToBookmarkOptions
): Generator<JumpRequest, SshConfigHost[], SshConfigHost> {
  const route: SshConfigHost[] = []
  // Only the legacy single-host API has no lookup context for jump users.
  const fallbackUser = options.defaultUsername ?? (options.resolve == null && options.hosts == null ? target.user : undefined)
  function endpointId (config: SshConfigHost): string {
    const { username, port } = address(config, options)
    return JSON.stringify([config.host, effectiveUser(username), port])
  }
  const visited = new Set([endpointId(target)])
  let current = target
  while (true) {
    const jumps = current.proxyJumpList ?? current.proxyJump?.split(',') ?? []
    if (jumps.length === 0 || (jumps.length === 1 && /^none$/i.test(jumps[0]))) return route
    const { expand } = address(current, options)
    const expanded = jumps.map(value => expand(value.trim()))
    const group = []
    for (const [index, value] of expanded.entries()) {
      const request = parseJump(value)
      const { user, port } = request
      // In a chain, SSH passes the preceding route via -J. Its last
      // jump supplies %j and %C for both includes and endpoint paths.
      const previousJump = index === 0 ? undefined : expanded[index - 1]
      const resolved = yield { ...request, previousJump }
      const config = {
        ...resolved,
        ...(previousJump == null ? {} : { proxyJump: previousJump, proxyJumpList: [previousJump], proxyCommand: undefined }),
        user: user ?? resolved.user ?? fallbackUser,
        port: port ?? resolved.port
      }
      const id = endpointId(config)
      if (visited.has(id)) throw new UnresolvedHost('Recursive ProxyJump for ' + target.host)
      visited.add(id)
      group.push({ request, config })
    }
    // OpenSSH checks the requested -J endpoint before the jump's own
    // configuration applies. Resolved alias cycles are checked above.
    for (const [index, { request }] of group.entries()) {
      const next = address(group[index + 1]?.config ?? current, options)
      const sameUser = request.user == null || request.user === effectiveUser(next.username)
      if (request.alias === next.host.toLowerCase() && (request.port ?? 22) === next.port && sameUser) {
        throw new UnresolvedHost('Recursive ProxyJump for ' + target.host)
      }
    }
    // In a comma-separated chain only the first hop may supply a preceding jump.
    current = group[0].config
    if (visited.size > 33) throw new UnresolvedHost('ProxyJump chain too long for ' + target.host)
    route.unshift(...group.map(entry => entry.config))
  }
}

function jumpHosts (target: SshConfigHost, options: SshConfigHostToBookmarkOptions): SshConfigHost[] {
  const route = jumpRoute(target, options)
  let step = route.next()
  while (step.done !== true) {
    const { alias, user, port, previousJump } = step.value
    const resolved = options.resolve?.(alias, user, port, previousJump) ??
      getResolvedConfig(options.hosts ?? [], alias, options.defaults) ?? { host: alias }
    step = route.next(resolved)
  }
  return step.value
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

function resolveEntry (host: SshConfigHost, options: SshConfigHostToBookmarkOptions): SshConfigHost {
  return getResolvedConfig([host, ...(options.hosts ?? [])], host.host, options.defaults) ?? host
}

export function sshConfigHostToBookmark (
  host: SshConfigHost,
  options: SshConfigHostToBookmarkOptions = {}
): ElectermBookmarkSsh {
  return toBookmark(resolveEntry(host, options), options)
}

export function toBookmark (
  config: SshConfigHost,
  options: SshConfigHostToBookmarkOptions,
  route = jumpHosts(config, options)
): ElectermBookmarkSsh {
  const bookmark = endpoint(config, options)
  bookmark.title = config.host
  if (config.forwardAgent != null) {
    bookmark.agentForward = forwardAgent(config, bookmark, options)
    if (bookmark.agentForward) bookmark.useSshAgent = true
  }

  const details: string[] = []
  if (bookmark.host !== config.host) details.push('SSH to ' + bookmark.host)
  const hops = route.map(jump => {
    if (jump.proxyCommand != null && !/^none$/i.test(jump.proxyCommand)) {
      details.push('Proxy (' + jump.host + '): ' + jump.proxyCommand)
    }
    const { type, ...fields } = endpoint(jump, options)
    return { useSshAgent: true, sshAgent: '', ...fields, id: generateId() }
  })
  if (hops.length > 0) {
    bookmark.connectionHoppings = hops
    bookmark.hasHopping = true
    // Electerm otherwise tries to discover signing keys on the previous
    // server. OpenSSH uses the client's identities at every endpoint.
    for (const hop of [...hops.slice(1), bookmark]) {
      // Only the initial connection can prompt for a missing username.
      hop.username = effectiveUser(hop.username)
      if (hop.identityFiles == null && hop.privateKey == null && hop.privateKeyPath == null) {
        hop.identityFiles = ['id_rsa', 'id_ecdsa', 'id_ecdsa_sk', 'id_ed25519', 'id_ed25519_sk', 'id_mldsa44_ed25519']
          .map(name => '~/.ssh/' + name)
        hop.identitiesOnly ??= false
      }
    }
  }
  const forwards = tunnels(config)
  if (forwards.length > 0) bookmark.sshTunnels = forwards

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
    .map(host => resolveEntry(host, context))
    .filter(config => {
      const name = effectiveHostName(config)
      return name !== '' && !isWildcardPattern(name)
    })
    .map(config => toBookmark(config, context))
}
