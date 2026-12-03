const assert = require('node:assert/strict')
const { mkdtemp, readFile, rm, stat, truncate } = require('node:fs/promises')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { basename, dirname, join, resolve } = require('node:path')
const { test } = require('node:test')
const { setTimeout: delay } = require('node:timers/promises')
const { LlmRequestLog } = require('../dist/main/llm-request-log.js')
const { listen } = require('./fixtures/protocol.cjs')

async function waitForEntries(path, count) {
  for (let tries = 0; tries < 100; tries += 1) {
    const data = await readFile(path, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    const lines = data.split('\n').slice(0, -1)
    if (lines.length >= count) return lines.map(line => JSON.parse(line))
    await delay(20)
  }
  assert.fail(`日志未写入预期的 ${count} 条记录`)
}

test('抓取原始 SSE 字节不等待响应结束，正文截断不影响 SDK，错误状态和取消均可追溯', { timeout: 15_000 }, async t => {
  const root = resolve(tmpdir())
  const prefix = 'codehub-llm-traffic-'
  const folder = await mkdtemp(join(root, prefix))
  const path = join(folder, 'llm-chat.jsonl')
  const firstFrame = 'data: first\n\n'
  const longText = '维'.repeat(120_000)
  let endStream
  let awaitingClose
  const server = createServer((req, res) => {
    req.resume()
    if (req.url === '/status') {
      res.writeHead(429, { 'content-type': 'application/json' }).end('{"error":"rate limit"}')
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(firstFrame)
    endStream = () => res.end(longText)
    if (req.url === '/abort') res.once('close', () => awaitingClose?.())
  })
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    assert.equal(dirname(resolve(folder)), root)
    assert.ok(basename(folder).startsWith(prefix))
    await rm(folder, { recursive: true, force: true })
  })
  const url = `http://127.0.0.1:${await listen(server)}`
  const metadata = { conversationId: 'conversation-fixture', runId: 'run-fixture' }
  const log = new LlmRequestLog(folder, () => true)
  const send = log.fetchFor(metadata)

  const response = await send(url + '/stream', {
    method: 'POST', body: longText, headers: { Authorization: 'Bearer fixture-key-excluded' },
  })
  const reader = response.body.getReader()
  const first = await reader.read()
  assert.equal(Buffer.from(first.value).toString('utf8'), firstFrame)
  endStream()
  const chunks = [first.value]
  let chunk = await reader.read()
  while (!chunk.done) {
    chunks.push(chunk.value)
    chunk = await reader.read()
  }
  assert.equal(Buffer.concat(chunks).toString('utf8'), firstFrame + longText)

  const failure = await send(url + '/status')
  assert.equal(failure.status, 429)
  assert.equal(await failure.text(), '{"error":"rate limit"}')

  const controller = new AbortController()
  const interrupted = await send(url + '/abort', { signal: controller.signal })
  const interruptedReader = interrupted.body.getReader()
  await interruptedReader.read()
  const closed = new Promise(resolve => { awaitingClose = resolve })
  controller.abort()
  await assert.rejects(() => interruptedReader.read(), { name: 'AbortError' })
  await closed
  const rejected = send(url + '/status', { signal: AbortSignal.abort() })
  const writing = log.flush()
  assert.ok(writing)
  await assert.rejects(rejected, { name: 'AbortError' })
  await writing

  const entries = await waitForEntries(path, 4)
  const [stream, httpError, aborted, withoutResponse] = entries
  assert.deepEqual({ conversationId: stream.conversationId, runId: stream.runId }, metadata)
  assert.equal(stream.status, 200)
  assert.equal(stream.outcome, 'received')
  assert.equal(stream.request.truncated, true)
  assert.equal(stream.response.truncated, true)
  assert.ok(longText.startsWith(stream.request.body))
  assert.ok((firstFrame + longText).startsWith(stream.response.body))
  assert.ok(!JSON.stringify(stream).includes('fixture-key-excluded'))
  assert.equal(httpError.status, 429)
  assert.deepEqual(httpError.response, { body: '{"error":"rate limit"}', truncated: false })
  assert.equal(aborted.outcome, 'aborted')
  assert.equal(aborted.response.body, firstFrame)
  assert.equal(withoutResponse.outcome, 'aborted')
  assert.equal(withoutResponse.status, null)
  assert.equal(withoutResponse.response, null)

  const fileLimit = 5 * 1024 * 1024
  const previous = join(folder, 'llm-chat.previous.jsonl')
  await truncate(path, fileLimit)
  assert.equal(await (await send(url + '/status')).text(), '{"error":"rate limit"}')
  const rotated = await waitForEntries(previous, 4)
  assert.deepEqual(rotated, entries)
  assert.equal((await stat(previous)).size, fileLimit)
  assert.equal((await waitForEntries(path, 1))[0].status, 429)
})
