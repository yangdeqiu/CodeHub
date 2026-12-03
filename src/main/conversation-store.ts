import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type {
  ChatEvent, ChatUpdate, Conversation, ConversationArchiveInput, ConversationList, ConversationListInput,
  ConversationPage, ConversationPageInput, Evidence, StartedRun,
} from '../shared/contracts'
import { OperationError } from './errors'
import { runCheckpoint } from './run-progress'
import type { RunCheckpoint } from './run-progress'

type AssetRef = { id: string; revision: number }
type NamedAsset = AssetRef & { name: string }
const resumePointRow = z.object({
  conversationId: z.uuid(), prompt: z.string(), profileId: z.uuid(), assets: z.string(), checkpoint: z.string(),
})
const checkpointAssets = z.array(z.object({ id: z.uuid(), revision: z.number().int().positive() }))
type Finished = Extract<ChatEvent, { kind: 'finished' }>
type TurnLocation = { turn: number; conversationId: string }
type ConversationRow = {
  id: string; title: string; lastTurn: number; updatedAt: number; assets: string; legacy: number; archived: number
}
type EventRow = TurnLocation & { seq: number; event: string }
type ContextRow = { turn: number; prompt: string; answer: string; assets: string; legacy: number }
type MaintenanceRow = TurnLocation & { runId: string; prompt: string; learnMemory: number }

type MaintenanceTurn = TurnLocation & { runId: string; prompt: string; learnMemory: boolean }

export type ContextTurn = {
  turn: number
  prompt: string
  answer: string
  assets: AssetRef[]
  evidence: { asset: AssetRef; evidence: Evidence }[]
  legacy: boolean
}

const LIST_SIZE = 20
const PAGE_SIZE = 8
const MAX_CURSOR = Number.MAX_SAFE_INTEGER

function titleFor(prompt: string): string {
  return Array.from(prompt.trim().replace(/\s+/g, ' ')).slice(0, 36).join('')
}

function conversationFrom(row: ConversationRow): Conversation {
  const assets = JSON.parse(row.assets) as AssetRef[]
  return {
    id: row.id, title: row.title, lastTurn: row.lastTurn, updatedAt: row.updatedAt,
    assetIds: assets.map(asset => asset.id), legacy: row.legacy === 1, archived: row.archived === 1,
  }
}

const conversationQuery = [
  'SELECT c.id, c.title, c.last_turn AS lastTurn, c.updated_at AS updatedAt, c.legacy, c.archived, t.assets',
  'FROM chat_conversations c JOIN chat_turns t ON t.turn = c.last_turn',
].join(' ')

const contextQuery = [
  'SELECT turn, prompt, answer, assets, legacy FROM chat_turns',
  "WHERE conversation_id = ? AND profile_id = ? AND (state = 'completed' OR legacy = 1)",
].join(' ')

export class ConversationStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec([
      'CREATE TABLE IF NOT EXISTS chat_conversation_meta (name TEXT PRIMARY KEY);',
      'CREATE TABLE IF NOT EXISTS chat_conversations (',
      '  id TEXT PRIMARY KEY, title TEXT NOT NULL, last_turn INTEGER NOT NULL,',
      '  updated_at INTEGER NOT NULL, legacy INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0',
      ');',
      'CREATE TABLE IF NOT EXISTS chat_turns (',
      '  turn INTEGER PRIMARY KEY, run_id TEXT NOT NULL UNIQUE, conversation_id TEXT NOT NULL,',
      '  prompt TEXT NOT NULL, assets TEXT NOT NULL, profile_id TEXT, state TEXT NOT NULL, answer TEXT NOT NULL,',
      '  legacy INTEGER NOT NULL, maintenance_pending INTEGER NOT NULL DEFAULT 0, learn_memory INTEGER NOT NULL DEFAULT 0',
      ');',
      'CREATE TABLE IF NOT EXISTS chat_turn_events (',
      '  seq INTEGER PRIMARY KEY, turn INTEGER NOT NULL, kind TEXT NOT NULL, event TEXT NOT NULL,',
      '  asset_id TEXT, asset_revision INTEGER',
      ');',
      'CREATE TABLE IF NOT EXISTS chat_resume_points (run_id TEXT PRIMARY KEY, checkpoint TEXT NOT NULL);',
      'CREATE INDEX IF NOT EXISTS chat_turns_by_conversation ON chat_turns (conversation_id, turn);',
      'CREATE INDEX IF NOT EXISTS chat_turns_by_state ON chat_turns (state, turn);',
      'CREATE INDEX IF NOT EXISTS chat_turns_by_context ON chat_turns (conversation_id, profile_id, state, turn);',
      'CREATE INDEX IF NOT EXISTS chat_turns_by_maintenance ON chat_turns (profile_id, turn) WHERE maintenance_pending = 1;',
      'CREATE INDEX IF NOT EXISTS chat_turn_events_by_turn ON chat_turn_events (turn, seq);',
      'CREATE INDEX IF NOT EXISTS chat_evidence_by_asset ON chat_turn_events (asset_id, asset_revision, turn DESC, seq DESC) WHERE asset_id IS NOT NULL;',
    ].join('\n'))
    this.transaction(() => {
      const columns = db.prepare('PRAGMA table_info(chat_conversations)').all()
      if (!columns.some(column => column.name === 'archived')) {
        db.exec('ALTER TABLE chat_conversations ADD COLUMN archived INTEGER NOT NULL DEFAULT 0')
      }
      db.exec('CREATE INDEX IF NOT EXISTS chat_conversations_by_archive ON chat_conversations (archived, last_turn)')
    })
    this.migrateLegacy()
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

  private migrateLegacy(): void {
    this.transaction(() => {
      const marker = 'legacy-chat-events-v1'
      if (this.db.prepare('SELECT 1 FROM chat_conversation_meta WHERE name = ?').get(marker)) return
      const exists = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_events'").get()
      if (exists) {
        const rows = this.db.prepare('SELECT event FROM chat_events ORDER BY seq').all()
        const turns = new Map<string, TurnLocation>()
        for (const row of rows) {
          const event = JSON.parse(row.event as string) as ChatEvent
          if (event.kind === 'started') {
            // 旧记录只有运行编号，没有可用于合并会话或恢复资产范围的元数据。
            const conversationId = event.runId
            const location = this.insertTurn(conversationId, event.runId, event.prompt, [], null)
            this.insertConversation(location, event.prompt, 0, true)
            turns.set(event.runId, location)
          }
          const location = turns.get(event.runId)
          if (!location) continue
          this.insertEvent(location, event)
          if (event.kind === 'finished') {
            this.db.prepare('UPDATE chat_turns SET state = ? WHERE turn = ?').run(event.status, location.turn)
          }
        }
      }
      this.db.prepare('INSERT INTO chat_conversation_meta (name) VALUES (?)').run(marker)
    })
  }

  private insertTurn(conversationId: string, runId: string, prompt: string, assets: NamedAsset[], profileId: string | null): TurnLocation {
    const { lastInsertRowid } = this.db.prepare(
      "INSERT INTO chat_turns (run_id, conversation_id, prompt, assets, profile_id, state, answer, legacy) VALUES (?, ?, ?, ?, ?, 'running', '', ?)",
    ).run(runId, conversationId, prompt, JSON.stringify(assets), profileId, Number(profileId === null))
    return { conversationId, turn: Number(lastInsertRowid) }
  }

  private insertConversation(location: TurnLocation, prompt: string, at: number, legacy: boolean): void {
    this.db.prepare(
      'INSERT INTO chat_conversations (id, title, last_turn, updated_at, legacy) VALUES (?, ?, ?, ?, ?)',
    ).run(location.conversationId, titleFor(prompt), location.turn, at, Number(legacy))
  }

  private insertEvent(location: TurnLocation, event: ChatEvent, asset?: AssetRef): ChatUpdate {
    const { lastInsertRowid } = this.db.prepare(
      'INSERT INTO chat_turn_events (turn, kind, event, asset_id, asset_revision) VALUES (?, ?, ?, ?, ?)',
    ).run(location.turn, event.kind, JSON.stringify(event), asset?.id ?? null, asset?.revision ?? null)
    return { ...location, seq: Number(lastInsertRowid), event }
  }

  start(input: {
    conversationId?: string; runId: string; prompt: string; assets: NamedAsset[]; profileId: string; resumedFrom?: string
  }): ChatUpdate {
    return this.transaction(() => {
      const { runId, prompt, assets, profileId } = input
      const conversationId = input.conversationId ?? randomUUID()
      if (input.conversationId) {
        const row = this.db.prepare([
          'SELECT c.archived, t.run_id AS previousRun FROM chat_conversations c',
          'JOIN chat_turns t ON t.turn = c.last_turn WHERE c.id = ?',
        ].join(' ')).get(conversationId)
        if (!row) throw new OperationError('该会话已不存在，请重新选择')
        if (row.archived === 1) throw new OperationError('请先恢复已归档的会话，再继续发送消息')
        if (input.resumedFrom && row.previousRun !== input.resumedFrom) throw new OperationError('该排障进度已失效')
        if (typeof row.previousRun === 'string') {
          // 消费暂停点和写入新轮次同事务，普通新问题也会替换旧进度。
          const deleted = this.db.prepare('DELETE FROM chat_resume_points WHERE run_id = ?').run(row.previousRun)
          if (input.resumedFrom && deleted.changes !== 1) throw new OperationError('该排障进度已失效')
        }
      }
      const location = this.insertTurn(conversationId, runId, prompt, assets, profileId)
      const at = Date.now()
      if (input.conversationId) {
        // 旧会话只向用户第一次续聊时授权的模型保留原始问题。
        this.db.prepare('UPDATE chat_turns SET profile_id = ? WHERE conversation_id = ? AND legacy = 1 AND profile_id IS NULL')
          .run(profileId, conversationId)
        this.db.prepare('UPDATE chat_conversations SET last_turn = ?, updated_at = ? WHERE id = ?')
          .run(location.turn, at, conversationId)
      } else {
        this.insertConversation(location, prompt, at, false)
      }
      return this.insertEvent(location, {
        runId, kind: 'started', prompt, assets: assets.map(asset => asset.name),
        ...(input.resumedFrom && { resumedFrom: input.resumedFrom }),
      })
    })
  }

  append(event: ChatEvent, asset?: AssetRef): ChatUpdate | null {
    const row = this.db.prepare('SELECT turn, conversation_id AS conversationId, assets FROM chat_turns WHERE run_id = ?')
      .get(event.runId) as (TurnLocation & { assets: string }) | undefined
    if (!row) return null
    const location = { turn: row.turn, conversationId: row.conversationId }
    const matched = event.kind === 'evidence' && event.evidence.ok && asset
      && (JSON.parse(row.assets) as AssetRef[]).some(ref => ref.id === asset.id && ref.revision === asset.revision)
    return this.insertEvent(location, event, matched ? asset : undefined)
  }

  private finishTurn(event: Finished, answer: string, learnMemory: boolean): ChatUpdate {
    const succeeded = event.status === 'completed'
    const row = this.db.prepare([
      'UPDATE chat_turns SET state = ?, answer = ?, maintenance_pending = ?, learn_memory = ?',
      "WHERE run_id = ? AND state = 'running' RETURNING turn, conversation_id AS conversationId",
    ].join(' ')).get(event.status, answer, Number(succeeded), Number(succeeded && learnMemory), event.runId) as TurnLocation | undefined
    if (!row) throw new OperationError('该轮排障已结束')
    return this.insertEvent(row, event)
  }

  finish(event: Exclude<Finished, { status: 'paused' }>, answer: string, learnMemory = false): ChatUpdate {
    return this.transaction(() => this.finishTurn(event, answer, learnMemory))
  }

  pause(event: Extract<Finished, { status: 'paused' }>, checkpoint: RunCheckpoint): ChatUpdate {
    return this.transaction(() => {
      const update = this.finishTurn(event, '', false)
      this.db.prepare('INSERT INTO chat_resume_points (run_id, checkpoint) VALUES (?, ?)').run(event.runId, JSON.stringify(checkpoint))
      return update
    })
  }

  resumePoint(runId: string) {
    const row = this.db.prepare([
      'SELECT t.conversation_id AS conversationId, t.prompt, t.profile_id AS profileId, t.assets, r.checkpoint',
      'FROM chat_resume_points r JOIN chat_turns t ON t.run_id = r.run_id',
      'JOIN chat_conversations c ON c.id = t.conversation_id AND c.last_turn = t.turn',
      "WHERE r.run_id = ? AND t.state = 'paused' AND c.archived = 0",
    ].join(' ')).get(runId)
    if (!row) throw new OperationError('该排障进度已失效或会话已归档')
    const { conversationId, profileId, prompt, assets, checkpoint } = resumePointRow.parse(row)
    return {
      conversationId, profileId, prompt,
      assets: checkpointAssets.parse(JSON.parse(assets)), checkpoint: runCheckpoint.parse(JSON.parse(checkpoint)),
    }
  }

  nextMaintenance(profileId: string): MaintenanceTurn | null {
    const row = this.db.prepare([
      'SELECT run_id AS runId, conversation_id AS conversationId, turn, prompt, learn_memory AS learnMemory',
      'FROM chat_turns WHERE profile_id = ? AND maintenance_pending = 1 ORDER BY turn LIMIT 1',
    ].join(' ')).get(profileId) as MaintenanceRow | undefined
    if (!row) return null
    return { ...row, learnMemory: row.learnMemory === 1 }
  }

  finishMaintenance(runId: string): void {
    this.db.prepare('UPDATE chat_turns SET maintenance_pending = 0 WHERE run_id = ?').run(runId)
  }

  latestScope(conversationId: string, profileId: string): AssetRef[] {
    const row = this.db.prepare([
      'SELECT t.assets FROM chat_conversations c JOIN chat_turns t ON t.turn = c.last_turn',
      'WHERE c.id = ? AND t.profile_id = ?',
    ].join(' ')).get(conversationId, profileId)
    return typeof row?.assets === 'string'
      ? (JSON.parse(row.assets) as AssetRef[]).map(({ id, revision }) => ({ id, revision })) : []
  }

  recoverInterrupted(): void {
    const rows = this.db.prepare("SELECT run_id AS runId FROM chat_turns WHERE state = 'running' ORDER BY turn").all()
    for (const row of rows) {
      this.finishTurn({
        runId: row.runId as string, kind: 'finished', status: 'cancelled', message: '应用重启，上一轮排障已结束。',
      }, '', false)
    }
  }

  approvalAssetNames(): Map<string, string> {
    const rows = this.db.prepare([
      'SELECT e.event FROM chat_turns t JOIN chat_turn_events e ON e.turn = t.turn',
      "WHERE t.state = 'running' AND e.kind = 'approval' ORDER BY e.seq",
    ].join(' ')).all()
    const names = new Map<string, string>()
    for (const row of rows) {
      const event = JSON.parse(row.event as string) as Extract<ChatEvent, { kind: 'approval' }>
      names.set(event.card.id, event.card.assetName)
    }
    return names
  }

  activeRun(): StartedRun | null {
    const row = this.db.prepare([
      'SELECT run_id AS runId, conversation_id AS conversationId FROM chat_turns',
      "WHERE state = 'running' ORDER BY turn DESC LIMIT 1",
    ].join(' ')).get() as StartedRun | undefined
    return row ? { ...row } : null
  }

  list(input: ConversationListInput): ConversationList {
    const rows = this.db.prepare(conversationQuery + ' WHERE c.archived = ? AND c.last_turn < ? ORDER BY c.last_turn DESC LIMIT ?')
      .all(Number(input.archived === true), input.before ?? MAX_CURSOR, LIST_SIZE + 1) as ConversationRow[]
    const items = rows.slice(0, LIST_SIZE).map(conversationFrom)
    return { items, ...(rows.length > LIST_SIZE ? { nextBefore: items.at(-1)?.lastTurn } : {}) }
  }

  private requireConversation(id: string): ConversationRow {
    const row = this.db.prepare(conversationQuery + ' WHERE c.id = ?').get(id) as ConversationRow | undefined
    if (!row) throw new OperationError('该会话已不存在，请重新选择')
    return row
  }

  setArchived({ conversationId, archived }: ConversationArchiveInput): Conversation {
    return this.transaction(() => {
      const row = this.requireConversation(conversationId)
      const next = Number(archived)
      if (row.archived === next) return conversationFrom(row)
      if (archived && this.db.prepare("SELECT 1 FROM chat_turns WHERE conversation_id = ? AND state = 'running' LIMIT 1").get(conversationId)) {
        throw new OperationError('会话正在运行，结束后才能归档')
      }
      this.db.prepare('UPDATE chat_conversations SET archived = ? WHERE id = ?').run(next, conversationId)
      return conversationFrom({ ...row, archived: next })
    })
  }

  page(input: ConversationPageInput): ConversationPage {
    const row = this.requireConversation(input.conversationId)
    const turns = this.db.prepare('SELECT turn FROM chat_turns WHERE conversation_id = ? AND turn < ? ORDER BY turn DESC LIMIT ?')
      .all(input.conversationId, input.before ?? MAX_CURSOR, PAGE_SIZE + 1) as { turn: number }[]
    const first = turns[0]?.turn
    const last = turns[Math.min(turns.length, PAGE_SIZE) - 1]?.turn
    if (first === undefined || last === undefined) return { conversation: conversationFrom(row), events: [] }
    const events = this.db.prepare([
      'SELECT t.conversation_id AS conversationId, t.turn, e.seq, e.event',
      'FROM chat_turns t JOIN chat_turn_events e ON e.turn = t.turn',
      'WHERE t.conversation_id = ? AND t.turn BETWEEN ? AND ? ORDER BY t.turn, e.seq',
    ].join(' ')).all(input.conversationId, last, first) as EventRow[]
    return {
      conversation: conversationFrom(row),
      events: events.map(item => ({ ...item, event: JSON.parse(item.event) as ChatEvent })),
      ...(turns.length > PAGE_SIZE ? { nextBefore: last } : {}),
    }
  }

  *previousPrompts(conversationId: string, profileId: string, before: number): IterableIterator<string> {
    const rows = this.db.prepare([
      'SELECT prompt FROM chat_turns',
      "WHERE conversation_id = ? AND profile_id = ? AND turn < ? AND state <> 'running'",
      'ORDER BY turn DESC',
    ].join(' ')).iterate(conversationId, profileId, before)
    for (const { prompt } of rows) {
      if (typeof prompt === 'string') yield prompt
    }
  }

  rankHistory(conversationId: string, profileId: string, before: number, asset: AssetRef | undefined, tool: string): { prompt: string; goal: unknown; sameAsset: boolean }[] {
    const rows = this.db.prepare([
      'SELECT t.prompt, t.assets, (SELECT e.event FROM chat_turn_events e',
      "WHERE e.turn = t.turn AND e.kind = 'evidence' AND json_extract(e.event, '$.evidence.tool') = ?",
      'ORDER BY e.seq DESC LIMIT 1) AS rankEvent FROM chat_turns t',
      "WHERE t.conversation_id = ? AND t.profile_id = ? AND t.turn < ? AND t.state <> 'running'",
      'ORDER BY t.turn DESC LIMIT 8',
    ].join(' ')).all(tool, conversationId, profileId, before) as { prompt: string; assets: string; rankEvent: string | null }[]
    const history: { prompt: string; goal: unknown; sameAsset: boolean }[] = []
    for (const row of rows) {
      const selected = JSON.parse(row.assets) as AssetRef[]
      const sameAsset = !!asset && selected.some(ref => ref.id === asset.id && ref.revision === asset.revision)
      const event = row.rankEvent ? JSON.parse(row.rankEvent) as { evidence?: { data?: { goal?: unknown } } } : undefined
      const goal = event?.evidence?.data?.goal
      const matches = goal && typeof goal === 'object' && 'assetId' in goal && 'revision' in goal
        && selected.some(ref => ref.id === goal.assetId && ref.revision === goal.revision)
      history.push({ prompt: row.prompt, goal: matches ? goal : undefined, sameAsset })
    }
    return history
  }

  contextTurns(conversationId: string, profileId: string, before: number, limit: number): ContextTurn[] {
    const rows = this.db.prepare(contextQuery + ' AND turn < ? ORDER BY turn DESC LIMIT ?')
      .all(conversationId, profileId, before, limit) as ContextRow[]
    return rows.map(row => this.contextTurn(row))
  }

  summaryTurns(conversationId: string, profileId: string, after: number, before: number, limit: number): ContextTurn[] {
    const rows = this.db.prepare(contextQuery + ' AND turn > ? AND turn < ? ORDER BY turn LIMIT ?')
      .all(conversationId, profileId, after, before, limit) as ContextRow[]
    return rows.map(row => this.contextTurn(row))
  }

  earlierEvidence(conversationId: string, profileId: string, before: number, assets: AssetRef[]): Evidence[] {
    const query = this.db.prepare([
      'SELECT e.event, e.seq FROM chat_turn_events e JOIN chat_turns t ON t.turn = e.turn',
      "WHERE t.conversation_id = ? AND t.profile_id = ? AND t.state = 'completed'",
      'AND e.asset_id = ? AND e.asset_revision = ? AND e.turn < ? ORDER BY e.turn DESC, e.seq DESC LIMIT 2',
    ].join(' '))
    const rows = assets.flatMap(asset => {
      return query.all(conversationId, profileId, asset.id, asset.revision, before) as { event: string; seq: number }[]
    })
    return rows.sort((a, b) => b.seq - a.seq).slice(0, 4).map(row =>
      (JSON.parse(row.event) as Extract<ChatEvent, { kind: 'evidence' }>).evidence)
  }

  private contextTurn(row: ContextRow): ContextTurn {
    if (row.legacy === 1) {
      return { turn: row.turn, prompt: row.prompt, answer: '', assets: [], evidence: [], legacy: true }
    }
    const assets = (JSON.parse(row.assets) as AssetRef[]).map(({ id, revision }) => ({ id, revision }))
    const rows = this.db.prepare([
      'SELECT event, asset_id AS assetId, asset_revision AS assetRevision FROM chat_turn_events',
      "WHERE turn = ? AND kind = 'evidence' AND asset_id IS NOT NULL ORDER BY seq",
    ].join(' ')).all(row.turn) as { event: string; assetId: string; assetRevision: number }[]
    const evidence = rows.flatMap(item => {
      const asset = assets.find(ref => ref.id === item.assetId && ref.revision === item.assetRevision)
      const event = JSON.parse(item.event) as Extract<ChatEvent, { kind: 'evidence' }>
      return asset && event.evidence.ok ? [{ asset, evidence: event.evidence }] : []
    })
    return { turn: row.turn, prompt: row.prompt, answer: row.answer, assets, evidence, legacy: false }
  }
}
