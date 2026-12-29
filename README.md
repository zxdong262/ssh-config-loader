# ssh-config-loader

[![npm version](https://img.shields.io/npm/v/ssh-config-loader)](https://www.npmjs.com/package/ssh-config-loader)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue)](https://www.typescriptlang.org/)
[![Vitest](https://img.shields.io/badge/Vitest-2.1-green)](https://vitest.dev/)
[![Vite](https://img.shields.io/badge/Vite-7.3-purple)](https://vitejs.dev/)
[![ts-standard](https://img.shields.io/badge/ts--standard-12.0-yellow)](https://github.com/standard/ts-standard)

| [English](./README.md) | [中文](./README_zh_CN.md) |

A JavaScript/TypeScript library to parse SSH config (`~/.ssh/config`) and convert to [electerm-bookmark](https://github.com/electerm/electerm) format.

## Features

- Resolve SSH aliases, patterns, includes and common connection options
- Convert SSH config to electerm-bookmark format
- Support custom config paths
- TypeScript support
- Both ESM and CJS builds

## Installation

The published package supports Node.js 16.0.0 and later. CI tests both CommonJS and ESM on Node.js 16.0.0, 16.20.2 and 24.

```bash
npm install ssh-config-loader
```

## Upgrading from 1.x

- `sshConfigToBookmarks(entries, { hosts })` converts only `entries`. Pass the full list as the first argument to convert every host. The `hosts` option supplies lookup context.
- The first matching scalar setting in a file wins. Place specific rules before broad defaults such as `Host *`.
- File imports resolve each jump's user and keys independently. For multiple identities, read the ordered paths in `identityFiles`. A single readable private key can still be embedded in `privateKey`.
- `RemoteForward` uses the remote fields for the server listener and the local fields for the destination. Remove any code that swaps these fields when upgrading.

## Usage

```typescript
import { loadSshConfig, loadAndConvert, sshConfigHostToBookmark } from 'ssh-config-loader'

// Load and convert SSH config to electerm bookmarks
const bookmarks = loadAndConvert()

// Specify custom config path
const custom = loadAndConvert({
  configPath: '/path/to/config',
  includeDefaultPaths: false,
  readIdentityFiles: false,
  defaultUsername: 'myuser',
  defaultPort: 22
})

// Manual parsing and conversion
const config = loadSshConfig({ configPath: '/path/to/config', includeDefaultPaths: false })
const entry = config.hosts.find(h => h.host === 'my-server')
if (entry) {
  const bookmark = sshConfigHostToBookmark(entry, { ...config, readIdentityFiles: false })
  console.log(bookmark.title)
}
```

## API

### `loadAndConvert(options?)`

Load SSH config and convert to electerm bookmarks.

**Options:**
- `configPath?: string` - Custom SSH config path (default: ~/.ssh/config)
- `includeDefaultPaths?: boolean` - Include default paths (default: true)
- `defaultUsername?: string` - Default username if not specified in config
- `defaultPort?: number` - Default port (default: 22)
- `readIdentityFiles?: boolean` - Read private keys and certificates when converting (default: true).

**Returns:** `ElectermBookmarkSsh[]`

### `loadAndConvertAsync(options?)` (2.1)

Use this file importer for a bookmark preview that needs final passes and per-hop resolution.

```typescript
import { loadAndConvertAsync } from 'ssh-config-loader'

const bookmarks = await loadAndConvertAsync({
  readIdentityFiles: false,
  useOpenSSH: true,
  onSkip: (alias, reason) => console.warn(alias, reason)
})
```

It accepts the same file and conversion options as `loadAndConvert`. With `readIdentityFiles: false`, `certificateFiles` lists the expanded certificate paths in declaration order alongside the first `certificatePath`. The async importer lowercases resolved hostnames and keeps the first route directive, including `ProxyJump none`. It evaluates `Match final`, `canonical`, `tagged`, `command` (empty command) and `sessiontype` (including forwarding-only jump hosts).

Native checks are disabled by default. Set `useOpenSSH: true` to allow asynchronous `ssh -G` probes for hostname canonicalization (which can use DNS), `Match localnetwork` and `Match version`. Probes use isolated configuration files with only the relevant settings. The importer never runs `Match exec` or `ProxyCommand`. It skips aliases that require an external command, a recursive or invalid jump route, or an unresolved condition affecting authentication, routing or forwarding restrictions. The optional `onSkip` callback receives the alias and reason. File parsing itself still uses synchronous I/O.

### `loadSshConfig(options?)`

Load and parse SSH config file(s).

**Options:**
- `configPath?: string` - Custom SSH config path
- `includeDefaultPaths?: boolean` - Include default paths (default: true)

**Returns:** `SshConfig`

### `sshConfigHostToBookmark(host, options?)`

Convert a single SSH config host to electerm bookmark.

**Parameters:**
- `host: SshConfigHost` - SSH config host entry
- `options?: SshConfigHostToBookmarkOptions` - Conversion options

**Returns:** `ElectermBookmarkSsh`

## Resolution and conversion

- Files use the [OpenSSH configuration order](https://man.openbsd.org/ssh_config). The first matching scalar wins. Identity files, certificates and forwards accumulate. A custom file is read before the default file. Set `includeDefaultPaths: false` to use just the custom file and its includes.
- `Host` accepts multiple aliases, `*`, `?` and exclusions such as `Host web-* !web-test`. Only concrete aliases become bookmarks. `Include` supports multiple files, globs and nested scopes. Relative includes start in `~/.ssh`.
- Static `Match` conditions support `all`, `host`, `originalhost`, `user` and `localuser`. Other conditions skip their block. No commands are run. `ProxyCommand` is recorded in the description only. Review such bookmarks before connecting.
- `ProxyJump` supports chains, SSH URIs, user and port overrides, bracketed IPv6 and `none`. Each hop uses its own identity and agent settings. Use `loadAndConvert` when hops need conditional rules or included files. Recursive includes and jump routes raise errors.
- For in-memory entries, `resolveHost(hosts, name, defaults?)` finds the matching entry. `getResolvedConfig` also merges matching patterns and defaults. `sshConfigToBookmarks(entries, { hosts })` converts just the selected entries and uses `hosts` as lookup context.
- Bookmark fields include agent forwarding, compression, keepalive intervals, connection timeouts and TCP forwards. Both local and remote SOCKS forwards are supported. The default bind is `127.0.0.1`. Unix sockets and server-assigned ports are unsupported. Remote SOCKS forwards with destination restrictions are omitted because bookmarks cannot enforce `PermitRemoteOpen`.
- Forwarding arguments can use `${NAME}` environment variables. An unset variable skips the entire rule.
- Ports, jump hosts and forwards accept TCP service names from the system services file. If that file is unavailable, the loader recognizes `ssh`, `http` and `https`.

### Key files

Include paths, identities, certificates and agent sockets can use OpenSSH path tokens and `${NAME}` variables. An unset variable skips that path. A standalone agent variable stays live for connection time. Host-dependent includes apply to known aliases and jump hosts. Declare aliases in the main file or in a static include so the loader can discover them.

Each jump has its own agent and compression settings. Only the first connection can prompt for a username. Later hops and the destination use the local username if no user or default was specified. Downstream endpoints without an explicit identity use the client's standard SSH identity paths. `IdentityFile none` suppresses those defaults.

Electerm forwards the authentication agent. A socket-valued `ForwardAgent` enables forwarding only when it names the same path or live variable as the authentication socket. Forwarding a different socket is unsupported.

Use trusted configuration files. By default conversion can embed a readable single private key and certificate contents in a bookmark. Avoid logging the result. Pass `readIdentityFiles: false` to keep paths without reading those files. Multiple identities remain ordered paths. In path-only mode, `certificateFiles` preserves all certificate paths and `certificatePath` holds the first. `loadSshConfig` only reads configuration files.

## NPM Scripts

Use Node.js 24 to build the package and run the development tools. After building, run `npm run test:runtime` under the Node.js version you want to check.

- `npm run build` - Build ESM, CommonJS and declarations
- `npm run typecheck` - Type-check source and tests
- `npm run test:package` - Verify both entry points and their TypeScript declarations
- `npm run test` - Run tests
- `npm run lint` - Lint code
- `npm run lint:fix` - Fix lint errors
- `npm run format` - Format code

## License

MIT
