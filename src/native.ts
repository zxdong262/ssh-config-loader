import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { effectiveHostName, UnresolvedHost } from './expansion.js'
import type { SshConfigHost } from './types.js'

const run = promisify(execFile)

// Even ssh -G can run Match exec. Never pass an imported file to the
// client. Only construct probes for the fixed directives below.
async function dump (host: string, input: string): Promise<string | undefined> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'ssh-config-loader-'))
  try {
    const file = join(dir, 'config')
    await fs.writeFile(file, input + '\n', { mode: 0o600 })
    const { stdout } = await run('ssh', ['-G', '-F', file, '--', host], {
      encoding: 'utf8', timeout: 3000, windowsHide: true
    })
    return stdout
  } catch {
    return undefined
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

const canonicalOptions = [
  'canonicalizehostname', 'canonicaldomains', 'canonicalizemaxdots',
  'canonicalizefallbacklocal', 'canonicalizepermittedcnames', 'addressfamily'
]

export class NativeLookups {
  private readonly cache = new Map<string, string | undefined>()
  constructor (private readonly enabled: boolean) {}

  private async query (host: string, input: string): Promise<string | undefined> {
    if (!this.enabled) return undefined
    const key = JSON.stringify([host, input])
    if (!this.cache.has(key)) this.cache.set(key, await dump(host, input))
    return this.cache.get(key)
  }

  async matches (key: 'localnetwork' | 'version', pattern: string): Promise<boolean | undefined> {
    if (!/^[\w:./,*?!+-]+$/.test(pattern)) return undefined
    const output = await this.query('localhost', 'Match ' + key + ' ' + pattern + '\n  Port 2022')
    return output == null ? undefined : /^port 2022$/m.test(output)
  }

  async canonicalize (config: SshConfigHost): Promise<string> {
    const host = effectiveHostName(config).toLowerCase()
    const proxied = config.proxyJump != null && !/^none$/i.test(config.proxyJump)
    const extras = config.extraOptions ?? {}
    if (isIP(host) !== 0 || (proxied && !/^always$/i.test(String(extras.canonicalizehostname)))) return host
    const lines: string[] = []
    for (const key of canonicalOptions) {
      if (extras[key] == null) continue
      const value = String(extras[key])
      if (!/^[\w:. ,*?!+-]+$/.test(value)) throw new UnresolvedHost('Invalid ' + key)
      lines.push(key + ' ' + value)
    }
    const output = await this.query(host, lines.join('\n'))
    const resolved = output?.match(/^hostname (.+)$/m)?.[1]
    if (resolved == null) throw new UnresolvedHost('Cannot canonicalize ' + host)
    return resolved
  }
}
