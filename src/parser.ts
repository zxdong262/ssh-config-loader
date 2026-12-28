import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { Minimatch } from 'minimatch'
import { address, effectiveUser, localUser } from './expansion.js'
import { argumentsOf, setOption } from './options.js'
import { combine, matchesAny, isWildcardPattern } from './resolver.js'
import type { SshConfig, SshConfigHost, LoadSshConfigOptions, ToBookmarkOptions } from './types.js'

export { resolveHost, getResolvedConfig } from './resolver.js'

export function getDefaultConfigPath (): string {
  return path.join(os.homedir(), '.ssh', 'config')
}

function expandHome (file: string): string {
  return file.replace(/^~(?=[/\\]|$)/, () => os.homedir())
}

function includeFiles (pattern: string): string[] {
  const search = pattern.split('/').join(path.sep)
  if (search.endsWith(path.sep)) return []
  const root = path.parse(search).root
  const parts = search.slice(root.length).split(path.sep)
  let paths = [root === '' ? path.dirname(getDefaultConfigPath()) : root]
  if (root === '' && parts[0] === '~') {
    paths = [os.homedir()]
    parts.shift()
  }
  // SSH expands one path component at a time. Only a leading literal dot
  // matches hidden entries. A leading ! outside brackets is a filename.
  // Keep .. for the filesystem to resolve after symlinks and missing paths.
  function append (dir: string, part: string): string {
    return (dir.endsWith(path.sep) ? dir : dir + path.sep) + part
  }
  for (const part of parts) {
    if (!isWildcardPattern(part) && !part.includes('[')) {
      const literal = part.replace(/\\(.)/g, '$1')
      paths = paths.map(dir => append(dir, literal))
      continue
    }
    const matcher = new Minimatch(part, {
      nobrace: true, noext: true, noglobstar: true, nonegate: true, nocomment: true
    }).makeRe()
    if (matcher === false) return []
    const dot = part.startsWith('.') || part.startsWith('\\.')
    paths = paths.flatMap(dir => {
      if (fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true) return []
      return fs.readdirSync(dir)
        .filter(name => (!name.startsWith('.') || dot) && matcher.test(name))
        .map(name => append(dir, name))
    })
  }
  return paths.filter(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile()).sort()
}

// Match never runs shell commands or performs network lookups. An unsupported
// condition disables its block until the next Host or Match.
function matchCriteria (args: string[], alias: string, host: SshConfigHost, defaultUser?: string): boolean {
  if (args.length === 1 && args[0].toLowerCase() === 'all') return true
  const fields: Record<string, string> = {
    host: (host.hostName ?? alias).replace(/%[%h]/g, token => token === '%%' ? '%' : alias),
    originalhost: alias,
    user: effectiveUser(host.user ?? defaultUser),
    localuser: localUser()
  }
  for (let i = 0; i < args.length; i++) {
    const negative = args[i].startsWith('!')
    const criterion = args[i].replace(/^!/, '')
    const separator = criterion.indexOf('=')
    const key = (separator < 0 ? criterion : criterion.slice(0, separator)).toLowerCase()
    if (!Object.hasOwn(fields, key)) return false
    const pattern = separator < 0 ? args[++i] : criterion.slice(separator + 1)
    if (pattern == null) return false
    const fold = key === 'host' || key === 'originalhost'
    const name = fold ? fields[key].toLowerCase() : fields[key]
    if (matchesAny((fold ? pattern.toLowerCase() : pattern).split(','), name) === negative) return false
  }
  return args.length > 0
}

interface Section {
  patterns?: string[]
  criteria?: string[]
  // A file inclusion is evaluated at its position within this section.
  // A string is a host-dependent Include pattern, expanded during resolution.
  entries: Array<SshConfigHost | Section[] | string>
}

function section (): Section {
  return { entries: [] }
}

/** Retain the file sections for jump aliases without a literal Host entry. */
export function readConfig (options: LoadSshConfigOptions & ToBookmarkOptions): {
  config: SshConfig
  resolve: (alias: string, user?: string, port?: number, previousJump?: string) => SshConfigHost
} {
  // Retain declaration order even though wildcard templates and concrete
  // aliases are collected separately.
  const order = new Map<string, number>()
  const files = new Map<string, Section[]>()
  const paths = new Set<string>()
  const local = address({ host: '' }, options)
  if (options.configPath != null && options.configPath !== '') paths.add(expandHome(options.configPath))
  if (options.includeDefaultPaths !== false) paths.add(getDefaultConfigPath())

  function read (file: string, parents: string[]): Section[] {
    const real = fs.realpathSync.native(file)
    if (parents.includes(real) || parents.length >= 16) throw new Error('Recursive SSH config Include: ' + file)
    const cached = files.get(real)
    if (cached != null) return cached
    let current = section()
    const sections = [current]
    for (const line of fs.readFileSync(real, 'utf8').split(/\r?\n/)) {
      const parts = /^\s*([^#=\s]+)(?:[ \t]*=[ \t]*|[ \t]+)(.*)$/.exec(line)
      if (parts == null) continue
      const key = parts[1].toLowerCase()
      const args = argumentsOf(parts[2])
      if (key === 'host' || key === 'match') {
        current = section()
        sections.push(current)
        if (key === 'host') {
          current.patterns = args
          for (const name of args) {
            if (name !== '' && !name.startsWith('!') && !order.has(name)) order.set(name, order.size)
          }
        } else {
          current.criteria = args
        }
      } else if (key === 'include') {
        for (const pattern of args) {
          if (/%[Chjknpr]/.test(pattern.replace(/%%/g, ''))) {
            current.entries.push(pattern)
            continue
          }
          const expanded = local.expandPath(pattern)
          if (expanded == null || expanded === '') continue
          for (const nested of includeFiles(expanded)) current.entries.push(read(nested, [...parents, real]))
        }
      } else if (args.length > 0 || (key === 'proxycommand' && parts[2].trim() !== '')) {
        let entry = current.entries.at(-1)
        // ProxyJump none in an earlier section can suppress a jump while
        // leaving a subsequent command eligible. Resolve these in order.
        if (entry == null || typeof entry === 'string' || Array.isArray(entry) || key === 'proxyjump' || key === 'proxycommand') {
          entry = { host: '*' }
          current.entries.push(entry)
        }
        setOption(entry, key, args, parts[2])
      }
    }
    files.set(real, sections)
    return sections
  }

  const documents: Section[][] = []
  let configPath: string | undefined
  for (const file of paths) {
    if (fs.statSync(file, { throwIfNoEntry: false })?.isFile() !== true) continue
    configPath ??= file
    documents.push(read(file, []))
  }

  function resolve (name: string, user?: string, port?: number, previousJump?: string): { declared: boolean, result: SshConfigHost } {
    let declared = false
    let result: SshConfigHost = { host: name }
    if (user != null) result.user = user
    if (port != null) result.port = port
    if (previousJump != null) result.proxyJump = previousJump
    const active = new Set<Section[]>()
    function visit (sections: Section[]): void {
      if (active.has(sections) || active.size >= 16) throw new Error('Recursive SSH config Include for ' + name)
      active.add(sections)
      for (const { patterns, criteria, entries } of sections) {
        if (patterns != null && !matchesAny(patterns, name)) continue
        if (criteria != null && !matchCriteria(criteria, name, result, options.defaultUsername)) continue
        if (patterns?.includes(name) === true) declared = true
        for (const entry of entries) {
          if (typeof entry === 'string') {
            const expanded = address(result, options, 'include').expandPath(entry)
            if (expanded == null || expanded === '') continue
            for (const file of includeFiles(expanded)) visit(read(file, []))
          } else if (Array.isArray(entry)) visit(entry)
          else result = combine(name, [result, entry])
        }
      }
      active.delete(sections)
    }
    for (const doc of documents) visit(doc)
    return { declared, result }
  }

  const hosts: SshConfigHost[] = []
  const globals: SshConfigHost[] = []
  // Keep wildcard entries available for lookups of undeclared aliases. Only
  // unconditional includes may contribute global defaults.
  function collect (sections: Section[]): void {
    for (const { patterns, criteria, entries } of sections) {
      if (criteria != null) continue
      if (patterns == null || (patterns.length === 1 && patterns[0] === '*')) {
        for (const entry of entries) {
          if (Array.isArray(entry)) collect(entry)
          else if (typeof entry !== 'string') globals.push(entry)
        }
      } else {
        const excludePatterns = patterns.filter(p => p.startsWith('!')).map(p => p.slice(1))
        for (const pattern of patterns) {
          if (!pattern.startsWith('!') && isWildcardPattern(pattern)) {
            const direct = entries.filter((e): e is SshConfigHost => typeof e !== 'string' && !Array.isArray(e))
            hosts.push({ ...combine(pattern, direct), excludePatterns })
          }
        }
      }
    }
  }
  for (const doc of documents) collect(doc)
  for (const name of [...order.keys()]) {
    if (isWildcardPattern(name)) continue
    const { declared, result } = resolve(name)
    if (declared) hosts.push(result)
  }
  hosts.sort((a, b) => (order.get(a.host) ?? 0) - (order.get(b.host) ?? 0))

  return {
    config: { hosts, configPath, defaults: globals.length > 0 ? combine('*', globals) : undefined },
    resolve: (alias, user, port, previousJump) => resolve(alias, user, port, previousJump).result
  }
}

export function loadSshConfig (options: LoadSshConfigOptions = {}): SshConfig {
  return readConfig(options).config
}

export function loadSshConfigFromFile (filePath: string): SshConfig {
  return loadSshConfig({ configPath: filePath, includeDefaultPaths: false })
}
