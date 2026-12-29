import { jumpRoute, toBookmark } from './converter.js'
import { effectiveHostName, effectiveUser, localUser, UnresolvedHost } from './expansion.js'
import { NativeLookups } from './native.js'
import { readDocuments, type Section } from './parser.js'
import { combine, isWildcardPattern, matchesAny } from './resolver.js'
import type { ElectermBookmarkSsh, LoadSshConfigOptions, SshConfigHost, ToBookmarkOptions } from './types.js'

export interface AsyncImportOptions extends LoadSshConfigOptions, ToBookmarkOptions {
  /** Allow isolated ssh -G probes for canonical names, localnetwork and version. */
  useOpenSSH?: boolean
  /** Report aliases omitted because their endpoint or route cannot be represented. */
  onSkip?: (alias: string, reason: string) => void
}

interface Criterion {
  key: string
  negative: boolean
  pattern: string
}

function criteriaOf (args: string[]): Criterion[] {
  const result = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    const eq = arg.indexOf('=')
    const key = (eq < 0 ? arg : arg.slice(0, eq)).replace(/^!/, '').toLowerCase()
    const flag = key === 'final' || key === 'canonical' || key === 'all'
    const pattern = eq >= 0 ? arg.slice(eq + 1) : flag ? '' : args[++i]
    if (pattern == null) throw new Error('Missing SSH Match argument for ' + key)
    result.push({ key, negative: arg.startsWith('!'), pattern })
  }
  return result
}

// Unknown conditions are not false. Check the other criteria first so an
// unrelated Match exec does not suppress imports for every alias.
async function match (
  criteria: Criterion[], host: SshConfigHost, final: boolean, jump: boolean,
  native: NativeLookups, defaultUser?: string
): Promise<boolean | undefined> {
  const type = String(host.extraOptions?.sessiontype ?? '').toLowerCase()
  const fields: Record<string, string> = {
    host: effectiveHostName(host),
    originalhost: host.host,
    user: effectiveUser(host.user ?? defaultUser),
    localuser: localUser(),
    tagged: String(host.extraOptions?.tag ?? ''),
    command: '',
    sessiontype: jump ? 'none' : ['none', 'subsystem'].includes(type) ? type : 'shell'
  }
  let unknown = false
  for (const { key, negative, pattern } of criteria) {
    let matches: boolean | undefined
    if (key === 'all') matches = true
    else if (key === 'canonical' || key === 'final') matches = final
    else if (key === 'localnetwork' || key === 'version') matches = await native.matches(key, pattern)
    else if (Object.prototype.hasOwnProperty.call(fields, key)) {
      const fold = key === 'host' || key === 'originalhost'
      const name = fold ? fields[key].toLowerCase() : fields[key]
      matches = (key === 'tagged' || key === 'command') && name === ''
        ? pattern === ''
        : matchesAny((fold ? pattern.toLowerCase() : pattern).split(','), name)
    }
    if (matches === negative) return false
    if (matches == null) unknown = true
  }
  return unknown ? undefined : criteria.length > 0
}

function affectsEndpoint (host: SshConfigHost, entries: Section['entries']): boolean {
  for (const entry of entries) {
    if (typeof entry === 'string' || Array.isArray(entry)) return true
    if (entry.identityFile != null || entry.certificateFile != null) return true
    if (host.proxyJump == null && host.proxyCommand == null &&
      (entry.proxyJump != null || entry.proxyCommand != null)) return true
    for (const field of ['hostName', 'user', 'port', 'identityAgent', 'identitiesOnly', 'permitRemoteOpen', 'clearAllForwardings'] as const) {
      if (host[field] == null && entry[field] != null) return true
    }
    for (const key of Object.keys(entry.extraOptions ?? {})) {
      if (/^(hostkeyalias|tag|sessiontype|canonical\w+|addressfamily)$/.test(key) && host.extraOptions?.[key] == null) return true
    }
  }
  return false
}

/** Resolve concrete hosts and jump aliases with final passes and optional native lookups. */
export async function loadAndConvertAsync (options: AsyncImportOptions = {}): Promise<ElectermBookmarkSsh[]> {
  const { documents, include } = readDocuments(options)
  const native = new NativeLookups(options.useOpenSSH === true)
  const aliases = new Set<string>()
  const conditions = new Map<Section, Criterion[]>()
  const collected = new Set<Section[]>()
  function collect (sections: Section[]): void {
    if (collected.has(sections)) return
    collected.add(sections)
    for (const section of sections) {
      for (const alias of section.patterns ?? []) {
        if (alias !== '' && !alias.startsWith('!') && !isWildcardPattern(alias)) aliases.add(alias)
      }
      for (const entry of section.entries) {
        if (Array.isArray(entry)) collect(entry)
      }
    }
  }
  for (const doc of documents) collect(doc)

  async function resolve (name: string, jump: boolean, user?: string, port?: number, previousJump?: string): Promise<SshConfigHost> {
    let host: SshConfigHost = { host: name, user, port, proxyJump: previousJump }
    let declared = false
    let finalPass = false
    const active = new Set<Section[]>()
    async function visit (sections: Section[], final: boolean): Promise<void> {
      if (active.has(sections) || active.size >= 16) throw new Error('Recursive SSH config Include for ' + name)
      active.add(sections)
      for (const section of sections) {
        const { patterns, criteria, entries } = section
        if (patterns != null) {
          if (!matchesAny(patterns, final ? effectiveHostName(host).toLowerCase() : name)) continue
          if (patterns.includes(name)) declared = true
        }
        if (criteria != null) {
          const rules = conditions.get(section) ?? criteriaOf(criteria)
          conditions.set(section, rules)
          if (rules.some(c => c.key === 'final' && !c.negative)) finalPass = true
          const matched = await match(rules, host, final, jump, native, options.defaultUsername)
          if (matched == null) {
            if (affectsEndpoint(host, entries)) throw new UnresolvedHost('Cannot evaluate Match for ' + name)
            // An unresolved rule may disable agent forwarding before a
            // permissive default. Never enable it on that assumption.
            if (entries.some(e => typeof e !== 'string' && !Array.isArray(e) && e.forwardAgent != null)) {
              host.forwardAgent ??= 'no'
            }
          }
          if (matched !== true) continue
        }
        for (const entry of entries) {
          if (typeof entry === 'string') {
            for (const nested of include(entry, host)) {
              // A host-dependent file can introduce more concrete aliases.
              collect(nested)
              await visit(nested, final)
            }
          } else if (Array.isArray(entry)) await visit(entry, final)
          else {
            // Preserve Electerm's first route setting, including ProxyJump none.
            const ignoreCommand = host.proxyJump != null && entry.proxyCommand != null
            host = combine(name, [host, ignoreCommand ? { ...entry, proxyCommand: undefined } : entry])
          }
        }
      }
      active.delete(sections)
    }
    function checkRoute (): void {
      if (host.proxyCommand != null && !/^none$/i.test(host.proxyCommand)) throw new UnresolvedHost('Requires ProxyCommand for ' + name)
    }
    for (const doc of documents) await visit(doc, false)
    // Do not perform DNS lookups for aliases we already know we cannot import.
    checkRoute()
    const canonical = /^(yes|true|always)$/i.test(String(host.extraOptions?.canonicalizehostname))
    const resolved = (canonical ? await native.canonicalize(host) : effectiveHostName(host)).toLowerCase()
    if (resolved === '' || isWildcardPattern(resolved)) throw new UnresolvedHost('Invalid hostname for ' + name)
    // OpenSSH fixes the hostname before the final pass, even if the first
    // pass had no HostName. Escape literal percent signs for path expansion.
    host.hostName = resolved.replace(/%/g, '%%')
    if (finalPass || canonical) {
      for (const doc of documents) await visit(doc, true)
      checkRoute()
    }
    if (!jump && !declared) throw new UnresolvedHost('No active Host declaration')
    return host
  }

  const bookmarks: ElectermBookmarkSsh[] = []
  for (const alias of aliases) {
    try {
      const target = await resolve(alias, false)
      const route = jumpRoute(target, { ...options, hosts: [] })
      let step = route.next()
      while (step.done !== true) {
        const { alias, user, port, previousJump } = step.value
        step = route.next(await resolve(alias, true, user, port, previousJump))
      }
      bookmarks.push(toBookmark(target, options, step.value))
    } catch (error) {
      if (!(error instanceof UnresolvedHost)) throw error
      options.onSkip?.(alias, error.message)
    }
  }
  return bookmarks
}
