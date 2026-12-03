const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { basename, dirname, join, resolve } = require('node:path')
const { test } = require('node:test')
const { _electron, expect } = require('@playwright/test')
const { listen, redisFixture } = require('./fixtures/protocol.cjs')

function modelFixture() {
  const requests = []
  const assets = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    requests.push(body)
    const id = 'progress-' + requests.length
    const frame = (delta, finish_reason = null) => {
      response.write(`data: ${JSON.stringify({
        id, object: 'chat.completion.chunk', created: 1, model: 'fixture',
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`)
    }
    const text = body.messages.findLast(message => message.role === 'user').content
    const toolResults = body.messages.filter(message => message.role === 'tool').length
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    frame({ role: 'assistant' })
    function call(assetId, name = 'redis_inspect_key') {
      frame({ tool_calls: [{
        index: 0, id, type: 'function', function: { name, arguments: JSON.stringify({ assetId }) },
      }] })
      frame({}, 'tool_calls')
    }
    if (text.includes('模拟工具文本')) {
      const repairing = body.messages[0].content.includes('上次返回了工具调用文本')
      const parts = repairing
        ? ['<', '｜｜DS', 'ML｜']
        : ['<', '｜｜DS', 'ML｜｜calls>', '<｜｜DSML｜｜invoke name="sql_read">SELECT 1']
      for (const content of parts) frame({ content })
      frame({}, repairing ? 'stop' : 'length')
    } else if (text.includes('重复读取缓存')) {
      if (body.tools) call(assets[0])
      else frame({}, 'length')
    } else if (text.includes('模型收尾没有待查项')) {
      if (text.includes('续跑进度')) {
        frame({ content: '已有证据足够，核对完成。' })
        frame({}, 'stop')
      } else if (body.tools && toolResults < 2) call(assets[toolResults])
      else frame({}, 'stop')
    } else if (text.includes('续跑进度')) {
      if (!toolResults) call(assets[0], 'redis_invalidate_key')
      else if (toolResults === 1) call(assets[8])
      else {
        frame({ content: '已核验第九项缓存。' })
        frame({}, 'stop')
      }
    } else if (body.tools) call(assets[toolResults])
    else {
      frame({ content: '已有八项证据。\n待查：核验第九项缓存。' })
      frame({}, 'stop')
    }
    response.end('data: [DONE]\n\n')
  })
  return { server, requests, assets }
}

test('模型工具文本止损，重复检查提前结束，预算暂停后可恢复证据和只读范围', { timeout: 45_000 }, async t => {
  const model = modelFixture()
  const redis = redisFixture()
  const root = resolve(tmpdir())
  const prefix = 'codehub-agent-progress-'
  const profile = mkdtempSync(join(root, prefix))
  let app
  t.after(async () => {
    await app?.close().catch(() => {})
    model.server.closeAllConnections()
    await new Promise(resolve => model.server.close(resolve))
    await redis.close()
    assert.equal(dirname(resolve(profile)), root)
    assert.ok(basename(profile).startsWith(prefix))
    rmSync(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })
  const [port, redisPort] = await Promise.all([listen(model.server), listen(redis.server)])
  const executablePath = process.env.CODEHUB_APP_EXE
  async function launch() {
    app = await _electron.launch({
      ...(executablePath ? { executablePath } : {}),
      args: [...(executablePath ? [] : [resolve('.')]), `--user-data-dir=${profile}`],
    })
    const page = await app.firstWindow()
    await page.getByRole('region', { name: '统一聊天' }).waitFor()
    return page
  }
  let page = await launch()
  const action = (method, input) => page.evaluate(({ method, input }) => window.codehub[method](input), { method, input })
  async function ipc(method, input) {
    const result = await action(method, input)
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.value
  }
  for (let n = 1; n <= 9; n += 1) {
    const asset = await ipc('saveAsset', {
      config: {
        kind: 'redis', name: `缓存 ${n}`, environment: 'test', host: '127.0.0.1', port: redisPort,
        tls: false, username: 'reader', database: 0, key: redis.key, valueField: 'version',
        writePrefix: n === 1 ? 'test:cache:' : '', writeUsername: n === 1 ? 'writer' : '',
      },
      secret: 'progress-test-token',
      ...(n === 1 && { writeSecret: 'progress-test-write-token' }),
    })
    model.assets.push(asset.id)
  }
  const baseURL = `http://127.0.0.1:${port}/v1`
  await ipc('saveModel', { baseURL, model: 'fixture', apiKey: 'progress-model-token' })
  await page.reload()
  const turn = runId => page.locator(`[data-run-id="${runId}"]`)
  async function start(prompt, assetIds = model.assets) {
    const run = await ipc('start', { prompt, assetIds })
    await page.locator(`[data-conversation-id="${run.conversationId}"]`).click()
    return run
  }

  const malformed = await start('模拟工具文本')
  await expect(turn(malformed.runId).getByText(/模型返回了文本形式的工具调用/)).toBeVisible({ timeout: 3000 })
  await expect(turn(malformed.runId).locator('.message-reply')).toHaveCount(0)
  assert.equal(model.requests.length, 2)

  const beforeDuplicate = model.requests.length
  const duplicate = await start('重复读取缓存')
  await expect(turn(duplicate.runId).getByText(/重复读取没有得到新结果/)).toBeVisible()
  await expect(turn(duplicate.runId).locator('.evidence-status')).toHaveCount(3)
  assert.ok(model.requests.length - beforeDuplicate <= 3)

  const noSummary = await start('模型收尾没有待查项')
  const continueWithoutSummary = turn(noSummary.runId).getByRole('button', { name: '继续排查' })
  await expect(continueWithoutSummary).toBeVisible({ timeout: 3000 })
  await expect(turn(noSummary.runId).getByText(/已保留 2 项证据/)).toBeVisible()
  await continueWithoutSummary.click()
  await expect(page.getByText('已有证据足够，核对完成。', { exact: true })).toBeVisible()
  await expect(page.getByText('本轮已结束', { exact: true })).toBeVisible()
  const afterNoSummary = await ipc('loadConversation', { conversationId: noSummary.conversationId })
  const beforeResumeIds = afterNoSummary.events.filter(update => update.event.kind === 'evidence').map(update => update.event.evidence.id)
  const resumedInput = model.requests.flatMap(body => body.messages).find(message => message.role === 'user'
    && message.content.includes('续跑进度') && message.content.includes('模型收尾没有待查项'))
  assert.ok(resumedInput)
  assert.equal(beforeResumeIds.length, 2)
  assert.ok(beforeResumeIds.every(id => resumedInput.content.includes(id)))

  const pending = await start('依次核验九项缓存')
  await expect(turn(pending.runId).getByText(/已核验 8 项/)).toBeVisible()
  await expect(turn(pending.runId).getByRole('button', { name: '继续排查' })).toBeVisible()
  const evidence = (await ipc('loadConversation', { conversationId: pending.conversationId })).events
    .filter(update => update.event.kind === 'evidence').map(update => update.event.evidence)
  assert.equal(evidence.length, 8)
  const requestsBeforeSwitch = model.requests.length
  await ipc('saveModel', { baseURL, model: 'another-fixture-model' })
  const mismatched = await action('resume', pending.runId)
  assert.equal(mismatched.ok, false)
  assert.match(mismatched.message, /模型配置已变化/)
  assert.equal(model.requests.length, requestsBeforeSwitch)
  await ipc('saveModel', { baseURL, model: 'fixture' })
  await app.close()
  app = undefined
  page = await launch()
  const conversation = page.locator(`[data-conversation-id="${pending.conversationId}"]`)
  await conversation.click()
  const assetCheckbox = page.getByRole('checkbox', { name: '选择资产 缓存 1', exact: true })
  const resumeButton = turn(pending.runId).getByRole('button', { name: '继续排查' })
  await assetCheckbox.uncheck()
  await expect(resumeButton).toBeDisabled()
  await assetCheckbox.check()
  await resumeButton.click()
  await expect(page.getByText('已核验第九项缓存。', { exact: true })).toBeVisible()
  const restored = await ipc('loadConversation', { conversationId: pending.conversationId })
  const resumed = restored.events.find(update => update.event.kind === 'started' && update.event.resumedFrom === pending.runId)
  assert.ok(resumed)
  await expect(turn(resumed.event.runId).getByText('本轮已结束', { exact: true })).toBeVisible()
  const readNames = restored.events.filter(update => update.event.kind === 'evidence').map(update => update.event.evidence.assetName)
  assert.deepEqual(readNames, Array.from({ length: 9 }, (_, index) => `缓存 ${index + 1}`))
  const resumeRequest = model.requests.find(body => body.messages.some(message => message.role === 'user'
    && message.content.includes('续跑进度') && message.content.includes('依次核验九项缓存')))
  assert.ok(resumeRequest.messages.findLast(message => message.role === 'user').content.includes(evidence.at(-1).id))
  assert.ok(resumeRequest.tools.every(tool => tool.function.name !== 'redis_invalidate_key'))
  assert.ok(restored.events.every(update => update.event.kind !== 'approval' && update.event.kind !== 'write'))
  const consumed = await action('resume', pending.runId)
  assert.equal(consumed.ok, false)
  assert.match(consumed.message, /进度已失效/)
})
