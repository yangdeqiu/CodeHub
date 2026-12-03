import { z } from 'zod'
import { identifier } from './contracts'
import type { AssetConfig } from './contracts'

const asset = { assetId: z.uuid() }
const kinds = (...values: AssetConfig['kind'][]): readonly AssetConfig['kind'][] => values
const sqlLookup = z.object({
  schemaName: identifier.optional().describe('仅 PostgreSQL 使用，默认 public'),
  table: identifier,
  filterColumn: identifier,
  resultColumn: identifier,
  value: z.string().min(1).max(256),
})
export type SqlLookup = z.infer<typeof sqlLookup>

export const readTools = {
  sql_query_profile: {
    description: '在所选数据库内按给定的表和过滤列精确查找一个值，只返回指定结果列。超过结果大小上限时，truncated 为 true。',
    kinds: kinds('postgres', 'mysql'),
    inputSchema: sqlLookup.extend(asset).strict(),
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

export const sqlReadLimits = { chars: 4096, params: 32, rows: 100, columns: 64, resultBytes: 12 * 1024 } as const

const sqlReadQuery = z.object({
  sql: z.string().trim().min(1).max(sqlReadLimits.chars),
  params: z.array(z.union([z.string().max(1024), z.number(), z.boolean(), z.null()])).max(sqlReadLimits.params),
})
export type SqlReadQuery = z.infer<typeof sqlReadQuery>

export const sqlReadTool = {
  name: 'sql_read',
  description: '在本轮所选的 PostgreSQL 或 MySQL 资产上执行单条只读 SELECT。支持标量子查询、聚合、排序和连接。暂不支持 UNION 等集合运算。需要完整清单时使用固定顺序分页。PostgreSQL 实表带 Schema，参数用 $1、$2；MySQL 参数用 ?，业务表使用资产登记的库。查表数或规模时可查 information_schema.tables；PostgreSQL 也可查 pg_catalog.pg_class 和 pg_namespace，使用 pg_total_relation_size 统计磁盘占用。最多返回 100 行，注明排序口径与是否截断。没有绑定参数时传 []。',
  kinds: kinds('postgres', 'mysql'),
  inputSchema: sqlReadQuery.extend(asset).strict(),
} as const

export const postgresTableRowsLimit = 20
export const postgresTableRowsTool = {
  name: 'postgres_table_row_counts',
  description: '在一个 PostgreSQL 只读快照中对全库或指定 Schema 的用户表做精确 COUNT(*)。先核对完整范围，再排序并限制返回条数，行数相同则按 Schema 和表名升序。无需先列清单或估算筛选。逻辑口径将分区行记入根表，物理口径逐个实际存储表计数。排除系统目录、临时表、视图和外部表。核对不完整时只返回原因和覆盖数。',
  kinds: kinds('postgres'),
  inputSchema: z.object({
    ...asset,
    schemaName: z.string().min(1).max(63).nullable().describe('精确匹配的 Schema 名称，null 表示整个当前数据库的用户 Schema'),
    tableScope: z.enum(['logical', 'physical']).describe('默认按逻辑表计数，仅在用户明确要求时选 physical'),
    order: z.enum(['rows_desc', 'rows_asc', 'name']).describe('按行数由多到少、由少到多，或按 Schema 和表名排序'),
    limit: z.number().int().min(1).max(postgresTableRowsLimit).describe('用户询问单个最大或最小的表时填 1。统计仍覆盖完整范围'),
  }).strict(),
} as const
export type PostgresTableRowsQuery = z.infer<typeof postgresTableRowsTool.inputSchema>

// MCP 只从 readTools 发布，工作台查询工具使用当前会话选择的资产。
export const workbenchReadTools = {
  ...readTools, [sqlReadTool.name]: sqlReadTool, [postgresTableRowsTool.name]: postgresTableRowsTool,
}
export type WorkbenchReadToolName = keyof typeof workbenchReadTools

export function isWorkbenchReadTool(name: string): name is WorkbenchReadToolName {
  return Object.hasOwn(workbenchReadTools, name)
}

export const invalidateTool = {
  name: 'redis_invalidate_key',
  description: '仅当用户明确要求处理且开发或测试缓存有证据需要刷新时，提出单键失效预览。必须在桌面确认后才会变更。',
  inputSchema: z.object(asset).strict(),
} as const

export function isReadTool(name: string): name is ReadToolName {
  return Object.hasOwn(readTools, name)
}
