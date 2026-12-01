import { z } from 'zod'
import type { AssetConfig } from './contracts'

const asset = { assetId: z.uuid() }
const kinds = (...values: AssetConfig['kind'][]): readonly AssetConfig['kind'][] => values

export const readTools = {
  sql_query_profile: {
    description: '按已登记查询的过滤列，精确查找一个值。返回用户选择的结果列。',
    kinds: kinds('postgres', 'mysql'),
    inputSchema: z.object({ ...asset, value: z.string().min(1).max(256) }).strict(),
  },
  redis_inspect_key: {
    description: '读取 Redis 资产登记的缓存键，返回状态、TTL 和已登记的 JSON 字段。',
    kinds: kinds('redis'),
    inputSchema: z.object(asset).strict(),
  },
  ssh_read_service_events: {
    description: '读取 SSH 资产登记的服务日志尾部，返回受限的结构化事件。',
    kinds: kinds('ssh'),
    inputSchema: z.object(asset).strict(),
  },
}
export type ReadToolName = keyof typeof readTools

export const invalidateTool = {
  name: 'redis_invalidate_key',
  description: '仅当用户明确要求处理且开发或测试缓存有证据需要刷新时，提出单键失效预览。必须在桌面确认后才会变更。',
  inputSchema: z.object(asset).strict(),
} as const

export function isReadTool(name: string): name is ReadToolName {
  return Object.hasOwn(readTools, name)
}
