import type { SshConfigHost } from './types.js'

export function isWildcardPattern (name: string): boolean {
  return /[*?]/.test(name)
}

// SSH host patterns have only two metacharacters. Retry the most recent
// star with one more character rather than building an unbounded regexp.
export function matches (pattern: string, name: string): boolean {
  let p = 0
  let n = 0
  let star = -1
  let retry = 0
  while (n < name.length) {
    if (pattern[p] === '*') {
      star = p++
      retry = n
    } else if (pattern[p] === '?' || pattern[p] === name[n]) {
      p++
      n++
    } else if (star >= 0) {
      p = star + 1
      n = ++retry
    } else {
      return false
    }
  }
  while (pattern[p] === '*') p++
  return p === pattern.length
}

export function matchesAny (patterns: string[], name: string): boolean {
  let positive = false
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) {
      if (matches(pattern.slice(1), name)) return false
    } else if (matches(pattern, name)) {
      positive = true
    }
  }
  return positive
}

function matchesHost (host: SshConfigHost, name: string): boolean {
  return matches(host.host, name) && host.excludePatterns?.some(p => matches(p, name)) !== true
}

function isDefault (host: SshConfigHost): boolean {
  return host.host === '*' && (host.excludePatterns?.length ?? 0) === 0
}

/** Find the source entry. Use getResolvedConfig for inherited settings. */
export function resolveHost (
  hosts: SshConfigHost[],
  hostname: string,
  defaults?: SshConfigHost
): SshConfigHost | undefined {
  return hosts.find(h => h.host === hostname) ??
    hosts.find(h => !isDefault(h) && matchesHost(h, hostname)) ??
    hosts.find(isDefault) ?? defaults
}

function paths (list?: string[], single?: string): string[] {
  return list ?? (single == null ? [] : [single])
}

// Use the first configured scalar. Files and forwards accumulate in source
// order, and ProxyCommand and ProxyJump compete for the same setting.
export function combine (name: string, sources: SshConfigHost[]): SshConfigHost {
  const result: SshConfigHost = { host: name }
  const identities = new Set<string>()
  const certificates = new Set<string>()
  for (const source of sources) {
    const {
      host, excludePatterns, identityFileList, identityFile, certificateFileList, certificateFile,
      extraOptions, proxyCommand, fallbackProxyCommand, proxyJump, proxyJumpList, localForward, remoteForward,
      dynamicForward, remoteDynamicForward, ...scalars
    } = source
    for (const [key, value] of Object.entries(scalars)) {
      if (value !== undefined && !Object.prototype.hasOwnProperty.call(result, key)) Object.assign(result, { [key]: value })
    }
    if (extraOptions != null) result.extraOptions = { ...extraOptions, ...result.extraOptions }
    if (result.proxyCommand == null) {
      // ProxyJump none prevents another jump, but allows a later command.
      const jumpsDisabled = result.proxyJump != null && /^none$/i.test(result.proxyJump)
      const command = proxyCommand ?? (jumpsDisabled ? fallbackProxyCommand : undefined)
      if (command != null && (result.proxyJump == null || jumpsDisabled)) {
        result.proxyCommand = command
        delete result.proxyJump
        delete result.proxyJumpList
      } else if (result.proxyJump == null && (proxyJump != null || proxyJumpList != null)) {
        result.proxyJump = proxyJump ?? proxyJumpList?.[0]
        result.proxyJumpList = proxyJumpList
      }
    }
    for (const file of paths(identityFileList, identityFile)) identities.add(file)
    for (const file of paths(certificateFileList, certificateFile)) certificates.add(file)
    if (localForward != null) result.localForward = append(result.localForward, localForward)
    if (remoteForward != null) result.remoteForward = append(result.remoteForward, remoteForward)
    if (dynamicForward != null) result.dynamicForward = append(result.dynamicForward, dynamicForward)
    if (remoteDynamicForward != null) result.remoteDynamicForward = append(result.remoteDynamicForward, remoteDynamicForward)
  }
  if (identities.size > 0) {
    result.identityFileList = [...identities]
    result.identityFile = result.identityFileList[0]
  }
  if (certificates.size > 0) {
    result.certificateFileList = [...certificates]
    result.certificateFile = result.certificateFileList[0]
  }
  return result
}

function append<T extends { bindAddress?: string, port: number, host?: string, hostPort?: number }> (existing: T[] = [], values: T[]): T[] {
  const unique = new Map<string, T>()
  for (const forward of [...existing, ...values]) {
    const key = JSON.stringify([forward.bindAddress ?? '127.0.0.1', forward.port, forward.host, forward.hostPort])
    unique.set(key, forward)
  }
  return [...unique.values()]
}

/** Resolve a concrete alias, including all matching patterns and defaults. */
export function getResolvedConfig (
  hosts: SshConfigHost[],
  hostname: string,
  defaults?: SshConfigHost
): SshConfigHost | undefined {
  const exact = hosts.filter(h => h.host === hostname)
  const patterns = hosts.filter(h => h.host !== hostname && isWildcardPattern(h.host) && matchesHost(h, hostname))
    .sort((a, b) => Number(isDefault(a)) - Number(isDefault(b)))
  const sources = [...exact, ...patterns]
  if (defaults != null) sources.push(defaults)
  return sources.length > 0 ? combine(hostname, sources) : undefined
}
