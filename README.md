# CodeHub

CodeHub 是 Windows 桌面排障助手。你可以在同一段对话中检查已选的 PostgreSQL、MySQL、Redis 和 SSH 资产。每次调用都有可核对的结果。开发和测试环境的单键 Redis 缓存失效需要你在桌面上确认。

## 原理与架构

- [工作原理](docs/how-it-works.md) 用一次配置发布排障说明模型如何调用工具、用户如何确认缓存失效，以及如何判断执行结果。
- [系统架构](docs/architecture.md) 说明桌面界面、主进程、资产驱动和 MCP 的分工，以及凭据、模型数据和本地状态的流向。

## 启动

Windows 11 x64 可以运行 `release/CodeHub Setup 0.1.0.exe`，或直接运行解包目录中的 `release/win-unpacked/CodeHub.exe`。这是本地未签名的首版构建。

从源码启动需要 Node.js 24。

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd start
```

## 完成一次排障

1. 在 **资产管理** 添加连接并测试。关系库填写表名、过滤列和结果列。用仅能读取这两列的账号。Redis 填写具体键和一个顶层 JSON 字段。SSH 填写私钥、从可信来源核对的主机指纹和日志路径。给 SSH 账号配只读 SFTP 权限。
2. 在 **模型设置** 填写支持工具调用的 OpenAI 兼容 API 地址、模型名和 API Key。线上地址使用 HTTPS。用户输入和登记的结果字段会发送给该模型服务。
3. 在 **工作台** 选择本轮资产并提问。例如，「查一下测试环境里 fleet 当前发布版本、缓存版本和服务日志，有差异就告诉我原因」。
4. 展开每次工具结果核对证据。要对开发或测试缓存执行失效时，在确认卡核对地址、数据库编号和完整键，再点击 **确认失效**。执行应答和之后观察到的缓存状态分别显示。

### 资产要求

| 类型 | 账号、数据和连接要求 |
|---|---|
| PostgreSQL / MySQL | 只读账号。查询按指定过滤列精确匹配，读取指定结果列，上限 100 行。优先选已建索引的过滤列。 |
| Redis | 推荐 Redis 7 或更新的单实例。读账号仅访问登记键，所需命令为 `PING`、`TYPE`、`PTTL`、`GETRANGE`。非零数据库还需要 `SELECT`。提供缓存失效时，额外登记独立写账号、写密码和键前缀。写账号还需 `WATCH`、`MULTI`、`EXEC`、`UNLINK` 所需权限，并在 Redis ACL 中把键范围限制到该测试缓存前缀。 |
| SSH | 使用支持 SFTP 的 Linux 主机。日志使用 JSONL，每行一个对象，字段可以包含 `timestamp`、`level`、`event` 和 `version`。事件名用短标识符，例如 `cache_hit`。原始日志行留在资产端及读取进程内。 |

数据库和 Redis 连接可配置 TLS。凭据加密后保存在当前 Windows 用户的应用数据目录。修改连接身份或模型地址后，需要为新地址重新输入凭据。

### 对外提供只读工具

在 **MCP** 启用服务，为每个本机客户端创建授权并勾选具体资产。将界面显示的地址和令牌填入客户端的 Streamable HTTP 连接。令牌放在 `Authorization: Bearer <令牌>` 请求头。可以随时撤销授权。资产配置发生变动后，使用新授权才能访问新版本。

## 验证和 Windows 打包

```powershell
openspec validate add-codehub-desktop-assistant --strict --no-interactive
npm.cmd run typecheck
npm.cmd test
npm.cmd run package:win
```

要用真实 PostgreSQL 执行测试，将 `CODEHUB_PG_BIN` 指向包含 `initdb`、`pg_ctl` 和 `psql` 的目录。测试会启动临时回环实例，结束后清理。桌面闭环使用确定性模型端点、Redis RESP 替身和本机 SSH/SFTP 服务端。设置 `CODEHUB_APP_EXE` 可以从解包后的 Windows 可执行文件运行桌面测试。设置 `CODEHUB_INSPECTOR_CLI` 为 MCP Inspector 的 JavaScript 启动入口，可以同时运行 Inspector CLI 的发现与调用检查。

[本次验收记录](evidence/add-codehub-desktop-assistant/README.md)
