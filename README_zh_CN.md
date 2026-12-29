# ssh-config-loader

[![npm 版本](https://img.shields.io/npm/v/ssh-config-loader)](https://www.npmjs.com/package/ssh-config-loader)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue)](https://www.typescriptlang.org/)
[![Vitest](https://img.shields.io/badge/Vitest-2.1-green)](https://vitest.dev/)
[![Vite](https://img.shields.io/badge/Vite-7.3-purple)](https://vitejs.dev/)
[![ts-standard](https://img.shields.io/badge/ts--standard-12.0-yellow)](https://github.com/standard/ts-standard)

| [English](./README.md) | [中文](./README_zh_CN.md) |

一个 JavaScript/TypeScript 库，用于解析 SSH 配置文件（`~/.ssh/config`）并转换为 [electerm-bookmark](https://github.com/electerm/electerm) 格式。

## 特性

- 解析 SSH 主机别名、匹配规则、包含文件和常用连接选项
- 将 SSH 配置转换为 electerm-bookmark 格式
- 支持自定义配置文件路径
- 支持 TypeScript
- 同时支持 ESM 和 CJS 构建

## 安装

发布的包支持 Node.js 16.0.0 及以上版本。CI 在 Node.js 16.0.0、16.20.2 和 24 上测试 CommonJS 和 ESM 两种加载方式。

```bash
npm install ssh-config-loader
```

## 从 1.x 升级

- `sshConfigToBookmarks(entries, { hosts })` 仅转换 `entries` 中的条目。`hosts` 选项用于查找相关配置。要转换全部主机，请把完整列表作为第一个参数传入。
- 配置文件中的单值选项以首次匹配的值为准。请将具体规则放在 `Host *` 等通用规则之前。
- 从文件导入时，每个跳板机独立解析用户名和密钥。配置多个密钥时，请按顺序读取 `identityFiles` 中的路径。单个可读私钥仍可嵌入 `privateKey`。
- `RemoteForward` 的远程字段表示服务器监听地址和端口，本地字段表示转发目标。升级时请移除交换这两组字段的兼容代码。

## 使用方法

```typescript
import { loadSshConfig, loadAndConvert, sshConfigHostToBookmark } from 'ssh-config-loader'

// 加载并转换 SSH 配置为 electerm bookmarks
const bookmarks = loadAndConvert()

// 指定自定义配置路径
const custom = loadAndConvert({
  configPath: '/path/to/config',
  includeDefaultPaths: false,
  readIdentityFiles: false,
  defaultUsername: 'myuser',
  defaultPort: 22
})

// 手动解析和转换
const config = loadSshConfig({ configPath: '/path/to/config', includeDefaultPaths: false })
const entry = config.hosts.find(h => h.host === 'my-server')
if (entry) {
  const bookmark = sshConfigHostToBookmark(entry, { ...config, readIdentityFiles: false })
  console.log(bookmark.title)
}
```

## API

### `loadAndConvert(options?)`

加载 SSH 配置并转换为 electerm bookmarks。

**选项：**
- `configPath?: string` - 自定义 SSH 配置路径（默认：~/.ssh/config）
- `includeDefaultPaths?: boolean` - 是否包含默认路径（默认：true）
- `defaultUsername?: string` - 如果配置中未指定用户名时的默认值
- `defaultPort?: number` - 默认端口（默认：22）
- `readIdentityFiles?: boolean` - 转换时是否读取私钥和证书（默认开启）

**返回：** `ElectermBookmarkSsh[]`

### `loadAndConvertAsync(options?)`（2.1）

需要进行最终匹配和逐跳解析时，可以使用异步导入接口预览书签。

```typescript
import { loadAndConvertAsync } from 'ssh-config-loader'

const bookmarks = await loadAndConvertAsync({
  readIdentityFiles: false,
  useOpenSSH: true,
  onSkip: (alias, reason) => console.warn(alias, reason)
})
```

支持与 `loadAndConvert` 相同的文件和转换选项。使用 `readIdentityFiles: false` 时，除了首个 `certificatePath`，还会在 `certificateFiles` 中按声明顺序保留所有展开的证书路径。异步导入会将解析后的主机名转为小写，保留首个代理指令（包括 `ProxyJump none`），并支持 `Match final`、`canonical`、`tagged`、`command`（空命令）和 `sessiontype`（包括仅转发的跳板机）。

默认不调用本机 OpenSSH。设置 `useOpenSSH: true` 后，可通过异步 `ssh -G` 查询主机名规范化（可能使用 DNS）、`Match localnetwork` 和 `Match version`。查询使用仅含相关设置的隔离配置文件。导入器不会执行 `Match exec` 或 `ProxyCommand`。需要外部命令、跳板路径无效或递归、认证和路由或转发限制依赖无法判断的条件时，会跳过相关别名。可选的 `onSkip` 回调会收到别名和原因。配置文件本身仍以同步方式读取。

### `loadSshConfig(options?)`

加载并解析 SSH 配置文件。

**选项：**
- `configPath?: string` - 自定义 SSH 配置路径
- `includeDefaultPaths?: boolean` - 是否包含默认路径（默认：true）

**返回：** `SshConfig`

### `sshConfigHostToBookmark(host, options?)`

将单个 SSH 配置主机转换为 electerm bookmark。

**参数：**
- `host: SshConfigHost` - SSH 配置主机条目
- `options?: SshConfigHostToBookmarkOptions` - 转换选项

**返回：** `ElectermBookmarkSsh`

## 解析与转换

- 配置文件遵循 [OpenSSH 的配置顺序](https://man.openbsd.org/ssh_config)。普通选项采用第一个匹配值，密钥、证书和端口转发按声明顺序累加。自定义文件优先于默认文件。设置 `includeDefaultPaths: false` 可仅读取自定义文件及其包含的文件。
- `Host` 支持多个别名、`*`、`?` 和排除规则，如 `Host web-* !web-test`。只有具体别名会生成书签。`Include` 支持多文件、通配符和嵌套作用域。相对路径以 `~/.ssh` 为基准。
- `Match` 支持 `all`、`host`、`originalhost`、`user` 和 `localuser`，其他条件对应的配置块会被跳过。库不会执行命令。`ProxyCommand` 仅记录在描述中，连接前请检查此类书签。
- `ProxyJump` 支持多级跳板、SSH URI、指定用户名和端口、带方括号的 IPv6 地址以及 `none`。各跳板使用自己的密钥和代理配置。跳板依赖条件规则或包含文件时，请使用 `loadAndConvert`。循环包含和循环跳板会抛出错误。
- 处理内存中的条目时，`resolveHost(hosts, name, defaults?)` 查找匹配条目，`getResolvedConfig` 还会合并通配符规则和默认值。`sshConfigToBookmarks(entries, { hosts })` 仅转换选中的条目，使用 `hosts` 查找相关配置。
- 书签支持代理转发、压缩、保活间隔、连接超时、TCP 转发和本地或远程 SOCKS 转发。默认绑定地址为 `127.0.0.1`。暂不支持 Unix 套接字和服务器动态分配端口。书签无法执行 `PermitRemoteOpen` 限制，因此会跳过目标受限的远程 SOCKS 转发。
- 转发参数支持 `${NAME}` 环境变量。变量未定义时跳过整条转发规则。
- 端口、跳板机和转发规则支持系统服务文件中的 TCP 服务名。若无法读取该文件，仍可使用 `ssh`、`http` 和 `https`。

### 密钥文件

包含文件、密钥、证书和代理套接字的路径支持 OpenSSH 路径标记和 `${NAME}` 变量。变量未定义时跳过该路径。单独指定的代理变量保留到连接时解析。依赖主机的包含路径适用于已知别名和跳板机，请在主配置或静态包含文件中声明别名。

各跳板机独立使用自己的代理和压缩设置。只有首次连接可以提示输入用户名。未指定用户名或默认用户名时，后续跳板机和目标主机使用本地用户名。未指定密钥的下游主机使用客户端的标准 SSH 密钥路径。`IdentityFile none` 可禁用这些默认路径。

Electerm 只能转发用于认证的代理。如果 `ForwardAgent` 指定了套接字，其路径或动态环境变量必须与认证代理相同才会启用转发。暂不支持转发其他套接字。

请使用可信配置。默认转换可能将单个可读私钥和证书内容嵌入书签，请避免打印转换结果。设置 `readIdentityFiles: false` 可保留路径而不读取密钥和证书文件。多个身份文件按顺序保存路径。仅保留路径时，`certificateFiles` 按顺序保存所有证书路径，`certificatePath` 保存首个路径。`loadSshConfig` 仅读取配置文件。

## NPM 脚本

请使用 Node.js 24 构建包和运行开发工具。构建后，切换到需要验证的 Node.js 版本并运行 `npm run test:runtime`。

- `npm run build` - 构建 ESM、CommonJS 及类型声明
- `npm run typecheck` - 检查源码和测试的类型
- `npm run test:package` - 验证两种入口及其 TypeScript 声明
- `npm run test` - 运行测试
- `npm run lint` - 代码检查
- `npm run lint:fix` - 自动修复代码问题
- `npm run format` - 代码格式化

## 许可证

MIT
