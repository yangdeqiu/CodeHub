import { appendFile, mkdir, open, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { LlmLogRecord } from '../shared/contracts'

const bodyLimit = 256 * 1024
const fileLimit = 5 * 1024 * 1024
type BodySample = LlmLogRecord['request']
type Outcome = LlmLogRecord['outcome']
type Correlation = Pick<LlmLogRecord, 'conversationId' | 'runId'>

function missingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function readGeneration(path: string): Promise<Buffer> {
  const file = await open(path, 'r').catch((error: unknown) => {
    if (missingFile(error)) return undefined
    throw error
  })
  if (!file) return Buffer.alloc(0)
  try {
    const { size } = await file.stat()
    const offset = Math.max(0, size - fileLimit)
    const bytes = Buffer.allocUnsafe(size - offset)
    let filled = 0
    while (filled < bytes.length) {
      const { bytesRead } = await file.read(bytes, filled, bytes.length - filled, offset + filled)
      if (!bytesRead) break
      filled += bytesRead
    }
    // 手动扩大的日志也只读取末尾，跳过起点可能截断的那一行。
    const contents = bytes.subarray(0, filled)
    if (!offset) return contents
    const newline = contents.indexOf(10)
    return contents.subarray(newline < 0 ? filled : newline + 1)
  } finally {
    await file.close()
  }
}

function sample(bytes: Uint8Array, truncated: boolean): BodySample {
  const body = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes, { stream: truncated })
  return { body, truncated }
}

function observeResponse(
  response: Response,
  signal: AbortSignal | null | undefined,
  record: (outcome: Outcome, status: number, response: BodySample) => void,
): Response {
  if (!response.body) {
    record('received', response.status, { body: '', truncated: false })
    return response
  }

  const reader = response.body.getReader()
  const bytes = Buffer.allocUnsafe(bodyLimit)
  let length = 0
  let truncated = false
  let recorded = false
  let cancelled = false

  const abort = () => finish('aborted')
  function finish(outcome: Outcome) {
    if (recorded) return
    recorded = true
    signal?.removeEventListener('abort', abort)
    record(outcome, response.status, sample(bytes.subarray(0, length), truncated))
  }
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })

  // 仅随 SDK 的读取采样，避免为日志提前消费 SSE 或积压第二条响应流。
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read()
        if (cancelled) return
        if (chunk.done) {
          finish('received')
          controller.close()
          return
        }
        if (!recorded) {
          const take = Math.min(chunk.value.byteLength, bodyLimit - length)
          bytes.set(chunk.value.subarray(0, take), length)
          length += take
          truncated ||= take < chunk.value.byteLength
        }
        controller.enqueue(chunk.value)
      } catch (error) {
        finish(signal?.aborted ? 'aborted' : 'read-error')
        controller.error(error)
      }
    },
    cancel(reason: unknown) {
      cancelled = true
      finish('aborted')
      return reader.cancel(reason)
    },
  }, { highWaterMark: 0 })
  return new Response(stream, response)
}

export class LlmRequestLog {
  private readonly path: string
  private readonly previousPath: string
  private readonly pending = new Set<Promise<void>>()
  private writes = Promise.resolve()

  constructor(readonly directory: string, private readonly enabled: () => boolean) {
    this.path = join(directory, 'llm-chat.jsonl')
    this.previousPath = join(directory, 'llm-chat.previous.jsonl')
  }

  fetchFor(correlation: Correlation): typeof fetch {
    return async (input, init) => {
      if (!this.enabled()) return fetch(input, init)
      const startedAt = Date.now()
      const sent = Buffer.from(typeof init?.body === 'string' ? init.body : '')
      const request = sample(sent.subarray(0, bodyLimit), sent.byteLength > bodyLimit)
      let markWritten!: () => void
      const pending = new Promise<void>(resolve => { markWritten = resolve })
      this.pending.add(pending)
      const record = (outcome: Outcome, status: number | null, response: BodySample | null) => {
        const entry: LlmLogRecord = {
          ...correlation, startedAt: new Date(startedAt).toISOString(), durationMs: Date.now() - startedAt,
          outcome, status, request, response,
        }
        const line = JSON.stringify(entry) + '\n'
        this.writes = this.writes.then(() => this.append(line)).catch(() => {
          console.warn('无法写入本机 LLM 对话日志')
        })
        void this.writes.then(() => {
          this.pending.delete(pending)
          markWritten()
        })
      }
      let response: Response
      try {
        response = await fetch(input, init)
      } catch (error) {
        record(init?.signal?.aborted ? 'aborted' : 'network-error', null, null)
        throw error
      }
      return observeResponse(response, init?.signal, record)
    }
  }

  flush(): Promise<void> | undefined {
    if (this.pending.size) return Promise.all(this.pending).then(() => undefined)
  }

  readGenerations(): Promise<Buffer[]> {
    // 两次读取都排在轮转队列里，避免文件切换时读到同一代两次。
    const read = this.writes.then(async () => {
      const current = await readGeneration(this.path)
      return [current, await readGeneration(this.previousPath)]
    })
    this.writes = read.then(() => undefined, () => undefined)
    return read
  }

  private async append(line: string): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const currentSize = await stat(this.path).then(info => info.size).catch((error: unknown) => {
      if (missingFile(error)) return 0
      throw error
    })
    if (currentSize + Buffer.byteLength(line) > fileLimit) {
      await rename(this.path, this.previousPath)
    }
    await appendFile(this.path, line, { mode: 0o600 })
  }
}
