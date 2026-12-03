# CodeHub 系统架构

CodeHub 是 Windows x64 单机应用。Vue 负责配置和展示，Electron 主进程管理会话、资产连接和本地状态。模型服务接收对话与受限工具结果，资产连接由主进程从本机网络发起。

## 组件和数据流

```mermaid
flowchart TB
    subgraph desktop["Windows 上的 CodeHub"]
        UI["Vue 界面和预加载桥"]
        subgraph main["Electron 主进程"]
            IPC["受限 IPC"]
            Agent["Agent 会话"]
            MCP["本机只读 MCP"]
            Tools["工具校验与审批"]
            Drivers["资产驱动"]
        end
        DB[("SQLite 本地记录")]
    end
    Model["配置的模型 API"]
    Client["本机 MCP 客户端"]
    Assets[("已登记的外部资产")]

    UI <-->|"固定方法与事件"| IPC
    IPC -->|"保存资产连接"| DB
    IPC -->|"测试连接"| Drivers
    IPC -->|"开始或停止"| Agent
    IPC -->|"历史分页与记忆管理"| DB
    IPC -->|"确认或拒绝"| Tools
    Agent <-->|"对话与工具调用"| Model
    Agent <-->|"会话事件、摘要和范围筛选"| DB
    Agent <-->|"调用与证据"| Tools
    Client <-->|"回环 HTTP 和令牌"| MCP
    MCP <-->|"只读调用与证据"| Tools
    Tools -->|"读配置，记审批和审计"| DB
    Tools <-->|"操作与结果"| Drivers
    Drivers <-->|"数据库协议、Redis 或 SFTP"| Assets
```

| 模块 | 负责的边界 | 源码 |
|---|---|---|
| Vue 界面和预加载桥 | 工作台选择资产、显示证据和确认卡。资产管理、模型设置、全局记忆和操作审计共用布局与控件样式。页面仅通过 `window.codehub` 暴露的固定方法与主进程通信。 | [页面入口](../src/renderer/App.vue) · [工作台](../src/renderer/ChatWorkspace.vue) · [预加载桥](../src/main/preload.ts) |
| 启动与 IPC | 请求单实例锁，创建服务和本地窗口，恢复中断状态，处理资产管理与连接测试。IPC 校验调用来自 CodeHub 窗口的本地主框架，再检查对应参数。 | [启动入口](../src/main/main.ts) · [IPC 数据结构](../src/shared/contracts.ts) |
| Agent | 用 Vercel AI SDK 调用 OpenAI 兼容接口，管理本轮资产范围、流式事件和工具额度。 | [Agent](../src/main/agent.ts) |
| 工具与资产驱动 | 核对调用来源、输入、资产版本和类型，按资产配置发起读取。Redis 写操作的预览与确认也在这里处理。 | [工具入口](../src/main/tools.ts) · [驱动实现](../src/main/drivers.ts) |
| 存储 | 以 SQLite 保存配置、授权、审批、聊天和审计，以 Electron 系统加密接口保护资产凭据和模型 API Key。 | [存储](../src/main/store.ts) |
| 本机 MCP | 通过 Streamable HTTP 向已授权客户端提供一组按资产范围筛选的只读工具。 | [MCP 服务](../src/main/mcp.ts) |

启动时主进程先恢复 SQLite 中的中断状态，再按已保存的设置决定是否启动 MCP。主窗口从打包的本地页面加载，启用沙箱和上下文隔离，关闭渲染进程的 Node.js 集成。资产管理通过 IPC 访问本地存储，「测试连接」通过 IPC 直接调用资产驱动。

工作台通过 Markdown 语法解析结果创建 Vue 节点。模型生成的 HTML 作为文本显示，图片只显示替代文字，链接目标可悬停查看。工具证据由工作台按结构化事件单独渲染，展开后可核对证据 ID 和数据。 [回复渲染](../src/renderer/ReplyMarkdown.ts) · [管理页样式](../src/renderer/style.css)

## 工具作用域与资产协议

关系库资产保存连接信息和数据库名。Redis、SSH 资产同时保存键或日志路径等排障配置。每次保存都会更新资产的 `revision`。聊天开始时固定已选的资产 ID 和版本，MCP 授权创建时记录对应版本。工具入口在读取前校验范围、版本及资产类型，在返回证据前再次核对当前权限。资产保存后，用户可以在新一轮对话里选择新版本，或为 MCP 客户端重新授权。

| 工具 | 本机驱动怎样读取 | 返回内容 |
|---|---|---|
| `sql_query_profile` | 用登记的数据库建立连接，使用本次调用指定的表、过滤列和结果列，在只读事务里用绑定参数执行等值查询。PostgreSQL 支持库内 Schema，MySQL 使用已登记的库名限定表。 | 单列结果，每个值转成短文本或 `null`。行内容预算为 12 KiB，超出后标记 `truncated`。 |
| `sql_read` | 工作台专用。主进程按资产的 PostgreSQL 或 MySQL 方言校验单条只读查询，再用已选数据库的只读账号和事务执行，并绑定参数。MySQL 实表和表目录限于登记库。 | 列名、每行的值和 `truncated`。限制执行时间、返回行数和结果字节数。 |
| `postgres_table_row_counts` | 工作台 PostgreSQL 专用。用同一个只读快照列全目标表，再按批次执行精确 `COUNT(*)`。 | 完成时返回匹配表数和排序后的 `counts`。未完成时返回原因和已计数表数。 |
| `redis_inspect_key` | Redis 驱动查询登记键的类型和 TTL。字符串读取限定大小后，提取登记的顶层 JSON 标量字段。 | 键类型、TTL 和字段值。无法提取字段时，字段值为 `null`，可结合键类型和 TTL 判断是否缺键。 |
| `ssh_read_service_events` | `ssh2` 在握手时核对登记的主机指纹，通过 SFTP 只读打开登记路径。读取末尾最多 64 KiB，解析结构化 JSONL。 | 至多 30 条事件。只取 `event`、`timestamp`、`level` 和 `version`。 |

MCP 发布共用资产工具，工作台另注册 `sql_read` 和 `postgres_table_row_counts`。主进程检查调用来源和所选资产的 ID、配置版本。变更预览有独立的工具定义，桌面确认经单独的 IPC 方法进入。 [只读工具定义](../src/shared/tools.ts) · [审批时序](how-it-works.md#为什么缓存失效需要桌面确认)

### PostgreSQL 精确行数统计

```mermaid
flowchart LR
    Request["资产版本、Schema、表口径、排序和条数"] --> Catalog["在只读快照中分页列出目标表"]
    Catalog --> Count["串行分批 COUNT，核对表与分区的存储身份"]
    Count --> Coverage{"覆盖完整？"}
    Coverage -->|"是"| Rank["统一排序，返回所需条数"]
    Coverage -->|"否"| Incomplete["返回已计数表数和原因"]
```

| 参数或边界 | 当前行为 |
|---|---|
| `schemaName` | `null` 表示当前数据库中的全部用户 Schema，否则精确匹配指定名称。范围排除系统 Schema、临时表、视图和外部表。 |
| `tableScope` | 工作台引导新查询使用 `logical`。普通表和分区根表各算一张，跨 Schema 的分区行也归入根表所属 Schema。`physical` 逐个统计实际存储数据的表，包含叶分区。普通继承父表只统计自身。逻辑范围内的根表如果依赖外部表分区，统计会报告未完成。 |
| `order`、`limit` | 支持 `rows_desc`、`rows_asc` 和 `name`。并列时按 Schema、表名升序。`limit` 为 1 至 20，完整计数后才应用。 |
| 快照与权限 | 目录和计数共用同一 `REPEATABLE READ READ ONLY` 事务。每个批次检查对象和存储身份。当前账号无法读取目标表，或行级安全会过滤结果时，统计报告未完成。 |
| 运行额度 | 工作台每段最多 8 次工具调用，模型请求该工具占其中一次。精确统计每段另共享最多 24 条数据 SQL 和累计 30 秒数据库操作时间，目录查询与拆批重试都占数据库额度。普通读取的外层上限是 8 秒。精确统计的 PostgreSQL 连接上限是 8 秒，单条语句和锁等待各 5 秒，同时受剩余时间约束。 |
| 失败与补充提示 | 同一段内再次请求同一资产版本、Schema 和表口径时，模型沿用已产生的失败证据。仅改变排序或条数也沿用该证据。收到补充提示后，原统计在查询边界停止。重新统计时用新快照核对范围。 |

工作台还会直接执行已识别的明确排行请求，并沿用旧会话保存的排行目标。直接执行与模型工具共享计数引擎和数据库预算，采用各自的证据格式。模型工具用 `complete` 表示完成情况，直接执行用 `kind`。用户可以从时间线回看两种证据。 [直接执行入口](../src/main/agent.ts) · [计数实现](../src/main/postgres-ranking.ts) · [只读事务](../src/main/drivers.ts) · [预算与证据](../src/main/tools.ts)

### PostgreSQL 表数量与后续建议

明确询问表数量时，主进程通过 `sql_read` 聚合当前账号可见的用户表目录。普通表和分区根表计入总数，子分区和视图排除在外。指定 Schema 时，用绑定参数缩小范围。 [目录查询](../src/main/table-count.ts)

当前源码会在表数量大于零时检查同一会话和模型配置的前文。前一条提问须匹配未指定口径的前 N 张表问法、没有成功工具证据，并使用同一项 PostgreSQL 资产和配置版本。若 Schema 兼容，主进程根据刚核对的范围生成按磁盘占用排序的建议，随 `finished.suggestedInput` 写入本地会话事件。工作台仅在输入框为空、会话可发送且所选资产匹配时显示建议。Tab 填入草稿，发送沿用正常查询入口。 [建议规则](../src/main/rank-intent.ts) · [生成与保存](../src/main/agent.ts) · [工作台](../src/renderer/ChatWorkspace.vue)

## 模型数据与本地状态

- **模型请求。** 模型收到用户输入、资产 ID 和别名、类型、环境、工具参数定义、受限证据和按会话筛选的上下文。模型 API Key 用于所配置端点的请求认证。应用要求 HTTPS，允许本机回环 HTTP 调试，并拒绝重定向。
- **会话和记忆。** 每次发送生成独立运行，事件顺序和资产版本可以核对。SQLite 保存完整时间线、摘要、记忆来源与后台维护进度。模型上下文按会话、模型配置和资产版本筛选。后台使用同一模型整理较早内容和来自用户的长期信息，新一轮排障可以中断后台请求。
- **会话归档。** 工作台可将已结束的会话归档。归档会话可以回看，恢复后沿用原会话及历史继续排障。SQLite 在同一事务内检查归档状态和本轮运行状态，旧会话升级后默认未归档。
- **对话正文日志。** 在模型设置开启后，后续工作台对话的 HTTP 请求和响应正文以明文写入本机 `userData/logs/llm-chat.jsonl`，每条日志带会话 ID、运行 ID 和 HTTP 状态。日志默认关闭，省略 HTTP 请求头。每个正文最多保留 256 KiB，文件达到 5 MiB 时轮转并保留一份上一期日志。正文可能包含问题、工具结果或其他敏感信息。
- **查看对话日志。** 在模型设置点「查看日志」。列表合并当前和上一期文件，按写入先后倒序分页。点「查看正文」读取单条请求与响应。翻页时使用打开时的日志内容，点「刷新日志」可读取之后写入的记录。关闭正文日志后仍可查看保留的记录。
- **模型连接测试。** 主进程用表单中的模型和地址发送一条固定消息，并等待流式文本回复。地址与已保存的地址一致时，可以留空 API Key 使用已保存的凭据。测试过程不写入模型设置和聊天记录。
- **资产连接。** 连接地址、已登记的 Redis 键、SSH 文件路径和资产凭据由主进程读取并交给驱动。运行时资产清单省略这些字段。密码、私钥、口令和模型 API Key 保存前单独加密。配置、聊天和审计保存在本机 `userData/codehub.sqlite`，数据库文件可包含普通文本。
- **审批与审计。** 确认窗口内的 Redis 连接由主进程持有。SQLite 条件更新负责一次性领取审批，事务负责同步保存终态、审计和聊天事件。Redis 执行与本地记录属于两个系统，缺少明确回包时保留未知状态。应用重启后只恢复记录，不恢复连接或重放写入。

## 本机 MCP

MCP 默认关闭。用户启用后，服务只监听 `127.0.0.1` 的 `/mcp` 端点。主进程检查请求的 `Host`、客户端提供的 `Origin` 和 Bearer 令牌。授权绑定资产 ID 和版本。关系库还要求授权记录包含库级范围，旧令牌需要为关系库重新授权。SQLite 仅保存随机令牌的 SHA-256 摘要，撤销授权会使对应令牌失效。

工具列表只包含当前授权资产适用的只读工具，调用时还会重新检查令牌、资产和版本。MCP 直接调用主进程的只读工具入口，返回工具证据。模型会话和桌面审批各有自己的入口。 [授权与绑定实现](../src/main/store.ts) · [MCP 注册与调用](../src/main/mcp.ts)

## 验证依据

首版验收从 Windows 安装包解出的程序启动，并验证真实 PostgreSQL、桌面 IPC 和回环 MCP。Redis、MySQL、SSH 和模型场景使用相应的本机协议夹具或模拟端点。实际测试范围、验证命令和待联调项见 [验收记录](../evidence/add-codehub-desktop-assistant/README.md)。功能要求和验收场景见 [OpenSpec](../openspec/changes/add-codehub-desktop-assistant/specs/desktop-asset-operations/spec.md)。

0.2.0 从独立 Windows 构建启动并通过 17 项测试。新增覆盖重复启动迁移、141 轮的时间线分页、重启后续聊、资产与模型范围切换、摘要失败后继续以及记忆删除。模型场景使用回环模拟服务，PostgreSQL 使用临时真实实例。 [桌面会话验收](../tests/session-ui.test.cjs) · [持久化测试](../tests/conversations.test.cjs)

| 版本 | 验证范围 |
|---|---|
| 0.2.9 | 在真实模型和 PostgreSQL 测试资产上复测原会话的第一名、前三名和指定 Schema 的反向排名，结果与独立只读 SQL 一致。记录也保留了旧版慢查询复现。 [精确排行验收](../evidence/postgres-table-rows-2026-12-02.md) |
| 0.2.10 | Windows 解包版通过 50 项回归。工作台核对了表格、代码、证据展开、恢复会话和 900 像素宽窗口。 [工作台验收](../evidence/workbench-ui-2026-12-03.md) |
| 0.2.11 | Windows 解包版通过 51 项回归。四个管理页在隔离资料目录核对默认和 900 像素宽窗口，以及资产编辑、日志正文、记忆来源和审计表头。 [管理页验收](../evidence/management-ui-2026-12-03.md) |
| 当前源码 | 使用独立 PostgreSQL 实例和本机模拟模型验证了表数量、建议内容、Tab 填入草稿和手动发送。测试覆盖建议及发起查询的流程，模拟模型只返回确认收到问题。 [桌面回归](../tests/desktop.test.cjs) · [建议规则测试](../tests/rank-intent.test.cjs) |
