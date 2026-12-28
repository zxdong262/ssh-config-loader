import * as os from 'node:os'
import { createHash } from 'node:crypto'
import type { SshConfigHost, ToBookmarkOptions } from './types.js'

export function localUser (): string {
  return process.env.USER ?? process.env.USERNAME ?? os.userInfo().username
}

export function address (config: SshConfigHost, options: ToBookmarkOptions): {
  host: string
  port: number
  username: string
  expand: (text: string) => string
  expandPath: (text: string) => string | undefined
} {
  const host = (config.hostName ?? config.host).replace(/%[%h]/g, t => t === '%%' ? '%' : config.host)
  const port = config.port ?? options.defaultPort ?? 22
  const username = config.user ?? options.defaultUsername ?? ''
  // Preserve the empty bookmark username when login is deferred. OpenSSH
  // still has a username for substitutions and Match user at import time.
  const remoteUser = username === '' ? localUser() : username
  const jump = config.proxyJumpList?.join(',') ?? config.proxyJump ?? ''
  const tokens: Record<string, string> = {
    '%': '%',
    h: host,
    n: config.host,
    p: String(port),
    r: remoteUser,
    d: os.homedir(),
    j: /^none$/i.test(jump) ? '' : jump,
    k: String(config.extraOptions?.hostkeyalias ?? config.host),
    get u () { return localUser() },
    get l () { return os.hostname() },
    get L () { return os.hostname().split('.')[0] },
    get i () { return String(process.getuid?.() ?? -1) },
    get C () {
      return createHash('sha1').update(os.hostname() + host + String(port) + remoteUser + tokens.j).digest('hex')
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
