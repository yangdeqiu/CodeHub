import { z } from 'zod'

export const identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/, '请输入简单的数据库标识符')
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
}
export const assetConfig = z.discriminatedUnion('kind', [
  z.object({ ...common, ...sql, kind: z.literal('postgres') }).strict(),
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
  conversationId: z.uuid().optional(),
  assetIds: z.array(z.uuid()).min(1).max(12),
  prompt: z.string().trim().min(1).max(5000),
}).strict()
export type StartInput = z.infer<typeof startInput>
export type StartedRun = { conversationId: string; runId: string }
export const steerRunInput = z.object({
  runId: z.uuid(),
  noteId: z.uuid(),
  text: z.string().trim().min(1).max(4096),
}).strict()
export type SteerRunInput = z.infer<typeof steerRunInput>
export type SteerAvailability = 'open' | 'approval' | 'finishing'
const conversationCursor = z.object({ before: z.number().int().positive().optional() })
export const conversationListInput = conversationCursor.extend({ archived: z.boolean().optional() }).strict()
export const conversationPageInput = conversationCursor.extend({ conversationId: z.uuid() }).strict()
export const conversationArchiveInput = z.object({ conversationId: z.uuid(), archived: z.boolean() }).strict()
export type ConversationListInput = z.infer<typeof conversationListInput>
export type ConversationPageInput = z.infer<typeof conversationPageInput>
export type ConversationArchiveInput = z.infer<typeof conversationArchiveInput>
export type Conversation = {
  id: string
  title: string
  lastTurn: number
  updatedAt: number
  assetIds: string[]
  legacy: boolean
  archived: boolean
}
export type ConversationList = { items: Conversation[]; nextBefore?: number }
export type ConversationPage = { conversation: Conversation; events: ChatUpdate[]; nextBefore?: number }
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
export type SuggestedInput = { text: string } & (
  | { assetId: string; assetRevision: number }
  | { assets: Array<Pick<Asset, 'id' | 'revision'>> }
)
export type ChatEvent =
  | { runId: string; kind: 'started'; prompt: string; assets: string[]; resumedFrom?: string }
  | { runId: string; kind: 'text'; delta: string; step?: number }
  | { runId: string; kind: 'steer-queued'; noteId: string; text: string }
  | { runId: string; kind: 'steer-applied'; noteIds: string[] }
  | { runId: string; kind: 'steer-availability'; availability: SteerAvailability }
  | { runId: string; kind: 'tool'; tool: string; assetName: string }
  | { runId: string; kind: 'evidence'; evidence: Evidence }
  | { runId: string; kind: 'approval'; card: ApprovalCard }
  | { runId: string; kind: 'write'; id: string; status: WriteStatus; message: string }
  | { runId: string; kind: 'finished'; status: 'completed'; message?: string; suggestedInput?: SuggestedInput }
  | { runId: string; kind: 'finished'; status: 'cancelled' | 'failed'; message?: string }
  | { runId: string; kind: 'finished'; status: 'paused'; message: string; assetIds: string[] }

export type ChatUpdate = { conversationId: string; turn: number; seq: number | null; event: ChatEvent }

export const memoryCategory = z.enum(['preference', 'term', 'convention'])
export type MemoryCategory = z.infer<typeof memoryCategory>
export const memoryEditInput = z.object({
  id: z.uuid(), revision: z.number().int().positive(), text: z.string().trim().min(1).max(240),
}).strict()
export type MemoryEditInput = z.infer<typeof memoryEditInput>
export const memoryOptionsInput = z.object({ enabled: z.boolean(), approveModel: z.literal(true).optional() }).strict()
export type MemoryOptionsInput = z.infer<typeof memoryOptionsInput>
export type MemoryItem = {
  id: string
  category: MemoryCategory
  key: string
  text: string
  source: { conversationId: string; runId: string; quote: string }
  updatedAt: number
  revision: number
  manual: boolean
}
export type MemoryState = { enabled: boolean; modelAllowed: boolean; items: MemoryItem[] }

const llmLogMetadata = z.object({
  conversationId: z.string(),
  runId: z.string(),
  startedAt: z.iso.datetime(),
  durationMs: z.number().int(),
  outcome: z.enum(['received', 'aborted', 'network-error', 'read-error']),
  status: z.number().int().nullable(),
})
const llmLogBody = z.object({ body: z.string(), truncated: z.boolean() })
export const llmLogRecord = llmLogMetadata.extend({ request: llmLogBody, response: llmLogBody.nullable() })
export const llmLogPageInput = z.object({
  snapshotId: z.uuid().optional(), page: z.number().int().positive().default(1),
}).strict()
export const llmLogDetailInput = z.object({ snapshotId: z.uuid(), index: z.number().int().nonnegative() }).strict()
export type LlmLogRecord = z.infer<typeof llmLogRecord>
export type LlmLogSummary = z.infer<typeof llmLogMetadata> & { index: number }
export type LlmLogPage = {
  snapshotId: string
  page: number
  pageCount: number
  total: number
  skipped: number
  items: LlmLogSummary[]
}

export type AuditItem = { id: string; at: number; source: string; tool: string; assetName: string; status: string; durationMs: number }
export type Snapshot = {
  version: string
  llmLogging: boolean
  assets: Asset[]
  model: ModelSettings | null
  mcp: McpState
  activeRun: StartedRun | null
  audit: AuditItem[]
}
export type ActionResult<T> = { ok: true; value: T } | { ok: false; message: string }
export interface DesktopApi {
  snapshot(): Promise<ActionResult<Snapshot>>
  saveAsset(input: AssetInput): Promise<ActionResult<Asset>>
  deleteAsset(id: string): Promise<ActionResult<null>>
  testAsset(id: string): Promise<ActionResult<{ message: string }>>
  saveModel(input: ModelInput): Promise<ActionResult<ModelSettings>>
  testModel(input: ModelInput): Promise<ActionResult<{ message: string }>>
  setLlmLogging(enabled: boolean): Promise<ActionResult<boolean>>
  openLlmLogFolder(): Promise<ActionResult<null>>
  listLlmLogs(input: z.input<typeof llmLogPageInput>): Promise<ActionResult<LlmLogPage>>
  getLlmLog(input: z.infer<typeof llmLogDetailInput>): Promise<ActionResult<LlmLogRecord>>
  listConversations(input: ConversationListInput): Promise<ActionResult<ConversationList>>
  loadConversation(input: ConversationPageInput): Promise<ActionResult<ConversationPage>>
  setConversationArchived(input: ConversationArchiveInput): Promise<ActionResult<Conversation>>
  start(input: StartInput): Promise<ActionResult<StartedRun>>
  steerRun(input: SteerRunInput): Promise<ActionResult<null>>
  resume(runId: string): Promise<ActionResult<StartedRun>>
  stop(id: string): Promise<ActionResult<null>>
  decide(input: DecisionInput): Promise<ActionResult<null>>
  setMcp(enabled: boolean): Promise<ActionResult<McpState>>
  addGrant(input: GrantInput): Promise<ActionResult<NewGrant>>
  revokeGrant(id: string): Promise<ActionResult<McpState>>
  memory(): Promise<ActionResult<MemoryState>>
  setMemory(input: MemoryOptionsInput): Promise<ActionResult<MemoryState>>
  editMemory(input: MemoryEditInput): Promise<ActionResult<MemoryState>>
  deleteMemory(id: string): Promise<ActionResult<MemoryState>>
  onChat(listener: (event: ChatUpdate) => void): () => void
}
