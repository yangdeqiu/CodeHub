const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { basename, dirname, join, resolve } = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { test } = require('node:test')
const { setTimeout: delay } = require('node:timers/promises')
const { _electron } = require('@playwright/test')
const { listen, redisFixture } = require('./fixtures/protocol.cjs')
const { ConversationStore } = require('../dist/main/conversation-store.js')

const preference = {
  category: 'preference',
  key: '答复顺序',
  text: '我的长期偏好是先列结论。',
  quote: '我的长期偏好是先列结论。',
}
const language = {
  category: 'preference',
  key: '答复语言',
  text: '我习惯中文回答。',
  quote: '我习惯中文回答。',
}

function createModel({ failSummary = false } = {}) {
  const conversations = []
  const assetReads = new Map()
  const failedQuestions = new Set()
  let summaryFailures = 0
  let summaryReplies = 0
  let sequence = 0
  const server = createServer(async (request, response) => {
    try {
      const data = []
      for await (const chunk of request) data.push(chunk)
      const body = JSON.parse(Buffer.concat(data).toString('utf8'))
      const system = body.messages.find(message => message.role === 'system')?.content ?? ''
      const input = body.messages.findLast(message => message.role === 'user').content
      const current = input.split('\n\n当前问题\n').at(-1)
      let answer
      if (system.startsWith('CodeHub 全局记忆提取')) {
        answer = JSON.stringify([preference, language].filter(candidate => input.includes(candidate.quote)))
      } else if (system.startsWith('CodeHub 会话摘要')) {
        if (failSummary) {
          summaryFailures += 1
          response.writeHead(503).end()
          return
        }
        summaryReplies += 1
        answer = '这是本机夹具生成的历史摘要。'
      } else {
        conversations.push({ current, input, tools: body.tools })
        if (failedQuestions.has(current)) {
          response.writeHead(503).end()
          return
        }
        answer = reply(current)
      }
      const id = `session-ui-${++sequence}`
      const frame = (delta, finish_reason = null) => `data: ${JSON.stringify({
        id, object: 'chat.completion.chunk', created: 1, model: 'session-fixture-model',
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`
      const split = Math.floor(answer.length / 2)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(frame({ role: 'assistant' }))
      const assetId = system.startsWith('你是 CodeHub') ? assetReads.get(current) : undefined
      if (assetId && !body.messages.some(message => message.role === 'tool')) {
        response.write(frame({ tool_calls: [{
          index: 0, id: 'read-' + id, type: 'function',
          function: { name: 'redis_inspect_key', arguments: JSON.stringify({ assetId }) },
        }] }))
        response.write(frame({}, 'tool_calls'))
        response.end('data: [DONE]\n\n')
        return
      }
      response.write(frame({ content: answer.slice(0, split) }))
      response.write(frame({ content: answer.slice(split) }))
      response.write(frame({}, 'stop'))
      response.end('data: [DONE]\n\n')
    } catch {
      if (!response.headersSent) response.writeHead(400)
      response.end()
    }
  })
  return {
    server,
    readAsset(question, id) { assetReads.set(question, id) },
    failQuestion(question) { failedQuestions.add(question) },
    latestRequest(question) {
      const match = conversations.findLast(item => item.current === question)
      assert.ok(match, `本机模型未收到本轮问题 ${question}`)
      return match
    },
    summaryFailures: () => summaryFailures,
    summaryReplies: () => summaryReplies,
    allowSummaries() { failSummary = false },
    request(question) {
      const match = conversations.find(item => item.current === question)
      assert.ok(match, `本机模型未收到本轮问题 ${question}`)
      return match.input
    },
    close() {
      server.closeAllConnections()
      return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    },
  }
}

function reply(question) { return `夹具已完成对 ${question} 的核对。` }

async function ipc(page, method, input) {
  const response = await page.evaluate(({ method, input }) => window.codehub[method](input), { method, input })
  assert.equal(response.ok, true, JSON.stringify(response))
  return response.value
}

async function waitForMemory(page, key) {
  const until = Date.now() + 10_000
  while (Date.now() < until) {
    const state = await ipc(page, 'memory')
    if (state.items.some(item => item.key === key)) return state
    await delay(40)
  }
  assert.fail(`后台未整理出 ${key}`)
}

async function launch(profilePath, setRunning) {
  const executablePath = process.env.CODEHUB_APP_EXE
  const app = await _electron.launch({
    ...(executablePath ? { executablePath } : {}),
    args: [...(executablePath ? [] : [resolve('.')]), `--user-data-dir=${profilePath}`],
    timeout: 20_000,
  })
  setRunning(app)
  const page = await app.firstWindow()
  await page.getByRole('region', { name: '统一聊天', exact: true }).waitFor()
  return page
}

test('工作台多轮续聊、会话隔离和重启恢复，全局记忆可共享编辑和删除', { timeout: 100_000 }, async t => {
  const model = createModel()
  const prefix = 'codehub-session-ui-'
  const profilePath = mkdtempSync(join(tmpdir(), prefix))
  let app
  const setRunning = value => { app = value }
  t.after(async () => {
    await app?.close().catch(() => {})
    if (model.server.listening) await model.close()
    assert.equal(dirname(resolve(profilePath)), resolve(tmpdir()))
    assert.ok(basename(profilePath).startsWith(prefix))
    rmSync(profilePath, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })
  const port = await listen(model.server)
  let page = await launch(profilePath, setRunning)
  assert.equal(await app.evaluate(({ app }) => app.getVersion()), require('../package.json').version)
  await ipc(page, 'saveAsset', {
    config: {
      name: '会话夹具库', environment: 'test', kind: 'postgres',
      host: '127.0.0.1', port: 5432, tls: false, username: 'fixture', database: 'fixture',
    },
    secret: 'fixture',
  })
  await ipc(page, 'saveModel', {
    baseURL: `http://127.0.0.1:${port}/v1`, model: 'session-fixture-model', apiKey: 'session-fixture-key',
  })
  await page.reload()

  const asset = () => page.getByRole('checkbox', { name: '选择资产 会话夹具库', exact: true })
  const sessionList = () => page.getByRole('region', { name: '会话列表', exact: true })
  function turn(question) {
    const message = page.locator('.message-user').getByText(question, { exact: true })
    return page.locator('.chat-turn').filter({ has: message })
  }
  async function send(question) {
    await page.getByLabel('排障问题').fill(question)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await turn(question).getByText('本轮已结束', { exact: true }).waitFor()
    await turn(question).getByText(reply(question), { exact: true }).waitFor()
    assert.equal(await turn(question).locator('.message-reply').count(), 1)
    const selected = sessionList().locator('[data-conversation-id][aria-current="true"]')
    await selected.waitFor()
    return selected.getAttribute('data-conversation-id')
  }
  async function openSession(id) {
    await sessionList().locator(`[data-conversation-id="${id}"]`).click()
    await asset().waitFor()
  }

  const questionA = `会话甲首轮检查订单积压。${preference.quote}`
  await asset().check()
  const sessionA = await send(questionA)
  assert.equal(model.request(questionA), questionA)
  await waitForMemory(page, preference.key)

  const followupA = '会话甲继续查之前的订单。'
  assert.equal(await send(followupA), sessionA)
  await turn(questionA).waitFor()
  assert.ok(model.request(followupA).includes(questionA))
  assert.ok(model.request(followupA).includes(reply(questionA)))

  const questionB = '独立检查会话乙的车辆记录。'
  await page.getByRole('button', { name: '新建会话', exact: true }).click()
  await asset().check()
  const sessionB = await send(questionB)
  assert.notEqual(sessionB, sessionA)
  assert.equal(await turn(questionA).count(), 0)
  const requestB = model.request(questionB)
  assert.ok(requestB.includes('共享长期记忆\n'))
  assert.ok(requestB.includes(preference.text))
  assert.ok(!requestB.includes(questionA))
  assert.ok(!requestB.includes(reply(followupA)))

  await app.close()
  setRunning(undefined)
  page = await launch(profilePath, setRunning)
  await openSession(sessionA)
  await turn(questionA).waitFor()
  await turn(followupA).waitFor()
  assert.ok(await asset().isChecked())
  const afterRestart = '重启后继续会话甲。'
  assert.equal(await send(afterRestart), sessionA)
  assert.ok(model.request(afterRestart).includes(followupA))
  assert.ok(!model.request(afterRestart).includes(questionB))

  const openMemory = () => page.getByRole('button', { name: '全局记忆', exact: true }).click()
  await openMemory()
  const memory = page.getByRole('region', { name: '全局记忆', exact: true })
  await memory.locator('.memory-text').filter({ hasText: preference.text }).waitFor()
  await memory.getByText('查看来源', { exact: true }).click()
  await memory.locator('blockquote').filter({ hasText: preference.quote }).waitFor()
  await memory.getByRole('button', { name: '打开原会话', exact: true }).click()
  await turn(questionA).waitFor()

  await openMemory()
  await memory.getByRole('button', { name: '暂停共享', exact: true }).click()
  await memory.getByRole('button', { name: '恢复共享', exact: true }).click()
  await memory.getByRole('button', { name: '暂停共享', exact: true }).waitFor()
  assert.equal((await ipc(page, 'memory')).modelAllowed, true)

  await memory.getByRole('button', { name: `编辑 ${preference.key}`, exact: true }).click()
  const edited = '答复按固定顺序，先总结，再补证据。'
  await memory.getByLabel('记忆内容', { exact: true }).fill(edited)
  await memory.getByRole('button', { name: '保存记忆', exact: true }).click()
  await memory.getByText(edited, { exact: true }).waitFor()
  await page.getByRole('button', { name: '工作台', exact: true }).click()
  await openSession(sessionB)
  await turn(questionB).waitFor()
  const editedQuestion = '会话乙继续核对车辆。'
  assert.equal(await send(editedQuestion), sessionB)
  assert.ok(model.request(editedQuestion).includes(edited))
  assert.ok(!model.request(editedQuestion).includes(preference.text))

  await openMemory()
  await memory.getByRole('button', { name: `删除 ${preference.key}`, exact: true }).click()
  await memory.getByRole('button', { name: '确认删除', exact: true }).click()
  await memory.getByText('还没有全局记忆。长期信息会在排障对话后自动整理。', { exact: true }).waitFor()
  await page.getByRole('button', { name: '工作台', exact: true }).click()
  const repeated = `会话乙补充长期偏好。${preference.quote}${language.quote}`
  assert.equal(await send(repeated), sessionB)
  assert.ok(!model.request(repeated).includes('共享长期记忆\n'))
  const retained = await waitForMemory(page, language.key)
  assert.deepEqual(retained.items.map(item => item.key), [language.key])
  await openMemory()
  await memory.locator('.memory-text').filter({ hasText: language.text }).waitFor()
  assert.equal(await memory.getByText(preference.key, { exact: true }).count(), 0)
})

test('桌面展示版本，归档重启后可恢复，LLM 正文日志按设置留在本机', { timeout: 45_000 }, async t => {
  const model = createModel()
  const prefix = 'codehub-archive-logging-'
  const profilePath = mkdtempSync(join(tmpdir(), prefix))
  const logPath = join(profilePath, 'logs', 'llm-chat.jsonl')
  let app
  const setRunning = value => { app = value }
  t.after(async () => {
    await app?.close().catch(() => {})
    if (model.server.listening) await model.close()
    assert.equal(dirname(resolve(profilePath)), resolve(tmpdir()))
    assert.ok(basename(profilePath).startsWith(prefix))
    rmSync(profilePath, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })

  const port = await listen(model.server)
  let page = await launch(profilePath, setRunning)
  const expectedVersion = await app.evaluate(({ app }) => app.getVersion())
  await page.locator('.brand').getByText(`版本 ${expectedVersion}`, { exact: true }).waitFor()
  const asset = await ipc(page, 'saveAsset', {
    config: {
      name: '归档夹具', environment: 'test', kind: 'postgres',
      host: '127.0.0.1', port: 5432, tls: false, username: 'fixture', database: 'fixture',
    },
    secret: 'fixture',
  })
  const apiKey = 'test-key-must-stay-out-of-log'
  await ipc(page, 'saveModel', { baseURL: `http://127.0.0.1:${port}/v1`, model: 'session-fixture-model', apiKey })
  await page.reload()

  const button = name => page.getByRole('button', { name, exact: true })
  const input = () => page.getByLabel('排障问题')
  async function send(question) {
    await input().fill(question)
    await button('发送').click()
    const turn = page.locator('.chat-turn').filter({ hasText: question })
    await turn.getByText('本轮已结束', { exact: true }).waitFor()
    await turn.getByText(reply(question), { exact: true }).waitFor()
    return turn.getAttribute('data-run-id')
  }

  await page.getByRole('checkbox', { name: '选择资产 归档夹具' }).check()
  await send('先验证默认关闭正文日志。')
  assert.equal(existsSync(logPath), false)
  await button('模型设置').click()
  await button('开启正文日志').click()
  await button('关闭正文日志').waitFor()
  await button('工作台').click()
  const loggedQuestion = '记录这次请求正文和流式回复。'
  const loggedRun = await send(loggedQuestion)
  const [conversation] = (await ipc(page, 'listConversations', {})).items
  const session = () => page.locator(`[data-conversation-id="${conversation.id}"]`)
  let log = ''
  for (let tries = 0; tries < 100 && !log.endsWith('\n'); tries += 1) {
    if (existsSync(logPath)) log = readFileSync(logPath, 'utf8')
    if (!log.endsWith('\n')) await delay(30)
  }
  const entry = JSON.parse(log.trim())
  assert.equal(entry.conversationId, conversation.id)
  assert.equal(entry.runId, loggedRun)
  assert.equal(entry.status, 200)
  assert.equal(entry.outcome, 'received')
  assert.match(JSON.parse(entry.request.body).messages.at(-1).content, /记录这次请求正文和流式回复/)
  const content = entry.response.body.split('\n').filter(line => line.startsWith('data: {'))
    .map(line => JSON.parse(line.slice(6)).choices[0].delta.content ?? '').join('')
  assert.equal(content, reply(loggedQuestion))
  assert.ok(!log.includes(apiKey))

  await button('归档会话').click()
  await button('恢复会话').waitFor()
  await session().waitFor()
  assert.equal(await button('已归档').getAttribute('aria-pressed'), 'true')
  assert.equal(await input().count(), 0)
  await button('未归档').click()
  await session().waitFor({ state: 'detached' })
  const rejected = await page.evaluate(input => window.codehub.start(input), {
    conversationId: conversation.id, assetIds: [asset.id], prompt: '归档后尝试发送',
  })
  assert.equal(rejected.ok, false)
  assert.match(rejected.message, /请先恢复/)

  await app.close()
  setRunning(undefined)
  page = await launch(profilePath, setRunning)
  await button('恢复会话').waitFor()
  await page.getByText(reply(loggedQuestion), { exact: true }).waitFor()
  await button('模型设置').click()
  await button('关闭正文日志').click()
  await button('开启正文日志').waitFor()
  await button('工作台').click()
  await button('恢复会话').click()
  await session().waitFor()
  assert.equal(await button('未归档').getAttribute('aria-pressed'), 'true')
  await send('恢复后继续同一会话。')
  assert.equal((await ipc(page, 'listConversations', {})).items[0].id, conversation.id)
  assert.deepEqual((await ipc(page, 'listConversations', { archived: true })).items, [])
  assert.equal(readFileSync(logPath, 'utf8'), log)
})

test('实际模型请求按资产和模型版本隔离，摘要失败后仍可追问', { timeout: 90_000 }, async t => {
  const model = createModel({ failSummary: true })
  const redis = redisFixture()
  const prefix = 'codehub-session-scope-'
  const profilePath = mkdtempSync(join(tmpdir(), prefix))
  let app
  t.after(async () => {
    await app?.close().catch(() => {})
    await Promise.all([model.close(), redis.close()])
    assert.equal(dirname(resolve(profilePath)), resolve(tmpdir()))
    assert.ok(basename(profilePath).startsWith(prefix))
    rmSync(profilePath, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })
  const [port, redisPort] = await Promise.all([listen(model.server), listen(redis.server)])
  const page = await launch(profilePath, value => { app = value })
  const config = {
    kind: 'redis', environment: 'test', host: '127.0.0.1', port: redisPort, tls: false,
    username: 'reader', database: 0, key: redis.key, valueField: 'version', writePrefix: '', writeUsername: '',
  }
  const left = await ipc(page, 'saveAsset', { config: { ...config, name: '资产甲' }, secret: 'integration-reader-password' })
  const right = await ipc(page, 'saveAsset', { config: { ...config, name: '资产乙' }, secret: 'integration-reader-password' })
  const baseURL = `http://127.0.0.1:${port}`
  await ipc(page, 'saveModel', { baseURL: baseURL + '/v1', model: 'session-fixture-model', apiKey: 'session-fixture-key' })

  async function send(prompt, assetIds, conversationId) {
    const run = await ipc(page, 'start', { prompt, assetIds, conversationId })
    const until = Date.now() + 10_000
    while (Date.now() < until) {
      const history = await ipc(page, 'loadConversation', { conversationId: run.conversationId })
      const events = history.events.map(update => update.event).filter(event => event.runId === run.runId)
      const end = events.find(event => event.kind === 'finished')
      if (end) {
        assert.equal(end.status, 'completed', end.message)
        return { ...run, events }
      }
      await delay(30)
    }
    assert.fail(`运行未结案 ${prompt}`)
  }

  const sourceQuestion = `查看资产甲。 ${preference.quote}`
  model.readAsset(sourceQuestion, left.id)
  const source = await send(sourceQuestion, [left.id])
  const evidence = source.events.find(event => event.kind === 'evidence')?.evidence
  assert.equal(evidence?.ok, true)
  await waitForMemory(page, preference.key)

  await send('用当前资产再追问', [left.id], source.conversationId)
  assert.ok(model.request('用当前资产再追问').includes(evidence.id))
  await send('换到资产乙', [right.id], source.conversationId)
  const changed = model.request('换到资产乙')
  assert.ok(changed.includes(sourceQuestion))
  assert.ok(!changed.includes(evidence.id))
  assert.ok(!changed.includes(reply(sourceQuestion)))

  await ipc(page, 'saveAsset', { id: left.id, config: { ...left.config, name: '资产甲更新后' } })
  await send('回到更新后的资产甲', [left.id], source.conversationId)
  assert.ok(!model.request('回到更新后的资产甲').includes(evidence.id))
  for (let i = 0; i < 4; i++) await send('继续核对环节' + i, [right.id], source.conversationId)
  const untilSummary = Date.now() + 10_000
  while (!model.summaryFailures() && Date.now() < untilSummary) await delay(40)
  assert.ok(model.summaryFailures())
  await send('摘要失败后仍可追问', [right.id], source.conversationId)
  assert.ok(model.request('摘要失败后仍可追问').includes('继续核对环节3'))
  model.allowSummaries()
  await send('继续并更新会话摘要', [right.id], source.conversationId)
  const readOnly = new DatabaseSync(join(profilePath, 'codehub.sqlite'), { readOnly: true })
  try {
    const summaryCount = readOnly.prepare('SELECT COUNT(*) AS total FROM conversation_summaries WHERE conversationId = ? AND text <> ?')
    const untilRecovery = Date.now() + 10_000
    while (!summaryCount.get(source.conversationId, '').total && Date.now() < untilRecovery) await delay(40)
    assert.ok(model.summaryReplies() && summaryCount.get(source.conversationId, '').total)
  } finally {
    readOnly.close()
  }
  await send('摘要恢复后继续', [right.id], source.conversationId)
  assert.ok(model.request('摘要恢复后继续').includes('这是本机夹具生成的历史摘要。'))

  await ipc(page, 'saveModel', { baseURL: baseURL + '/other', model: 'session-fixture-model', apiKey: 'other-fixture-key' })
  assert.equal((await ipc(page, 'memory')).modelAllowed, false)
  await send('新模型上的第一次问题', [right.id], source.conversationId)
  assert.equal(model.request('新模型上的第一次问题'), '新模型上的第一次问题')
  await ipc(page, 'setMemory', { enabled: true, approveModel: true })
  await send('授权全局记忆后继续', [right.id], source.conversationId)
  const reauthorized = model.request('授权全局记忆后继续')
  assert.ok(reauthorized.includes(preference.text))
  assert.ok(!reauthorized.includes('继续核对环节'))
  assert.ok(!reauthorized.includes(evidence.id))
})

test('纯续聊恢复失败轮的明确目标，并沿用会话与模型范围', { timeout: 40_000 }, async t => {
  const model = createModel()
  const prefix = 'codehub-session-continue-'
  const profilePath = mkdtempSync(join(tmpdir(), prefix))
  let app
  t.after(async () => {
    await app?.close().catch(() => {})
    if (model.server.listening) await model.close()
    assert.equal(dirname(resolve(profilePath)), resolve(tmpdir()))
    assert.ok(basename(profilePath).startsWith(prefix))
    rmSync(profilePath, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })
  const port = await listen(model.server)
  const page = await launch(profilePath, value => { app = value })
  const settings = { baseURL: `http://127.0.0.1:${port}/v1`, model: 'session-fixture-model', apiKey: 'session-fixture-key' }
  await ipc(page, 'saveModel', settings)
  await ipc(page, 'saveAsset', {
    config: {
      name: '续聊夹具缓存', kind: 'redis', environment: 'test', host: '127.0.0.1', port: 1, tls: false,
      username: 'reader', database: 0, key: 'test:cache:continue', valueField: 'version',
      writePrefix: 'test:cache:', writeUsername: 'writer',
    },
    secret: 'fixture-reader-password', writeSecret: 'fixture-writer-password',
  })
  await page.reload()
  await page.getByRole('checkbox', { name: '选择资产 续聊夹具缓存', exact: true }).check()

  async function send(question, status) {
    const turns = page.locator('.chat-turn')
    const next = turns.nth(await turns.count())
    await page.getByLabel('排障问题').fill(question)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await next.getByText(status, { exact: true }).waitFor({ timeout: 5_000 })
  }

  const oldGoal = '我当前有多少个表？'
  await send(oldGoal, '本轮已结束')
  const goal = '数据量最大的 3 张表是哪些？'
  model.failQuestion(goal)
  await send(goal, '模型调用失败，请检查地址、模型和工具调用支持')
  assert.ok(model.latestRequest(goal).tools.some(tool => tool.function.name === 'redis_invalidate_key'))
  for (let count = 0; count < 7; count++) await send('继续', '本轮已结束')

  const resumed = model.latestRequest('继续')
  const resumedGoal = resumed.input.match(/本轮续办目标\n([^\n]+)/u)?.[1]
  assert.ok(resumedGoal, '模型需要收到单列的本轮续办目标')
  assert.ok(resumedGoal.includes(goal), '失败的查表目标在七次短续聊之后仍然可用')
  assert.ok(!resumedGoal.includes(oldGoal))
  assert.ok(resumed.input.endsWith('\n\n当前问题\n继续'))
  assert.deepEqual(resumed.tools.map(tool => tool.function.name), ['redis_inspect_key'])

  await ipc(page, 'saveModel', { ...settings, apiKey: 'another-fixture-key' })
  await send('继续', '本轮已结束')
  const changedModel = model.latestRequest('继续')
  assert.ok(!changedModel.input.includes(goal))
  assert.equal(changedModel.tools, undefined)

  const sensitiveGoal = '核对密码：fixture-do-not-resend 的配置来源。'
  model.failQuestion(sensitiveGoal)
  await send(sensitiveGoal, '模型调用失败，请检查地址、模型和工具调用支持')
  await send('继续', '本轮已结束')
  const sensitiveResume = model.latestRequest('继续')
  assert.ok(!sensitiveResume.input.includes('fixture-do-not-resend'))
  assert.equal(sensitiveResume.tools, undefined)
})

test('桌面升级重复启动只导入一份旧记录，长会话可以从界面向前翻页', { timeout: 60_000 }, async t => {
  const prefix = 'codehub-session-upgrade-'
  const profilePath = mkdtempSync(join(tmpdir(), prefix))
  const path = join(profilePath, 'codehub.sqlite')
  let app
  const setRunning = value => { app = value }
  t.after(async () => {
    await app?.close().catch(() => {})
    assert.equal(dirname(resolve(profilePath)), resolve(tmpdir()))
    assert.ok(basename(profilePath).startsWith(prefix))
    rmSync(profilePath, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })
  const oldId = randomUUID()
  let db = new DatabaseSync(path)
  try {
    db.exec('CREATE TABLE chat_events (seq INTEGER PRIMARY KEY, event TEXT NOT NULL)')
    const insert = db.prepare('INSERT INTO chat_events (event) VALUES (?)')
    insert.run(JSON.stringify({ runId: oldId, kind: 'started', prompt: '升级前的问题', assets: ['旧资产'] }))
    insert.run(JSON.stringify({ runId: oldId, kind: 'text', delta: '升级前的答复' }))
    insert.run(JSON.stringify({ runId: oldId, kind: 'finished', status: 'completed' }))
  } finally {
    db.close()
  }

  let page = await launch(profilePath, setRunning)
  await page.locator('.message-reply').getByText('升级前的答复', { exact: true }).waitFor()
  await app.close()
  setRunning(undefined)

  let conversationId
  db = new DatabaseSync(path)
  try {
    const store = new ConversationStore(db)
    for (let i = 0; i < 141; i++) {
      const runId = randomUUID()
      const update = store.start({ conversationId, runId, prompt: '长会话问题 ' + i, assets: [], profileId: 'fixture-profile' })
      conversationId = update.conversationId
      store.append({ runId, kind: 'text', delta: '长会话答复 ' + i })
      store.finish({ runId, kind: 'finished', status: 'completed' }, '长会话答复 ' + i)
    }
  } finally {
    db.close()
  }

  page = await launch(profilePath, setRunning)
  assert.equal(await page.locator(`[data-conversation-id="${oldId}"]`).count(), 1)
  await page.locator(`[data-conversation-id="${conversationId}"]`).click()
  await page.locator('.message-reply').getByText('长会话答复 140', { exact: true }).waitFor()
  assert.equal(await page.locator('.chat-turn').count(), 8)
  const older = page.getByRole('button', { name: '加载更早消息', exact: true })
  for (let count = 16; count <= 144; count += 8) {
    await older.click()
    await page.locator('.chat-turn').nth(Math.min(count, 141) - 1).waitFor({ state: 'attached' })
  }
  await page.locator('.message-reply').getByText('长会话答复 0', { exact: true }).waitFor({ state: 'attached' })
  assert.equal(await page.locator('.chat-turn').count(), 141)
  assert.equal(await page.locator('.message-reply').getByText('长会话答复 140', { exact: true }).count(), 1)
})
