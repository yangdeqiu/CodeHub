import { randomUUID } from 'node:crypto'
import type { Asset, ApprovalCard, Evidence, Projection, WriteStatus } from '../shared/contracts'
import { invalidateTool, readTools } from '../shared/tools'
import type { ReadToolName } from '../shared/tools'
import { openWatchedRedis, readRedis, readSql, readSsh, RedisCommitRejected } from './drivers'
import type { WatchedRedis } from './drivers'
import { OperationError, publicMessage } from './errors'
import { eligibleCache, Store } from './store'
import type { AssetRevision } from './store'

export type ToolScope = {
  assets: ReadonlyMap<string, AssetRevision>
  principal: { kind: 'chat'; runId: string } | { kind: 'mcp'; clientId: string }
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

  async read(scope: ToolScope, name: ReadToolName, input: unknown, signal: AbortSignal): Promise<Evidence> {
    const id = randomUUID()
    const started = Date.now()
    const source = scope.principal.kind === 'chat' ? '聊天' : 'MCP'
    const accessSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)])
    let asset: Asset | undefined
    let data: Projection
    let ok = false
    try {
      const args = readTools[name].inputSchema.parse(input)
      asset = this.asset(scope, args.assetId, readTools[name].kinds)
      checkSignal(accessSignal)
      const resolved = await this.store.resolveAsset(asset)
      this.assertPrincipal(scope)
      checkSignal(accessSignal)
      switch (name) {
        case 'sql_query_profile':
          data = await readSql(resolved, readTools.sql_query_profile.inputSchema.parse(input).value, accessSignal)
          break
        case 'redis_inspect_key':
          data = await readRedis(resolved, accessSignal)
          break
        case 'ssh_read_service_events':
          data = await readSsh(resolved, accessSignal)
          break
      }
      this.asset(scope, args.assetId, readTools[name].kinds)
      checkSignal(accessSignal)
      ok = true
    } catch (error) {
      data = { error: accessSignal.aborted ? '操作已取消或超时' : publicMessage(error, '连接或读取失败，请核对资产设置') }
    }
    const assetName = asset?.config.name ?? '未授权资产'
    const durationMs = Date.now() - started
    this.store.audit({ id, source, tool: name, assetName, status: ok ? '成功' : '失败', durationMs })
    return { id, tool: name, assetName, environment: asset?.config.environment ?? null, ok, durationMs, data }
  }

  async propose(options: {
    scope: ToolScope
    input: unknown
    signal: AbortSignal
    onCard: (card: ApprovalCard) => void
    onWrite: (id: string, status: WriteStatus, message: string) => void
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
          this.store.recordApprovalEvent(
            { runId, kind: 'write', id: card.id, status, message },
            { id: randomUUID(), source: '桌面审批', tool: invalidateTool.name, assetName: asset.config.name, status, durationMs: 0 },
            from,
          )
          onWrite(card.id, status, message)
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
