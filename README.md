# CodeHub

CodeHub 是 Windows 桌面排障助手。你可以在同一段对话中检查已选的 PostgreSQL、MySQL、Redis 和 SSH 资产。每次调用都有可核对的结果。开发和测试环境的单键 Redis 缓存失效需要你在桌面上确认。

## 原理与架构

- [工作原理](docs/how-it-works.md) 说明工作台怎样展示证据、PostgreSQL 怎样核对行数排名，以及缓存失效怎样确认。
- [系统架构](docs/architecture.md) 说明桌面页面、主进程、资产驱动和 MCP 的分工，以及本地状态、查询预算和数据流向。

## 启动

Windows 11 x64 上，已有本地构建可直接运行 `release/0.2.11/win-unpacked/CodeHub.exe`。启动后可在左侧导航核对版本。默认构建的解包路径是 `release/win-unpacked/CodeHub.exe`，版本来自 `package.json`。

从源码启动需要 Node.js 24。

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd start
```

要使用 Tab 采纳查询建议，请按上述步骤启动当前源码。下方截图来自 0.2.11 解包版，数据均为示例。 [查询建议用法](docs/how-it-works.md#采纳查表后的查询建议)

## 完成一次排障

1. 在 **资产管理** 点击 **添加资产**，按基本信息、连接和凭据填写表单。保存后回到列表，在对应资产上点击 **测试连接**。
2. 在 **模型设置** 的 **OpenAI 兼容接口** 区域填入地址、支持工具调用的模型名称和 API Key。先点击 **测试连接**，再点击 **保存模型**。线上地址使用 HTTPS。排障时，用户输入和受限查询结果会发送给该模型服务。
3. 在 **工作台** 选择本轮资产并提问。要查 PostgreSQL 行数排名，只勾选目标数据库，再问「当前数据库行数排行前三数据表」。后续可以从同一会话追问，已归档的会话恢复后可以继续发送消息。
4. 点击工具证据行，查看证据 ID 和结构化结果。精确行数排行需要覆盖范围内的全部表。 [查看如何判断计数是否完整](docs/how-it-works.md#按-postgresql-的精确行数查排名)

![工作台显示所选数据库、可展开的工具证据和精确行数前三名](docs/images/workbench.png)

开发或测试环境的缓存失效需要桌面确认。在确认卡核对地址、数据库编号和完整键，再点击 **确认失效**。 [缓存失效的确认和结果](docs/how-it-works.md#为什么缓存失效需要桌面确认)

[带图查看资产管理、模型设置、全局记忆和操作审计](docs/how-it-works.md#管理页速览)

### 资产要求

| 类型 | 账号、数据和连接要求 |
|---|---|
| PostgreSQL / MySQL | 使用只读账号并登记目标数据库。通用只读 SQL 可以查看表目录和容量。PostgreSQL 工作台另支持全库或指定 Schema 的逐表精确行数统计。等值查询可指定表、过滤列和结果列。 |
| Redis | 推荐 Redis 7 或更新的单实例。读账号仅访问登记键，所需命令为 `PING`、`TYPE`、`PTTL`、`GETRANGE`。非零数据库还需要 `SELECT`。提供缓存失效时，额外登记独立写账号、写密码和键前缀。写账号还需 `WATCH`、`MULTI`、`EXEC`、`UNLINK` 所需权限，并在 Redis ACL 中把键范围限制到该测试缓存前缀。 |
| SSH | 使用支持 SFTP 的 Linux 主机。日志使用 JSONL，每行一个对象，字段可以包含 `timestamp`、`level`、`event` 和 `version`。事件名用短标识符，例如 `cache_hit`。原始日志行留在资产端及读取进程内。 |

数据库和 Redis 连接可配置 TLS。凭据加密后保存在当前 Windows 用户的应用数据目录。修改连接身份或模型地址后，需要为新地址重新输入凭据。

### 对外提供只读工具

在 **MCP** 启用服务，为每个本机客户端创建授权并勾选具体资产。将界面显示的地址和令牌填入客户端的 Streamable HTTP 连接。令牌放在 `Authorization: Bearer <令牌>` 请求头。可以随时撤销授权。资产配置发生变动后，使用新授权才能访问新版本。

从表级版本升级时，原数据库资产和凭据可以直接使用。曾授权关系库的 MCP 客户端需要重新授权这些数据库，并在调用 `sql_query_profile` 时传入 `table`、`filterColumn`、`resultColumn`、`value` 和 `assetId`。查询 PostgreSQL 的其他 Schema 时加上 `schemaName`。

## 验证和 Windows 打包

```powershell
openspec validate add-codehub-desktop-assistant --strict --no-interactive
npm.cmd run typecheck
npm.cmd test
npm.cmd run package:win
```

要用真实 PostgreSQL 执行测试，将 `CODEHUB_PG_BIN` 指向包含 `initdb`、`pg_ctl` 和 `psql` 的目录。测试会启动临时回环实例，结束后清理。桌面闭环使用确定性模型端点、Redis RESP 替身和本机 SSH/SFTP 服务端。设置 `CODEHUB_APP_EXE` 可以从解包后的 Windows 可执行文件运行桌面测试。设置 `CODEHUB_INSPECTOR_CLI` 为 MCP Inspector 的 JavaScript 启动入口，可以同时运行 Inspector CLI 的发现与调用检查。

`npm.cmd run package:win` 根据 `package.json` 的版本在 `release/` 生成未签名的 NSIS 安装包。要把当前工作区打包到独立目录进行复测，在仓库根目录执行下列命令，再启动 `release/source-build/win-unpacked/CodeHub.exe`。`npmRebuild=false` 沿用 0.2.11 解包版的构建参数，跳过 Electron 原生依赖的重编译。

```powershell
npm.cmd run build
npx.cmd --no-install electron-builder --win dir --x64 --config.npmRebuild=false --config.directories.output=release/source-build
```

[首版验收记录](evidence/add-codehub-desktop-assistant/README.md) · [PostgreSQL 精确行数复测](evidence/postgres-table-rows-2026-12-02.md)
