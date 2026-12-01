## Why

查一次配置发布异常，需要在数据库、Redis 和服务器日志之间反复切换。CodeHub 将三类资产放进同一段对话，保留每次查询的证据，并让用户确认一次范围明确的缓存失效。

## What Changes

- 新增 Windows x64 桌面应用。用户可以保存、测试和选择 PostgreSQL、MySQL、单实例 Redis 和 Linux SSH 资产。
- 新增对话 Agent。Agent 选择受限工具执行排障，用户可查看每次调用的目标和结果。
- 新增开发、测试环境的单键 Redis 缓存失效。每次变更都需要确认，可核对结果和本机审计。
- 新增默认关闭的本机只读 MCP 服务，按客户端和资产授权。

## Capabilities

### New Capabilities

- `desktop-asset-operations`：资产管理、对话排障、审批执行、审计和 MCP 发布。

### Modified Capabilities

无。

## Impact

- 资产由桌面应用经内网或 VPN 直连。凭据储存在当前 Windows 用户的本机加密存储。
- 外部模型可以处理用户输入和限定字段。原始服务日志、资产凭据、网络地址和 SSH 私钥不进入模型上下文。
- 首版独立运行，无共享账号、集中审计、通用远程终端、任意 SQL 或对外写工具。
