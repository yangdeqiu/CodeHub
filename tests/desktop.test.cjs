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
const { _electron, expect } = require('@playwright/test')
const { Client, StreamableHTTPClientTransport } = require('@modelcontextprotocol/client')
const { listen, redisFixture, sshFixture } = require('./fixtures/protocol.cjs')
const { Store } = require('../dist/main/store.js')
const exec = promisify(execFile)

function syntheticModel(scriptedReply) {
  const requests = []
  const probes = []
  let assets
  let redirectRequests = 0
  let redirects = 0
  const server = createServer(async (req, res) => {
    if (req.url === '/redirected/chat/completions') {
      redirects++
      res.writeHead(500).end()
      return
    }
    if (req.url === '/redirect/chat/completions') {
      redirectRequests++
      res.writeHead(307, { location: '/redirected/chat/completions' }).end()
      return
    }
    const parts = []
    for await (const part of req) parts.push(part)
    const body = JSON.parse(Buffer.concat(parts))
    requests.push(body)
    const lastUser = body.messages.findLastIndex(message => message.role === 'user')
    const ask = body.messages[lastUser].content
    const probe = ask === '请只回复 OK。'
    const maintenance = body.messages.some(message => message.role === 'system' && message.content.startsWith('CodeHub 全局记忆提取'))
    if (probe) {
      probes.push({ name: body.model, streaming: body.stream })
      if (req.headers.authorization !== 'Bearer integration-model-token') {
        res.writeHead(401, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { message: 'fixture rejected token' } }))
        return
      }
    }
    const scripted = scriptedReply?.(ask, body)
    if (scripted?.httpStatus) {
      res.writeHead(scripted.httpStatus).end()
      return
    }
    const toolsUsed = body.messages.slice(lastUser + 1).filter(message => message.role === 'tool').length
    const redisRead = ['redis_inspect_key', { assetId: assets.redis }]
    const sshRead = ['ssh_read_service_events', { assetId: assets.ssh }]
    const sqlRead = ['sql_query_profile', { ...assets.pg, value: 'fleet' }]
    const invalidate = ['redis_invalidate_key', { assetId: assets.redis }]
    const steps = probe || maintenance ? [] : ask.includes('跨资产')
      ? [...(assets.pg ? [sqlRead] : []), redisRead, sshRead, invalidate, sshRead]
      : [invalidate]
    let next = steps[toolsUsed]
    if (ask.includes('预算')) next = body.tools ? redisRead : undefined
    if (ask.includes('未选资产')) next = toolsUsed ? undefined : ['redis_inspect_key', { assetId: assets.ssh }]
    if (scripted) next = scripted.tool
    const id = `fake_${requests.length}`
    const frame = (delta, finish_reason = null) => ({
      id, object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason }],
    })
    if (scripted?.wait) await scripted.wait
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify(frame({ role: 'assistant' }))}\n\n`)
    if (next) {
      const [name, args] = next
      res.write(`data: ${JSON.stringify(frame({
        tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      }))}\n\n`)
      res.write(`data: ${JSON.stringify(frame({}, 'tool_calls'))}\n\n`)
    } else if (scripted) {
      for (const delta of scripted.deltas ?? [scripted.delta]) {
        if (delta) res.write(`data: ${JSON.stringify(frame(delta))}\n\n`)
      }
      if (scripted.waitBeforeFinish) await scripted.waitBeforeFinish
      const ending = scripted.streamError ? { error: { message: 'fixture stream error' } } : frame({}, scripted.finish ?? 'stop')
      res.write(`data: ${JSON.stringify(ending)}\n\n`)
    } else {
      res.write(`data: ${JSON.stringify(frame({ content: maintenance ? '[]' : probe ? 'OK' : '模拟模型已完成证据核对。' }))}\n\n`)
      res.write(`data: ${JSON.stringify(frame({}, 'stop'))}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  })
  return {
    server, requests, probes, redirectRequests: () => redirectRequests,
    redirected: () => redirects, setAssets(value) { assets = value },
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
    const event = (await chatHistory(page)).find(item => item.runId === runId && item.kind === kind)
    if (event) return event
    await delay(30)
  }
  assert.fail(`未收到 ${kind} 事件，运行 ${runId}`)
}

async function chatHistory(page) {
  const list = await result(page, 'listConversations', {})
  const pages = await Promise.all(list.items.map(item => result(page, 'loadConversation', { conversationId: item.id })))
  return pages.flatMap(item => item.events).sort((left, right) => left.seq - right.seq).map(item => item.event)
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
  const sqlPrompts = new Map()
  const model = syntheticModel((prompt, body) => {
    if (prompt === '测试工具预算' && body.tools && body.messages[0]?.content.startsWith('你是 CodeHub')) {
      // 每次都取得新值，才能测到预算上限，连续重复的情况由止损回归覆盖。
      redis.recreate(2 + body.messages.filter(message => message.role === 'tool').length)
    }
    const query = sqlPrompts.get(prompt)
    if (!query || !body.messages[0]?.content.startsWith('你是 CodeHub')) return
    return body.messages.some(message => message.role === 'tool')
      ? { delta: { content: 'SQL 工具证据核对完成。' } }
      : { tool: ['sql_read', query] }
  })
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
  assert.equal(await running.app.evaluate(({ app }) => app.getVersion()), require('../package.json').version)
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
  let pgAsset
  if (pg) {
    await page.getByRole('button', { name: '资产管理', exact: true }).click()
    await page.getByRole('button', { name: '添加资产', exact: true }).click()
    for (const [label, value] of [
      ['资产名称', '测试数据库'], ['主机', base.host], ['端口', String(pg.port)],
      ['用户名', pg.username], ['数据库', pg.database], ['密码', pg.password],
    ]) {
      await page.getByLabel(label, { exact: true }).fill(value)
    }
    await page.getByLabel('使用 TLS').uncheck()
    for (const label of ['Schema', '表名', '过滤字段', '结果字段']) {
      assert.equal(await page.getByLabel(label, { exact: true }).count(), 0)
    }
    await page.getByRole('button', { name: '保存资产', exact: true }).click()
    const row = page.getByRole('article', { name: '测试数据库', exact: true })
    await row.waitFor()
    pgAsset = (await result(page, 'snapshot')).assets.find(asset => asset.config.kind === 'postgres')
    assert.deepEqual(Object.keys(pgAsset.config).sort(), ['database', 'environment', 'host', 'kind', 'name', 'port', 'tls', 'username'])
    await row.getByRole('button', { name: '测试连接', exact: true }).click()
    await page.getByText('连接成功', { exact: true }).waitFor()
  }
  const testIds = [redisAsset.id, sshAsset.id, ...(pgAsset ? [pgAsset.id] : [])]
  const lookup = pgAsset && {
    assetId: pgAsset.id, table: pg.table, filterColumn: pg.filterColumn, resultColumn: pg.resultColumn,
  }
  model.setAssets({ redis: redisAsset.id, ssh: sshAsset.id, pg: lookup })
  for (const id of testIds) await result(page, 'testAsset', id)
  await page.getByRole('button', { name: '模型设置', exact: true }).click()
  const modelPage = page.getByRole('region', { name: '模型设置' })
  const apiAddress = modelPage.getByLabel('API 地址')
  const apiKey = modelPage.getByLabel('API Key')
  const probeModel = modelPage.getByRole('button', { name: '测试连接', exact: true })
  const modelAddress = `http://127.0.0.1:${modelPort}`
  await apiAddress.fill(`${modelAddress}/v1`)
  await modelPage.getByLabel('模型名称').fill('fixture')
  await apiKey.fill('invalid-fixture-token')
  await probeModel.click()
  await page.getByRole('alert').getByText('模型认证失败，请检查 API Key 和模型权限').waitFor()
  await apiKey.fill('integration-model-token')
  await probeModel.click()
  await page.getByRole('status').getByText('模型连接成功，已收到回复。').waitFor()
  assert.equal((await result(page, 'snapshot')).model, null)

  await modelPage.getByRole('button', { name: '保存模型', exact: true }).click()
  await page.getByRole('status').getByText('模型设置已保存。').waitFor()
  assert.equal(await apiKey.inputValue(), '')
  await apiAddress.fill(`${modelAddress}/v1/`)
  await probeModel.click()
  await page.getByRole('status').getByText('模型连接成功，已收到回复。').waitFor()
  assert.deepEqual(model.probes, Array.from({ length: 3 }, () => ({ name: 'fixture', streaming: true })))
  await apiAddress.fill(`${modelAddress}/redirect`)
  await probeModel.click()
  await page.getByRole('alert').getByText('请为此模型地址输入 API Key').waitFor()
  assert.equal(model.redirectRequests(), 0)
  await apiKey.fill('redirect-test-token')
  await probeModel.click()
  await page.getByRole('alert').getByText('模型连接失败，请检查网络、API 地址和服务状态').waitFor()
  assert.equal(model.redirectRequests(), 1)
  assert.equal(model.redirected(), 0)
  assert.equal((await result(page, 'snapshot')).model.baseURL, `${modelAddress}/v1`)
  await page.reload()
  for (const name of ['测试缓存', '测试主机', ...(pg ? ['测试数据库'] : [])]) {
    await page.getByRole('checkbox', { name: `选择资产 ${name}`, exact: true }).check()
  }
  await page.getByLabel('排障问题').fill('跨资产核对配置版本，确认后失效测试缓存')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  const approve = page.getByRole('button', { name: '确认失效', exact: true })
  await approve.waitFor()
  assert.equal(redis.applied(), 0)
  const firstApproval = (await chatHistory(page)).find(event => event.kind === 'approval')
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
  const evidence = (await chatHistory(page)).filter(event => event.kind === 'evidence').map(event => event.evidence)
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
    assert.ok((await chatHistory(page)).some(event => event.runId === runId && event.kind === 'write' && event.status === outcome))
  }
  assert.equal(redis.applied(), 2)

  redis.mode('ok')
  redis.recreate(2)
  for (const [prompt, count] of [['测试工具预算', 8], ['尝试未选资产', 1]]) {
    const { runId } = await result(page, 'start', { assetIds: [redisAsset.id], prompt })
    const finish = await untilHistory(page, runId, 'finished')
    const reads = (await chatHistory(page)).filter(event => event.runId === runId && event.kind === 'evidence')
    assert.equal(reads.length, count, JSON.stringify({
      finish, reads: reads.map(event => event.evidence),
      model: model.requests.slice(-9).map(request => ({
        prompt: request.messages.findLast(message => message.role === 'user').content,
        tools: request.tools?.length, results: request.messages.filter(message => message.role === 'tool').length,
      })),
    }))
    if (count === 1) assert.equal(reads[0].evidence.ok, false)
  }
  redis.recreate(2)

  const workbenchRequests = prompt => model.requests.filter(request =>
    request.messages[0]?.content.startsWith('你是 CodeHub')
    && request.messages.findLast(message => message.role === 'user').content === prompt)
  const budgetRequests = workbenchRequests('测试工具预算')
  assert.ok(budgetRequests[0].tools.every(tool => tool.function.name !== 'sql_read'))
  const readBudget = request => JSON.parse(/^本轮资源：(.*)$/mu.exec(request.messages[0].content)[1])
  assert.deepEqual(readBudget(budgetRequests[0]), {
    remainingToolCalls: 8, remainingModelSteps: 10, remainingModelRequests: 18, finalReplyReserved: true,
  })
  const finalBudget = budgetRequests.at(-1)
  assert.equal(finalBudget.tools, undefined)
  assert.equal(readBudget(finalBudget).remainingToolCalls, 0)
  if (pgAsset) {
    async function runQuery(prompt, query) {
      sqlPrompts.set(prompt, query)
      const { runId } = await result(page, 'start', { assetIds: [pgAsset.id], prompt })
      assert.equal((await untilHistory(page, runId, 'finished')).status, 'completed')
      const reads = (await chatHistory(page)).filter(event => event.runId === runId && event.kind === 'evidence')
      assert.equal(reads.length, 1)
      assert.equal(reads[0].evidence.tool, 'sql_read')
      const requests = workbenchRequests(prompt)
      assert.ok(requests[0].tools.some(tool => tool.function.name === 'sql_read'))
      assert.ok(requests[1].messages.some(message => message.role === 'tool'))
      return reads[0].evidence
    }

    const countSql = 'SELECT COUNT(*) AS table_count FROM information_schema.tables WHERE table_schema = $1 AND table_type = $2'
    const count = await runQuery('查询已选数据库 public 表数量', { assetId: pgAsset.id, sql: countSql, params: ['public', 'BASE TABLE'] })
    assert.equal(count.ok, true, JSON.stringify(count.data))
    assert.deepEqual(count.data.columns, ['table_count'])
    assert.equal(String(count.data.rows[0][0]), '1')
    assert.equal(count.data.truncated, false)

    const rankingSql = [
      'SELECT n.nspname AS schema_name, c.relname AS table_name, pg_catalog.pg_total_relation_size(c.oid) AS total_bytes',
      'FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace',
      "WHERE c.relkind = 'r' AND n.nspname IN ('public', 'ops', 'pg_catalog')",
      'ORDER BY total_bytes DESC, schema_name, table_name LIMIT 3',
    ].join(' ')
    const ranking = await runQuery('查询已选数据库最大的三个表', { assetId: pgAsset.id, sql: rankingSql, params: [] })
    assert.equal(ranking.ok, true, JSON.stringify(ranking.data))
    assert.deepEqual(ranking.data.columns, ['schema_name', 'table_name', 'total_bytes'])
    assert.equal(ranking.data.rows.length, 3)
    assert.ok(ranking.data.rows.every((row, i, rows) => i === 0 || BigInt(rows[i - 1][2]) >= BigInt(row[2])))

    const other = await result(page, 'saveAsset', { config: { ...pgAsset.config, name: '本轮未选的数据库' }, secret: pg.password })
    const blocked = await runQuery('尝试通用 SQL 查询本轮未选数据库', {
      assetId: other.id, sql: countSql, params: ['public', 'BASE TABLE'],
    })
    assert.equal(blocked.ok, false)
    assert.match(blocked.data.error, /资产不在此次授权范围内/)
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
  if (lookup) {
    const { token: sqlToken } = await result(page, 'addGrant', { name: '数据库只读测试', assetIds: [pgAsset.id] })
    const sqlClient = new Client({ name: 'codehub-sql-integration', version: '1.0.0' })
    try {
      await sqlClient.connect(new StreamableHTTPClientTransport(new URL(mcp.url), {
        requestInit: { headers: { authorization: `Bearer ${sqlToken}` } },
      }))
      assert.deepEqual((await sqlClient.listTools()).tools.map(tool => tool.name), ['sql_query_profile'])
      await assert.rejects(sqlClient.callTool({
        name: 'sql_read', arguments: { assetId: pgAsset.id, sql: 'SELECT 1', params: [] },
      }), /not found/i)
      const call = args => sqlClient.callTool({ name: 'sql_query_profile', arguments: args })
      const read = await call({ ...lookup, value: 'fleet' })
      assert.deepEqual(read.structuredContent.data.rows, [{ value: '2' }])
      const releaseLookup = {
        assetId: pgAsset.id, schemaName: 'ops', table: 'release_checks', filterColumn: 'service',
        resultColumn: 'status', value: 'fleet',
      }
      const otherTable = await call(releaseLookup)
      assert.deepEqual(otherTable.structuredContent.data.rows, [{ value: 'healthy' }])
      const many = await call({ ...releaseLookup, value: 'more-than-100' })
      assert.equal(many.structuredContent.data.rows.length, 150)
      assert.equal(many.structuredContent.data.truncated, false)
      assert.equal((await call({ ...lookup, value: 'fleet', database: 'outside_scope' })).isError, true)
    } finally {
      await sqlClient.close()
    }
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
  assert.ok((await chatHistory(page)).some(event => event.kind === 'write' && event.status === 'succeeded'))
  const db = new DatabaseSync(join(profilePath, 'codehub.sqlite'), { readOnly: true })
  const stored = db.prepare('SELECT config, secret, writeSecret FROM assets WHERE id = ?').get(redisAsset.id)
  db.close()
  assert.ok(!JSON.stringify(stored).includes('integration-reader-password'))
  assert.ok(!JSON.stringify(stored).includes('integration-writer-password'))
})

test('桌面澄清建议仅在明确等候材料时出现，Tab 只填草稿', { timeout: 35_000 }, async t => {
  const request = '请贴出完整的 SQL 原文。'
  const draft = '请评估下面这条 SQL 的性能：'
  const reply = `没有收到要评估的查询。${request}`
  const answered = '已收到查询，这条语句直接返回常量。'
  const errorRequest = '请贴出部署失败时的报错。'
  const errorDraft = '请帮我定位下面这条部署报错：'
  const frameMarker = '[[CODEHUB_USER_INPUT]]'
  const frame = (quote, text) => `${frameMarker}${JSON.stringify({ request: quote, draft: text })}`
  const releaseReply = Promise.withResolvers()
  let metadataOnlyAttempts = 0
  const model = syntheticModel((prompt, body) => {
    if (!body.messages[0]?.content.startsWith('你是 CodeHub')) return
    if (prompt.endsWith('这个 SQL 会有性能问题吗？')) {
      const suffix = frame(request, draft)
      return {
        deltas: [reply, `\n${suffix.slice(0, 4)}`, suffix.slice(4, 24), `${suffix.slice(24)}\n`]
          .map(content => ({ content })),
        waitBeforeFinish: releaseReply.promise,
      }
    }
    if (prompt.endsWith('这条查询兼容吗？')) {
      return { delta: { content: `当前版本支持这条查询。\n${frame(request, draft)}` } }
    }
    if (prompt.endsWith('帮我解释输出为空的原因')) {
      metadataOnlyAttempts += 1
      if (metadataOnlyAttempts === 1) return { delta: { content: frame(request, draft) } }
      if (metadataOnlyAttempts === 2) return { delta: { content: '[[CODEH' } }
      return { delta: { content: '空结果说明没有数据匹配。' } }
    }
    if (prompt.endsWith('帮我排查这次部署失败')) {
      return { delta: { content: `${errorRequest}\n${frame(errorRequest, errorDraft)}` } }
    }
    return { delta: { content: answered } }
  })
  model.setAssets({})
  const port = await listen(model.server)
  const profilePath = mkdtempSync(join(tmpdir(), 'codehub-input-suggestion-'))
  let running
  t.after(async () => {
    releaseReply.resolve()
    await running?.app.close().catch(() => {})
    await model.close()
    removeFixtureDirectory(profilePath, 'codehub-input-suggestion-')
  })
  running = await startApp(profilePath)
  const { page } = running
  const assets = await Promise.all(['澄清测试主库', '澄清测试辅库'].map((name, index) => result(page, 'saveAsset', {
    config: {
      kind: 'postgres', name, environment: 'test', host: '127.0.0.1', port: 5500 + index,
      username: 'reader', database: 'fixture', tls: false,
    },
    secret: 'fixture-password',
  })))
  await result(page, 'saveModel', { baseURL: `http://127.0.0.1:${port}/v1`, model: 'fixture', apiKey: 'fixture-model-key' })
  await page.reload()

  const assetIds = assets.map(asset => asset.id)
  const scope = assets.map(({ id, revision }) => ({ id, revision }))
  const foreground = () => model.requests.filter(body => body.messages[0]?.content.startsWith('你是 CodeHub'))
  const first = await result(page, 'start', { assetIds, prompt: '这个 SQL 会有性能问题吗？' })
  const { runId, conversationId } = first
  const turn = page.locator(`[data-run-id="${runId}"]`)
  try {
    await page.locator(`[data-conversation-id="${conversationId}"]`).click()
    await expect(turn.getByText(reply, { exact: true })).toBeVisible()
    await expect(turn).not.toContainText('CODEHUB_USER_INPUT')
    await expect(page.getByText('按 Tab 采纳', { exact: true })).toHaveCount(0)
  } finally {
    releaseReply.resolve()
  }

  const completed = await untilHistory(page, runId, 'finished')
  assert.equal(completed.status, 'completed')
  assert.deepEqual(completed.suggestedInput, { text: draft, assets: scope })
  const events = (await result(page, 'loadConversation', { conversationId })).events.map(update => update.event)
  assert.equal(events.filter(event => event.kind === 'text').map(event => event.delta).join('').trim(), reply)
  const db = new DatabaseSync(join(profilePath, 'codehub.sqlite'), { readOnly: true })
  try {
    const stored = db.prepare('SELECT answer FROM chat_turns WHERE run_id = ?').get(runId)
    assert.equal(stored.answer.trim(), reply)
  } finally {
    db.close()
  }

  const composer = page.getByRole('textbox', { name: '排障问题' })
  const secondary = page.getByRole('checkbox', { name: '选择资产 澄清测试辅库', exact: true })
  await expect(composer).toHaveAttribute('placeholder', draft)
  await expect(page.getByText('按 Tab 采纳', { exact: true })).toBeVisible()
  await secondary.uncheck()
  await expect(composer).toHaveAttribute('placeholder', '输入排障问题')
  await secondary.check()
  await expect(composer).toHaveAttribute('placeholder', draft)
  await composer.press('Tab')
  await expect(composer).toHaveValue(draft)
  assert.equal(foreground().length, 1)
  assert.ok(foreground()[0].messages[0].content.includes(frameMarker))
  assert.equal((await chatHistory(page)).filter(event => event.kind === 'started').length, 1)

  await composer.fill(`${draft}\nSELECT 1`)
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.locator('.chat-turn').last().getByText(answered, { exact: true })).toBeVisible()
  await expect(composer).toHaveAttribute('placeholder', '输入排障问题')
  assert.equal(foreground().length, 2)

  for (const [prompt, visibleReply] of [
    ['这条查询兼容吗？', '当前版本支持这条查询。'],
    ['帮我解释输出为空的原因', '空结果说明没有数据匹配。'],
  ]) {
    const current = await result(page, 'start', { assetIds, conversationId, prompt })
    const finish = await untilHistory(page, current.runId, 'finished')
    assert.equal(finish.status, 'completed')
    assert.equal(finish.suggestedInput, undefined)
    await expect(page.locator(`[data-run-id="${current.runId}"]`).getByText(visibleReply, { exact: true })).toBeVisible()
    await expect(composer).toHaveAttribute('placeholder', '输入排障问题')
  }
  assert.equal(foreground().length, 6)

  const errorCase = await result(page, 'start', { assetIds, conversationId, prompt: '帮我排查这次部署失败' })
  const errorFinished = await untilHistory(page, errorCase.runId, 'finished')
  assert.deepEqual(errorFinished.suggestedInput, { text: errorDraft, assets: scope })
  await expect(composer).toHaveAttribute('placeholder', errorDraft)
})

test('桌面直接统计 PostgreSQL 用户表总数，分区按父表计且遵守账号可见范围', {
  skip: !process.env.CODEHUB_PG_BIN && '设置 CODEHUB_PG_BIN 以启动独立测试集群',
  timeout: 45_000,
}, async t => {
  const { postgresFixture } = require('./fixtures/postgres.cjs')
  const pg = await postgresFixture()
  const profile = mkdtempSync(join(tmpdir(), 'codehub-table-count-'))
  let running
  const ranking = '数据量最大的3张表是哪些?'
  const suggestedText = '按磁盘占用查 public 下最大的 3 张表'
  const model = syntheticModel((prompt, request) => {
    if (!request.messages[0]?.content.startsWith('你是 CodeHub')) return
    return { delta: { content: prompt.endsWith(ranking) ? '请确认按实际行数还是磁盘占用排名。' : '已收到磁盘占用排行问题。' } }
  })
  model.setAssets({})
  const foreground = () => model.requests.filter(request => request.messages[0]?.content.startsWith('你是 CodeHub'))
  t.after(async () => {
    await running?.app.close().catch(() => {})
    await model.close()
    await pg.close()
    removeFixtureDirectory(profile, 'codehub-table-count-')
  })
  await pg.runAdminSql(`
    CREATE TABLE ops.events (id int) PARTITION BY RANGE (id);
    CREATE TABLE ops.events_1 PARTITION OF ops.events FOR VALUES FROM (0) TO (10);
    CREATE TABLE ops.events_2 PARTITION OF ops.events FOR VALUES FROM (10) TO (20);
    CREATE TABLE ops.hidden_table (id int);
    CREATE VIEW ops.visible_view AS SELECT 1 AS id;
    GRANT SELECT ON ops.events, ops.events_1, ops.events_2, ops.visible_view TO ${pg.username};
  `)
  const port = await listen(model.server)
  running = await startApp(profile)
  const { page } = running
  const asset = await result(page, 'saveAsset', {
    config: {
      kind: 'postgres', name: '目录统计夹具', environment: 'test', host: '127.0.0.1', port: pg.port,
      username: pg.username, database: pg.database, tls: false,
    },
    secret: pg.password,
  })
  await result(page, 'saveModel', { baseURL: `http://127.0.0.1:${port}/v1`, model: 'fixture', apiKey: 'fixture-count-key' })
  await page.reload()
  let standaloneConversation
  for (const [prompt, count] of [['我当前有多少个表', 3], ['ops 下有多少张表？', 2], ['public 下有多少张表', 1]]) {
    const { runId, conversationId } = await result(page, 'start', { assetIds: [asset.id], prompt })
    standaloneConversation = conversationId
    const finished = await untilHistory(page, runId, 'finished')
    const events = (await chatHistory(page)).filter(event => event.runId === runId)
    const reads = events.filter(event => event.kind === 'evidence')
    assert.equal(finished.status, 'completed', JSON.stringify({ finished, reads }))
    assert.equal(reads.length, 1)
    assert.equal(reads[0].evidence.ok, true)
    assert.equal(Number(reads[0].evidence.data.rows[0][0]), count)
    assert.ok(events.some(event => event.kind === 'text' && event.delta.includes(`共有 ${count} 张可见的用户表`)))
    assert.equal(finished.suggestedInput, undefined)
  }
  assert.equal(model.requests.length, 0)

  const composer = page.getByRole('textbox', { name: '排障问题' })
  const open = id => page.locator(`[data-conversation-id="${id}"]`).click()
  const send = page.getByRole('button', { name: '发送', exact: true })
  const openRanking = await result(page, 'start', { assetIds: [asset.id], prompt: ranking })
  await untilHistory(page, openRanking.runId, 'finished')
  const { conversationId } = openRanking
  const countRun = await result(page, 'start', { conversationId, assetIds: [asset.id], prompt: 'public 下有多少张表' })
  const countFinished = await untilHistory(page, countRun.runId, 'finished')
  assert.equal(countFinished.status, 'completed')
  assert.deepEqual(countFinished.suggestedInput, { text: suggestedText, assetId: asset.id, assetRevision: asset.revision })
  assert.equal(foreground().length, 1)

  await open(conversationId)
  await expect(composer).toHaveAttribute('placeholder', suggestedText)
  await expect(page.getByText('按 Tab 采纳', { exact: true })).toBeVisible()
  const selectedAsset = page.getByRole('checkbox', { name: '选择资产 目录统计夹具', exact: true })
  await selectedAsset.uncheck()
  await expect(composer).toHaveAttribute('placeholder', '输入排障问题')
  await selectedAsset.check()
  await expect(composer).toHaveAttribute('placeholder', suggestedText)
  await open(standaloneConversation)
  await expect(composer).toHaveAttribute('placeholder', '输入排障问题')
  await composer.press('Tab')
  await expect(composer).not.toBeFocused()
  await expect(composer).toHaveValue('')

  await open(conversationId)
  await expect(composer).toHaveAttribute('placeholder', suggestedText)
  await composer.press('Shift+Tab')
  await expect(composer).not.toBeFocused()
  await expect(composer).toHaveValue('')
  await composer.fill('我自己输入的问题')
  await composer.press('Tab')
  await expect(composer).not.toBeFocused()
  await expect(composer).toHaveValue('我自己输入的问题')
  await composer.fill('')
  await composer.press('Tab')
  await expect(composer).toBeFocused()
  await expect(composer).toHaveValue(suggestedText)
  await expect(send).toBeEnabled()
  const events = (await result(page, 'loadConversation', { conversationId })).events.map(update => update.event)
  assert.equal(events.filter(event => event.kind === 'started').length, 2)
  assert.equal(foreground().length, 1)

  await send.click()
  await expect(page.locator('.chat-turn').last().getByText('已收到磁盘占用排行问题。')).toBeVisible()
  await expect(composer).toHaveAttribute('placeholder', '输入排障问题')
  assert.equal(foreground().length, 2)
})

test('桌面回归在预算内核对全库精确排行，缺一张表时显示未完成', {
  skip: !process.env.CODEHUB_PG_BIN && '设置 CODEHUB_PG_BIN 以启动独立测试集群',
  timeout: 60_000,
}, async t => {
  const { postgresFixture } = require('./fixtures/postgres.cjs')
  const pg = await postgresFixture()
  t.after(() => pg.close())
  const database = 'codehub_ranking'
  await pg.runAdminSql('CREATE DATABASE ' + database)
  const quantity = 135
  const ddl = []
  for (let index = 1; index <= quantity; index += 1) {
    const name = 'public.rank_' + String(index).padStart(3, '0')
    const rows = index >= quantity - 2 ? index : index % 5
    ddl.push('CREATE TABLE ' + name + ' (n integer)')
    ddl.push('INSERT INTO ' + name + ' SELECT n FROM generate_series(1, ' + rows + ') AS n')
  }
  ddl.push('GRANT SELECT ON ALL TABLES IN SCHEMA public TO ' + pg.username)
  await pg.runAdminSql(ddl.join('; '), database)

  const first = '数据量最大的3张表是哪些?'
  const exact = '你不可以直接count每张表吗？'
  const unverified = '伪造的精确排行：fake_table 第一。'
  const model = syntheticModel((prompt, request) => {
    if (!request.messages[0]?.content.startsWith('你是 CodeHub')) return
    return { delta: { content: prompt.endsWith(first) ? '请确认你要按实际行数还是磁盘占用排名。' : unverified } }
  })
  model.setAssets({})
  const modelPort = await listen(model.server)
  t.after(() => model.close())

  const profilePath = mkdtempSync(join(tmpdir(), 'codehub-ranking-ui-'))
  let running
  t.after(async () => {
    if (running) await running.app.close().catch(() => {})
    removeFixtureDirectory(profilePath, 'codehub-ranking-ui-')
  })
  running = await startApp(profilePath)
  const { page } = running
  await result(page, 'saveModel', {
    baseURL: 'http://127.0.0.1:' + modelPort + '/v1', model: 'fixture', apiKey: 'integration-model-token',
  })
  const asset = await result(page, 'saveAsset', {
    config: {
      name: '排行测试库', kind: 'postgres', environment: 'test', host: '127.0.0.1', port: pg.port,
      tls: false, username: pg.username, database,
    },
    secret: pg.password,
  })
  const assetIds = [asset.id]
  const opened = await result(page, 'start', { assetIds, prompt: first })
  await untilHistory(page, opened.runId, 'finished')
  const { conversationId } = opened

  async function runRanking(prompt) {
    const { runId } = await result(page, 'start', { assetIds, conversationId, prompt })
    const finished = await untilHistory(page, runId, 'finished')
    const events = (await chatHistory(page)).filter(event => event.runId === runId)
    return {
      finished,
      answer: events.filter(event => event.kind === 'text').map(event => event.delta).join(''),
      evidence: events.find(event => event.kind === 'evidence')?.evidence,
    }
  }

  const complete = await runRanking(exact)
  assert.deepEqual({
    status: complete.finished.status, tool: complete.evidence?.tool, kind: complete.evidence?.data.kind,
    modelClaim: complete.answer.includes(unverified),
  }, { status: 'completed', tool: 'postgres_rank_tables', kind: 'complete', modelClaim: false })
  assert.equal(complete.evidence.ok, true)
  assert.equal(complete.evidence.data.expected, quantity)
  assert.ok(complete.evidence.data.queries <= 8)
  assert.deepEqual(complete.evidence.data.top, [
    { schema: 'public', table: 'rank_135', rows: '135' },
    { schema: 'public', table: 'rank_134', rows: '134' },
    { schema: 'public', table: 'rank_133', rows: '133' },
  ])
  assert.match(complete.answer, /rank_135/)

  await pg.runAdminSql('REVOKE SELECT ON public.rank_135 FROM ' + pg.username, database)
  const partial = await runRanking('继续')
  assert.equal(partial.finished.status, 'failed')
  assert.equal(partial.evidence.tool, 'postgres_rank_tables')
  assert.equal(partial.evidence.ok, false)
  assert.equal(partial.evidence.data.kind, 'incomplete')
  assert.equal(partial.evidence.data.expected, quantity)
  assert.equal(partial.evidence.data.top, undefined)
  assert.doesNotMatch(partial.answer, /fake_table/)
  assert.match(partial.answer + (partial.finished.message ?? ''), /未完成|权限/)

  await result(page, 'saveAsset', { id: asset.id, config: { ...asset.config, name: '改名后的排行测试库' } })
  const changed = await runRanking('继续')
  assert.equal(changed.evidence, undefined)
  assert.match(changed.answer, /资产或版本与前一轮不同/)
})

test('桌面回归等待完整答复并限制模型请求次数', { timeout: 40_000 }, async t => {
  const redis = redisFixture()
  const scripts = new Map()
  function script(prompt, reply) {
    const requests = []
    scripts.set(prompt, body => {
      requests.push(body)
      return reply(requests.length)
    })
    return requests
  }

  const model = syntheticModel((prompt, body) => {
    if (body.messages[0].content.startsWith('你是 CodeHub')) return scripts.get(prompt)?.(body)
  })
  const retryStarted = Promise.withResolvers()
  const releaseReply = Promise.withResolvers()
  const question = '检查测试缓存的版本'
  const answer = '测试缓存的版本是 1。'
  const [redisPort, modelPort] = await Promise.all([listen(redis.server), listen(model.server)])
  t.after(() => {
    releaseReply.resolve()
    return Promise.all([redis.close(), model.close()])
  })

  const profilePath = mkdtempSync(join(tmpdir(), 'codehub-answer-ui-'))
  let running
  t.after(async () => {
    if (running) await running.app.close().catch(() => {})
    removeFixtureDirectory(profilePath, 'codehub-answer-ui-')
  })
  running = await startApp(profilePath)
  const { page } = running
  const asset = await result(page, 'saveAsset', {
    config: {
      name: '答复测试缓存', kind: 'redis', environment: 'test', host: '127.0.0.1', port: redisPort,
      tls: false, username: 'reader', database: 0, key: redis.key, valueField: 'version',
      writePrefix: '', writeUsername: '',
    },
    secret: 'integration-reader-password',
  })
  const assetId = asset.id
  model.setAssets({ redis: assetId })
  const read = { tool: ['redis_inspect_key', { assetId }] }
  const fullReply = { delta: { content: answer } }
  const requests = script(question, step => {
    if (step === 1) return read
    if (step === 2) return {}
    retryStarted.resolve()
    return { ...fullReply, wait: releaseReply.promise }
  })
  await result(page, 'saveModel', {
    baseURL: `http://127.0.0.1:${modelPort}/v1`, model: 'fixture', apiKey: 'integration-model-token',
  })
  await page.reload()
  await page.getByRole('checkbox', { name: '选择资产 答复测试缓存', exact: true }).check()
  await page.getByLabel('排障问题').fill(question)
  await page.getByRole('button', { name: '发送', exact: true }).click()
  const turn = page.locator('.chat-turn').filter({ hasText: question })
  const completed = turn.getByText('本轮已结束', { exact: true })
  await turn.locator('.evidence-status').filter({ hasText: /^成功/ }).waitFor()
  assert.equal(await Promise.race([
    retryStarted.promise.then(() => '请求补答'),
    completed.waitFor({ timeout: 10_000 }).then(() => '空回复后显示本轮已结束'),
  ]), '请求补答')
  await page.getByRole('button', { name: '取消运行', exact: true }).waitFor()
  assert.equal(await completed.count(), 0)
  assert.equal(requests[2].tools, undefined)
  assert.equal(requests[2].messages.filter(message => message.role === 'tool').length, 1)
  releaseReply.resolve()
  await turn.getByText(answer, { exact: true }).waitFor()
  await completed.waitFor()
  assert.equal(await turn.locator('.evidence').count(), 1)
  assert.equal(requests.length, 3)

  await t.test('读到证据后模型在第五次重试恢复，保留证据且不重复执行工具', async () => {
    const prompt = '读取缓存后模型短暂不可用'
    const attempts = script(prompt, step => {
      if (step === 1) return read
      return step <= 6 ? { httpStatus: 503 } : fullReply
    })
    const { runId } = await result(page, 'start', { assetIds: [assetId], prompt })
    assert.equal((await untilHistory(page, runId, 'finished')).status, 'completed')
    assert.equal(attempts.length, 7)
    const entries = (await chatHistory(page)).filter(event => event.runId === runId)
    const [evidence] = entries.filter(event => event.kind === 'evidence')
    assert.equal(entries.filter(event => event.kind === 'tool').length, 1)
    assert.equal(entries.filter(event => event.kind === 'evidence').length, 1)
    assert.equal(evidence.evidence.ok, true)
    const sentEvidence = attempts[1].messages.filter(message => message.role === 'tool')
    assert.equal(sentEvidence.length, 1)
    assert.ok(sentEvidence[0].content.includes(evidence.evidence.id))
    for (const attempt of attempts.slice(2)) {
      assert.deepEqual(attempt.messages.filter(message => message.role === 'tool'), sentEvidence)
    }
    assert.ok(entries.some(event => event.kind === 'text' && event.delta === answer))
  })

  await t.test('格式无效的工具请求只写回一条结果', async () => {
    const prompt = '模型生成了无效的资产参数'
    const attempts = script(prompt, step => step === 1
      ? { tool: ['redis_inspect_key', { assetId: 'invalid-uuid' }] }
      : fullReply)
    const { runId } = await result(page, 'start', { assetIds: [assetId], prompt })
    assert.equal((await untilHistory(page, runId, 'finished')).status, 'completed')
    assert.equal(attempts.length, 2)
    const messages = attempts[1].messages
    const [toolCall] = messages.find(message => message.role === 'assistant' && message.tool_calls).tool_calls
    assert.equal(messages.filter(message => message.role === 'tool' && message.tool_call_id === toolCall.id).length, 1)
  })

  await t.test('流式回复报错后重新回答，半截文本和最终答复分开保存', async () => {
    const prompt = '模型输出中途报错'
    const partial = '这是中断前的回复片段。'
    const attempts = script(prompt, step => step === 1 ? { delta: { content: partial }, streamError: true } : fullReply)
    const { runId } = await result(page, 'start', { assetIds: [assetId], prompt })
    assert.equal((await untilHistory(page, runId, 'finished')).status, 'completed')
    assert.equal(attempts.length, 2)
    const texts = (await chatHistory(page)).filter(event => event.runId === runId && event.kind === 'text')
    assert.deepEqual(texts.map(event => event.delta), [partial, answer])
    assert.notEqual(texts[0].step, texts[1].step)
    const db = new DatabaseSync(join(profilePath, 'codehub.sqlite'), { readOnly: true })
    try {
      assert.equal(db.prepare('SELECT answer FROM chat_turns WHERE run_id = ?').get(runId).answer, answer)
    } finally {
      db.close()
    }
  })

  const limitMessage = '已达到 10 次模型请求上限，未生成完整答复'
  const partialText = '查到了，但结论还缺'
  for (const [prompt, reply, count, status] of [
    ['继续处理只有推理的回复', step => step === 1 ? { delta: { reasoning_content: '需要分析' } } : fullReply, 2, 'completed'],
    ['继续处理被截断的正文', step => step === 1 ? { delta: { content: partialText }, finish: 'length' } : fullReply, 2, 'completed'],
    ['第十次模型请求正常答复', step => step < 10 ? {} : fullReply, 10, 'completed'],
    ['用完十次只有证据没有完整答复', step => {
      if (step === 1 || step === 3) return read
      return { delta: { content: ' ' } }
    }, 10, 'paused'],
    ['用完十次且没有可保留的证据', () => ({}), 10, 'failed'],
    ['模型服务持续返回错误', () => ({ httpStatus: 503 }), 6, 'failed'],
    ['模型明确过滤内容', () => ({ finish: 'content_filter' }), 1, 'failed'],
  ]) {
    await t.test(prompt, async () => {
      const attempts = script(prompt, reply)
      const { runId } = await result(page, 'start', { assetIds: [assetId], prompt })
      const finished = await untilHistory(page, runId, 'finished')
      assert.equal(finished.status, status)
      assert.equal(attempts.length, count)
      if (count === 10) assert.equal(attempts[9].tools, undefined)
      if (status === 'failed' && count === 10) {
        assert.ok(finished.message.includes(limitMessage))
      }
      if (status === 'paused') {
        assert.match(finished.message, /已保留 1 项证据/)
        const evidence = (await chatHistory(page)).filter(event => event.runId === runId && event.kind === 'evidence')
        assert.equal(evidence.length, 1)
        assert.equal(evidence[0].evidence.ok, true)
        assert.equal(attempts[2].tools, undefined)
      }
      if (count === 2) {
        assert.ok(attempts[1].tools.some(tool => tool.function.name === 'redis_inspect_key'))
      }
      if (count === 6) assert.equal(finished.message, '模型调用失败，请检查地址、模型和工具调用支持')
      const db = new DatabaseSync(join(profilePath, 'codehub.sqlite'), { readOnly: true })
      try {
        assert.equal(db.prepare('SELECT answer FROM chat_turns WHERE run_id = ?').get(runId).answer, status === 'completed' ? answer : '')
      } finally {
        db.close()
      }
    })
  }

  await t.test('取消正在执行的失败重试', async () => {
    const prompt = '取消测试中的模型重试'
    const retry = Promise.withResolvers()
    const reply = Promise.withResolvers()
    const attempts = script(prompt, step => {
      if (step === 1) return { httpStatus: 503 }
      retry.resolve()
      return { ...fullReply, wait: reply.promise }
    })
    try {
      const { runId } = await result(page, 'start', { assetIds: [assetId], prompt })
      const finished = untilHistory(page, runId, 'finished')
      assert.equal(await Promise.race([retry.promise.then(() => '重试中'), finished.then(event => event.status)]), '重试中')
      await result(page, 'stop', runId)
      assert.equal((await finished).status, 'cancelled')
      assert.equal(attempts.length, 2)
    } finally {
      reply.resolve()
    }
  })

  await t.test('取消正在等待的补答', async () => {
    const prompt = '取消测试中的补答'
    const waiting = Promise.withResolvers()
    const reply = Promise.withResolvers()
    const attempts = script(prompt, step => {
      if (step === 1) return {}
      waiting.resolve()
      return { ...fullReply, wait: reply.promise }
    })
    try {
      const { runId } = await result(page, 'start', { assetIds: [assetId], prompt })
      const finished = untilHistory(page, runId, 'finished')
      assert.equal(await Promise.race([waiting.promise.then(() => '补答中'), finished.then(event => event.status)]), '补答中')
      await result(page, 'stop', runId)
      assert.equal((await finished).status, 'cancelled')
      assert.equal(attempts.length, 2)
    } finally {
      reply.resolve()
    }
  })
})

test('旧 SQL 资产保留凭据，旧 MCP 授权需单独重新授权数据库', async t => {
  const prefix = 'codehub-sql-scope-'
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const dbPath = join(dir, 'fixture.sqlite')
  const box = { seal: async value => value, open: async value => value }
  const store = new Store(dbPath, box)
  t.after(() => {
    store.close()
    removeFixtureDirectory(dir, prefix)
  })
  const base = { name: 'fixture', environment: 'test', host: '127.0.0.1', tls: false }
  const sql = await store.saveAsset({
    config: { ...base, kind: 'postgres', port: 5432, username: 'reader', database: 'fixture' }, secret: 'fixture-password',
  })
  const redis = await store.saveAsset({
    config: { ...base, kind: 'redis', port: 6379, username: '', database: 0, key: 'cache', valueField: 'version', writePrefix: '', writeUsername: '' },
  })
  const { grant, token } = store.createGrant({ name: '旧客户端', assetIds: [sql.id, redis.id] })
  const db = new DatabaseSync(dbPath)
  try {
    db.prepare('UPDATE assets SET config = ? WHERE id = ?').run(JSON.stringify({
      ...sql.config, schemaName: 'public', table: 'releases', filterColumn: 'service', resultColumn: 'version',
    }), sql.id)
    db.prepare('UPDATE grants SET assets = ? WHERE id = ?').run(JSON.stringify([
      { id: sql.id, revision: sql.revision }, { id: redis.id, revision: redis.revision },
    ]), grant.id)
  } finally {
    db.close()
  }
  const loaded = store.getAsset(sql.id)
  assert.deepEqual(loaded, sql)
  assert.equal((await store.resolveAsset(loaded)).secret, 'fixture-password')
  assert.deepEqual(store.authenticate(token).assets.map(asset => asset.id), [redis.id])
  assert.deepEqual(store.listGrants(), [{ ...grant, assetIds: [redis.id] }])
  const refreshed = store.createGrant({ name: '新客户端', assetIds: [sql.id] })
  assert.deepEqual(store.authenticate(refreshed.token).assets, [sql])
  const edited = await store.saveAsset({ id: sql.id, config: { ...loaded.config, name: '已编辑' } })
  assert.equal((await store.resolveAsset(edited)).secret, 'fixture-password')
  assert.deepEqual(store.authenticate(refreshed.token).assets, [])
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
  const profileId = randomUUID()
  store.conversations.start({ runId: pendingRun, prompt: 'fixture', assets: [], profileId })
  store.conversations.start({ runId: executingRun, prompt: 'fixture', assets: [], profileId })
  store.createApproval(pendingId, pendingRun, Date.now() + 100_000)
  store.createApproval(executingId, executingRun, Date.now() + 100_000)
  store.createApproval(expiredId, pendingRun, Date.now() - 5)
  assert.equal(store.claimApproval(expiredId, Date.now()), false)
  assert.equal(store.claimApproval(executingId, Date.now()), true)
  assert.equal(store.claimApproval(executingId, Date.now()), false)
  store.close()
  store = new Store(dbPath, box)
  store.recoverInterruptedRuns()
  const readHistory = () => store.conversations.list({}).items.flatMap(item =>
    store.conversations.page({ conversationId: item.id }).events.map(update => update.event))
  const history = readHistory()
  assert.ok(history.some(event => event.id === pendingId && event.status === 'stale'))
  assert.ok(history.some(event => event.id === executingId && event.status === 'unknown'))
  assert.equal(history.filter(event => event.kind === 'finished').length, 2)
  assert.deepEqual(store.listAudit().map(event => event.status).sort(), ['stale', 'stale', 'unknown'])
  store.recoverInterruptedRuns()
  assert.equal(readHistory().length, history.length)
  assert.equal(store.listAudit().length, 3)
  store.close()
})
