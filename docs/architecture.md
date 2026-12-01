# CodeHub 系统架构

CodeHub 0.1.0 是 Windows x64 单机应用。Vue 负责配置和展示，Electron 主进程管理会话、资产连接和本地状态。模型服务接收对话与受限工具结果，资产连接由主进程从本机网络发起。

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
    IPC -->|"开始或停止"| Agent
    IPC -->|"确认或拒绝"| Tools
    Agent <-->|"对话与工具调用"| Model
    Agent <-->|"调用与证据"| Tools
    Client <-->|"回环 HTTP 和令牌"| MCP
    MCP <-->|"只读调用与证据"| Tools
    Tools -->|"读配置，记审批和审计"| DB
    Tools <-->|"操作与结果"| Drivers
    Drivers <-->|"数据库协议、Redis 或 SFTP"| Assets
```

| 模块 | 负责的边界 | 源码 |
|---|---|---|
| Vue 界面和预加载桥 | 管理资产、选择本轮资产、显示证据和确认卡。仅通过 `window.codehub` 暴露的固定方法与主进程通信。 | [界面](../src/renderer/App.vue) · [预加载桥](../src/main/preload.ts) |
| 启动与 IPC | 请求单实例锁，创建服务和本地窗口，恢复中断状态，处理资产管理与连接测试。IPC 校验调用来自 CodeHub 窗口的本地主框架，再检查对应参数。 | [启动入口](../src/main/main.ts) · [IPC 数据结构](../src/shared/contracts.ts) |
| Agent | 用 Vercel AI SDK 调用 OpenAI 兼容接口，管理本轮资产范围、流式事件和工具额度。 | [Agent](../src/main/agent.ts) |
| 工具与资产驱动 | 核对调用来源、输入、资产版本和类型，按资产配置发起读取。Redis 写操作的预览与确认也在这里处理。 | [工具入口](../src/main/tools.ts) · [驱动实现](../src/main/drivers.ts) |
| 存储 | 以 SQLite 保存配置、授权、审批、聊天和审计，以 Electron 系统加密接口保护资产凭据和模型 API Key。 | [存储](../src/main/store.ts) |
| 本机 MCP | 通过 Streamable HTTP 向已授权客户端提供一组按资产范围筛选的只读工具。 | [MCP 服务](../src/main/mcp.ts) |

启动时主进程先恢复 SQLite 中的中断状态，再按已保存的设置决定是否启动 MCP。主窗口从打包的本地页面加载，启用沙箱和上下文隔离，关闭渲染进程的 Node.js 集成。资产管理通过 IPC 访问本地存储，「测试连接」通过 IPC 直接调用资产驱动。

## 工具作用域与资产协议

一个资产保存一份连接配置和一个排障配置。每次保存都会更新资产的 `revision`。聊天开始时固定已选的资产 ID 和版本，MCP 授权创建时记录对应版本。工具入口在读取前校验范围、版本及资产类型，在返回证据前再次核对当前权限。资产保存后，用户可以在新一轮对话里选择新版本，或为 MCP 客户端重新授权。

| 工具 | 本机驱动怎样读取 | 返回内容 |
|---|---|---|
| `sql_query_profile` | `pg` 或 `mysql2` 使用登记的表和列，在只读事务里用绑定参数执行等值查询。 | 最多 100 行的单列结果，每个值转成短文本或 `null`，并受结果大小限制。 |
| `redis_inspect_key` | Redis 驱动查询登记键的类型和 TTL。字符串读取限定大小后，提取登记的顶层 JSON 标量字段。 | 键类型、TTL 和字段值。无法提取字段时，字段值为 `null`，可结合键类型和 TTL 判断是否缺键。 |
| `ssh_read_service_events` | `ssh2` 在握手时核对登记的主机指纹，通过 SFTP 只读打开登记路径。读取末尾最多 64 KiB，解析结构化 JSONL。 | 至多 30 条事件。只取 `event`、`timestamp`、`level` 和 `version`。 |

聊天和 MCP 共用只读工具定义。新增只读工具时，需要核对它在两个入口的可见范围。变更预览有独立的工具定义，桌面确认经单独的 IPC 方法进入。 [只读工具定义](../src/shared/tools.ts) · [审批时序](how-it-works.md#为什么缓存失效需要桌面确认)

## 模型数据与本地状态

- **模型请求。** 模型收到用户输入、资产 ID 和别名、类型、环境、SQL 过滤列及结果列名称、工具参数定义和受限证据。模型 API Key 用于所配置端点的请求认证。应用要求 HTTPS，允许本机回环 HTTP 调试，并拒绝重定向。
- **资产连接。** 连接地址、已登记的 Redis 键、SSH 文件路径和资产凭据由主进程读取并交给驱动。运行时资产清单省略这些字段。密码、私钥、口令和模型 API Key 保存前单独加密。配置、聊天和审计保存在本机 `userData/codehub.sqlite`，数据库文件可包含普通文本。
- **审批与审计。** 确认窗口内的 Redis 连接由主进程持有。SQLite 条件更新负责一次性领取审批，事务负责同步保存终态、审计和聊天事件。Redis 执行与本地记录属于两个系统，缺少明确回包时保留未知状态。应用重启后只恢复记录，不恢复连接或重放写入。

## 本机 MCP

MCP 默认关闭。用户启用后，服务只监听 `127.0.0.1` 的 `/mcp` 端点。主进程检查请求的 `Host`、客户端提供的 `Origin` 和 Bearer 令牌。授权绑定资产 ID 和版本。SQLite 仅保存随机令牌的 SHA-256 摘要，撤销授权会使对应令牌失效。

工具列表只包含当前授权资产适用的只读工具，调用时还会重新检查令牌、资产和版本。MCP 直接调用主进程的只读工具入口，返回工具证据。模型会话和桌面审批各有自己的入口。 [授权与绑定实现](../src/main/store.ts) · [MCP 注册与调用](../src/main/mcp.ts)

## 验证依据

首版验收从 Windows 安装包解出的程序启动，并验证真实 PostgreSQL、桌面 IPC 和回环 MCP。Redis、MySQL、SSH 和模型场景使用相应的本机协议夹具或模拟端点。实际测试范围、验证命令和待联调项见 [验收记录](../evidence/add-codehub-desktop-assistant/README.md)。功能要求和验收场景见 [OpenSpec](../openspec/changes/add-codehub-desktop-assistant/specs/desktop-asset-operations/spec.md)。
