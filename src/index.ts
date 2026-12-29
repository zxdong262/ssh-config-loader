// Types
import type {
  SshConfigHost,
  SshConfig,
  ElectermBookmarkSsh,
  ElectermBookmark,
  LoadSshConfigOptions,
  ToBookmarkOptions
} from './types.js'

// Parser
import { loadSshConfig, loadSshConfigFromFile, getDefaultConfigPath, resolveHost, getResolvedConfig, readConfig } from './parser.js'

// Converter
import {
  sshConfigHostToBookmark,
  sshConfigToBookmarks,
  type SshConfigHostToBookmarkOptions,
  type SshConfigToBookmarksOptions
} from './converter.js'

// Types exports
export type {
  SshConfigHost,
  SshConfig,
  ElectermBookmarkSsh,
  ElectermBookmark,
  LoadSshConfigOptions,
  ToBookmarkOptions,
  SshConfigHostToBookmarkOptions,
  SshConfigToBookmarksOptions
}

// Parser exports
export {
  loadSshConfig,
  loadSshConfigFromFile,
  getDefaultConfigPath,
  resolveHost,
  getResolvedConfig
}

// Converter exports
export {
  sshConfigHostToBookmark,
  sshConfigToBookmarks
}

/**
 * Load SSH config and convert to electerm bookmarks
 */
export function loadAndConvert (
  options: LoadSshConfigOptions & ToBookmarkOptions = {}
): ElectermBookmarkSsh[] {
  const { config, resolve } = readConfig(options)
  // Concrete entries already include every matching section in file order.
  return sshConfigToBookmarks(config.hosts, { ...options, resolve, hosts: [] })
}

export { loadAndConvertAsync, type AsyncImportOptions } from './async.js'
