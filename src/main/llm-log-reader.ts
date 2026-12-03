import { randomUUID } from 'node:crypto'
import { llmLogRecord } from '../shared/contracts'
import type { LlmLogPage, LlmLogRecord, LlmLogSummary } from '../shared/contracts'
import { OperationError } from './errors'

const pageSize = 10
type IndexedLog = { summary: LlmLogSummary; line: Buffer }
type LogSnapshot = { id: string; logs: IndexedLog[]; skipped: number }

function readRecord(line: Buffer): LlmLogRecord | undefined {
  let data: unknown
  try {
    data = JSON.parse(line.toString('utf8'))
  } catch {
    return
  }
  const parsed = llmLogRecord.safeParse(data)
  return parsed.success ? parsed.data : undefined
}

function indexLogs(generations: Buffer[]): LogSnapshot {
  const logs: IndexedLog[] = []
  let skipped = 0
  for (const bytes of generations) {
    let end = bytes.length
    while (end > 0) {
      const start = bytes.lastIndexOf(10, end - 1) + 1
      if (start < end) {
        const line = bytes.subarray(start, end)
        const record = readRecord(line)
        if (record) {
          const { startedAt, durationMs, status, outcome, conversationId, runId } = record
          logs.push({ line, summary: { index: logs.length, startedAt, durationMs, status, outcome, conversationId, runId } })
        } else skipped += 1
      }
      end = start - 1
    }
  }
  return { id: randomUUID(), logs, skipped }
}

export class LlmLogReader {
  private snapshot?: LogSnapshot

  constructor(private readonly readGenerations: () => Promise<Buffer[]>) {}

  async list({ page, snapshotId }: { page: number; snapshotId?: string }): Promise<LlmLogPage> {
    const snapshot = snapshotId
      ? this.requireSnapshot(snapshotId)
      : this.snapshot = indexLogs(await this.readGenerations())
    const { id, logs, skipped } = snapshot
    const pageCount = Math.max(1, Math.ceil(logs.length / pageSize))
    const current = Math.min(page, pageCount)
    const offset = (current - 1) * pageSize
    return {
      snapshotId: id, page: current, pageCount, total: logs.length, skipped,
      items: logs.slice(offset, offset + pageSize).map(({ summary }) => summary),
    }
  }

  detail({ snapshotId, index }: { snapshotId: string; index: number }): LlmLogRecord {
    const item = this.requireSnapshot(snapshotId).logs[index]
    const record = item && readRecord(item.line)
    if (!record) throw new OperationError('找不到这条日志，请刷新列表')
    return record
  }

  private requireSnapshot(id: string): LogSnapshot {
    if (this.snapshot?.id !== id) throw new OperationError('日志列表已刷新，请重新加载')
    return this.snapshot
  }
}
