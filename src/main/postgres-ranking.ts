import pg from 'pg'
import { postgresTableRowsLimit } from '../shared/tools.js'
import type { PostgresTableRowsQuery } from '../shared/tools.js'
import { OperationError, publicMessage } from './errors.js'

export const MAX_RANK_RESULTS = postgresTableRowsLimit

export type RankRequest = { schema?: string; top: number } & Partial<Pick<PostgresTableRowsQuery, 'tableScope' | 'order'>>
type RankRow = { schema: string; table: string; rows: string }
export type RankOutcome = { queries: number } & (
  | { kind: 'complete'; expected: number; top: RankRow[] }
  | { kind: 'incomplete'; expected: number | null; counted: number; reason: string }
)

type Relation = {
  oid: string; schema: string; table: string; bytes: bigint; rls: boolean; fileNode: string
  partitionRoot: boolean; partitionLeaves: string[]
}
type RankProgress = { queries: number; expected: number | null; counted: number }
type RankLimits = { sqlBytes: number; rows: number; columns: number; resultBytes: number }
type SavepointCommand = 'SAVEPOINT rank_batch' | 'ROLLBACK TO SAVEPOINT rank_batch' | 'RELEASE SAVEPOINT rank_batch'
type RankSession = {
  read: (sql: string, parameters: unknown[]) => Promise<unknown[][]>
  savepoint: (command: SavepointCommand) => Promise<void>
}
type RankSnapshot = (execute: (session: RankSession) => Promise<RankOutcome>) => Promise<RankOutcome>

const catalogSql = [
  'WITH RECURSIVE partition_ancestors(ancestor, leaf, kind, file_node) AS (',
  '  SELECT i.inhparent, c.oid, c.relkind, c.relfilenode FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid',
  "    WHERE $4::boolean AND c.relkind IN ('r', 'f') AND c.relispartition",
  '  UNION ALL',
  '  SELECT i.inhparent, a.leaf, a.kind, a.file_node FROM pg_inherits i JOIN partition_ancestors a ON a.ancestor = i.inhrelid',
  ')',
  'SELECT c.oid::text, n.nspname::text, c.relname::text,',
  '  pg_relation_size(c.oid)::text, row_security_active(c.oid),',
  "  COALESCE(NULLIF(c.relfilenode, 0), pg_relation_filenode(c.oid), 0::oid)::text, c.relkind = 'p',",
  "  EXISTS (SELECT 1 FROM partition_ancestors a WHERE a.ancestor = c.oid AND a.kind = 'f'),",
  "  ARRAY(SELECT a.leaf::text || ':' || a.file_node::text FROM partition_ancestors a",
  "    WHERE a.ancestor = c.oid AND a.kind = 'r' ORDER BY a.leaf)",
  'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace',
  "WHERE (c.relkind = 'r' OR ($4::boolean AND c.relkind = 'p')) AND c.relpersistence <> 't'",
  '  AND (NOT $4::boolean OR NOT c.relispartition)',
  "  AND n.nspname <> 'information_schema' AND left(n.nspname, 3) <> 'pg_'",
  '  AND ($1::text IS NULL OR n.nspname::text = $1) AND c.oid > $2::oid',
  'ORDER BY c.oid LIMIT $3::integer',
].join('\n')
// 与 COUNT 同语句核对对象和存储身份，拒绝已替换或重写的表。
const countPrefix = [
  "SELECT ARRAY(SELECT oid::oid::text || ':' || COALESCE(pg_relation_filenode(oid), 0::oid)::text FROM (",
  'SELECT to_regclass(name) AS oid, position FROM unnest($1::text[]) WITH ORDINALITY AS target(name, position)',
  ') AS current_target ORDER BY position) AS identities',
].join(' ')
// 分区根没有 filenode。还要核对每个叶分区，才能识别子分区被清空或重写。
const partitionIdentityColumn = [
  ", ARRAY(SELECT leaf::text || ':' || pg_relation_filenode(leaf)::text",
  'FROM unnest($2::oid[]) WITH ORDINALITY AS leaves(leaf, position) ORDER BY position) AS leaf_identities',
].join(' ')
const schemaExistsSql = "SELECT EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspname::text = $1 AND n.nspname <> 'information_schema' AND left(n.nspname, 3) <> 'pg_')"
const largeRelationBytes = 64n * 1024n * 1024n
const unsignedBigint = /^(0|[1-9][0-9]{0,18})$/u
const steerReason = '已收到补充提示，原范围的精确计数已暂停'

function relationOf(row: unknown[], after: string): Relation {
  const [oid, schema, table, bytes, rls, fileNode, partitionRoot = false, foreignPartition = false, partitionLeaves = []] = row
  if (foreignPartition === true) throw new OperationError('统计范围内有分区表引用外部表，无法核验完整行数')
  if (typeof oid !== 'string' || !/^[1-9][0-9]{0,9}$/u.test(oid) || Number(oid) <= Number(after)
    || typeof schema !== 'string' || !schema || typeof table !== 'string' || !table
    || typeof bytes !== 'string' || !unsignedBigint.test(bytes) || typeof rls !== 'boolean'
    || typeof partitionRoot !== 'boolean' || foreignPartition !== false || !Array.isArray(partitionLeaves)
    || !partitionLeaves.every((leaf): leaf is string => typeof leaf === 'string' && /^[1-9][0-9]{0,9}:[1-9][0-9]{0,9}$/u.test(leaf))
    || (!partitionRoot && partitionLeaves.length !== 0)
    || typeof fileNode !== 'string' || (partitionRoot ? fileNode !== '0' : !/^[1-9][0-9]{0,9}$/u.test(fileNode))) {
    throw new OperationError('统计期间表清单发生变化，或清单返回不完整')
  }
  return { oid, schema, table, bytes: BigInt(bytes), rls, fileNode, partitionRoot, partitionLeaves }
}

function qualified(relation: Relation): string {
  return `${pg.escapeIdentifier(relation.schema)}.${pg.escapeIdentifier(relation.table)}`
}

function countColumn(relation: Relation, position: number): string {
  return `, (SELECT count(*) FROM ${relation.partitionRoot ? '' : 'ONLY '}${qualified(relation)})::text AS n${position}`
}

function makeBatches(relations: Relation[], limits: RankLimits, separateLarge: boolean): Relation[][] {
  const batches: Relation[][] = []
  let batch: Relation[] = []
  const hasLeaves = relations.some(relation => relation.partitionLeaves.length)
  const identityColumns = hasLeaves ? 2 : 1
  const headerBytes = Buffer.byteLength(countPrefix + (hasLeaves ? partitionIdentityColumn : ''))
  let bytes = headerBytes
  for (const relation of relations) {
    if (separateLarge && relation.bytes >= largeRelationBytes) {
      batches.push([relation])
      continue
    }
    const columnBytes = Buffer.byteLength(countColumn(relation, batch.length))
    if (batch.length && (batch.length >= limits.columns - identityColumns || bytes + columnBytes > limits.sqlBytes)) {
      batches.push(batch)
      batch = []
      bytes = headerBytes
    }
    batch.push(relation)
    bytes += Buffer.byteLength(countColumn(relation, batch.length - 1))
  }
  if (batch.length) batches.push(batch)
  return batches
}

function compareRows(left: RankRow, right: RankRow, order: RankRequest['order']): number {
  if (order !== 'name') {
    const leftCount = BigInt(left.rows)
    const rightCount = BigInt(right.rows)
    if (leftCount !== rightCount) return (leftCount < rightCount ? -1 : 1) * (order === 'rows_asc' ? 1 : -1)
  }
  if (left.schema !== right.schema) return left.schema < right.schema ? -1 : 1
  return left.table === right.table ? 0 : left.table < right.table ? -1 : 1
}

function sqlState(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined
}

function rankError(error: unknown): string {
  switch (sqlState(error)) {
    case '42501': return '数据库账号缺少目标表的读取权限'
    case '57014': return '单条 PostgreSQL 查询超时或被数据库取消'
    case '55P03': return '等待数据库表锁超时'
    case '3F000':
    case '42P01': return '统计期间表清单发生变化'
    default: return publicMessage(error, '数据库未能完成精确统计')
  }
}

export async function withRankSnapshot(
  request: RankRequest,
  takeQuery: () => boolean,
  signal: AbortSignal,
  availableQueries: (() => number) | undefined,
  limits: RankLimits,
  snapshot: RankSnapshot,
  shouldYield?: () => boolean,
): Promise<RankOutcome> {
  const progress: RankProgress = { queries: 0, expected: null, counted: 0 }
  const incomplete = (reason: string): RankOutcome => ({ kind: 'incomplete', ...progress, reason })
  const yieldRequested = () => !signal.aborted && shouldYield?.() === true
  if (!Number.isInteger(request.top) || request.top < 1 || request.top > MAX_RANK_RESULTS) {
    return incomplete(`精确排行最多支持前 ${MAX_RANK_RESULTS} 张表`)
  }

  try {
    if (yieldRequested()) return incomplete(steerReason)
    return await snapshot(async session => {
      const read = (sql: string, parameters: unknown[]) => {
        signal.throwIfAborted()
        if (Buffer.byteLength(sql) > limits.sqlBytes) throw new OperationError('统计查询超过 SQL 长度上限')
        if (!takeQuery()) throw new OperationError('本轮精确计数已达到数据库查询次数上限')
        progress.queries += 1
        return session.read(sql, parameters)
      }

      const relations: Relation[] = []
      let cursor = '0'
      for (;;) {
        if (yieldRequested()) return incomplete(steerReason)
        const page = await read(catalogSql, [request.schema ?? null, cursor, limits.rows, request.tableScope === 'logical'])
        if (page.length > limits.rows) return incomplete('表清单超过读取上限')
        let accepted = 0
        let bytes = 2
        for (const row of page) {
          bytes += Buffer.byteLength(JSON.stringify(row)) + 1
          if (bytes > limits.resultBytes) break
          const relation = relationOf(row, cursor)
          relations.push(relation)
          cursor = relation.oid
          accepted += 1
        }
        if (accepted === page.length && page.length < limits.rows) break
        if (!accepted) return incomplete('表清单超过读取上限')
      }

      if (!relations.length && request.schema !== undefined) {
        if (yieldRequested()) return incomplete(steerReason)
        const scope = await read(schemaExistsSql, [request.schema])
        if (scope.length !== 1 || scope[0]?.[0] !== true) return incomplete('指定的用户 Schema 不存在')
      }
      progress.expected = relations.length
      if (yieldRequested()) return incomplete(steerReason)
      if (relations.some(relation => relation.rls)) return incomplete('当前数据库账号受行级安全限制')
      let batches = makeBatches(relations, limits, true)
      if (availableQueries && batches.length > availableQueries()) {
        batches = makeBatches(relations, limits, false)
        if (batches.length > availableQueries()) return incomplete('剩余数据库查询次数不足以完成精确计数')
      }

      const counts: RankRow[] = []
      let retried = false
      for (let index = 0; index < batches.length; index += 1) {
        if (yieldRequested()) return incomplete(steerReason)
        const batch = batches[index]
        if (!batch?.length) return incomplete('未能编排完整的计数批次')
        await session.savepoint('SAVEPOINT rank_batch')
        // 补充提示也可能在等待保存点时到达。正常返回，让调用方回滚整个快照。
        if (yieldRequested()) return incomplete(steerReason)
        try {
          const leaves = batch.flatMap(relation => relation.partitionLeaves)
          const parameters = [batch.map(qualified)]
          if (leaves.length) parameters.push(leaves.map(leaf => leaf.slice(0, leaf.indexOf(':'))))
          const text = countPrefix + (leaves.length ? partitionIdentityColumn : '') + batch.map(countColumn).join('')
          const rows = await read(text, parameters)
          const values = rows[0]
          const identities = values?.[0]
          const firstCount = leaves.length ? 2 : 1
          if (rows.length !== 1 || !values || values.length !== batch.length + firstCount
            || !Array.isArray(identities) || identities.length !== batch.length
            || Buffer.byteLength(JSON.stringify(values)) > limits.resultBytes) {
            return incomplete('计数批次返回不完整')
          }
          if (leaves.length) {
            const leafIdentities = values[1]
            if (!Array.isArray(leafIdentities) || leafIdentities.length !== leaves.length
              || leaves.some((leaf, position) => leafIdentities[position] !== leaf)) {
              return incomplete('统计期间分区存储发生变化')
            }
          }
          const counted: RankRow[] = []
          for (const [position, relation] of batch.entries()) {
            if (identities[position] !== relation.oid + ':' + relation.fileNode) return incomplete('统计期间表清单发生变化')
            const count = values[position + firstCount]
            if (typeof count !== 'string' || !unsignedBigint.test(count)) return incomplete('计数批次返回不完整')
            counted.push({ schema: relation.schema, table: relation.table, rows: count })
          }
          await session.savepoint('RELEASE SAVEPOINT rank_batch')
          counts.push(...counted)
          progress.counted = counts.length
        } catch (error) {
          if (yieldRequested()) return incomplete(steerReason)
          const remainingBatches = batches.length - index - 1
          if (retried || signal.aborted || sqlState(error) !== '57014' || batch.length < 2
            || (availableQueries && availableQueries() < remainingBatches + 2)) throw error
          await session.savepoint('ROLLBACK TO SAVEPOINT rank_batch')
          await session.savepoint('RELEASE SAVEPOINT rank_batch')
          const midpoint = Math.ceil(batch.length / 2)
          batches.splice(index, 1, batch.slice(0, midpoint), batch.slice(midpoint))
          retried = true
          index -= 1
        }
      }
      if (counts.length !== progress.expected) return incomplete('精确计数未覆盖完整表清单')
      const top = counts.sort((left, right) => compareRows(left, right, request.order)).slice(0, request.top)
      return { kind: 'complete', expected: progress.expected, queries: progress.queries, top }
    })
  } catch (error) {
    return incomplete(rankError(error))
  }
}
