import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Evidence } from '../shared/contracts'

const toolTextMarker = '<||DSML||'
const embeddedToolText = /[<＜]\s*[|｜]\s*[|｜]\s*DSML\s*[|｜]\s*[|｜]/i
const compactMarker = (text: string) => text.replace(/\s/g, '').replaceAll('｜', '|').replaceAll('＜', '<').toUpperCase()

export class ModelReplyText {
  private pending = ''
  invalidToolText = false

  push(delta: string): string {
    if (this.invalidToolText) return ''
    this.pending += delta
    const invalid = embeddedToolText.exec(this.pending)
    if (invalid) {
      this.invalidToolText = true
      const text = this.pending.slice(0, invalid.index)
      this.pending = ''
      return text
    }

    // SSE 可能拆开工具标记，只缓冲有可能属于该标记的后缀。
    const opening = Math.max(this.pending.lastIndexOf('<'), this.pending.lastIndexOf('＜'))
    if (opening !== -1) {
      const suffix = compactMarker(this.pending.slice(opening))
      if (toolTextMarker.startsWith(suffix)) {
        const text = this.pending.slice(0, opening)
        this.pending = this.pending.slice(opening)
        return text
      }
    }
    return this.flush()
  }

  flush(): string {
    const text = this.pending
    this.pending = ''
    const marker = compactMarker(text)
    if (marker.startsWith('<||DSML') && toolTextMarker.startsWith(marker)) {
      this.invalidToolText = true
      return ''
    }
    return text
  }
}

const readCheckpoint = z.object({
  key: z.string().length(64),
  resultHash: z.string().length(64),
  evidenceId: z.uuid(),
  tool: z.string(),
  asset: z.string(),
  input: z.string().max(1000),
  result: z.string().max(1200),
})
const steerNote = z.object({ noteId: z.uuid(), text: z.string().trim().min(1).max(4096) })
export type SteerNote = z.infer<typeof steerNote>

export function steerNotePayload(notes: readonly SteerNote[]): string {
  return JSON.stringify(notes.map(note => note.text))
}

export function steerNotesFit(notes: readonly SteerNote[]): boolean {
  return notes.reduce((bytes, note) => bytes + Buffer.byteLength(note.text, 'utf8'), 0) <= 4 * 1024
}

export const runCheckpoint = z.object({
  model: z.object({ baseURL: z.string(), model: z.string() }),
  next: z.string().min(1).max(240),
  reads: z.array(readCheckpoint).min(1).max(8),
  notes: z.array(steerNote).refine(steerNotesFit).optional(),
})
export type RunCheckpoint = z.infer<typeof runCheckpoint>
type ReadCheckpoint = z.infer<typeof readCheckpoint>

function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key: string, item: unknown) => {
    if (!item || Array.isArray(item) || typeof item !== 'object') return item
    return Object.fromEntries(Object.entries(item).sort(([first], [second]) => first.localeCompare(second)))
  }) ?? ''
}

export function readFingerprint(tool: string, input: unknown): string {
  return createHash('sha256').update(tool).update('\0').update(sortedJson(input)).digest('hex')
}

export class ReadProgress {
  private readonly reads: Map<string, ReadCheckpoint>

  constructor(checkpoint?: RunCheckpoint) {
    this.reads = new Map(checkpoint?.reads.map(read => [read.key, read]))
  }

  get count(): number { return this.reads.size }

  remember(key: string, evidence: Evidence, input: unknown): boolean {
    const result = sortedJson(evidence.data)
    const resultHash = createHash('sha256').update(result).digest('hex')
    if (this.reads.get(key)?.resultHash === resultHash) return false
    this.reads.set(key, {
      key, resultHash, evidenceId: evidence.id, tool: evidence.tool, asset: evidence.assetName,
      input: sortedJson(input).slice(0, 1000), result: result.slice(0, 1200),
    })
    return true
  }

  has(key: string): boolean {
    return this.reads.has(key)
  }

  checkpoint(model: RunCheckpoint['model'], next: string, notes: readonly SteerNote[] = []): RunCheckpoint {
    return { model, next: next.slice(0, 240), reads: [...this.reads.values()], ...(notes.length ? { notes: [...notes] } : {}) }
  }
}

export function continuationEvidence(checkpoint: RunCheckpoint, includeNext: boolean): string {
  const reads = checkpoint.reads.map(({ evidenceId, tool, asset, input, result }) => ({ evidenceId, tool, asset, input, result }))
  return `续跑进度\n${JSON.stringify({ 已核验证据: reads, 待查: includeNext ? checkpoint.next : undefined })}\n\n`
}
