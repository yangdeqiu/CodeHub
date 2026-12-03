import type { AssetConfig, WriteStatus } from '../shared/contracts'

export const kindLabels: Record<AssetConfig['kind'], string> = {
  postgres: 'PostgreSQL', mysql: 'MySQL', redis: 'Redis', ssh: 'SSH / SFTP',
}

export const environmentLabels: Record<AssetConfig['environment'], string> = {
  development: '开发', test: '测试', production: '生产',
}

export const toolLabels: Record<string, string> = {
  sql_query_profile: '查询数据库记录',
  postgres_rank_tables: '核对 PostgreSQL 精确行数排行',
  postgres_table_row_counts: '核对 PostgreSQL 表行数',
  redis_inspect_key: '读取缓存键',
  ssh_read_service_events: '查看服务日志',
  redis_invalidate_key: '预览缓存失效',
}

export const writeLabels: Record<WriteStatus, string> = {
  approved: '执行中', rejected: '已拒绝', stale: '已失效',
  succeeded: '已执行', unknown: '结果未知', failed: '执行失败',
}
