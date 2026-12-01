import { z } from 'zod'

const identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/, '请输入简单的数据库标识符')
const common = {
  name: z.string().trim().min(1).max(80),
  environment: z.enum(['development', 'test', 'production']),
  host: z.string().trim().min(1).max(253).regex(/^[a-zA-Z0-9.:%_\-\[\]]+$/),
  port: z.number().int().min(1).max(65535),
}
const sql = {
  username: z.string().trim().min(1).max(128),
  database: z.string().trim().min(1).max(128),
  tls: z.boolean(),
  table: identifier,
  filterColumn: identifier,
  resultColumn: identifier,
}
export const assetConfig = z.discriminatedUnion('kind', [
  z.object({ ...common, ...sql, kind: z.literal('postgres'), schemaName: identifier }).strict(),
  z.object({ ...common, ...sql, kind: z.literal('mysql') }).strict(),
  z.object({
    ...common, kind: z.literal('redis'), tls: z.boolean(),
    username: z.string().trim().max(128), database: z.number().int().min(0).max(15),
    key: z.string().min(1).max(256), valueField: identifier,
    writePrefix: z.string().max(128), writeUsername: z.string().trim().max(128),
  }).strict(),
  z.object({
    ...common, kind: z.literal('ssh'), username: z.string().trim().min(1).max(128),
    fingerprint: z.string().trim().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
    logPath: z.string().max(512).regex(/^\/(?!\/)[^\x00\r\n]+$/),
  }).strict(),
])
export type AssetConfig = z.infer<typeof assetConfig>
export const assetInput = z.object({
  id: z.uuid().optional(),
  config: assetConfig,
  secret: z.string().max(65536).optional(),
  writeSecret: z.string().max(65536).optional(),
  passphrase: z.string().max(4096).optional(),
}).strict()
export type AssetInput = z.infer<typeof assetInput>
export type Asset = { id: string; revision: number; config: AssetConfig; hasSecret: boolean; hasWriteSecret: boolean }

export const modelConfig = z.object({
  baseURL: z.url().max(500),
  model: z.string().trim().min(1).max(160),
  apiKey: z.string().min(1).max(4096).optional(),
}).strict()
export type ModelInput = z.infer<typeof modelConfig>
export type ModelSettings = Omit<ModelInput, 'apiKey'> & { hasApiKey: boolean }

export const startInput = z.object({
  assetIds: z.array(z.uuid()).min(1).max(12),
  prompt: z.string().trim().min(1).max(5000),
}).strict()
export type StartInput = z.infer<typeof startInput>
export const decisionInput = z.object({ id: z.uuid(), approve: z.boolean() }).strict()
export type DecisionInput = z.infer<typeof decisionInput>
export const grantInput = z.object({
  name: z.string().trim().min(1).max(80),
  assetIds: z.array(z.uuid()).min(1).max(12),
}).strict()
export type GrantInput = z.infer<typeof grantInput>
export type Grant = { id: string; name: string; assetIds: string[] }
export type McpState = { enabled: boolean; url: string; grants: Grant[] }
export type NewGrant = { grant: Grant; token: string; url: string }

export type Projection = string | number | boolean | null | Projection[] | { [key: string]: Projection }
export type Evidence = {
  id: string
  tool: string
  assetName: string
  environment: AssetConfig['environment'] | null
  ok: boolean
  durationMs: number
  data: Projection
}
export type ApprovalCard = {
  id: string
  assetName: string
  environment: AssetConfig['environment']
  key: string
  endpoint?: string
  database?: number
  ttlMs: number
  expiresAt: number
}
export type WriteStatus = 'approved' | 'rejected' | 'stale' | 'succeeded' | 'unknown' | 'failed'
export type ChatEvent =
  | { runId: string; kind: 'started'; prompt: string; assets: string[] }
  | { runId: string; kind: 'text'; delta: string }
  | { runId: string; kind: 'tool'; tool: string; assetName: string }
  | { runId: string; kind: 'evidence'; evidence: Evidence }
  | { runId: string; kind: 'approval'; card: ApprovalCard }
  | { runId: string; kind: 'write'; id: string; status: WriteStatus; message: string }
  | { runId: string; kind: 'finished'; status: 'completed' | 'cancelled' | 'failed'; message?: string }

export type AuditItem = { id: string; at: number; source: string; tool: string; assetName: string; status: string; durationMs: number }
export type Snapshot = {
  assets: Asset[]
  model: ModelSettings | null
  mcp: McpState
  history: ChatEvent[]
  audit: AuditItem[]
}
export type ActionResult<T> = { ok: true; value: T } | { ok: false; message: string }
export interface DesktopApi {
  snapshot(): Promise<ActionResult<Snapshot>>
  saveAsset(input: AssetInput): Promise<ActionResult<Asset>>
  deleteAsset(id: string): Promise<ActionResult<null>>
  testAsset(id: string): Promise<ActionResult<{ message: string }>>
  saveModel(input: ModelInput): Promise<ActionResult<ModelSettings>>
  start(input: StartInput): Promise<ActionResult<{ runId: string }>>
  stop(id: string): Promise<ActionResult<null>>
  decide(input: DecisionInput): Promise<ActionResult<null>>
  setMcp(enabled: boolean): Promise<ActionResult<McpState>>
  addGrant(input: GrantInput): Promise<ActionResult<NewGrant>>
  revokeGrant(id: string): Promise<ActionResult<McpState>>
  onChat(listener: (event: ChatEvent) => void): () => void
}
