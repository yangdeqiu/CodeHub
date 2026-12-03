const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { basename, dirname, join, resolve } = require('node:path')
const { test } = require('node:test')
const { _electron, expect } = require('@playwright/test')
const { Store } = require('../dist/main/store.js')

async function seedProfile(profile) {
  const store = new Store(join(profile, 'codehub.sqlite'), { seal: async value => value, open: async value => value })
  try {
    const assets = [
      { kind: 'postgres', name: '消息中心测试库', environment: 'test', port: 5432, tls: true, username: 'readonly', database: 'messages' },
      { kind: 'redis', name: '通知缓存', environment: 'development', port: 6379, tls: false, username: '', database: 0,
        key: 'cache:notifications', valueField: 'version', writePrefix: '', writeUsername: '' },
      { kind: 'ssh', name: '服务日志主机', environment: 'production', port: 22, username: 'logs',
        fingerprint: 'SHA256:' + 'a'.repeat(43), logPath: '/var/log/services/events.jsonl' },
    ]
    for (const config of assets) await store.saveAsset({ config: { ...config, host: '127.0.0.1' }, secret: 'fixture-secret' })
    await store.saveModel({ baseURL: 'https://api.example.invalid/v1', model: 'deepseek-v4.1-flash', apiKey: 'fixture-key' })
    const profileId = store.modelProfile()
    store.memory.setOptions(profileId, { enabled: true, approveModel: true })
    const runId = randomUUID()
    const candidates = [
      { category: 'preference', key: '排障答复', text: '排障先给结论，再列关键证据。' },
      { category: 'term', key: '消息中心', text: '消息中心指统一通知和推送服务。' },
      { category: 'convention', key: '配置核对', text: '核对配置时先记录环境和版本。' },
    ].map(item => ({ ...item, quote: item.text }))
    const prompt = candidates.map(candidate => candidate.quote).join('\n')
    const { conversationId, turn } = store.conversations.start({ runId, prompt, assets: [], profileId })
    store.conversations.finish({ runId, kind: 'finished', status: 'completed' }, '已记录。')
    store.memory.saveCandidates({ profileId, conversationId, runId, turn, prompt, candidates })

    const entries = [
      { tool: 'postgres_table_row_counts', assetName: assets[0].name, status: '成功', durationMs: 318 },
      { tool: 'redis_inspect_key', assetName: assets[1].name, status: 'failed', durationMs: 127 },
      { tool: 'ssh_read_service_events', assetName: assets[2].name, status: 'pending', durationMs: 936 },
    ]
    for (let index = 0; index < 24; index += 1) {
      store.audit({ ...entries[index % entries.length], id: randomUUID(), source: '聊天' })
    }
    const logs = join(profile, 'logs')
    mkdirSync(logs)
    writeFileSync(join(logs, 'llm-chat.jsonl'), JSON.stringify({
      conversationId, runId, startedAt: new Date().toISOString(), durationMs: 421,
      outcome: 'received', status: 200, request: { body: '{"question":"核对测试结果"}', truncated: false },
      response: { body: 'data: fixture-response\n\n', truncated: false },
    }) + '\n')
  } finally {
    store.close()
  }
}

test('四个管理页在桌面共用视觉布局，窄窗口保留主要操作', { timeout: 45_000 }, async t => {
  const root = resolve(tmpdir())
  const prefix = 'codehub-management-ui-'
  const profile = mkdtempSync(join(root, prefix))
  let app
  t.after(async () => {
    await app?.close().catch(() => {})
    assert.equal(dirname(resolve(profile)), root)
    assert.ok(basename(profile).startsWith(prefix))
    rmSync(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })
  await seedProfile(profile)
  const executablePath = process.env.CODEHUB_APP_EXE
  app = await _electron.launch({
    ...(executablePath ? { executablePath } : {}),
    args: [...(executablePath ? [] : [resolve('.')]), '--user-data-dir=' + profile],
  })
  const page = await app.firstWindow()
  const button = name => page.getByRole('button', { name, exact: true })
  const screenshots = process.env.CODEHUB_MANAGEMENT_SCREENSHOTS
  async function open(name, regionName) {
    await button(name).click()
    const region = page.getByRole('region', { name: regionName, exact: true })
    await expect(region).toBeVisible()
    await expect(page.locator('.main-management .topbar h1')).toHaveText(name)
    return region
  }
  async function checkHorizontalLayout() {
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  }

  for (const size of ['desktop', 'compact']) {
    if (size === 'compact') {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 680))
      await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(915)
    }
    const assets = await open('资产管理', '资产列表')
    const database = assets.getByRole('article', { name: '消息中心测试库' })
    await expect(database.getByText('messages', { exact: true })).toBeVisible()
    await expect(database.getByRole('button', { name: '测试连接' })).toBeVisible()
    await checkHorizontalLayout()
    if (screenshots) await page.screenshot({ path: join(screenshots, size + '-assets.png') })
    await database.getByRole('button', { name: '编辑', exact: true }).click()
    await expect(assets.getByRole('form', { name: '资产配置' }).getByLabel('数据库', { exact: true })).toHaveValue('messages')
    await expect(assets.getByRole('button', { name: '保存资产' })).toBeVisible()
    if (screenshots && size === 'desktop') await page.screenshot({ path: join(screenshots, 'desktop-asset-form.png') })
    await button('取消').click()

    const model = await open('模型设置', '模型设置')
    await expect(model.getByLabel('模型名称')).toHaveValue('deepseek-v4.1-flash')
    await expect(model.getByText('正文日志已关闭', { exact: true })).toBeVisible()
    if (await button('查看日志').count()) await button('查看日志').click()
    const logTable = model.getByRole('table', { name: 'LLM 日志记录' })
    await expect(logTable.getByRole('cell', { name: '421 ms', exact: true })).toBeVisible()
    await checkHorizontalLayout()
    if (screenshots) await page.screenshot({ path: join(screenshots, size + '-model.png') })
    await logTable.getByRole('button', { name: '查看正文' }).click()
    const logBody = page.getByRole('dialog', { name: '日志正文' })
    await expect(logBody.getByText('data: fixture-response', { exact: false })).toBeVisible()
    await logBody.getByRole('button', { name: '关闭', exact: true }).click()

    const memory = await open('全局记忆', '全局记忆')
    await expect(memory.getByRole('heading', { name: '已保存的记忆' })).toBeVisible()
    await expect(memory.getByText('可用', { exact: true })).toBeVisible()
    const preference = memory.locator('.memory-item').filter({ hasText: '排障答复' })
    await expect(preference.locator('blockquote')).toBeHidden()
    await checkHorizontalLayout()
    if (screenshots) await page.screenshot({ path: join(screenshots, size + '-memory.png') })
    await preference.getByText('查看来源', { exact: true }).press('Enter')
    await expect(preference.getByRole('button', { name: '打开原会话' })).toBeVisible()

    const audit = await open('操作审计', '执行记录')
    const table = audit.getByRole('table', { name: '执行记录' })
    await expect(table.getByRole('cell', { name: '失败', exact: true }).first()).toBeVisible()
    await expect(table.getByRole('cell', { name: '等待确认', exact: true }).first()).toBeVisible()
    const auditView = audit.getByRole('region', { name: '审计表格' })
    await checkHorizontalLayout()
    assert.equal(await auditView.evaluate(element => element.scrollHeight > element.clientHeight), true)
    const header = table.getByRole('columnheader', { name: '时间' })
    const before = (await header.boundingBox()).y
    await auditView.evaluate(element => { element.scrollTop = 145 })
    const after = (await header.boundingBox()).y
    assert.ok(Math.abs(before - after) < 2)
    await auditView.evaluate(element => { element.scrollTop = 0 })
    if (screenshots) await page.screenshot({ path: join(screenshots, size + '-audit.png') })
  }
})
