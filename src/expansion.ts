import * as os from 'node:os'
import { createHash } from 'node:crypto'
import { portNumber } from './options.js'
import type { SshConfigHost, ToBookmarkOptions } from './types.js'

export function localUser (): string {
  return process.env.USER ?? process.env.USERNAME ?? os.userInfo().username
}

// An empty bookmark username defers login, but SSH still has a user for
// substitutions, matching and identifying each hop at import time.
export function effectiveUser (username?: string): string {
  return username == null || username === '' ? localUser() : username
}

export class UnresolvedHost extends Error {}

// Path tokens use the literal jump hostname. User and port may still
// contain unexpanded tokens here, and are validated when routing.
function jumpParts (value: string): { uri: boolean, alias: string, user?: string, service?: string } {
  const uri = /^ssh:\/\//i.test(value)
  const authority = uri ? value.slice(6).replace(/\/$/, '') : value
  const match = /^(?:([^\s/]+)@)?(?:\[([^\]\s]+)\]|([^@:\s/[\]]+))(?::([^@:\s/[\]]+))?$/.exec(authority)
  if (match == null) throw new UnresolvedHost('Invalid ProxyJump target')
  return { uri, alias: match[2] ?? match[3], user: match[1], service: match[4] }
}

export function parseJump (value: string): { alias: string, user?: string, port?: number } {
  const { uri, alias, user: raw, service } = jumpParts(value)
  const port = service == null ? undefined : portNumber(service)
  if (service != null && port == null) throw new UnresolvedHost('Invalid ProxyJump target')
  let user = raw
  if (uri && user != null) {
    if (user.includes('@')) throw new UnresolvedHost('Invalid ProxyJump target')
    // SSH URI parameters follow the username. Split before decoding so
    // escaped plus signs and semicolons remain part of the login name.
    try {
      user = decodeURIComponent(user.split(';', 1)[0].replace(/\+/g, ' '))
    } catch {
      throw new UnresolvedHost('Invalid ProxyJump username')
    }
  }
  return { alias, user, port }
}

export function effectiveHostName (config: SshConfigHost): string {
  return (config.hostName ?? config.host).replace(/%[%h]/g, t => t === '%%' ? '%' : config.host)
}

export function address (config: SshConfigHost, options: ToBookmarkOptions, phase: 'include' | 'final' = 'final'): {
  host: string
  port: number
  username: string
  expand: (text: string) => string
  expandPath: (text: string) => string | undefined
} {
  const host = effectiveHostName(config)
  const port = config.port ?? options.defaultPort ?? 22
  const username = config.user ?? options.defaultUsername ?? ''
  const remoteUser = effectiveUser(username)
  const jumps = config.proxyJumpList ?? config.proxyJump?.split(',')
  const jump = jumps?.[jumps.length - 1]?.trim()
  // Includes expand while parsing, before OpenSSH normalizes the final
  // hostname. The key alias defaults to the original alias at login.
  const effectiveHost = phase === 'include' ? host : host.toLowerCase()
  const keyAlias = config.extraOptions?.hostkeyalias
  const tokens: Record<string, string> = {
    '%': '%',
    h: effectiveHost,
    n: config.host,
    p: String(port),
    r: remoteUser,
    d: os.homedir(),
    get j () { return jump == null || /^none$/i.test(jump) ? '' : jumpParts(jump).alias },
    k: phase === 'include' ? String(keyAlias ?? host) : (keyAlias == null ? config.host : String(keyAlias).toLowerCase()),
    get u () { return localUser() },
    get l () { return os.hostname() },
    get L () { return os.hostname().split('.')[0] },
    get i () { return String(process.getuid?.() ?? -1) },
    get C () {
      return createHash('sha1').update(os.hostname() + effectiveHost + String(port) + remoteUser + tokens.j).digest('hex')
    }
  }
  function expand (text: string): string {
    return text.replace(/%([%hnpr])/g, (_, key: string) => tokens[key])
  }
  function expandPath (text: string): string | undefined {
    let missing = false
    const path = text.replace(/%([%CdhijkLlnpru])|\$\{(\w+)\}/g, (_, key: string | undefined, variable: string) => {
      if (key != null) return tokens[key]
      const value = process.env[variable]
      if (value == null) missing = true
      return value ?? ''
    })
    return missing ? undefined : path
  }
  return { host, port, username, expand, expandPath }
}
