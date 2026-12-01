const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { mkdtempSync, rmSync } = require('node:fs')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { basename, dirname, join, resolve } = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { test } = require('node:test')
const { setTimeout: delay } = require('node:timers/promises')
const { promisify } = require('node:util')
const { _electron } = require('@playwright/test')
const { Client, StreamableHTTPClientTransport } = require('@modelcontextprotocol/client')
const { listen, redisFixture, sshFixture } = require('./fixtures/protocol.cjs')
const { Store } = require('../dist/main/store.js')
const exec = promisify(execFile)

function syntheticModel() {
  const requests = []
  let assets
  let redirects = 0
  const server = createServer(async (req, res) => {
    if (req.url === '/redirected/chat/completions') {
      redirects++
      res.writeHead(500).end()
      return
    }
    if (req.url === '/redirect/chat/completions') {
      res.writeHead(307, { location: '/redirected/chat/completions' }).end()
      return
    }
    const parts = []
    for await (const part of req) parts.push(part)
    const body = JSON.parse(Buffer.concat(parts))
    requests.push(body)
    const lastUser = body.messages.findLastIndex(message => message.role === 'user')
    const ask = body.messages[lastUser].content
    const toolsUsed = body.messages.slice(lastUser + 1).filter(message => message.role === 'tool').length
    const redisRead = ['redis_inspect_key', { assetId: assets.redis }]
    const sshRead = ['ssh_read_service_events', { assetId: assets.ssh }]
    const sqlRead = ['sql_query_profile', { assetId: assets.pg, value: 'fleet' }]
    const invalidate = ['redis_invalidate_key', { assetId: assets.redis }]
    const steps = ask.includes('跨资产')
      ? [...(assets.pg ? [sqlRead] : []), redisRead, sshRead, invalidate, sshRead]
      : [invalidate]
    let next = steps[toolsUsed]
    if (ask.includes('预算')) next = body.tools ? redisRead : undefined
    if (ask.includes('未选资产')) next = toolsUsed ? undefined : ['redis_inspect_key', { assetId: assets.ssh }]
    const id = `fake_${requests.length}`
    const frame = (delta, finish_reason = null) => ({
      id, object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason }],
    })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify(frame({ role: 'assistant' }))}\n\n`)
    if (next) {
      const [name, args] = next
      res.write(`data: ${JSON.stringify(frame({
        tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      }))}\n\n`)
      res.write(`data: ${JSON.stringify(frame({}, 'tool_calls'))}\n\n`)
    } else {
      res.write(`data: ${JSON.stringify(frame({ content: '模拟模型已完成证据核对。' }))}\n\n`)
      res.write(`data: ${JSON.stringify(frame({}, 'stop'))}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  })
  return {
    server, requests, redirected: () => redirects, setAssets(value) { assets = value },
    close() {
      server.closeAllConnections()
      return new Promise(resolve => server.close(resolve))
    },
  }
}

async function result(page, method, input) {
  const response = await page.evaluate(({ method, input }) => window.codehub[method](input), { method, input })
  assert.equal(response.ok, true, JSON.stringify(response))
  return response.value
}

async function untilHistory(page, runId, kind) {
  const deadline = Date.now() + 12_000
  while (Date.now() < deadline) {
    const snapshot = await result(page, 'snapshot')
    const event = snapshot.history.find(item => item.runId === runId && item.kind === kind)
    if (event) return event
    await delay(30)
  }
  assert.fail(`未收到 ${kind} 事件，运行 ${runId}`)
}

function testDirectory(t, prefix) {
  const path = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => removeFixtureDirectory(path, prefix))
  return path
}

function removeFixtureDirectory(path, prefix) {
  assert.equal(dirname(resolve(path)), resolve(tmpdir()))
  assert.ok(basename(path).startsWith(prefix))
  rmSync(path, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
}

async function startApp(path) {
  const bundled = process.env.CODEHUB_APP_EXE
  const app = await _electron.launch({
    ...(bundled ? { executablePath: bundled } : {}),
    args: [...(bundled ? [] : [resolve('.')]), `--user-data-dir=${path}`],
    timeout: 20_000,
  })
  const page = await app.firstWindow()
  await page.getByRole('button', { name: '工作台', exact: true }).waitFor()
  return { app, page }
}

test('桌面闭环使用真实 IPC、SDK 和本机协议资产，确认和重试只执行一次', { timeout: 90_000 }, async t => {
  const redis = redisFixture()
  const ssh = sshFixture()
  const model = syntheticModel()
  const [redisPort, sshPort, modelPort] = await Promise.all([listen(redis.server), listen(ssh.server), listen(model.server)])
  t.after(() => Promise.all([redis.close(), ssh.close(), model.close()]))
  let pg
  if (process.env.CODEHUB_PG_BIN) {
    const { postgresFixture } = require('./fixtures/postgres.cjs')
    pg = await postgresFixture()
    t.after(() => pg.close())
  }
  const profilePath = mkdtempSync(join(tmpdir(), 'codehub-ui-'))
  let running
  t.after(async () => {
    if (running) await running.app.close().catch(() => {})
    removeFixtureDirectory(profilePath, 'codehub-ui-')
  })
  running = await startApp(profilePath)
  let { page } = running

  const base = { host: '127.0.0.1', environment: 'test' }
  const redisAsset = await result(page, 'saveAsset', {
    config: {
      ...base, name: '测试缓存', kind: 'redis', port: redisPort, tls: false, username: 'reader', database: 0,
      key: redis.key, valueField: 'version', writePrefix: 'test:cache:', writeUsername: 'writer',
    },
    secret: 'integration-reader-password', writeSecret: 'integration-writer-password',
  })
  const sshAsset = await result(page, 'saveAsset', {
    config: {
      ...base, name: '测试主机', kind: 'ssh', port: sshPort, username: 'reader',
      fingerprint: ssh.fingerprint, logPath: ssh.logPath,
    }, secret: ssh.clientKey,
  })
  const pgAsset = pg && await result(page, 'saveAsset', {
    config: {
      ...base, name: '测试数据库', kind: 'postgres', port: pg.port, username: pg.username,
      database: pg.database, schemaName: 'public', table: pg.table, filterColumn: pg.filterColumn,
      resultColumn: pg.resultColumn, tls: false,
    }, secret: pg.password,
  })
  const testIds = [redisAsset.id, sshAsset.id, ...(pgAsset ? [pgAsset.id] : [])]
  model.setAssets({ redis: redisAsset.id, ssh: sshAsset.id, pg: pgAsset?.id })
  for (const id of testIds) await result(page, 'testAsset', id)
  await result(page, 'saveModel', {
    baseURL: `http://127.0.0.1:${modelPort}/v1`, model: 'fixture', apiKey: 'integration-model-token',
  })
  await page.reload()
  for (const name of ['测试缓存', '测试主机', ...(pg ? ['测试数据库'] : [])]) {
    await page.getByRole('checkbox', { name: `选择资产 ${name}`, exact: true }).check()
  }
  await page.getByLabel('排障问题').fill('跨资产核对配置版本，确认后失效测试缓存')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  const approve = page.getByRole('button', { name: '确认失效', exact: true })
  await approve.waitFor()
  assert.equal(redis.applied(), 0)
  const before = await result(page, 'snapshot')
  const firstApproval = before.history.find(event => event.kind === 'approval')
  assert.equal(firstApproval.card.endpoint, `127.0.0.1:${redisPort}`)
  assert.equal(firstApproval.card.database, 0)
  await delay(8_300)
  ssh.changeVersion(2)
  await approve.click()
  await page.getByText('Redis 已确认单键失效。', { exact: true }).waitFor()
  await page.getByText('本轮已结束', { exact: true }).waitFor()
  assert.equal(redis.applied(), 1)
  const replay = await page.evaluate(id => window.codehub.decide({ id, approve: true }), firstApproval.card.id)
  assert.equal(replay.ok, false)
  const after = await result(page, 'snapshot')
  const evidence = after.history.filter(event => event.kind === 'evidence').map(event => event.evidence)
  assert.ok(evidence.some(item => item.tool === 'redis_inspect_key' && item.data.value === 1))
  assert.ok(evidence.some(item => item.tool === 'redis_inspect_key' && item.data.type === 'none'))
  assert.ok(evidence.some(item => item.tool === 'ssh_read_service_events' && item.data.events.some(event => event.version === '2')))
  if (pg) assert.ok(evidence.some(item => item.tool === 'sql_query_profile' && item.data.rows[0].value === '2'))
  const requests = JSON.stringify(model.requests)
  for (const secret of [redis.key, ssh.logPath, 'fixture-secret', 'integration-reader-password', 'integration-writer-password', 'integration-model-token']) {
    assert.ok(!requests.includes(secret), `模型请求不应包含 ${secret}`)
  }

  for (const outcome of ['rejected', 'stale', 'unknown']) {
    redis.recreate()
    redis.mode(outcome === 'unknown' ? 'lost' : 'ok')
    const { runId } = await result(page, 'start', { assetIds: [redisAsset.id], prompt: `核对 ${outcome} 后失效测试缓存` })
    const approval = await untilHistory(page, runId, 'approval')
    if (outcome === 'stale') redis.recreate()
    await result(page, 'decide', { id: approval.card.id, approve: outcome !== 'rejected' })
    await untilHistory(page, runId, 'finished')
    const completed = await result(page, 'snapshot')
    assert.ok(completed.history.some(event => event.runId === runId && event.kind === 'write' && event.status === outcome))
  }
  assert.equal(redis.applied(), 2)

  redis.mode('ok')
  redis.recreate(2)
  for (const [prompt, count] of [['测试工具预算', 8], ['尝试未选资产', 1]]) {
    const { runId } = await result(page, 'start', { assetIds: [redisAsset.id], prompt })
    const finish = await untilHistory(page, runId, 'finished')
    const snapshot = await result(page, 'snapshot')
    const reads = snapshot.history.filter(event => event.runId === runId && event.kind === 'evidence')
    assert.equal(reads.length, count, JSON.stringify({
      finish, reads: reads.map(event => event.evidence),
      model: model.requests.slice(-9).map(request => ({
        prompt: request.messages.findLast(message => message.role === 'user').content,
        tools: request.tools?.length, results: request.messages.filter(message => message.role === 'tool').length,
      })),
    }))
    if (count === 1) assert.equal(reads[0].evidence.ok, false)
  }

  const mcp = await result(page, 'setMcp', true)
  const { grant, token } = await result(page, 'addGrant', { name: '桌面测试', assetIds: [redisAsset.id] })
  if (process.env.CODEHUB_INSPECTOR_CLI) {
    const inspect = async (method, args = []) => {
      const inspected = await exec(process.execPath, [
        process.env.CODEHUB_INSPECTOR_CLI, '--cli', mcp.url, '--transport', 'http',
        '--method', method, ...args, '--header', `Authorization: Bearer ${token}`,
      ], { windowsHide: true, timeout: 15_000 })
      return inspected.stdout
    }
    assert.match(await inspect('tools/list'), /redis_inspect_key/)
    assert.match(await inspect('tools/call', ['--tool-name', 'redis_inspect_key', '--tool-arg', `assetId=${redisAsset.id}`]), /\\?"value\\?"\s*:\s*2/)
    t.diagnostic('MCP Inspector CLI 已从打包应用列举并调用已授权工具')
  }
  const client = new Client({ name: 'codehub-integration', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(mcp.url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  })
  try {
    await client.connect(transport)
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['redis_inspect_key'])
    const read = await client.callTool({ name: 'redis_inspect_key', arguments: { assetId: redisAsset.id } })
    assert.equal(read.structuredContent.data.value, 2)
    assert.equal((await client.callTool({ name: 'redis_inspect_key', arguments: { assetId: sshAsset.id } })).isError, true)
    await assert.rejects(client.callTool({ name: 'redis_invalidate_key', arguments: { assetId: redisAsset.id } }), /not found/i)
    assert.equal((await fetch(mcp.url, { method: 'POST', headers: { origin: 'https://example.invalid' } })).status, 403)
    await result(page, 'saveAsset', { id: redisAsset.id, config: { ...redisAsset.config, name: '测试缓存（已更新）' } })
    assert.deepEqual((await client.listTools()).tools, [])
    await result(page, 'revokeGrant', grant.id)
    assert.equal((await fetch(mcp.url, {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
    })).status, 401)
  } finally {
    await client.close()
  }
  await result(page, 'setMcp', false)
  await result(page, 'saveModel', {
    baseURL: `http://127.0.0.1:${modelPort}/redirect`, model: 'fixture', apiKey: 'new-fixture-token',
  })
  const redirectedRun = await result(page, 'start', { assetIds: [redisAsset.id], prompt: '测试重定向' })
  assert.equal((await untilHistory(page, redirectedRun.runId, 'finished')).status, 'failed')
  assert.equal(model.redirected(), 0)

  await running.app.close()
  running = await startApp(profilePath)
  page = running.page
  await result(page, 'testAsset', redisAsset.id)
  assert.ok((await result(page, 'snapshot')).history.some(event => event.kind === 'write' && event.status === 'succeeded'))
  const db = new DatabaseSync(join(profilePath, 'codehub.sqlite'), { readOnly: true })
  const stored = db.prepare('SELECT config, secret, writeSecret FROM assets WHERE id = ?').get(redisAsset.id)
  db.close()
  assert.ok(!JSON.stringify(stored).includes('integration-reader-password'))
  assert.ok(!JSON.stringify(stored).includes('integration-writer-password'))
})

test('启动将丢失的审批租约作废并将未结案执行标记为未知', async t => {
  const dir = testDirectory(t, 'codehub-recovery-')
  const dbPath = join(dir, 'fixture.sqlite')
  const { randomUUID } = require('node:crypto')
  const box = { seal: async value => value, open: async value => value }
  let store = new Store(dbPath, box)
  const pendingId = randomUUID()
  const executingId = randomUUID()
  const expiredId = randomUUID()
  const pendingRun = randomUUID()
  const executingRun = randomUUID()
  store.recordHistory({ runId: pendingRun, kind: 'started', prompt: 'fixture', assets: [] })
  store.recordHistory({ runId: executingRun, kind: 'started', prompt: 'fixture', assets: [] })
  store.createApproval(pendingId, pendingRun, Date.now() + 100_000)
  store.createApproval(executingId, executingRun, Date.now() + 100_000)
  store.createApproval(expiredId, pendingRun, Date.now() - 5)
  assert.equal(store.claimApproval(expiredId, Date.now()), false)
  assert.equal(store.claimApproval(executingId, Date.now()), true)
  assert.equal(store.claimApproval(executingId, Date.now()), false)
  store.close()
  store = new Store(dbPath, box)
  store.recoverInterruptedRuns()
  const history = store.history()
  assert.ok(history.some(event => event.id === pendingId && event.status === 'stale'))
  assert.ok(history.some(event => event.id === executingId && event.status === 'unknown'))
  assert.equal(history.filter(event => event.kind === 'finished').length, 2)
  assert.deepEqual(store.listAudit().map(event => event.status).sort(), ['stale', 'stale', 'unknown'])
  store.recoverInterruptedRuns()
  assert.equal(store.history().length, history.length)
  assert.equal(store.listAudit().length, 3)
  store.close()
})
