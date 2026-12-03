import { createHash } from 'node:crypto'
import { isIP, Socket } from 'node:net'
import { Duplex } from 'node:stream'
import { checkServerIdentity } from 'node:tls'
import { createConnection, escapeId } from 'mysql2'
import type { RowDataPacket } from 'mysql2'
import pg from 'pg'
import { createClient, ErrorReply, MultiErrorReply, WatchError } from 'redis'
import { Client as SshClient } from 'ssh2'
import type { SFTPWrapper } from 'ssh2'
import type { Asset, AssetConfig, Projection } from '../shared/contracts.js'
import { sqlReadLimits } from '../shared/tools.js'
import type { SqlLookup, SqlReadQuery } from '../shared/tools.js'
import { OperationError } from './errors.js'
import { withRankSnapshot } from './postgres-ranking.js'
import type { RankOutcome, RankRequest } from './postgres-ranking.js'
import { prepareReadSql } from './sql-read.js'

export type ResolvedAsset = Asset & { secret: string; writeSecret?: string; passphrase?: string }
export type WatchedRedis = {
  ttlMs: number
  isOpen(): boolean
  commit(): Promise<'invalidated' | 'stale'>
  close(): void
}

export class RedisCommitRejected extends OperationError {}

const TIMEOUT_MS = 8_000
const STATEMENT_TIMEOUT_MS = 5_000
const MAX_SQL_VALUE_CHARS = 128
const MAX_REDIS_BYTES = 16 * 1024
const MAX_LOG_BYTES = 64 * 1024
const MAX_LOG_EVENTS = 30
const MAX_PROJECTION_BYTES = 12 * 1024
const MAX_SQL_RESPONSE_BYTES = 1024 * 1024
const MAX_SQL_READ_CHARS = 512
const MIN_SQL_ROW_BYTES = Buffer.byteLength(JSON.stringify({ value: '' })) + 1
// 按最短行计算最多可容纳的行数，多取一行识别超出大小预算的结果。
const SQL_FETCH_LIMIT = Math.floor(MAX_PROJECTION_BYTES / MIN_SQL_ROW_BYTES) + 1
const SIMPLE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/
const EVENT_VALUE = /^[A-Za-z0-9][A-Za-z0-9_.:+-]{0,79}$/
const EVENT_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

type SqlConfig = Extract<AssetConfig, { kind: 'postgres' | 'mysql' }>
type SqlOperation = { kind: 'lookup'; lookup: SqlLookup } | { kind: 'query'; statement: ReturnType<typeof prepareReadSql> }
type SqlCell = string | number | boolean | null
type RedisConfig = Extract<AssetConfig, { kind: 'redis' }>
type SshConfig = Extract<AssetConfig, { kind: 'ssh' }>

function address(host: string): string {
  return host.replace(/^\[([^\]]+)\]$/, '$1')
}

function fixedDriverError(error: unknown): unknown {
  if (!(error instanceof Error)) return error
  if (error.message === 'The server does not support SSL connections') {
    return new OperationError('目标数据库未启用 TLS，请核对服务端配置和资产的 TLS 选项')
  }
  if (!('code' in error)) return error
  switch (error.code) {
    case 'ECONNREFUSED': return new OperationError('无法连接目标，请核对地址、端口和网络')
    case 'ENOTFOUND':
    case 'EAI_AGAIN': return new OperationError('无法解析目标主机名')
    case 'ETIMEDOUT':
    case '57014': return new OperationError('连接或操作超时')
    case '28P01':
    case 'ER_ACCESS_DENIED_ERROR': return new OperationError('账号认证失败，请核对凭据和权限')
    case '3D000':
    case 'ER_BAD_DB_ERROR': return new OperationError('目标数据库不存在，请核对数据库名称')
    case 'HANDSHAKE_NO_SSL_SUPPORT': return new OperationError('目标数据库未启用 TLS，请核对服务端配置和资产的 TLS 选项')
    case 'ERR_TLS_CERT_ALTNAME_INVALID': return new OperationError('目标地址与 TLS 证书上的名称不匹配')
    case 'CERT_HAS_EXPIRED':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY': return new OperationError('目标的 TLS 证书验证失败，请核对证书有效期和信任配置')
    default: return error
  }
}

async function bounded<T>(signal: AbortSignal | undefined, close: () => void, operation: () => Promise<T>,
  deadline = AbortSignal.timeout(TIMEOUT_MS)): Promise<T> {
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline
  const stopped = () => new OperationError(deadline.aborted ? '连接或操作超时' : '操作已取消')
  if (active.aborted) {
    close()
    throw stopped()
  }
  let abort = () => {}
  try {
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => {
        reject(stopped())
        close()
      }
      active.addEventListener('abort', abort, { once: true })
    })
    return await Promise.race([cancelled, operation()])
  } catch (error) {
    throw fixedDriverError(error)
  } finally {
    active.removeEventListener('abort', abort)
  }
}

function quotedId(identifier: string, quote: '"' | '`'): string {
  if (!SIMPLE_IDENTIFIER.test(identifier)) throw new OperationError('数据库标识符无效')
  return `${quote}${identifier}${quote}`
}

function sqlStatement(config: SqlConfig, lookup: SqlLookup): string {
  if (config.kind === 'postgres') {
    const field = quotedId(lookup.resultColumn, '"')
    const table = `${quotedId(lookup.schemaName ?? 'public', '"')}.${quotedId(lookup.table, '"')}`
    const filter = quotedId(lookup.filterColumn, '"')
    return `SELECT LEFT(CAST(${field} AS text), ${MAX_SQL_VALUE_CHARS}) AS value FROM ${table} WHERE ${filter} = $1 LIMIT ${SQL_FETCH_LIMIT}`
  }
  if (lookup.schemaName !== undefined) throw new OperationError('MySQL 查询使用资产登记的数据库，请省略 Schema 参数')
  const field = quotedId(lookup.resultColumn, '`')
  const table = `${escapeId(config.database, true)}.${quotedId(lookup.table, '`')}`
  const filter = quotedId(lookup.filterColumn, '`')
  return `SELECT /*+ MAX_EXECUTION_TIME(${STATEMENT_TIMEOUT_MS}) */ LEFT(CAST(${field} AS CHAR CHARACTER SET utf8mb4), ${MAX_SQL_VALUE_CHARS}) AS value FROM ${table} WHERE ${filter} = ? LIMIT ${SQL_FETCH_LIMIT}`
}

function sqlRows(rows: { value: string | null }[]): Projection {
  const projected: { value: string | null }[] = []
  let bytes = 0
  for (const row of rows) {
    const value = row.value === null || typeof row.value === 'string' ? row.value : null
    const item = { value }
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1
    if (bytes > MAX_PROJECTION_BYTES) break
    projected.push(item)
  }
  return { rows: projected, truncated: projected.length < rows.length }
}

function sqlQuery(config: SqlConfig, operation?: SqlOperation) {
  if (!operation) return
  return operation.kind === 'query' ? operation.statement : {
    text: sqlStatement(config, operation.lookup), values: [operation.lookup.value],
  }
}

function sqlReadResult(names: string[], rows: unknown[][]): Projection {
  if (names.length > sqlReadLimits.columns) throw new OperationError('查询返回的列太多，请指定需要的列')
  const columns = names.map(name => name.slice(0, MAX_SQL_VALUE_CHARS))
  const result: { columns: string[]; rows: SqlCell[][]; truncated: boolean } = {
    columns, rows: [], truncated: names.some(name => name.length > MAX_SQL_VALUE_CHARS),
  }
  let bytes = Buffer.byteLength(JSON.stringify(result))
  if (bytes > sqlReadLimits.resultBytes) throw new OperationError('查询返回的列名过长，请指定需要的列')
  for (const source of rows.slice(0, sqlReadLimits.rows)) {
    const row = source.map((cell): SqlCell => {
      if (cell === null || typeof cell === 'boolean') return cell
      if (typeof cell === 'number' && Number.isFinite(cell)) return cell
      if (typeof cell === 'bigint') return cell.toString()
      if (cell instanceof Date && Number.isFinite(cell.getTime())) return cell.toISOString()
      if (typeof cell === 'string') {
        if (cell.length > MAX_SQL_READ_CHARS) result.truncated = true
        return cell.slice(0, MAX_SQL_READ_CHARS)
      }
      result.truncated = true
      return null
    })
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1
    if (bytes > sqlReadLimits.resultBytes) break
    result.rows.push(row)
  }
  result.truncated ||= result.rows.length < rows.length
  return result
}

async function boundedSqlResponse<T>(stream: Duplex, execute: () => Promise<T>): Promise<T> {
  let received = 0
  let rejectLarge: (error: OperationError) => void = () => {}
  const tooLarge = new Promise<never>((_, reject) => { rejectLarge = reject })
  const inspect = (chunk: Buffer) => {
    received += chunk.length
    if (received <= MAX_SQL_RESPONSE_BYTES) return
    rejectLarge(new OperationError('数据库响应过大，请缩小查询范围'))
    stream.destroy()
  }
  // 监听握手后的实际协议流，避免大字段在进入结果投影前填满驱动缓存。
  stream.prependListener('data', inspect)
  try {
    return await Promise.race([tooLarge, execute()])
  } finally {
    stream.removeListener('data', inspect)
  }
}

async function withPostgres<T>(
  config: Extract<SqlConfig, { kind: 'postgres' }>, secret: string, signal: AbortSignal,
  execute: (client: pg.Client) => Promise<T>, deadline?: AbortSignal,
): Promise<T> {
  const host = address(config.host)
  const socket = new Socket()
  const client = new pg.Client({
    host, port: config.port, user: config.username, database: config.database, password: secret,
    ssl: config.tls ? { rejectUnauthorized: true, checkServerIdentity: (_, cert) => checkServerIdentity(host, cert) } : false,
    stream: () => socket,
    connectionTimeoutMillis: TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    lock_timeout: STATEMENT_TIMEOUT_MS,
    idle_in_transaction_session_timeout: TIMEOUT_MS,
  })
  client.on('error', () => {})
  const close = () => { socket.destroy() }
  try {
    return await bounded(signal, close, async () => {
      await client.connect()
      return execute(client)
    }, deadline)
  } finally {
    close()
  }
}

async function postgres(config: Extract<SqlConfig, { kind: 'postgres' }>, secret: string, signal: AbortSignal, operation?: SqlOperation): Promise<Projection> {
  const query = sqlQuery(config, operation)
  return withPostgres(config, secret, signal, async client => {
    if (!query) {
      await client.query('SELECT 1')
      return null
    }
    await client.query('BEGIN READ ONLY')
    let result: Projection
    if (operation?.kind === 'query') {
      // 限定函数和操作符的解析路径，业务表使用显式 Schema。
      await client.query('SET LOCAL search_path = pg_catalog')
      const request = { ...query, rowMode: 'array' as const, queryMode: 'extended' as const }
      const { fields, rows } = await boundedSqlResponse(client.connection.stream, () => client.query<unknown[]>(request))
      result = sqlReadResult(fields.map(field => field.name), rows)
    } else {
      result = sqlRows((await client.query<{ value: string | null }>(query)).rows)
    }
    await client.query('ROLLBACK')
    return result
  })
}

async function mysql(config: Extract<SqlConfig, { kind: 'mysql' }>, secret: string, signal: AbortSignal, operation?: SqlOperation): Promise<Projection> {
  interface ValueRow extends RowDataPacket { value: string | null }
  signal.throwIfAborted()
  const query = sqlQuery(config, operation)
  const host = address(config.host)
  const socket = new Socket()
  const raw = createConnection({
    host, port: config.port, user: config.username, database: config.database, password: secret,
    ssl: config.tls ? { rejectUnauthorized: true, verifyIdentity: true } : undefined,
    connectTimeout: TIMEOUT_MS, multipleStatements: false,
    stream: () => socket.connect(config.port, host),
  })
  raw.on('error', () => {})
  const client = raw.promise()
  const close = () => {
    raw.destroy()
    socket.destroy()
  }
  try {
    return await bounded(signal, close, async () => {
      await client.connect()
      if (!query) {
        await client.ping()
        return null
      }
      if (operation?.kind === 'query') await client.query(`SET SESSION max_execution_time = ${STATEMENT_TIMEOUT_MS}`)
      await client.query('START TRANSACTION READ ONLY')
      let result: Projection
      if (operation?.kind === 'query') {
        if (!('stream' in raw) || !(raw.stream instanceof Duplex)) throw new OperationError('无法限制数据库响应大小')
        const [rows, fields] = await boundedSqlResponse(raw.stream, () => client.execute<RowDataPacket[][]>({
          sql: query.text, rowsAsArray: true, supportBigNumbers: true, bigNumberStrings: true, dateStrings: true,
        }, query.values))
        if (!Array.isArray(rows) || !rows.every(Array.isArray)) throw new OperationError('数据库未返回查询结果')
        result = sqlReadResult(fields.map(field => field.name), rows)
      } else {
        const [rows] = await client.execute<ValueRow[]>(query.text, query.values)
        result = sqlRows(rows)
      }
      await client.rollback()
      return result
    })
  } finally {
    close()
  }
}

function newRedis(config: RedisConfig, username: string, password: string) {
  const host = address(config.host)
  const network = { host, port: config.port, connectTimeout: TIMEOUT_MS, reconnectStrategy: false } as const
  const client = createClient({
    socket: config.tls
      ? { ...network, tls: true, rejectUnauthorized: true, ...(isIP(host) === 0 ? { servername: host } : {}) }
      : network,
    username: username || undefined,
    password: password || undefined,
    database: config.database,
    disableOfflineQueue: true,
  })
  client.on('error', () => {})
  return client
}

async function useReadRedis(asset: ResolvedAsset, signal: AbortSignal, operation: (client: ReturnType<typeof newRedis>, config: RedisConfig) => Promise<Projection>): Promise<Projection> {
  const { config, secret } = asset
  if (config.kind !== 'redis') throw new OperationError('该资产不是 Redis 连接')
  const client = newRedis(config, config.username, secret)
  const close = () => { if (client.isOpen) client.destroy() }
  try {
    return await bounded(signal, close, async () => {
      await client.connect()
      return operation(client, config)
    })
  } finally {
    close()
  }
}

function redisValue(json: string, field: string): Projection {
  if (Buffer.byteLength(json) > MAX_REDIS_BYTES) return null
  try {
    const data: unknown = JSON.parse(json)
    if (data === null || typeof data !== 'object' || !Object.hasOwn(data, field)) return null
    const value: unknown = Reflect.get(data, field)
    if (typeof value === 'string') return value.slice(0, 256)
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value
  } catch {
    // 无效 JSON 和过长值都只返回键元数据，避免发送部分原文。
  }
  return null
}

export async function readRedis(asset: ResolvedAsset, signal: AbortSignal): Promise<Projection> {
  return useReadRedis(asset, signal, async (client, config) => {
    const type = await client.type(config.key)
    const ttlMs = await client.pTTL(config.key)
    if (type !== 'string' || ttlMs === -2) return { type: ttlMs === -2 ? 'none' : type, ttlMs, value: null }
    const prefix = await client.getRange(config.key, 0, MAX_REDIS_BYTES)
    return { type, ttlMs, value: prefix === null ? null : redisValue(prefix, config.valueField) }
  })
}

export async function openWatchedRedis(asset: ResolvedAsset, signal: AbortSignal): Promise<WatchedRedis> {
  const { config, writeSecret } = asset
  if (config.kind !== 'redis' || config.environment === 'production' || !config.writePrefix
      || !config.key.startsWith(config.writePrefix) || !config.writeUsername
      || config.writeUsername === 'default' || config.writeUsername === config.username || !writeSecret) {
    throw new OperationError('此资产没有登记可用于单键失效的专用写入权限')
  }
  const client = newRedis(config, config.writeUsername, writeSecret)
  let used = false
  const close = () => { if (client.isOpen) client.destroy() }
  try {
    const ttlMs = await bounded(signal, close, async () => {
      await client.connect()
      await client.watch(config.key)
      const type = await client.type(config.key)
      const ttl = await client.pTTL(config.key)
      if (type !== 'string' || ttl <= 0) throw new OperationError('缓存键必须是存在且设置了过期时间的字符串')
      return ttl
    })
    if (signal.aborted) {
      close()
      throw new OperationError('操作已取消')
    }
    return {
      ttlMs,
      isOpen: () => !used && client.isReady,
      close,
      async commit() {
        if (used || !client.isReady) throw new OperationError('原 Redis 确认连接已失效')
        used = true
        try {
          // 审批已领取，等待原事务回包，聊天取消不会撤回已发送的写入。
          const [removed] = await bounded(undefined, close, () => client.multi().unlink(config.key).execTyped())
          if (removed !== 1) throw new RedisCommitRejected('Redis 未报告删除该缓存键')
          return 'invalidated'
        } catch (error) {
          if (error instanceof WatchError) return 'stale'
          if (error instanceof ErrorReply || error instanceof MultiErrorReply) {
            throw new RedisCommitRejected('Redis 拒绝缓存失效，请核对专用账号权限')
          }
          throw error
        } finally {
          close()
        }
      },
    }
  } catch (error) {
    close()
    throw error
  }
}

function sshConnect(client: SshClient, socket: Socket, config: SshConfig, asset: ResolvedAsset): Promise<void> {
  return new Promise((resolve, reject) => {
    let mismatch = false
    const onError = (error: Error) => {
      reject(mismatch ? new OperationError('SSH 主机指纹不符，请通过可信来源核对') : error)
    }
    client.once('ready', () => {
      client.off('error', onError)
      resolve()
    })
    client.once('error', onError)
    socket.connect(config.port, address(config.host))
    client.connect({
      host: address(config.host), port: config.port, username: config.username, sock: socket,
      privateKey: asset.secret, passphrase: asset.passphrase, readyTimeout: TIMEOUT_MS,
      hostVerifier(key: Buffer) {
        const fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`
        mismatch = fingerprint !== config.fingerprint
        return !mismatch
      },
    })
  })
}

async function useSsh(asset: ResolvedAsset, signal: AbortSignal, operation: (client: SshClient, config: SshConfig) => Promise<Projection>): Promise<Projection> {
  if (asset.config.kind !== 'ssh') throw new OperationError('该资产不是 SSH 连接')
  const config = asset.config
  const client = new SshClient()
  const socket = new Socket()
  client.on('error', () => {})
  const close = () => { socket.destroy() }
  try {
    return await bounded(signal, close, async () => {
      await sshConnect(client, socket, config, asset)
      return operation(client, config)
    })
  } finally {
    close()
  }
}

function sshEvents(text: string, truncatedHead: boolean): Projection {
  const lines = text.split('\n')
  if (truncatedHead) lines.shift()
  const events: Record<string, string>[] = []
  let bytes = 0
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]
    if (!line?.trim()) continue
    try {
      const source: unknown = JSON.parse(line)
      if (source === null || typeof source !== 'object') continue
      const event: unknown = Reflect.get(source, 'event')
      if (typeof event !== 'string' || !EVENT_VALUE.test(event)) continue
      const entry: Record<string, string> = { event }
      for (const field of ['timestamp', 'level', 'version']) {
        if (!Object.hasOwn(source, field)) continue
        const value: unknown = Reflect.get(source, field)
        const pattern = field === 'timestamp' ? EVENT_TIME : EVENT_VALUE
        if (typeof value === 'string' && pattern.test(value)) entry[field] = value
        else if (field === 'version' && typeof value === 'number' && Number.isSafeInteger(value)) entry[field] = String(value)
      }
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1
      if (bytes > MAX_PROJECTION_BYTES || events.length === MAX_LOG_EVENTS) {
        return { events: events.reverse(), truncated: true }
      }
      events.push(entry)
    } catch {
      // 只有完整的结构化事件会进入工具结果。
    }
  }
  return { events: events.reverse(), truncated: truncatedHead }
}

async function logTail(sftp: SFTPWrapper, path: string): Promise<Projection> {
  const handle = await new Promise<Buffer>((resolve, reject) => {
    sftp.open(path, 'r', (error, value) => error ? reject(error) : resolve(value))
  })
  const stats = await new Promise<{ size: number; isFile(): boolean }>((resolve, reject) => {
    sftp.fstat(handle, (error, value) => error ? reject(error) : resolve(value))
  })
  if (!stats.isFile() || !Number.isSafeInteger(stats.size) || stats.size < 0) throw new OperationError('已登记的日志路径不是可读取的文件')
  const length = Math.min(stats.size, MAX_LOG_BYTES)
  const offset = stats.size - length
  const buffer = Buffer.alloc(length)
  let filled = 0
  while (filled < length) {
    const count = Math.min(16 * 1024, length - filled)
    const read = await new Promise<number>((resolve, reject) => {
      sftp.read(handle, buffer, filled, count, offset + filled, (error, bytes) => error ? reject(error) : resolve(bytes))
    })
    if (read <= 0) break
    filled += read
  }
  return sshEvents(buffer.toString('utf8', 0, filled), offset > 0)
}

export async function readSsh(asset: ResolvedAsset, signal: AbortSignal): Promise<Projection> {
  return useSsh(asset, signal, async (client, config) => {
    const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((error, wrapper) => error ? reject(error) : resolve(wrapper))
    })
    return logTail(sftp, config.logPath)
  })
}

export async function readSql(asset: ResolvedAsset, lookup: SqlLookup, signal: AbortSignal): Promise<Projection> {
  const { config, secret } = asset
  switch (config.kind) {
    case 'postgres': return postgres(config, secret, signal, { kind: 'lookup', lookup })
    case 'mysql': return mysql(config, secret, signal, { kind: 'lookup', lookup })
    default: throw new OperationError('该资产不是关系数据库连接')
  }
}

export async function rankPostgresTables(
  asset: ResolvedAsset, request: RankRequest, options: {
    signal: AbortSignal
    timeoutMs: number
    takeQuery: () => boolean
    availableQueries: () => number
    shouldYield?: () => boolean
  },
): Promise<RankOutcome> {
  const { config, secret } = asset
  if (config.kind !== 'postgres') throw new OperationError('精确表排行仅支持 PostgreSQL 资产')
  const { signal, timeoutMs, takeQuery, availableQueries, shouldYield } = options
  const deadline = AbortSignal.timeout(timeoutMs)
  const active = AbortSignal.any([signal, deadline])
  const limits = { ...sqlReadLimits, sqlBytes: sqlReadLimits.chars }
  const outcome = await withRankSnapshot(request, takeQuery, active, availableQueries, limits, execute =>
    withPostgres(config, secret, signal, async client => {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      await client.query('SET LOCAL search_path = pg_catalog')
      // 行策略会过滤结果时让查询报错，避免并发权限变化降低精确计数。
      await client.query('SET LOCAL row_security = off')
      const result = await execute({
        read: async (text, values) => {
          const query = { text, values, rowMode: 'array' as const, queryMode: 'extended' as const }
          return (await boundedSqlResponse(client.connection.stream, () => client.query<unknown[]>(query))).rows
        },
        savepoint: async command => { await client.query(command) },
      })
      await client.query('ROLLBACK')
      return result
    }, deadline),
    shouldYield,
  )
  if (outcome.kind !== 'incomplete') return outcome
  if (signal.aborted) return { ...outcome, reason: '操作已取消' }
  if (deadline.aborted) return { ...outcome, reason: '精确计数达到本轮数据库总时限' }
  return outcome
}

export async function readSqlQuery(asset: ResolvedAsset, query: SqlReadQuery, signal: AbortSignal): Promise<Projection> {
  const { config, secret } = asset
  if (config.kind !== 'postgres' && config.kind !== 'mysql') throw new OperationError('该资产不是关系数据库连接')
  const operation = { kind: 'query', statement: prepareReadSql(config, query) } as const
  try {
    return await (config.kind === 'postgres' ? postgres(config, secret, signal, operation) : mysql(config, secret, signal, operation))
  } catch (error) {
    if (error instanceof OperationError) throw error
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    switch (code) {
      case '42501':
      case 'ER_TABLEACCESS_DENIED_ERROR':
      case 'ER_COLUMNACCESS_DENIED_ERROR':
      case 'ER_DBACCESS_DENIED_ERROR': throw new OperationError('查询对象超出数据库账号的读取权限')
      case '42P01':
      case '42703':
      case 'ER_NO_SUCH_TABLE':
      case 'ER_BAD_FIELD_ERROR': throw new OperationError('查询使用的表或列不存在，请核对名称和 Schema')
      case '57014':
      case 'ER_QUERY_TIMEOUT': throw new OperationError('连接或操作超时')
      default: throw new OperationError('数据库未能执行查询，请检查 SQL 语法、参数和资产配置')
    }
  }
}

export async function checkConnection(asset: ResolvedAsset, signal: AbortSignal): Promise<void> {
  const { config, secret } = asset
  switch (config.kind) {
    case 'postgres': await postgres(config, secret, signal); return
    case 'mysql': await mysql(config, secret, signal); return
    case 'redis': await useReadRedis(asset, signal, async client => client.ping()); return
    case 'ssh': await useSsh(asset, signal, async () => null)
  }
}
