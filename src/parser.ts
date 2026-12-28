import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { globSync } from 'tinyglobby'
import { address, localUser } from './expansion.js'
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
  const cwd = path.dirname(getDefaultConfigPath())
  const file = path.resolve(cwd, expandHome(pattern))
  if (!isWildcardPattern(pattern) && !pattern.includes('[')) {
    return fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true ? [file] : []
  }
  // tinyglobby interprets a leading ! as exclusion, even for absolute
  // patterns once normalized relative to cwd. SSH treats it as a filename.
  const search = path.relative(cwd, file).split(path.sep).join('/')
  if (search === '') return []
  return globSync(search.replace(/^!/, '\\!'), {
    cwd,
    absolute: true,
    expandDirectories: false,
    globstar: false,
    extglob: false,
    braceExpansion: false
  }).sort()
}

// Match never runs shell commands or performs network lookups. An unsupported
// condition disables its block until the next Host or Match.
function matchCriteria (args: string[], alias: string, host: SshConfigHost, defaultUser?: string): boolean {
  if (args.length === 1 && args[0].toLowerCase() === 'all') return true
  const user = localUser()
  const fields: Record<string, string> = {
    host: (host.hostName ?? alias).replace(/%[%h]/g, token => token === '%%' ? '%' : alias),
    originalhost: alias,
    user: host.user ?? defaultUser ?? user,
    localuser: user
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
  resolve: (alias: string, user?: string, port?: number) => SshConfigHost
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
    const real = fs.realpathSync(file)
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
      } else if (args.length > 0) {
        let entry = current.entries.at(-1)
        if (entry == null || typeof entry === 'string' || Array.isArray(entry)) {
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

  function resolve (name: string, user?: string, port?: number): { declared: boolean, result: SshConfigHost } {
    let declared = false
    let result: SshConfigHost = { host: name }
    if (user != null) result.user = user
    if (port != null) result.port = port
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
    resolve: (alias, user, port) => resolve(alias, user, port).result
  }
}

export function loadSshConfig (options: LoadSshConfigOptions = {}): SshConfig {
  return readConfig(options).config
}

export function loadSshConfigFromFile (filePath: string): SshConfig {
  return loadSshConfig({ configPath: filePath, includeDefaultPaths: false })
}
