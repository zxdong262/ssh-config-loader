import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { globSync } from 'tinyglobby'
import { argumentsOf, setOption } from './options.js'
import { combine, matchesAny, isWildcardPattern } from './resolver.js'
import type { SshConfig, SshConfigHost, LoadSshConfigOptions } from './types.js'

export { resolveHost, getResolvedConfig } from './resolver.js'

export function getDefaultConfigPath (): string {
  return path.join(os.homedir(), '.ssh', 'config')
}

function expandHome (file: string): string {
  return file.replace(/^~(?=[/\\]|$)/, () => os.homedir())
}

function includeFiles (pattern: string): string[] {
  const search = expandHome(pattern)
  return globSync(process.platform === 'win32' ? search.replace(/\\/g, '/') : search, {
    cwd: path.dirname(getDefaultConfigPath()),
    absolute: true,
    expandDirectories: false,
    globstar: false,
    extglob: false,
    braceExpansion: false
  }).sort()
}

// Match never runs shell commands or performs network lookups. An unsupported
// condition disables its block until the next Host or Match.
function matchCriteria (args: string[], alias: string, host: SshConfigHost): boolean {
  if (args.length === 1 && args[0].toLowerCase() === 'all') return true
  const localUser = process.env.USER ?? process.env.USERNAME ?? os.userInfo().username
  const fields: Record<string, string> = {
    host: (host.hostName ?? alias).replace(/%[%h]/g, token => token === '%%' ? '%' : alias),
    originalhost: alias,
    user: host.user ?? localUser,
    localuser: localUser
  }
  for (let i = 0; i < args.length; i++) {
    const negative = args[i].startsWith('!')
    const [field, inline] = args[i].replace(/^!/, '').split('=', 2)
    const key = field.toLowerCase()
    if (!Object.hasOwn(fields, key)) return false
    const pattern = inline ?? args[++i]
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
  entries: Array<SshConfigHost | Section[]>
}

function section (): Section {
  return { entries: [] }
}

/** Retain the file sections for jump aliases without a literal Host entry. */
export function readConfig (options: LoadSshConfigOptions): {
  config: SshConfig
  resolve: (alias: string, user?: string) => SshConfigHost
} {
  // Retain declaration order even though wildcard templates and concrete
  // aliases are collected separately.
  const order = new Map<string, number>()
  const files = new Map<string, Section[]>()
  const paths = new Set<string>()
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
          for (const nested of includeFiles(pattern)) current.entries.push(read(nested, [...parents, real]))
        }
      } else if (args.length > 0) {
        let entry = current.entries.at(-1)
        if (entry == null || Array.isArray(entry)) {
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

  function resolve (name: string, user?: string): { declared: boolean, result: SshConfigHost } {
    let declared = false
    let result: SshConfigHost = { host: name }
    if (user != null) result.user = user
    function visit (sections: Section[]): void {
      for (const { patterns, criteria, entries } of sections) {
        if (patterns != null && !matchesAny(patterns, name)) continue
        if (criteria != null && !matchCriteria(criteria, name, result)) continue
        if (patterns?.includes(name) === true) declared = true
        for (const entry of entries) {
          if (Array.isArray(entry)) visit(entry)
          else result = combine(name, [result, entry])
        }
      }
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
          else globals.push(entry)
        }
      } else {
        const excludePatterns = patterns.filter(p => p.startsWith('!')).map(p => p.slice(1))
        for (const pattern of patterns) {
          if (!pattern.startsWith('!') && isWildcardPattern(pattern)) {
            const direct = entries.filter((e): e is SshConfigHost => !Array.isArray(e))
            hosts.push({ ...combine(pattern, direct), excludePatterns })
          }
        }
      }
    }
  }
  for (const doc of documents) collect(doc)
  for (const name of order.keys()) {
    if (isWildcardPattern(name)) continue
    const { declared, result } = resolve(name)
    if (declared) hosts.push(result)
  }
  hosts.sort((a, b) => (order.get(a.host) ?? 0) - (order.get(b.host) ?? 0))

  return {
    config: { hosts, configPath, defaults: globals.length > 0 ? combine('*', globals) : undefined },
    resolve: (alias, user) => resolve(alias, user).result
  }
}

export function loadSshConfig (options: LoadSshConfigOptions = {}): SshConfig {
  return readConfig(options).config
}

export function loadSshConfigFromFile (filePath: string): SshConfig {
  return loadSshConfig({ configPath: filePath, includeDefaultPaths: false })
}
