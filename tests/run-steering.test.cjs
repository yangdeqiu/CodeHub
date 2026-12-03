const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { mkdtempSync, rmSync } = require('node:fs')
const { createServer: createHttpServer } = require('node:http')
const { createConnection, createServer: createRelayServer } = require('node:net')
const { tmpdir } = require('node:os')
const { basename, dirname, join, resolve } = require('node:path')
const { test } = require('node:test')
const { setTimeout: delay } = require('node:timers/promises')
const { _electron, expect } = require('@playwright/test')
const { listen, redisFixture } = require('./fixtures/protocol.cjs')

function modelFixture(script) {
  const requests = []
  const server = createHttpServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const system = body.messages[0]?.content ?? ''
    const input = body.messages.findLast(message => message.role === 'user').content
    if (system.startsWith('你是 CodeHub')) requests.push({ input, body })
    const reply = system.startsWith('你是 CodeHub') ? await script(input, body) : { text: '[]' }
    if (reply.status) { response.writeHead(reply.status).end(); return }
    const id = `steering-${requests.length}`
    const frame = (delta, finish_reason = null) => 'data: ' + JSON.stringify({
      id, model: 'fixture', choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n'
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write(frame({ role: 'assistant' }))
    if (reply.calls) {
      response.write(frame({ tool_calls: reply.calls.map(([name, input], index) => ({
        index, id: `${id}-${index}`, type: 'function',
        function: { name, arguments: JSON.stringify(typeof input === 'string' ? { assetId: input } : input) },
      })) }))
    } else if (reply.text) response.write(frame({ content: reply.text }))
    response.end(frame({}, reply.calls ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n')
  })
  return { server, requests }
}

async function queryRelay(t, port) {
  let gate
  let rollbacks = 0
  const sockets = new Set()
  const server = createRelayServer(peer => {
    const upstream = createConnection(port, '127.0.0.1')
    for (const socket of [peer, upstream]) {
      sockets.add(socket)
      socket.on('error', () => {})
      socket.on('close', () => {
        sockets.delete(socket)
        peer.destroy()
        upstream.destroy()
      })
    }
    upstream.pipe(peer)
    peer.on('data', data => {
      const command = data.toString('utf8')
      if (command.includes('ROLLBACK\0')) rollbacks += 1
      if (gate && gate.match.test(command)) {
        const current = gate
        gate = undefined
        upstream.pause()
        upstream.write(data)
        current.started.resolve()
        void current.release.promise.then(() => upstream.resume())
      } else upstream.write(data)
    })
  })
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
  })
  const relayPort = await listen(server)
  return {
    port: relayPort,
    rollbacks: () => rollbacks,
    hold(match) {
      const started = Promise.withResolvers()
      const release = Promise.withResolvers()
      gate = { match, started, release }
      t.after(() => release.resolve())
      return { started: started.promise, release: release.resolve }
    },
  }
}

async function desktop(t, model) {
  const temp = resolve(tmpdir())
  const prefix = 'codehub-steering-'
  const profile = mkdtempSync(join(temp, prefix))
  const port = await listen(model.server)
  const executablePath = process.env.CODEHUB_APP_EXE
  let app
  t.after(async () => {
    await app?.close().catch(() => {})
    model.server.closeAllConnections()
    await new Promise(resolve => model.server.close(resolve))
    assert.equal(dirname(resolve(profile)), temp)
    assert.ok(basename(profile).startsWith(prefix))
    rmSync(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })
  app = await _electron.launch({
    ...(executablePath ? { executablePath } : {}),
    args: [...(executablePath ? [] : [resolve('.')]), `--user-data-dir=${profile}`],
  })
  const page = await app.firstWindow()
  await page.getByRole('region', { name: '统一聊天' }).waitFor()
  const action = (method, input) => page.evaluate(({ method, input }) => window.codehub[method](input), { method, input })
  async function ipc(method, input) {
    const result = await action(method, input)
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.value
  }
  await ipc('saveModel', { baseURL: `http://127.0.0.1:${port}/v1`, model: 'fixture', apiKey: 'steering-fixture' })
  await page.reload()
  async function events(run) {
    const history = await ipc('loadConversation', { conversationId: run.conversationId })
    return history.events.map(update => update.event).filter(event => event.runId === run.runId)
  }
  const turn = id => page.locator(`[data-run-id="${id}"]`)
  async function start(prompt, assetIds) {
    const run = await ipc('start', { prompt, assetIds })
    await page.locator(`[data-conversation-id="${run.conversationId}"]`).click()
    return run
  }
  const steer = (run, text, noteId = randomUUID()) => ipc('steerRun', { runId: run.runId, noteId, text })
  return { page, action, ipc, events, turn, start, steer }
}

test('桌面运行中补充提示，在模型和工具边界生效并保留证据', { timeout: 45_000 }, async t => {
  const redis = redisFixture()
  const redisPort = await listen(redis.server)
  t.after(() => redis.close())
  const relay = await queryRelay(t, redisPort)
  const initialModel = Promise.withResolvers()
  const releaseModel = Promise.withResolvers()
  const pausedModel = Promise.withResolvers()
  const releasePause = Promise.withResolvers()
  const resumedModel = Promise.withResolvers()
  const releaseResume = Promise.withResolvers()
  const failureModel = Promise.withResolvers()
  const releaseFailure = Promise.withResolvers()
  const finalModel = Promise.withResolvers()
  const releaseFinal = Promise.withResolvers()
  const cancelModel = Promise.withResolvers()
  const releaseCancel = Promise.withResolvers()
  const assets = []
  let finalSteps = 0
  t.after(() => { for (const gate of [releaseModel, releasePause, releaseResume, releaseFailure, releaseFinal, releaseCancel]) gate.resolve() })
  const model = modelFixture(async (input, body) => {
    if (input.includes('取消前排队')) {
      cancelModel.resolve()
      await releaseCancel.promise
    } else if (input.includes('最后一步')) {
      if (++finalSteps < 10) return {}
      finalModel.resolve()
      await releaseFinal.promise
    } else if (input.includes('暂停后继承补充')) {
      if (input.includes('续跑进度')) {
        if (!input.includes('剩余缓存不用查')) {
          resumedModel.resolve()
          await releaseResume.promise
          return { text: '准备继续核验剩余缓存。' }
        }
        return { text: '续跑完毕。' }
      }
      const results = body.messages.filter(message => message.role === 'tool').length
      if (!input.includes('先核对每个缓存')) {
        pausedModel.resolve()
        await releasePause.promise
      } else if (body.tools) return { calls: [['redis_inspect_key', assets[results]]] }
      else return { text: '已核验八项。\n待查：核验剩余缓存。' }
    } else if (input.includes('当前尝试将失败') && !input.includes('失败后仅解释')) {
      failureModel.resolve()
      await releaseFailure.promise
      return { status: 503 }
    } else if (input.includes('模型在途') && !input.includes('只要已经查到的信息')) {
      initialModel.resolve()
      await releaseModel.promise
      return { calls: [['redis_inspect_key', assets[0]]] }
    } else if (input.includes('工具在途') && !input.includes('停止后续缓存查询')) {
      return { calls: [['redis_inspect_key', assets[0]], ['redis_inspect_key', assets[1]]] }
    } else if (input.includes('等待写入审批') && !body.messages.some(message => message.role === 'tool')) {
      return { calls: [['redis_invalidate_key', assets[0]]] }
    }
    return { text: '核对结束。' }
  })
  const { page, action, ipc, events, turn, start, steer } = await desktop(t, model)
  for (let i = 0; i < 8; i += 1) {
    const asset = await ipc('saveAsset', {
      config: {
        kind: 'redis', name: `补充提示缓存 ${i}`, environment: 'test', host: '127.0.0.1', port: relay.port,
        tls: false, username: 'reader', database: 0, key: redis.key, valueField: 'version',
        writePrefix: i === 0 ? 'test:cache:' : '', writeUsername: i === 0 ? 'writer' : '',
      },
      secret: 'fixture-reader', ...(i === 0 && { writeSecret: 'fixture-writer' }),
    })
    assets.push(asset.id)
  }
  await page.reload()
  const seen = (run, kind) => expect.poll(async () => (await events(run)).some(event => event.kind === kind)).toBe(true)
  const finished = run => expect(turn(run.runId).getByText('本轮已结束', { exact: true })).toBeVisible()

  const other = await start('切到其他会话', assets)
  await finished(other)
  const first = await start('模型在途', assets)
  await initialModel.promise
  assert.equal((await action('steerRun', { runId: randomUUID(), noteId: randomUUID(), text: '其他任务' })).ok, false)
  const conversationButton = id => page.locator(`[data-conversation-id="${id}"]`)
  await conversationButton(other.conversationId).click()
  await expect(page.getByRole('button', { name: '补充提示', exact: true })).toHaveCount(0)
  await conversationButton(first.conversationId).click()
  const draft = page.getByRole('textbox', { name: '补充提示' })
  await draft.fill('只要已经查到的信息')
  await page.getByRole('button', { name: '补充提示', exact: true }).click()
  await seen(first, 'steer-queued')
  await expect(turn(first.runId).getByText('已排队', { exact: true })).toBeVisible()
  const queued = (await events(first)).find(event => event.kind === 'steer-queued')
  await steer(first, queued.text, queued.noteId)
  assert.equal((await action('steerRun', { runId: first.runId, noteId: randomUUID(), text: '多'.repeat(1500) })).ok, false)
  await steer(first, '答复简短')
  await steer(first, 'a'.repeat(4096 - Buffer.byteLength(queued.text + '答复简短')))
  assert.equal((await action('steerRun', { runId: first.runId, noteId: randomUUID(), text: 'a' })).ok, false)
  assert.equal((await events(first)).filter(event => event.kind === 'steer-queued').length, 3)
  releaseModel.resolve()
  await finished(first)
  await expect(turn(first.runId).getByText('已加入请求', { exact: true })).toHaveCount(3)
  const applied = (await events(first)).find(event => event.kind === 'steer-applied')
  assert.equal(applied.noteIds.length, 3)
  assert.ok(!(await events(first)).some(event => event.kind === 'tool'))
  const next = model.requests.find(request => request.input.includes('答复简短'))
  assert.ok(next.input.indexOf(queued.text) < next.input.indexOf('答复简短'))
  assert.ok(next.body.tools.every(tool => tool.function.name !== 'redis_invalidate_key'))

  const held = relay.hold(/GETRANGE/i)
  const second = await start('工具在途', assets)
  await held.started
  await steer(second, '停止后续缓存查询')
  held.release()
  await finished(second)
  assert.equal((await events(second)).filter(event => event.kind === 'evidence').length, 1)
  const paired = model.requests.find(request => request.input.includes('停止后续缓存查询')).body.messages.filter(message => message.role === 'tool')
  assert.equal(paired.length, 2)
  assert.match(paired[0].content, /evidenceId/)
  assert.match(paired[1].content, /跳过/)

  const failed = await start('当前尝试将失败', assets)
  await failureModel.promise
  await steer(failed, '失败后仅解释')
  releaseFailure.resolve()
  await finished(failed)
  assert.equal(model.requests.filter(request => request.input.includes('当前尝试将失败')).length, 2)

  const approval = await start('等待写入审批', assets)
  await seen(approval, 'approval')
  const card = (await events(approval)).find(event => event.kind === 'approval').card
  const denied = await action('steerRun', { runId: approval.runId, noteId: randomUUID(), text: '改查另一个缓存' })
  assert.equal(denied.ok, false)
  await ipc('decide', { id: card.id, approve: false })
  await finished(approval)

  const paused = await start('暂停后继承补充', assets)
  await pausedModel.promise
  await steer(paused, '先核对每个缓存')
  releasePause.resolve()
  await expect(turn(paused.runId).getByRole('button', { name: '继续排查' })).toBeVisible()
  const resumed = await ipc('resume', paused.runId)
  await resumedModel.promise
  await steer(resumed, '剩余缓存不用查')
  releaseResume.resolve()
  await finished(resumed)
  await expect(turn(resumed.runId).getByText('助手 · 补充前', { exact: true })).toBeVisible()
  await expect(turn(resumed.runId).getByText('续跑完毕。', { exact: true })).toBeVisible()
  const resumedRequests = model.requests.filter(request => request.input.includes('续跑进度'))
  assert.equal(resumedRequests.length, 2)
  assert.match(resumedRequests[0].input, /核验剩余缓存/)
  assert.match(resumedRequests[1].input, /先核对每个缓存/)
  assert.match(resumedRequests[1].input, /已核验证据/)
  assert.doesNotMatch(resumedRequests[1].input, /核验剩余缓存/)

  const last = await start('最后一步', assets)
  await finalModel.promise
  await page.getByRole('textbox', { name: '补充提示' }).fill('收尾时保留的草稿')
  await expect(page.getByRole('button', { name: '补充提示', exact: true })).toBeDisabled()
  await expect(page.getByText('本轮正在收尾，草稿会保留。', { exact: true })).toBeVisible()
  await expect(page.getByRole('textbox', { name: '补充提示' })).toHaveValue('收尾时保留的草稿')
  const tooLate = await action('steerRun', { runId: last.runId, noteId: randomUUID(), text: '改方向' })
  assert.equal(tooLate.ok, false)
  assert.match(tooLate.message, /收尾|额度/)
  releaseFinal.resolve()
  await finished(last)
  await expect(page.getByRole('textbox', { name: '排障问题' })).toHaveValue('收尾时保留的草稿')

  const cancelled = await start('取消前排队', assets)
  await cancelModel.promise
  await steer(cancelled, '取消后不能发送的提示')
  await ipc('stop', cancelled.runId)
  releaseCancel.resolve()
  await expect(turn(cancelled.runId).getByText('本轮结束前未生效', { exact: true })).toBeVisible()
  assert.ok(!(await events(cancelled)).some(event => event.kind === 'steer-applied'))
  assert.ok(!model.requests.some(request => request.input.includes('取消后不能发送的提示')))
})

test('PostgreSQL 专用查表与排行在 SQL 边界保留原证据并交回 Agent', {
  timeout: 45_000,
  skip: !process.env.CODEHUB_PG_BIN && '设置 CODEHUB_PG_BIN 以启动独立测试集群',
}, async t => {
  const { postgresFixture } = require('./fixtures/postgres.cjs')
  const pg = await postgresFixture()
  t.after(() => pg.close())
  const relay = await queryRelay(t, pg.port)
  const rollbacksAtRequest = new Map()
  const model = modelFixture(input => {
    rollbacksAtRequest.set(input, relay.rollbacks())
    return { text: '已按补充提示接续。' }
  })
  const { ipc, events, turn, start, steer } = await desktop(t, model)
  const asset = await ipc('saveAsset', {
    config: {
      kind: 'postgres', name: '补充提示 PostgreSQL', environment: 'test', host: '127.0.0.1', port: relay.port,
      tls: false, username: pg.username, database: pg.database,
    },
    secret: pg.password,
  })
  for (const scenario of [
    { prompt: '当前数据库有多少张表', marker: /AS table_count/i, hint: '查表范围改为 public', tool: 'sql_read' },
    { prompt: '按精确行数排前 3 张表', marker: /row_security_active\(c\.oid\)/i, hint: '排行改按磁盘占用', tool: 'postgres_rank_tables' },
  ]) {
    const rollbackBefore = relay.rollbacks()
    const gate = relay.hold(scenario.marker)
    const run = await start(scenario.prompt, [asset.id])
    await gate.started
    await steer(run, scenario.hint)
    gate.release()
    await expect(turn(run.runId).getByText('本轮已结束', { exact: true })).toBeVisible()
    const history = await events(run)
    const evidence = history.find(event => event.kind === 'evidence')?.evidence
    assert.equal(evidence?.tool, scenario.tool)
    const request = model.requests.find(item => item.input.includes(scenario.hint))
    assert.ok(request.input.includes(evidence.id), '新决策必须能看到原范围证据')
    assert.ok(rollbacksAtRequest.get(request.input) > rollbackBefore, '交回模型之前应结束只读事务')
    if (scenario.tool === 'postgres_rank_tables') {
      assert.equal(evidence.data.kind, 'incomplete')
      assert.equal(evidence.data.queries, 1)
      assert.equal(evidence.data.counted, 0)
      assert.match(evidence.data.reason, /补充提示/)
      assert.equal(evidence.data.top, undefined)
    }
  }
})

test('工作台 PostgreSQL 精确计数跨过普通读时限，并保留独立的批次额度', {
  timeout: 55_000,
  skip: !process.env.CODEHUB_PG_BIN && '设置 CODEHUB_PG_BIN 以启动独立测试集群',
}, async t => {
  const { postgresFixture } = require('./fixtures/postgres.cjs')
  const pg = await postgresFixture()
  t.after(() => pg.close())
  const relay = await queryRelay(t, pg.port)
  const schemaName = 'rank_slow'
  const tables = Array.from({ length: 129 }, (_, i) => schemaName + '.table_' + String(i + 1).padStart(3, '0'))
  await pg.runAdminSql([
    'CREATE SCHEMA ' + schemaName,
    ...tables.map(table => 'CREATE TABLE ' + table + ' (id integer)'),
    'INSERT INTO ' + tables.at(-1) + ' VALUES (1), (2), (3)',
    'GRANT USAGE ON SCHEMA ' + schemaName + ' TO ' + pg.username,
    'GRANT SELECT ON ALL TABLES IN SCHEMA ' + schemaName + ' TO ' + pg.username,
  ].join('; '))
  let assetId
  const rank = { schemaName, tableScope: 'logical', order: 'rows_desc', limit: 1 }
  const model = modelFixture((input, body) => {
    const results = body.messages.filter(message => message.role === 'tool')
    if (input === '先查四个范围，再给精确计数' && !results.length) {
      return { calls: Array.from({ length: 4 }, (_, i) => [
        'sql_read', { assetId, sql: 'SELECT ' + (i + 1) + ' AS n', params: [] },
      ]) }
    }
    if (input === '模拟范围不足' && results.length < 3) {
      if (!results.length) return { calls: [['sql_read', { assetId, sql: 'SELECT 1 AS n', params: [] }]] }
      return { calls: [['postgres_table_row_counts', { ...rank, assetId, limit: results.length }]] }
    }
    if (!results.some(message => message.content.includes('matchedTableCount'))) {
      return { calls: [['postgres_table_row_counts', { ...rank, assetId }]] }
    }
    return { text: '已按证据核对行数。' }
  })
  const { ipc, events, page, start, turn } = await desktop(t, model)
  const asset = await ipc('saveAsset', {
    config: {
      kind: 'postgres', name: '慢查询 PostgreSQL', environment: 'test', host: '127.0.0.1', port: relay.port,
      tls: false, username: pg.username, database: pg.database,
    },
    secret: pg.password,
  })
  assetId = asset.id
  await page.reload()
  const firstPage = relay.hold(/row_security_active\(c\.oid\)/i)
  await page.getByRole('checkbox', { name: '选择资产 慢查询 PostgreSQL', exact: true }).check()
  await page.getByRole('textbox', { name: '排障问题' }).fill('帮我找到数据行最多的表')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await firstPage.started
  const secondPage = relay.hold(/row_security_active\(c\.oid\)/i)
  await delay(4_300)
  firstPage.release()
  await secondPage.started
  await delay(4_300)
  secondPage.release()
  const firstTurn = page.locator('.chat-turn').last()
  await expect(firstTurn.locator('.run-footnote')).toBeVisible({ timeout: 16_000 })
  const evidence = JSON.parse(await firstTurn.locator('.evidence pre').first().textContent())
  assert.equal(evidence.complete, true, JSON.stringify(evidence))
  assert.equal(evidence.matchedTableCount, tables.length)
  assert.deepEqual(evidence.counts, [{ schema: schemaName, table: 'table_129', rows: '3' }])

  const withPriorReads = await start('先查四个范围，再给精确计数', [assetId])
  await expect(turn(withPriorReads.runId).locator('.run-footnote')).toBeVisible({ timeout: 12_000 })
  const reads = (await events(withPriorReads)).filter(event => event.kind === 'evidence').map(event => event.evidence)
  assert.equal(reads.filter(evidence => evidence.tool === 'sql_read').length, 4)
  assert.equal(reads.find(evidence => evidence.tool === 'postgres_table_row_counts')?.data.complete, true)

  const activeBatch = relay.hold(/ AS identities/i)
  const cancelling = await start('取消当前精确计数', [assetId])
  await activeBatch.started
  await ipc('stop', cancelling.runId)
  activeBatch.release()
  await expect(turn(cancelling.runId).locator('.run-footnote')).toBeVisible({ timeout: 12_000 })
  const cancelled = await events(cancelling)
  assert.equal(cancelled.find(event => event.kind === 'finished')?.status, 'cancelled')
  const cancelledEvidence = cancelled.find(event => event.kind === 'evidence')?.evidence
  assert.equal(cancelledEvidence?.data.complete, false)
  assert.match(cancelledEvidence.data.error, /操作已取消/)

  await pg.runAdminSql('REVOKE SELECT ON ' + tables.at(-1) + ' FROM ' + pg.username)
  const incomplete = await start('模拟范围不足', [assetId])
  await expect(turn(incomplete.runId).locator('.run-footnote')).toBeVisible({ timeout: 12_000 })
  const incompleteEvents = await events(incomplete)
  assert.equal(incompleteEvents.find(event => event.kind === 'finished')?.status, 'failed')
  const incompleteReads = incompleteEvents.filter(event => event.kind === 'evidence').map(event => event.evidence)
  assert.equal(incompleteReads.find(evidence => evidence.tool === 'sql_read')?.ok, true)
  const failed = incompleteReads.filter(evidence => evidence.tool === 'postgres_table_row_counts')
  assert.equal(failed.length, 1)
  assert.equal(failed[0].data.complete, false)
  assert.match(failed[0].data.error, /读取权限/)
  assert.equal(failed[0].data.counts, undefined)
  const attempts = model.requests.filter(request => request.input === '模拟范围不足')
  assert.equal(attempts.length, 4)
  const replayed = attempts.at(-1).body.messages.filter(message => message.role === 'tool' && message.content.includes('matchedTableCount'))
  assert.equal(replayed.length, 2)
  for (const result of replayed) assert.match(result.content, new RegExp(failed[0].id))
})
