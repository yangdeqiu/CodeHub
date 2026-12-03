import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { assetConfig, modelConfig } from '../shared/contracts'
import type {
  Asset, AssetConfig, AssetInput, AuditItem, ChatEvent, ChatUpdate, Grant, GrantInput, ModelInput, ModelSettings,
} from '../shared/contracts'
import { invalidateTool } from '../shared/tools'
import { ConversationStore } from './conversation-store'
import type { ResolvedAsset } from './drivers'
import { OperationError } from './errors'
import { MemoryStore } from './memory-store'

export type AssetRevision = { id: string; revision: number }
type SecretBox = {
  seal(value: string): Promise<string>
  open(value: string): Promise<string>
}
type StoredAsset = { asset: Asset; secret: string | null; writeSecret: string | null; passphrase: string | null }
const storedAssetRow = z.object({
  id: z.uuid(), revision: z.number().int(), config: z.string(),
  secret: z.string().nullable(), writeSecret: z.string().nullable(), passphrase: z.string().nullable(),
})
const storedGrantRow = z.object({ id: z.uuid(), name: z.string(), assets: z.string() })
const revisions = z.array(z.object({ id: z.uuid(), revision: z.number().int(), databaseScope: z.literal(true).optional() }))
const storedSqlConfig = z.looseObject({ kind: z.enum(['postgres', 'mysql']) })
const auditRow = z.object({
  id: z.uuid(), at: z.number(), source: z.string(), tool: z.string(),
  assetName: z.string(), status: z.string(), durationMs: z.number(),
})
const approvalRecoveryRow = z.object({ id: z.uuid(), runId: z.uuid(), state: z.enum(['pending', 'executing']) })
const modelRow = z.object({ baseURL: z.string(), model: z.string(), apiKey: z.string(), profileId: z.uuid().optional() })

function parseStoredAsset(input: unknown): StoredAsset {
  const row = storedAssetRow.parse(input)
  let config: unknown = JSON.parse(row.config)
  const sql = storedSqlConfig.safeParse(config)
  if (sql.success) {
    // 旧版本把查询范围存在连接配置里，读取时兼容旧记录，保存时使用新结构。
    const { schemaName, table, filterColumn, resultColumn, ...connection } = sql.data
    config = connection
  }
  return {
    asset: {
      id: row.id,
      revision: row.revision,
      config: assetConfig.parse(config),
      hasSecret: row.secret !== null,
      hasWriteSecret: row.writeSecret !== null,
    },
    secret: row.secret,
    writeSecret: row.writeSecret,
    passphrase: row.passphrase,
  }
}

function connectionIdentity(config: AssetConfig): string {
  switch (config.kind) {
    case 'ssh': return JSON.stringify([config.kind, config.host, config.port, config.username, config.fingerprint])
    case 'redis':
    case 'mysql':
    case 'postgres': return JSON.stringify([config.kind, config.host, config.port, config.username, config.tls])
  }
}

function tokenDigest(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function isSqlAsset(asset: Asset): boolean {
  return asset.config.kind === 'postgres' || asset.config.kind === 'mysql'
}

function normalizeModel(input: ModelInput): ModelInput {
  const parsed = modelConfig.parse(input)
  const url = new URL(parsed.baseURL)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (!((url.protocol === 'https:') || (url.protocol === 'http:' && loopback))
    || url.username || url.password || url.search || url.hash) {
    throw new OperationError('模型地址须使用 HTTPS，回环调试可用 HTTP，地址中请勿含凭据')
  }
  return { ...parsed, baseURL: url.href.replace(/\/+$/, '') }
}

export function eligibleCache(config: AssetConfig): boolean {
  return config.kind === 'redis' && config.environment !== 'production'
    && config.writeUsername !== '' && config.writeUsername !== 'default' && config.writeUsername !== config.username
    && config.writePrefix !== '' && config.key.startsWith(config.writePrefix)
}

export class Store {
  private readonly db: DatabaseSync
  readonly conversations: ConversationStore
  readonly memory: MemoryStore

  constructor(path: string, private readonly box: SecretBox) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS assets (
        id TEXT PRIMARY KEY, revision INTEGER NOT NULL, config TEXT NOT NULL,
        secret TEXT, writeSecret TEXT, passphrase TEXT
      );
      CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS grants (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, tokenHash TEXT NOT NULL UNIQUE, assets TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY, runId TEXT NOT NULL, expiresAt INTEGER NOT NULL, state TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_events (seq INTEGER PRIMARY KEY, event TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit_items (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL, at INTEGER NOT NULL, source TEXT NOT NULL,
        tool TEXT NOT NULL, assetName TEXT NOT NULL, status TEXT NOT NULL, durationMs INTEGER NOT NULL
      );
    `)
    this.conversations = new ConversationStore(this.db)
    this.memory = new MemoryStore(this.db)
    const model = this.storedModel()
    if (model) {
      const profileId = model.profileId ?? randomUUID()
      if (!model.profileId) this.setSetting('model', JSON.stringify({ ...model, profileId }))
      this.memory.allowed(profileId)
    }
  }

  close(): void {
    this.db.close()
  }

  listAssets(): Asset[] {
    return this.db.prepare('SELECT * FROM assets ORDER BY rowid').all().map(row => parseStoredAsset(row).asset)
  }

  getAsset(id: string): Asset | null {
    return this.findAsset(id)?.asset ?? null
  }

  private findAsset(id: string): StoredAsset | null {
    const row = this.db.prepare('SELECT * FROM assets WHERE id = ?').get(id)
    return row ? parseStoredAsset(row) : null
  }

  async saveAsset(input: AssetInput): Promise<Asset> {
    const previous = input.id ? this.findAsset(input.id) : null
    if (input.id && !previous) throw new OperationError('该资产已不存在')
    const config = input.config
    const reusable = previous !== null && connectionIdentity(config) === connectionIdentity(previous.asset.config)
    if (previous && !reusable && !input.secret && !(config.kind === 'redis' && config.username === '')) {
      throw new OperationError('连接身份已变化，请重新输入凭据')
    }
    const previousConfig = previous?.asset.config
    const reuseWrite = reusable && config.kind === 'redis' && previousConfig?.kind === 'redis'
      && config.writeUsername === previousConfig.writeUsername && config.environment === previousConfig.environment
    if (input.writeSecret && !eligibleCache(config)) {
      throw new OperationError('写凭据只能用于开发或测试资产，且写账号及缓存前缀必须符合限制')
    }

    const [secret, writeSecret, passphrase] = await Promise.all([
      input.secret ? this.box.seal(input.secret) : (reusable ? previous?.secret ?? null : null),
      input.writeSecret ? this.box.seal(input.writeSecret)
        : (reuseWrite && eligibleCache(config) ? previous?.writeSecret ?? null : null),
      config.kind === 'ssh'
        ? (input.passphrase ? this.box.seal(input.passphrase)
          : (input.secret === undefined && reusable ? previous?.passphrase ?? null : null))
        : null,
    ])
    if (config.kind === 'ssh' && !secret) throw new OperationError('请输入 SSH 私钥')
    if (config.kind !== 'ssh' && config.username !== '' && !secret) throw new OperationError('请输入连接密码')
    if (eligibleCache(config) && !writeSecret) throw new OperationError('请输入独立的 Redis 写账号密码')
    const id = input.id ?? randomUUID()
    const revision = (previous?.asset.revision ?? 0) + 1
    const parameters = [JSON.stringify(config), secret, writeSecret, passphrase]
    if (previous) {
      const { changes } = this.db.prepare(
        'UPDATE assets SET revision = ?, config = ?, secret = ?, writeSecret = ?, passphrase = ? WHERE id = ? AND revision = ?',
      ).run(revision, ...parameters, id, previous.asset.revision)
      if (!changes) throw new OperationError('资产已更新，请刷新后重试')
    } else {
      this.db.prepare('INSERT INTO assets VALUES (?, ?, ?, ?, ?, ?)').run(id, revision, ...parameters)
    }
    return { id, revision, config, hasSecret: secret !== null, hasWriteSecret: writeSecret !== null }
  }

  deleteAsset(id: string): void {
    const { changes } = this.db.prepare('DELETE FROM assets WHERE id = ?').run(id)
    if (!changes) throw new OperationError('该资产已不存在')
  }

  async resolveAsset(asset: Asset, includeWriter = false): Promise<ResolvedAsset> {
    const row = this.findAsset(asset.id)
    if (!row || row.asset.revision !== asset.revision) throw new OperationError('资产已改绑，请重新选择')
    const [secret, writeSecret, passphrase] = await Promise.all([
      row.secret ? this.box.open(row.secret) : '',
      includeWriter && row.writeSecret ? this.box.open(row.writeSecret) : undefined,
      row.passphrase ? this.box.open(row.passphrase) : undefined,
    ])
    if (this.getAsset(asset.id)?.revision !== asset.revision) throw new OperationError('资产已改绑，请重新选择')
    return { ...asset, secret, writeSecret, passphrase }
  }

  private setting(name: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM settings WHERE name = ?').get(name)
    return typeof row?.value === 'string' ? row.value : undefined
  }

  private setSetting(name: string, value: string): void {
    this.db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value')
      .run(name, value)
  }

  private storedModel(): z.infer<typeof modelRow> | null {
    const value = this.setting('model')
    return value ? modelRow.parse(JSON.parse(value)) : null
  }

  getModel(): ModelSettings | null {
    const model = this.storedModel()
    return model ? { baseURL: model.baseURL, model: model.model, hasApiKey: true } : null
  }

  modelProfile(): string | undefined {
    return this.storedModel()?.profileId
  }

  async saveModel(input: ModelInput): Promise<ModelSettings> {
    const { baseURL, model, apiKey: suppliedKey } = normalizeModel(input)
    const before = this.storedModel()
    const apiKey = suppliedKey ? await this.box.seal(suppliedKey)
      : (before?.baseURL === baseURL ? before.apiKey : undefined)
    if (!apiKey) throw new OperationError('请为此模型地址输入 API Key')
    const profileId = !suppliedKey && before?.profileId ? before.profileId : randomUUID()
    this.setSetting('model', JSON.stringify({ baseURL, model, apiKey, profileId }))
    this.memory.allowed(profileId)
    return { baseURL, model, hasApiKey: true }
  }

  async resolveModelDraft(input: ModelInput): Promise<Required<ModelInput>> {
    const { baseURL, model, apiKey } = normalizeModel(input)
    if (apiKey) return { baseURL, model, apiKey }
    const saved = this.storedModel()
    if (saved?.baseURL !== baseURL) throw new OperationError('请为此模型地址输入 API Key')
    return { baseURL, model, apiKey: await this.box.open(saved.apiKey) }
  }

  async resolveModel(): Promise<Required<ModelInput> & { profileId: string }> {
    const model = this.storedModel()
    if (!model?.profileId) throw new OperationError('请先配置支持工具调用的模型')
    return { ...model, profileId: model.profileId, apiKey: await this.box.open(model.apiKey) }
  }

  getLlmLogging(): boolean {
    return this.setting('llmLogging') === 'true'
  }

  setLlmLogging(enabled: boolean): void {
    this.setSetting('llmLogging', String(enabled))
  }

  getMcpPreference(): { enabled: boolean; port: number } {
    const value = this.setting('mcp')
    return value ? z.object({ enabled: z.boolean(), port: z.number().int().min(0).max(65535) }).parse(JSON.parse(value))
      : { enabled: false, port: 0 }
  }

  saveMcpPreference(enabled: boolean, port: number): void {
    this.setSetting('mcp', JSON.stringify({ enabled, port }))
  }

  private grantedAssets(serialized: string): Asset[] {
    return revisions.parse(JSON.parse(serialized)).flatMap(ref => {
      const asset = this.getAsset(ref.id)
      if (!asset || asset.revision !== ref.revision) return []
      // 旧令牌只授权过固定 SQL 查询，库级查询需要重新授权。
      if (isSqlAsset(asset) && !ref.databaseScope) return []
      return [asset]
    })
  }

  listGrants(): Grant[] {
    return this.db.prepare('SELECT id, name, assets FROM grants ORDER BY rowid').all().map(raw => {
      const row = storedGrantRow.parse(raw)
      return { id: row.id, name: row.name, assetIds: this.grantedAssets(row.assets).map(asset => asset.id) }
    })
  }

  createGrant(input: GrantInput): { grant: Grant; token: string } {
    const assetIds = [...new Set(input.assetIds)]
    const assets = assetIds.map(id => {
      const asset = this.getAsset(id)
      if (!asset) throw new OperationError('部分资产已不存在，请重新选择')
      return { id, revision: asset.revision, ...(isSqlAsset(asset) ? { databaseScope: true } : {}) }
    })
    const grant = { id: randomUUID(), name: input.name, assetIds }
    const token = randomBytes(32).toString('base64url')
    this.db.prepare('INSERT INTO grants VALUES (?, ?, ?, ?)').run(grant.id, grant.name, tokenDigest(token), JSON.stringify(assets))
    return { grant, token }
  }

  revokeGrant(id: string): void {
    this.db.prepare('DELETE FROM grants WHERE id = ?').run(id)
  }

  authenticate(token: string): { clientId: string; assets: Asset[] } | null {
    if (!/^[a-zA-Z0-9_-]{43}$/.test(token)) return null
    const raw = this.db.prepare('SELECT id, name, assets FROM grants WHERE tokenHash = ?').get(tokenDigest(token))
    if (!raw) return null
    const row = storedGrantRow.parse(raw)
    return { clientId: row.id, assets: this.grantedAssets(row.assets) }
  }

  hasGrant(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM grants WHERE id = ?').get(id) !== undefined
  }

  createApproval(id: string, runId: string, expiresAt: number): void {
    this.db.prepare("INSERT INTO approvals VALUES (?, ?, ?, 'pending')").run(id, runId, expiresAt)
  }

  claimApproval(id: string, now: number): boolean {
    return this.db.prepare("UPDATE approvals SET state = 'executing' WHERE id = ? AND state = 'pending' AND expiresAt > ?")
      .run(id, now).changes === 1
  }

  finishApproval(id: string, from: 'pending' | 'executing', state: 'rejected' | 'stale' | 'succeeded' | 'unknown' | 'failed'): void {
    this.db.prepare('UPDATE approvals SET state = ? WHERE id = ? AND state = ?').run(state, id, from)
  }

  recordApprovalEvent(
    event: Extract<ChatEvent, { kind: 'write' }>,
    item: Omit<AuditItem, 'at'>,
    from?: 'pending' | 'executing',
  ): ChatUpdate | null {
    return this.transaction(() => {
      if (from && event.status !== 'approved') this.finishApproval(event.id, from, event.status)
      this.audit(item)
      return this.conversations.append(event)
    })
  }

  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  recoverInterruptedRuns(): void {
    this.transaction(() => {
      const rows = this.db.prepare("SELECT id, runId, state FROM approvals WHERE state IN ('pending', 'executing')")
        .all().map(row => approvalRecoveryRow.parse(row))
      const assetNames = this.conversations.approvalAssetNames()
      for (const row of rows) {
        const status = row.state === 'pending' ? 'stale' : 'unknown'
        this.finishApproval(row.id, row.state, status)
        this.audit({
          id: randomUUID(), source: '重启恢复', tool: invalidateTool.name,
          assetName: assetNames.get(row.id) ?? '历史资产', status, durationMs: 0,
        })
        this.conversations.append({
          runId: row.runId, kind: 'write', id: row.id, status,
          message: status === 'unknown' ? '上次执行结果未知。请重新只读检查当前缓存。' : '应用重启，旧预览已失效。',
        })
      }
      this.conversations.recoverInterrupted()
    })
  }

  audit(item: Omit<AuditItem, 'at'>): void {
    const { lastInsertRowid } = this.db.prepare(
      'INSERT INTO audit_items (id, at, source, tool, assetName, status, durationMs) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(item.id, Date.now(), item.source, item.tool, item.assetName, item.status, item.durationMs)
    this.db.prepare('DELETE FROM audit_items WHERE seq <= ?').run(Number(lastInsertRowid) - 1000)
  }

  listAudit(): AuditItem[] {
    return this.db.prepare('SELECT id, at, source, tool, assetName, status, durationMs FROM audit_items ORDER BY seq DESC LIMIT 100')
      .all().map(row => auditRow.parse(row))
  }
}
