import { createHash, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { memoryCategory } from '../shared/contracts'
import type { MemoryEditInput, MemoryItem, MemoryOptionsInput, MemoryState } from '../shared/contracts'
import { OperationError } from './errors'

const memoryCandidate = z.object({
  category: memoryCategory,
  key: z.string().trim().min(1).max(80),
  text: z.string().trim().min(1).max(240),
  quote: z.string().min(1).max(240),
}).strict()
export const memoryCandidates = z.array(memoryCandidate).max(3)
export type MemoryCandidate = z.infer<typeof memoryCandidate>

const summaryRow = z.object({ through: z.number().int().positive(), text: z.string() })
export type StoredSummary = z.infer<typeof summaryRow>

type CandidateSource = {
  profileId: string
  conversationId: string
  runId: string
  turn: number
  prompt: string
  candidates: MemoryCandidate[]
}

const flag = z.union([z.literal(0), z.literal(1)]).transform(value => value === 1)
const optionsRow = z.object({ enabled: flag, profileId: z.string().nullable(), approved: flag })
const itemRow = z.object({
  id: z.uuid(), category: memoryCategory, key: z.string(), text: z.string(),
  conversationId: z.uuid(), runId: z.uuid(), quote: z.string(),
  updatedAt: z.number().int(), revision: z.number().int().positive(), manual: flag,
})
const identityRow = z.object({ identity: z.string() })
const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })

const sensitivePatterns = [
  /-----BEGIN [^-]*PRIVATE KEY-----/i,
  /\b(?:bearer|basic)\s+[a-z0-9+/._=-]{8,}/i,
  /\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-)[a-z0-9_-]{10,}\b/i,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\beyJ[a-z0-9_-]{5,}\.[a-z0-9_-]{5,}\.[a-z0-9_-]{5,}\b/i,
  /(?:\b(?:pass(?:word|phrase)|passwd|pwd|secret|token|authorization|cookie|credential|(?:api|access|private)[ _-]?key|api[ _-]?token|phone|email|ssn|card[ _-]?number|home[ _-]?address)\b|密码|口令|密钥|令牌|凭据|身份证(?:号)?|证件号|手机(?:号)?|电话号码|邮箱|家庭地址|住址|银行卡(?:号)?|姓名)["']?\s*(?:[:=]|\bis\b|为|是)\s*\S/iu,
  /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/u,
  /(?<!\d)(?:\+?86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\d)/,
  /(?<!\d)\d{17}[\dx](?!\d)/i,
  /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/,
  /(?:https?|ftp|ssh|sftp|mysql|postgres(?:ql)?|rediss?|jdbc):\/\/\S+/i,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b/,
  /\b[a-z0-9][a-z0-9.-]*\.(?:internal|local|corp|lan)\b/i,
  /(?<![a-z0-9+/])(?=[a-z0-9+/_-]{24,}(?![a-z0-9+/_-]))(?=[a-z0-9+/_-]*\d)(?=[a-z0-9+/_-]*[a-z])[a-z0-9+/_-]{24,}={0,2}/i,
]

export function containsSensitiveText(value: string): boolean {
  const normalizedValue = value.normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
  return sensitivePatterns.some(pattern => pattern.test(normalizedValue))
    || (normalizedValue.match(/[a-f0-9:]+/gi) ?? []).some(part => isIP(part) === 6)
}

function normalized(value: string): string {
  return value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
}

function identity(candidate: MemoryCandidate): string {
  return createHash('sha256').update(JSON.stringify([candidate.category, normalized(candidate.key)])).digest('hex')
}

function words(value: string): Set<string> {
  return new Set([...segmenter.segment(value)]
    .filter(part => part.isWordLike && part.segment.length >= 2)
    .map(part => part.segment))
}

function memoryItem(raw: unknown): MemoryItem {
  const { conversationId, runId, quote, ...item } = itemRow.parse(raw)
  return { ...item, source: { conversationId, runId, quote } }
}

export class MemoryStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_options (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        profileId TEXT,
        approved INTEGER NOT NULL CHECK (approved IN (0, 1))
      );
      INSERT OR IGNORE INTO memory_options (id, enabled, approved) VALUES (1, 1, 1);
      CREATE TABLE IF NOT EXISTS memory_items (
        id TEXT PRIMARY KEY,
        identity TEXT NOT NULL UNIQUE,
        category TEXT NOT NULL CHECK (category IN ('preference', 'term', 'convention')),
        key TEXT NOT NULL,
        text TEXT NOT NULL,
        conversationId TEXT NOT NULL,
        runId TEXT NOT NULL,
        quote TEXT NOT NULL,
        sourceTurn INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        manual INTEGER NOT NULL CHECK (manual IN (0, 1))
      );
      CREATE INDEX IF NOT EXISTS memory_items_category_recent ON memory_items (category, updatedAt DESC, sourceTurn DESC);
      CREATE INDEX IF NOT EXISTS memory_items_lookup_recent ON memory_items (updatedAt DESC, sourceTurn DESC)
        WHERE category IN ('term', 'convention');
      CREATE TABLE IF NOT EXISTS memory_forgotten (identity TEXT NOT NULL PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversationId TEXT NOT NULL,
        profileId TEXT NOT NULL,
        scope TEXT NOT NULL,
        through INTEGER NOT NULL,
        text TEXT NOT NULL,
        PRIMARY KEY (conversationId, profileId, scope)
      );
    `)
  }

  private options() {
    return optionsRow.parse(this.db.prepare('SELECT enabled, profileId, approved FROM memory_options WHERE id = 1').get())
  }

  state(profileId?: string): MemoryState {
    const options = this.options()
    const modelAllowed = profileId !== undefined && (options.profileId === null || options.profileId === profileId) && options.approved
    const items = this.db.prepare('SELECT * FROM memory_items ORDER BY updatedAt DESC, sourceTurn DESC, id').all().map(memoryItem)
    return { enabled: options.enabled, modelAllowed, items }
  }

  setOptions(profileId: string | undefined, input: MemoryOptionsInput): MemoryState {
    if (input.approveModel !== undefined && profileId !== undefined) {
      this.db.prepare('UPDATE memory_options SET enabled = ?, profileId = ?, approved = ? WHERE id = 1')
        .run(Number(input.enabled), profileId, Number(input.approveModel))
    } else {
      this.db.prepare('UPDATE memory_options SET enabled = ? WHERE id = 1').run(Number(input.enabled))
    }
    return this.state(profileId)
  }

  allowed(profileId: string): boolean {
    this.db.prepare('UPDATE memory_options SET profileId = ? WHERE id = 1 AND profileId IS NULL').run(profileId)
    const options = this.options()
    return options.enabled && options.approved && options.profileId === profileId
  }

  edit(input: MemoryEditInput): void {
    if (containsSensitiveText(input.text)) throw new OperationError('记忆不能包含凭据、联系方式或资产地址')
    const updated = this.db.prepare(`
      UPDATE memory_items SET text = ?, manual = 1, revision = revision + 1, updatedAt = ?
      WHERE id = ? AND revision = ?
    `).run(input.text, Date.now(), input.id, input.revision)
    if (updated.changes === 0) throw new OperationError('记忆已变化，请刷新后重试')
  }

  remove(id: string): void {
    this.transaction(() => {
      const row = this.db.prepare('SELECT identity FROM memory_items WHERE id = ?').get(id)
      if (!row) return
      // 删除内容和出处后，仅保留身份摘要，拦截迟到任务或之后的同键提取。
      this.db.prepare('INSERT OR IGNORE INTO memory_forgotten (identity) VALUES (?)').run(identityRow.parse(row).identity)
      this.db.prepare('DELETE FROM memory_items WHERE id = ?').run(id)
    })
  }

  select(profileId: string, query: string): MemoryItem[] {
    if (!this.allowed(profileId)) return []
    const preferences = this.db.prepare(`
      SELECT * FROM memory_items WHERE category = 'preference'
      ORDER BY updatedAt DESC, sourceTurn DESC LIMIT 4
    `).all().map(memoryItem)
    const normalizedQuery = normalized(query)
    const queryWords = words(normalizedQuery)
    if (!queryWords.size) return preferences

    const relevant = this.db.prepare(`
      SELECT * FROM memory_items WHERE category IN ('term', 'convention')
      ORDER BY updatedAt DESC, sourceTurn DESC LIMIT 128
    `).all().map(raw => {
      const item = memoryItem(raw)
      const key = normalized(item.key)
      const matches = [...words(normalized([item.key, item.text].join(' ')))].filter(word => queryWords.has(word)).length
      const exact = key.length >= 2 && (queryWords.has(key) || (/\p{Script=Han}/u.test(key) && normalizedQuery.includes(key)))
      return { item, score: matches + (exact ? 4 : 0) }
    }).filter(result => result.score > 0).sort((a, b) => b.score - a.score)
    return [...preferences, ...relevant.slice(0, 4).map(result => result.item)]
  }

  saveCandidates(input: CandidateSource): void {
    const parsed = memoryCandidates.safeParse(input.candidates)
    if (!parsed.success || !Number.isSafeInteger(input.turn) || input.turn <= 0 || containsSensitiveText(input.prompt)) return
    const candidates = parsed.data.filter(({ key, text, quote }) =>
      quote.trim() && input.prompt.includes(quote) && ![key, text, quote].some(containsSensitiveText))
      .map(candidate => ({
        ...candidate, text: candidate.quote.includes(candidate.text) ? candidate.text : candidate.quote.trim(),
      }))
    if (!candidates.length) return

    this.transaction(() => {
      if (!this.allowed(input.profileId)) return
      const save = this.db.prepare(`
        INSERT INTO memory_items
          (id, identity, category, key, text, conversationId, runId, quote, sourceTurn, updatedAt, revision, manual)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0
        WHERE NOT EXISTS (SELECT 1 FROM memory_forgotten WHERE identity = ?)
        ON CONFLICT(identity) DO UPDATE SET
          key = excluded.key, text = excluded.text, conversationId = excluded.conversationId,
          runId = excluded.runId, quote = excluded.quote, sourceTurn = excluded.sourceTurn,
          updatedAt = excluded.updatedAt, revision = memory_items.revision + 1
        WHERE memory_items.manual = 0 AND excluded.sourceTurn > memory_items.sourceTurn
      `)
      const now = Date.now()
      for (const candidate of candidates) {
        const keyIdentity = identity(candidate)
        save.run(randomUUID(), keyIdentity, candidate.category, candidate.key, candidate.text,
          input.conversationId, input.runId, candidate.quote, input.turn, now, keyIdentity)
      }
    })
  }

  getSummary(conversationId: string, profileId: string, scope: string): StoredSummary | null {
    const row = this.db.prepare(`
      SELECT through, text FROM conversation_summaries WHERE conversationId = ? AND profileId = ? AND scope = ?
    `).get(conversationId, profileId, scope)
    return row ? summaryRow.parse(row) : null
  }

  saveSummary(conversationId: string, profileId: string, scope: string, previousThrough: number, summary: StoredSummary): void {
    if (summary.through <= previousThrough || !summaryRow.safeParse(summary).success) return
    if (previousThrough === 0) {
      this.db.prepare(`
        INSERT OR IGNORE INTO conversation_summaries (conversationId, profileId, scope, through, text)
        VALUES (?, ?, ?, ?, ?)
      `).run(conversationId, profileId, scope, summary.through, summary.text)
    } else {
      this.db.prepare(`
        UPDATE conversation_summaries SET through = ?, text = ?
        WHERE conversationId = ? AND profileId = ? AND scope = ? AND through = ?
      `).run(summary.through, summary.text, conversationId, profileId, scope, previousThrough)
    }
  }

  private transaction(work: () => void): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      work()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
