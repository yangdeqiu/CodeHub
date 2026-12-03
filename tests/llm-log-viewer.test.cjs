const assert = require('node:assert/strict')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { basename, dirname, join, resolve } = require('node:path')
const { test } = require('node:test')
const { _electron, expect } = require('@playwright/test')

function entry(number) {
  return JSON.stringify({
    conversationId: 'fixture-conversation',
    runId: `fixture-run-${number}`,
    startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, number)).toISOString(),
    durationMs: 100 + number,
    outcome: number === 2 ? 'network-error' : 'received',
    status: number === 2 ? null : number === 1 ? 429 : 200,
    request: { body: `{"question":"fixture-request-${number}"}`, truncated: false },
    response: number === 2 ? null : { body: `data: fixture-response-${number}\n\n`, truncated: number === 1 },
  }) + '\n'
}

test('在模型设置分页回看两期日志，轮转后仍能打开原页正文', { timeout: 35_000 }, async t => {
  const root = resolve(tmpdir())
  const prefix = 'codehub-llm-viewer-'
  const profile = await mkdtemp(join(root, prefix))
  const directory = join(profile, 'logs')
  const current = join(directory, 'llm-chat.jsonl')
  const previous = join(directory, 'llm-chat.previous.jsonl')
  let app
  t.after(async () => {
    await app?.close().catch(() => {})
    assert.equal(dirname(resolve(profile)), root)
    assert.ok(basename(profile).startsWith(prefix))
    await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })

  const executablePath = process.env.CODEHUB_APP_EXE
  app = await _electron.launch({
    ...(executablePath ? { executablePath } : {}),
    args: [...(executablePath ? [] : [resolve('.')]), `--user-data-dir=${profile}`],
  })
  const window = await app.firstWindow()
  const button = name => window.getByRole('button', { name, exact: true })
  await button('模型设置').click()
  await button('开启正文日志').waitFor()
  await button('查看日志').click()
  const viewer = window.getByRole('region', { name: '对话日志列表' })
  await expect(viewer.getByText('还没有保存的对话日志。')).toBeVisible()

  await mkdir(directory, { recursive: true })
  const archived = Array.from({ length: 5 }, (_, index) => entry(index + 1)).join('')
  const active = Array.from({ length: 7 }, (_, index) => entry(index + 7)).join('')
  await writeFile(previous, archived + '无效记录\n' + entry(6).trimEnd())
  await writeFile(current, active + '{"未写完"')
  const listing = await window.evaluate(() => window.codehub.listLlmLogs({}))
  assert.equal(listing.ok, true)
  assert.equal(listing.value.total, 13)
  assert.equal(listing.value.skipped, 2)
  assert.ok(!JSON.stringify(listing).includes('fixture-request-'))
  await button('刷新日志').click()
  await expect(viewer.getByText('13 条日志', { exact: true })).toBeVisible()
  await expect(viewer.getByText('已跳过 2 条损坏或未写完的记录。')).toBeVisible()
  const rows = () => viewer.locator('tbody tr')
  await expect(rows()).toHaveCount(10)
  await expect(rows().first()).toContainText('113 ms')
  await expect(rows().last()).toContainText('104 ms')
  await expect(button('上一页')).toBeDisabled()

  await writeFile(previous, active)
  await writeFile(current, entry(14) + entry(15))
  await button('下一页').click()
  await expect(rows()).toHaveCount(3)
  await expect(rows().first()).toContainText('103 ms')
  await expect(button('下一页')).toBeDisabled()
  const dialog = window.getByRole('dialog', { name: '日志正文' })
  await rows().last().getByRole('button', { name: '查看正文' }).click()
  await expect(dialog.getByText('fixture-run-1')).toBeVisible()
  await expect(dialog.getByText('{"question":"fixture-request-1"}')).toBeVisible()
  await expect(dialog.getByText('data: fixture-response-1')).toBeVisible()
  await expect(dialog.getByText('响应正文已截断。')).toBeVisible()
  await button('关闭').click()
  await expect(dialog).not.toBeVisible()
  await rows().nth(1).getByRole('button', { name: '查看正文' }).click()
  await expect(dialog.getByText('未收到响应正文。')).toBeVisible()
  await button('关闭').click()

  await button('上一页').click()
  await expect(rows().first()).toContainText('113 ms')
  await button('刷新日志').click()
  await expect(viewer.getByText('9 条日志', { exact: true })).toBeVisible()
  await expect(rows().first()).toContainText('115 ms')
  await expect(button('下一页')).toBeDisabled()
})
