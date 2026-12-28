import * as fs from 'node:fs'
import * as path from 'node:path'
import type { SshConfigHost } from './types.js'

// Split quoted arguments without treating Windows paths as escape sequences.
export function argumentsOf (text: string): string[] {
  const args: string[] = []
  let word: string | undefined
  let quote = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote === '' && /\s/.test(c)) {
      if (word != null) args.push(word)
      word = undefined
      continue
    }
    if (c === '#' && quote === '' && word == null) break
    word ??= ''
    const next = text[i + 1]
    if (c === '\\' && (next === '"' || next === "'" || next === '\\' || (quote === '' && /\s/.test(next)))) {
      word += next
      i++
    } else if (quote === c) {
      quote = ''
    } else if (quote === '' && (c === '"' || c === "'")) {
      quote = c
    } else {
      word += c
    }
  }
  if (quote !== '') throw new Error('Unclosed quote in SSH configuration')
  if (word != null) args.push(word)
  return args
}

function integer (value: string): number | undefined {
  if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value)
  return undefined
}

// Read the system service table lazily, only for named TCP ports.
let services: Map<string, number> | undefined
function tcpServices (): Map<string, number> {
  if (services != null) return services
  const file = process.platform === 'win32'
    ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'drivers', 'etc', 'services')
    : '/etc/services'
  services = new Map()
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const [name, spec, ...aliases] = line.split('#', 1)[0].trim().split(/\s+/)
      const match = /^(\d+)\/tcp$/i.exec(spec ?? '')
      if (match == null) continue
      const port = Number(match[1])
      if (port < 1 || port > 65535) continue
      for (const key of [name, ...aliases]) {
        if (!services.has(key)) services.set(key, port)
      }
    }
  } catch {
    // Minimal installations may lack a service table.
    services = new Map([['ssh', 22], ['http', 80], ['https', 443]])
  }
  return services
}

export function portNumber (value: string): number | undefined {
  if (!/^\d+$/.test(value)) return tcpServices().get(value)
  const n = integer(value)
  if (n != null && n > 0 && n <= 65535) return n
  return undefined
}

function seconds (value: string): number | undefined {
  if (!/^\d+(?:[smhdw]\d+)*[smhdw]?$/i.test(value)) return
  const units: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 }
  let total = 0
  for (const [, count, unit] of value.toLowerCase().matchAll(/(\d+)([smhdw]?)/g)) {
    total += Number(count) * (units[unit] ?? 1)
  }
  // Node timers reset a delay above 2^31 - 1 ms to 1 ms.
  if (total * 1000 <= 0x7fffffff) return total
  return undefined
}

function endpoint (spec: string): { address?: string, port: number } | undefined {
  const match = /^(?:(?:\[([^\]]+)\]|([^\s:[\]]*)):)?([^\s:/[\]]+)$/.exec(spec)
  if (match == null) return
  const port = portNumber(match[3])
  if (port != null) return { address: match[1] ?? match[2], port }
  return undefined
}

function addForward (host: SshConfigHost, key: string, raw: string[]): void {
  // Preserve argument boundaries. Dropping an unset destination could turn
  // a TCP RemoteForward into an unrestricted remote SOCKS listener.
  let missing = false
  const args = raw.map(arg => arg.replace(/\$\{(\w+)\}/g, (_, name: string) => {
    const value = process.env[name]
    if (value == null) missing = true
    return value ?? ''
  }))
  if (missing) return
  const listener = endpoint(args[0])
  if (listener == null) return
  const bind = { bindAddress: listener.address === '*' ? '' : listener.address, port: listener.port }
  if (args.length === 1) {
    if (key === 'dynamicforward') (host.dynamicForward ??= []).push(bind)
    if (key === 'remoteforward') (host.remoteDynamicForward ??= []).push(bind)
  } else if (args.length === 2 && key !== 'dynamicforward') {
    const target = endpoint(args[1])
    if (target?.address == null || target.address === '') return
    const forward = { ...bind, host: target.address, hostPort: target.port }
    const field = key === 'localforward' ? 'localForward' : 'remoteForward'
    ;(host[field] ??= []).push(forward)
  }
}

const stringFields = {
  hostname: 'hostName',
  user: 'user',
  forwardagent: 'forwardAgent',
  addkeystoagent: 'addKeysToAgent',
  identitiesonly: 'identitiesOnly',
  identityagent: 'identityAgent',
  userknownhostsfile: 'userKnownHostsFile',
  stricthostkeychecking: 'strictHostKeyChecking',
  compression: 'compress',
  tcpkeepalive: 'tcpKeepAlive',
  controlmaster: 'controlMaster',
  controlpath: 'controlPath',
  controlpersist: 'controlPersist',
  clearallforwardings: 'clearAllForwardings',
  permitremoteopen: 'permitRemoteOpen'
} as const

export function setOption (host: SshConfigHost, key: string, args: string[], original: string): void {
  const value = args.join(' ')
  if (Object.prototype.hasOwnProperty.call(stringFields, key)) {
    host[stringFields[key as keyof typeof stringFields]] ??= value
    return
  }
  switch (key) {
    case 'port': host.port ??= portNumber(value); break
    case 'serveraliveinterval': host.serverAliveInterval ??= seconds(value); break
    case 'serveralivecountmax': host.serverAliveCountMax ??= integer(value); break
    case 'connectionattempts': host.connectionAttempts ??= integer(value); break
    case 'connecttimeout': host.connectTimeout ??= seconds(value); break
    case 'identityfile':
      host.identityFile ??= value
      ;(host.identityFileList ??= []).push(value)
      break
    case 'certificatefile':
      host.certificateFile ??= value
      ;(host.certificateFileList ??= []).push(value)
      break
    case 'proxycommand':
      // Preserve shell syntax. Only an unquoted, standalone none disables it.
      host.proxyCommand = original.trim()
      break
    case 'proxyjump':
      // ProxyJump accepts a comment immediately after a host or port.
      host.proxyJumpList = value.split('#', 1)[0].split(',').map(s => s.trim())
      host.proxyJump = host.proxyJumpList[0]
      break
    case 'localforward':
    case 'remoteforward':
    case 'dynamicforward':
      addForward(host, key, args)
      break
    default:
      host.extraOptions ??= {}
      if (!Object.prototype.hasOwnProperty.call(host.extraOptions, key)) {
        const number = integer(value)
        // Preserve significant leading zeros in names such as HostKeyAlias.
        const parsed = number != null && String(number) === value ? number : value
        host.extraOptions = { ...host.extraOptions, [key]: parsed }
      }
  }
}
