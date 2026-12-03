import { randomUUID } from 'node:crypto'
import { ZodError } from 'zod'
import type { Asset, ApprovalCard, ChatUpdate, Evidence, Projection, WriteStatus } from '../shared/contracts'
import { invalidateTool, postgresTableRowsTool, readTools, sqlReadTool, workbenchReadTools } from '../shared/tools'
import type { WorkbenchReadToolName } from '../shared/tools'
import { openWatchedRedis, rankPostgresTables, readRedis, readSql, readSqlQuery, readSsh, RedisCommitRejected } from './drivers'
import type { ResolvedAsset, WatchedRedis } from './drivers'
import { OperationError, publicMessage, SqlReadRejected } from './errors'
import { postgresRankTool } from './rank-intent'
import type { SavedRankGoal } from './rank-intent'
import type { RankOutcome, RankRequest } from './postgres-ranking'
import { eligibleCache, Store } from './store'
import type { AssetRevision } from './store'

export type ToolScope = {
  assets: ReadonlyMap<string, AssetRevision>
  principal: { kind: 'chat'; runId: string } | { kind: 'mcp'; clientId: string }
}
type RankBudget = { remainingQueries: number; remainingMs: number; shouldYield?: () => boolean }

export function postgresRankBudget(shouldYield: () => boolean): RankBudget {
  return { remainingQueries: 24, remainingMs: 30_000, shouldYield }
}
type WriteResult = { status: 'rejected' | 'stale' | 'succeeded' | 'unknown' | 'failed'; message: string }
type Preview = {
  asset: Asset
  card: ApprovalCard
  lease: WatchedRedis
  cleanup: () => void
  finish: (result: WriteResult) => void
  report: (status: WriteStatus, message: string, from?: 'pending' | 'executing') => void
}

function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) throw new OperationError('操作已取消或超时')
}

export class Tools {
  private readonly previews = new Map<string, Preview>()
  private readonly busyKeys = new Set<string>()

  constructor(private readonly store: Store) {}

  private assertPrincipal(scope: ToolScope): void {
    if (scope.principal.kind === 'mcp' && !this.store.hasGrant(scope.principal.clientId)) {
      throw new OperationError('该客户端授权已撤销')
    }
  }

  private asset(scope: ToolScope, id: string, kinds: readonly Asset['config']['kind'][]): Asset {
    this.assertPrincipal(scope)
    const selected = scope.assets.get(id)
    if (!selected) throw new OperationError('资产不在此次授权范围内')
    const asset = this.store.getAsset(id)
    if (!asset || asset.revision !== selected.revision) throw new OperationError('资产配置已变化，请重新选择')
    if (!kinds.includes(asset.config.kind)) throw new OperationError('该工具不适用于此资产类型')
    return asset
  }

  async read(scope: ToolScope, name: WorkbenchReadToolName, input: unknown, signal: AbortSignal, budget?: RankBudget): Promise<Evidence> {
    const id = randomUUID()
    const started = Date.now()
    const source = scope.principal.kind === 'chat' ? '聊天' : 'MCP'
    const accessSignal = name === postgresTableRowsTool.name ? signal : AbortSignal.any([signal, AbortSignal.timeout(8000)])
    let asset: Asset | undefined
    let data: Projection
    let ok = false
    try {
      if (name === sqlReadTool.name && scope.principal.kind !== 'chat') throw new OperationError('通用 SQL 仅在工作台可用')
      if (name === postgresTableRowsTool.name && scope.principal.kind !== 'chat') {
        throw new OperationError('精确表行数仅在工作台可用')
      }
      const entry = workbenchReadTools[name]
      const args = entry.inputSchema.parse(input)
      asset = this.asset(scope, args.assetId, entry.kinds)
      checkSignal(accessSignal)
      const resolved = await this.store.resolveAsset(asset)
      this.assertPrincipal(scope)
      checkSignal(accessSignal)
      let complete = true
      switch (name) {
        case 'sql_read':
          data = await readSqlQuery(resolved, sqlReadTool.inputSchema.parse(input), accessSignal)
          break
        case 'postgres_table_row_counts': {
          if (!budget) throw new OperationError('精确表行数需要本轮数据库额度')
          const { schemaName, tableScope, order, limit } = postgresTableRowsTool.inputSchema.parse(input)
          const outcome = await this.readPostgresCounts(scope, resolved, { schema: schemaName ?? undefined, top: limit, tableScope, order },
            budget, accessSignal)
          complete = outcome.kind === 'complete'
          const scopeData = {
            schemaName, tableScope, order, limit, tieBreak: 'schema_asc_then_table_asc',
            queries: outcome.queries, matchedTableCount: outcome.expected,
          }
          data = outcome.kind === 'complete'
            ? { ...scopeData, complete: true, counts: outcome.top }
            : { ...scopeData, complete: false, countedTableCount: outcome.counted, error: outcome.reason }
          break
        }
        case 'sql_query_profile':
          data = await readSql(resolved, readTools.sql_query_profile.inputSchema.parse(input), accessSignal)
          break
        case 'redis_inspect_key':
          data = await readRedis(resolved, accessSignal)
          break
        case 'ssh_read_service_events':
          data = await readSsh(resolved, accessSignal)
          break
      }
      this.asset(scope, args.assetId, entry.kinds)
      if (complete) checkSignal(accessSignal)
      ok = complete
    } catch (error) {
      const message = accessSignal.aborted ? '操作已取消或超时' : publicMessage(error, '连接或读取失败，请核对资产设置')
      data = { error: message }
      if (name === sqlReadTool.name) {
        const reason = error instanceof SqlReadRejected ? error.reason
          : accessSignal.aborted || message === '连接或操作超时' ? 'access-timeout'
            : error instanceof ZodError ? 'invalid-input' : 'execution-failed'
        data = { error: message, reason }
      }
    }
    const assetName = asset?.config.name ?? '未授权资产'
    const durationMs = Date.now() - started
    this.store.audit({ id, source, tool: name, assetName, status: ok ? '成功' : '失败', durationMs })
    return { id, tool: name, assetName, environment: asset?.config.environment ?? null, ok, durationMs, data }
  }

  private async readPostgresCounts(scope: ToolScope, asset: ResolvedAsset, request: RankRequest, budget: RankBudget,
    signal: AbortSignal): Promise<RankOutcome> {
    if (budget.remainingMs <= 0 || budget.remainingQueries <= 0) {
      return {
        kind: 'incomplete', expected: null, counted: 0, queries: 0,
        reason: budget.remainingMs <= 0 ? '精确计数已用完本轮数据库总时限' : '精确计数已用完本轮数据库查询次数',
      }
    }
    const started = performance.now()
    try {
      // Agent 串行执行工具。此额度由同一段中的精确计数共享，防止多个范围重复占满数据库。
      return await rankPostgresTables(asset, request, {
        signal, timeoutMs: budget.remainingMs, shouldYield: budget.shouldYield,
        takeQuery: () => {
          this.asset(scope, asset.id, ['postgres'])
          if (budget.remainingQueries <= 0) return false
          budget.remainingQueries -= 1
          return true
        },
        availableQueries: () => budget.remainingQueries,
      })
    } finally {
      budget.remainingMs -= Math.ceil(performance.now() - started)
    }
  }

  async rankPostgres(scope: ToolScope, goal: SavedRankGoal, budget: RankBudget, signal: AbortSignal): Promise<{ evidence: Evidence; outcome: RankOutcome }> {
    const id = randomUUID()
    const started = Date.now()
    let asset: Asset | undefined
    let outcome: RankOutcome | undefined
    try {
      if (scope.principal.kind !== 'chat') throw new OperationError('精确排行仅在工作台可用')
      asset = this.asset(scope, goal.assetId, ['postgres'])
      if (asset.revision !== goal.revision) throw new OperationError('资产配置已变化，请重新选择')
      checkSignal(signal)
      const resolved = await this.store.resolveAsset(asset)
      checkSignal(signal)
      const { schema, top, tableScope } = goal
      outcome = await this.readPostgresCounts(scope, resolved, { schema: schema ?? undefined, top, tableScope }, budget, signal)
      this.asset(scope, goal.assetId, ['postgres'])
      if (outcome.kind === 'complete') checkSignal(signal)
    } catch (error) {
      outcome = { kind: 'incomplete', expected: null, counted: 0, queries: outcome?.queries ?? 0,
        reason: signal.aborted ? '操作已取消' : publicMessage(error, '连接或读取失败，请核对资产设置') }
    }
    const ok = outcome.kind === 'complete'
    const assetName = asset?.config.name ?? '未授权资产'
    const durationMs = Date.now() - started
    const evidence: Evidence = {
      id, tool: postgresRankTool, assetName, environment: asset?.config.environment ?? null,
      ok, durationMs, data: { goal, ...outcome },
    }
    this.store.audit({ id, source: '聊天', tool: postgresRankTool, assetName, status: ok ? '成功' : '失败', durationMs })
    return { evidence, outcome }
  }

  async propose(options: {
    scope: ToolScope
    input: unknown
    signal: AbortSignal
    onCard: (card: ApprovalCard) => void
    onWrite: (update: ChatUpdate) => void
  }): Promise<WriteResult> {
    const { scope, input, signal, onCard, onWrite } = options
    if (scope.principal.kind !== 'chat') throw new OperationError('此调用来源只能读取')
    const { assetId } = invalidateTool.inputSchema.parse(input)
    const asset = this.asset(scope, assetId, ['redis'])
    const config = asset.config
    if (config.kind !== 'redis' || !eligibleCache(config) || !asset.hasWriteSecret) {
      throw new OperationError('该资产未配置可审批的测试缓存')
    }
    const keyIdentity = JSON.stringify([config.host, config.port, config.database, config.key])
    if (this.busyKeys.has(keyIdentity)) throw new OperationError('该缓存已有待确认或正在执行的操作')
    this.busyKeys.add(keyIdentity)

    let lease: WatchedRedis | undefined
    try {
      const setupSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)])
      checkSignal(setupSignal)
      const resolved = await this.store.resolveAsset(asset, true)
      lease = await openWatchedRedis(resolved, setupSignal)
      checkSignal(setupSignal)
      this.asset(scope, assetId, ['redis'])
      const runId = scope.principal.runId
      const card = {
        id: randomUUID(), assetName: config.name, environment: config.environment,
        key: config.key, endpoint: `${config.host}:${config.port}`, database: config.database,
        ttlMs: lease.ttlMs, expiresAt: Date.now() + 120_000,
      }
      const heldLease = lease
      this.store.createApproval(card.id, runId, card.expiresAt)
      const result = await new Promise<WriteResult>(finish => {
        const invalidate = () => {
          const preview = this.previews.get(card.id)
          if (preview) this.expire(preview, '预览已失效，请重新检查缓存。')
        }
        const timer = setTimeout(invalidate, 120_000)
        signal.addEventListener('abort', invalidate, { once: true })
        const cleanup = () => {
          clearTimeout(timer)
          signal.removeEventListener('abort', invalidate)
          this.previews.delete(card.id)
        }
        const report: Preview['report'] = (status, message, from) => {
          const update = this.store.recordApprovalEvent(
            { runId, kind: 'write', id: card.id, status, message },
            { id: randomUUID(), source: '桌面审批', tool: invalidateTool.name, assetName: asset.config.name, status, durationMs: 0 },
            from,
          )
          if (update) onWrite(update)
        }
        this.previews.set(card.id, { asset, card, lease: heldLease, cleanup, finish, report })
        onCard(card)
        if (signal.aborted) invalidate()
      })
      return result
    } finally {
      lease?.close()
      this.busyKeys.delete(keyIdentity)
    }
  }

  private expire(preview: Preview, message: string): void {
    this.closePreview(preview, 'stale', message)
  }

  private closePreview(preview: Preview, status: 'stale' | 'rejected', message: string): void {
    preview.cleanup()
    preview.lease.close()
    try {
      preview.report(status, message, 'pending')
    } finally {
      preview.finish({ status, message })
    }
  }

  invalidateAsset(id: string): void {
    for (const preview of this.previews.values()) {
      if (preview.asset.id === id) this.expire(preview, '资产配置已变化，原预览已失效。')
    }
  }

  async decide(id: string, approved: boolean): Promise<void> {
    const preview = this.previews.get(id)
    if (!preview) throw new OperationError('预览已处理或失效')
    if (!approved) {
      this.closePreview(preview, 'rejected', '你已拒绝这次缓存失效。')
      return
    }
    const current = this.store.getAsset(preview.asset.id)
    if (!preview.lease.isOpen() || current?.revision !== preview.asset.revision || !eligibleCache(current.config)
      || !this.store.claimApproval(id, Date.now())) {
      this.expire(preview, '连接断开、预览过期或资产已变化，请重新预览。')
      return
    }

    preview.cleanup()
    let result: WriteResult = { status: 'unknown', message: '失效执行结果未知。后续核对只反映当前缓存状态。' }
    try {
      preview.report('approved', '已确认，正在失效此缓存键。')
      const applied = await preview.lease.commit()
      result = applied === 'invalidated'
        ? { status: 'succeeded', message: 'Redis 已确认单键失效。' }
        : { status: 'stale', message: '缓存已变化，原预览不可执行。' }
    } catch (error) {
      if (error instanceof RedisCommitRejected) result = { status: 'failed', message: error.message }
      // 未收到明确事务应答时保留未知状态。
    } finally {
      preview.lease.close()
      try {
        preview.report(result.status, result.message, 'executing')
      } finally {
        preview.finish(result)
      }
    }
  }
}
