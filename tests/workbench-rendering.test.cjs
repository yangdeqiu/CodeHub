const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { basename, dirname, join, resolve } = require('node:path')
const { test } = require('node:test')
const { _electron, expect } = require('@playwright/test')
const { Store } = require('../dist/main/store.js')

const question = '当前数据库行数排在前三的表有哪些？'
const assetName = '演示数据库 · 测试环境'
const reply = [
  '## 精确行数排行',
  '',
  '已核对 **129 张逻辑表**。分区行计入根表，以下结果按行数降序排列。',
  '',
  '| 排名 | 数据表 | 精确行数 |',
  '| ---: | --- | ---: |',
  '| 1 | `public.demo_events` | 120,000 |',
  '| 2 | `public.demo_items` | 52,000 |',
  '| 3 | `public.demo_runs` | 16,000 |',
  '',
  '> 所有计数来自同一个只读快照。',
  '',
  '```sql',
  'SELECT count(*) FROM public.demo_events;',
  '```',
  '',
  '## 展示边界',
  '',
  '- 加粗、*斜体*和~~删除线~~',
  '- [参考地址](https://example.invalid/docs)',
  '- ![模型图片描述](https://example.invalid/diagram.png)',
  '',
  '<strong id="model-html">模型里的 HTML</strong>',
  '',
  '| ' + Array.from({ length: 10 }, (_, index) => '有较长名称的查询结果字段_' + index).join(' | ') + ' |',
  '| ' + Array.from({ length: 10 }, () => '---').join(' | ') + ' |',
  '| ' + Array.from({ length: 10 }, () => '数据值').join(' | ') + ' |',
].join('\n')

test('桌面工作台以可读格式展示回复，原始证据按需展开', { timeout: 35_000 }, async t => {
  const root = resolve(tmpdir())
  const prefix = 'codehub-workbench-ui-'
  const profile = mkdtempSync(join(root, prefix))
  let app
  t.after(async () => {
    await app?.close().catch(() => {})
    assert.equal(dirname(resolve(profile)), root)
    assert.ok(basename(profile).startsWith(prefix))
    rmSync(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })

  const store = new Store(join(profile, 'codehub.sqlite'), {
    seal: async value => value, open: async value => value,
  })
  let conversationId
  const runId = randomUUID()
  try {
    await store.saveModel({ baseURL: 'http://127.0.0.1:9/v1', model: 'deepseek-v4.1-flash', apiKey: 'fixture' })
    const asset = await store.saveAsset({
      config: {
        kind: 'postgres', environment: 'test', name: assetName, host: '127.0.0.1', port: 5432,
        tls: false, username: 'fixture', database: 'fixture_db',
      },
      secret: 'fixture',
    })
    const assetRef = { id: asset.id, revision: asset.revision, name: assetName }
    const { conversationId: id } = store.conversations.start({
      runId, prompt: question, assets: [assetRef], profileId: store.modelProfile(),
    })
    conversationId = id
    const tool = 'postgres_table_row_counts'
    store.conversations.append({ runId, kind: 'tool', tool, assetName })
    store.conversations.append({
      runId, kind: 'evidence', evidence: {
        id: randomUUID(), tool, assetName, environment: 'test', ok: true, durationMs: 219,
        data: { matchedTableCount: 129, complete: true },
      },
    }, assetRef)
    store.conversations.append({ runId, kind: 'text', delta: reply })
    store.conversations.finish({ runId, kind: 'finished', status: 'completed' }, reply)
  } finally {
    store.close()
  }

  const executablePath = process.env.CODEHUB_APP_EXE
  app = await _electron.launch({
    ...(executablePath ? { executablePath } : {}),
    args: [...(executablePath ? [] : [resolve('.')]), '--user-data-dir=' + profile],
  })
  const page = await app.firstWindow()
  const externalRequests = []
  page.on('request', request => {
    if (request.url().startsWith('https://example.invalid/')) externalRequests.push(request.url())
  })
  await page.locator('[data-conversation-id="' + conversationId + '"]').click()
  const turn = page.locator('[data-run-id="' + runId + '"]')
  const markdown = turn.locator('.reply-markdown')
  await expect(markdown.getByRole('heading', { name: '精确行数排行' })).toBeVisible()
  await expect.poll(() => page.locator('.transcript').evaluate(panel =>
    panel.scrollHeight - panel.scrollTop - panel.clientHeight)).toBeLessThanOrEqual(2)
  await expect(markdown.locator('strong').filter({ hasText: '129 张逻辑表' })).toBeVisible()
  await expect(markdown.getByRole('table').first().getByRole('cell', { name: '120,000', exact: true })).toBeVisible()
  await expect(markdown.locator('blockquote')).toHaveText('所有计数来自同一个只读快照。')
  await expect(markdown.locator('pre code')).toHaveText('SELECT count(*) FROM public.demo_events;')
  await expect(markdown.getByText('参考地址')).toHaveAttribute('title', 'https://example.invalid/docs')
  await expect(markdown.getByText('模型图片描述')).toBeVisible()
  await expect(markdown.getByText('<strong id="model-html">模型里的 HTML</strong>')).toBeVisible()
  await expect(markdown.locator('img, a, #model-html')).toHaveCount(0)
  assert.deepEqual(externalRequests, [])

  const evidence = turn.locator('details.evidence')
  await expect(turn.locator('.timeline-detail')).toHaveCount(0)
  await expect(evidence.locator('summary')).toContainText('成功')
  await expect(evidence.locator('pre')).toBeHidden()
  await evidence.locator('summary').press('Enter')
  await expect(evidence.locator('pre')).toContainText('"matchedTableCount": 129')
  await evidence.locator('summary').click()
  await expect(evidence.locator('pre')).toBeHidden()

  const screenshots = process.env.CODEHUB_WORKBENCH_SCREENSHOTS
  if (screenshots) {
    await evidence.locator('summary').evaluate(summary => summary.blur())
    await page.locator('.transcript').evaluate(panel => { panel.scrollTop = 0 })
    await page.screenshot({ path: join(screenshots, 'workbench.png') })
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 660))
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(915)
  await expect.poll(() => markdown.locator('.reply-table').last().evaluate(table => table.scrollWidth > table.clientWidth)).toBe(true)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth === window.innerWidth), true)
  await expect(page.getByRole('textbox', { name: '排障问题' })).toBeVisible()
  if (screenshots) {
    await page.locator('.transcript').evaluate(panel => { panel.scrollTop = 0 })
    await page.screenshot({ path: join(screenshots, 'workbench-compact.png') })
  }
})
