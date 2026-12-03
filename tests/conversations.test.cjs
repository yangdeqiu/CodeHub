const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { basename, dirname, join, resolve } = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { test } = require('node:test')
const { ConversationContext } = require('../dist/main/conversation-context.js')
const { ConversationStore } = require('../dist/main/conversation-store.js')
const { MemoryStore } = require('../dist/main/memory-store.js')

const endOfHistory = Number.MAX_SAFE_INTEGER

function sqliteFixture(t) {
  const root = resolve(tmpdir())
  const prefix = 'codehub-conversations-'
  const folder = mkdtempSync(join(root, prefix))
  const path = join(folder, 'codehub.sqlite')
  let db
  t.after(() => {
    db?.close()
    assert.equal(dirname(resolve(folder)), root)
    assert.ok(basename(folder).startsWith(prefix))
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
  })
  return function reopen() {
    db?.close()
    db = new DatabaseSync(path)
    return db
  }
}

function asset(name = '同名资产') {
  return { id: randomUUID(), revision: 1, name }
}

function start(store, { conversationId, profileId = 'profile-a', prompt = '排障问题', assets = [] } = {}) {
  return store.start({ conversationId, runId: randomUUID(), prompt, assets, profileId })
}

function complete(store, turn, answer, learnMemory = false) {
  const { runId } = turn.event
  store.append({ runId, kind: 'text', delta: answer, step: 1 })
  store.finish({ runId, kind: 'finished', status: 'completed' }, answer, learnMemory)
}

function recordEvidence(store, turn, sourceAsset, value, ok = true) {
  const { runId } = turn.event
  const evidence = {
    id: randomUUID(), tool: 'sql_query_profile', assetName: sourceAsset.name, environment: 'test',
    ok, durationMs: 1, data: { value },
  }
  store.append({ runId, kind: 'evidence', evidence }, sourceAsset)
  return evidence.id
}

function turnsOnPage(store, conversationId) {
  const pages = []
  let before
  do {
    const page = store.page({ conversationId, before })
    pages.unshift(page.events)
    before = page.nextBefore
  } while (before !== undefined)
  return pages.flat()
}

test('旧运行独立迁入且原记录留存，旧问题只进入首次续聊的模型配置', t => {
  const reopen = sqliteFixture(t)
  let db = reopen()
  db.exec('CREATE TABLE chat_events (seq INTEGER PRIMARY KEY, event TEXT NOT NULL)')
  const runId = randomUUID()
  const oldEvents = [
    { runId: randomUUID(), kind: 'text', delta: '没有开始事件的旧内容' },
    { runId, kind: 'started', prompt: '旧记录原始问题', assets: ['旧库'] },
    { runId, kind: 'text', delta: '旧结果不可发给模型' },
    { runId, kind: 'finished', status: 'completed' },
  ]
  const insert = db.prepare('INSERT INTO chat_events (event) VALUES (?)')
  for (const event of oldEvents) insert.run(JSON.stringify(event))

  let store = new ConversationStore(db)
  assert.equal(store.list({}).items.length, 1)
  assert.deepEqual(store.page({ conversationId: runId }).events.map(item => item.event), oldEvents.slice(1))
  assert.deepEqual(store.contextTurns(runId, 'profile-a', endOfHistory, 10), [])

  const first = start(store, { conversationId: runId, prompt: '第一次接着问' })
  complete(store, first, '已完成')
  const second = start(store, { conversationId: runId, profileId: 'profile-b', prompt: '更换模型后接着问' })
  complete(store, second, '第二个模型的回答')
  db = reopen()
  store = new ConversationStore(db)
  assert.equal(store.list({}).items.length, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM chat_events').get().total, oldEvents.length)
  const firstProfile = store.contextTurns(runId, 'profile-a', endOfHistory, 10)
  assert.deepEqual(firstProfile.map(turn => [turn.prompt, turn.answer, turn.legacy]), [
    ['第一次接着问', '已完成', false], ['旧记录原始问题', '', true],
  ])
  assert.deepEqual(store.contextTurns(runId, 'profile-b', endOfHistory, 10).map(turn => turn.prompt), ['更换模型后接着问'])
})

test('超过旧的 400 条事件后仍能按页浏览全部轮次和会话', t => {
  const reopen = sqliteFixture(t)
  let store = new ConversationStore(reopen())
  const prompts = Array.from({ length: 141 }, (_, i) => '排障问题 ' + i)
  let conversationId
  for (const prompt of prompts) {
    const turn = start(store, { conversationId, prompt })
    conversationId = turn.conversationId
    complete(store, turn, '已完成')
  }
  for (let i = 0; i < 21; i++) {
    const turn = start(store, { prompt: '独立会话 ' + i })
    complete(store, turn, '已完成')
  }

  store = new ConversationStore(reopen())
  const events = turnsOnPage(store, conversationId)
  assert.equal(events.length, 3 * prompts.length)
  assert.deepEqual(events.filter(item => item.event.kind === 'started').map(item => item.event.prompt), prompts)
  assert.equal(new Set(events.map(item => item.seq)).size, events.length)
  const first = store.list({})
  assert.equal(first.items.length, 20)
  assert.ok(first.nextBefore)
  const second = store.list({ before: first.nextBefore })
  assert.equal(second.items.length, 2)
  assert.equal(second.nextBefore, undefined)
  assert.equal(second.items.at(-1).id, conversationId)
})

test('升级保留已有会话，归档分开分页，恢复后沿用原会话', t => {
  const reopen = sqliteFixture(t)
  const legacyDb = reopen()
  const oldStore = new ConversationStore(legacyDb)
  const legacy = start(oldStore, { prompt: '升级前的会话' })
  complete(oldStore, legacy, '旧答复')
  legacyDb.exec('DROP INDEX chat_conversations_by_archive; ALTER TABLE chat_conversations DROP COLUMN archived')

  let store = new ConversationStore(reopen())
  const prior = store.page(legacy).conversation
  assert.equal(prior.archived, false)
  const running = start(store, { conversationId: legacy.conversationId })
  assert.throws(() => store.setArchived({ ...legacy, archived: true }), /会话正在运行/)
  complete(store, running, '续聊答复')
  const timeline = store.page(legacy)

  const change = { conversationId: legacy.conversationId, archived: true }
  const archived = store.setArchived(change)
  assert.deepEqual(archived, { ...timeline.conversation, archived: true })
  assert.deepEqual(store.setArchived(change), archived)
  assert.throws(() => start(store, legacy), /请先恢复已归档的会话/)

  for (let n = 0; n < 21; n += 1) {
    const session = start(store, { prompt: `归档会话 ${n}` })
    complete(store, session, '答复')
    store.setArchived({ conversationId: session.conversationId, archived: true })
  }
  const firstPage = store.list({ archived: true })
  assert.equal(firstPage.items.length, 20)
  assert.equal(new Set(firstPage.items.map(item => item.id)).size, 20)
  const nextPage = store.list({ archived: true, before: firstPage.nextBefore })
  assert.equal(nextPage.items.length, 2)
  assert.deepEqual(nextPage.items.at(-1), archived)
  assert.deepEqual(store.list({}).items, [])

  store = new ConversationStore(reopen())
  assert.deepEqual(store.page(legacy), { ...timeline, conversation: archived })
  assert.deepEqual(store.setArchived({ ...change, archived: false }), timeline.conversation)
  const continued = start(store, { conversationId: legacy.conversationId })
  assert.equal(continued.conversationId, legacy.conversationId)
})

test('上下文按会话、模型配置、资产 ID 和版本筛选历史结论与证据', t => {
  const db = sqliteFixture(t)()
  const conversations = new ConversationStore(db)
  const left = asset()
  const right = asset()
  const currentAssets = new Map([[left.id, left], [right.id, right]])
  const context = new ConversationContext({
    conversations, memory: new MemoryStore(db), getAsset: id => currentAssets.get(id),
  })
  const run = start(conversations, { assets: [left, right], prompt: '保留用户原始问题' })
  const leftEvidence = recordEvidence(conversations, run, left, '左侧结果')
  recordEvidence(conversations, run, right, '右侧结果')
  recordEvidence(conversations, run, { ...left, revision: 2 }, '错误资产版本')
  recordEvidence(conversations, run, left, '失败工具结果', false)
  complete(conversations, run, '与两个资产均相关的答复')

  const sameScope = context.prompt(run.conversationId, endOfHistory, 'profile-a', [right, left], '下一问')
  assert.match(sameScope, /与两个资产均相关的答复/)
  assert.match(sameScope, /右侧结果/)
  assert.match(sameScope, /左侧结果/)
  assert.doesNotMatch(sameScope, /错误资产版本|失败工具结果/)

  const narrower = context.prompt(run.conversationId, endOfHistory, 'profile-a', [left], '下一问')
  assert.match(narrower, /保留用户原始问题/)
  assert.match(narrower, /左侧结果/)
  assert.ok(narrower.includes(leftEvidence))
  assert.doesNotMatch(narrower, /右侧结果|与两个资产均相关的答复/)
  for (let i = 0; i < 6; i++) {
    const newer = start(conversations, { conversationId: run.conversationId, assets: [right], prompt: '较新的问题 ' + i })
    complete(conversations, newer, '仅针对右侧的答复')
  }
  const earlier = context.prompt(run.conversationId, endOfHistory, 'profile-a', [left], '下一问')
  assert.ok(earlier.includes(leftEvidence))
  assert.doesNotMatch(earlier, /右侧结果|仅针对右侧的答复/)
  currentAssets.set(left.id, { ...left, revision: 2 })
  const changedRevision = context.prompt(run.conversationId, endOfHistory, 'profile-a', [left], '下一问')
  assert.doesNotMatch(changedRevision, /左侧结果|右侧结果|错误资产版本|与两个资产均相关的答复/)
  assert.equal(context.prompt(run.conversationId, endOfHistory, 'profile-b', [left, right], '下一问'), '下一问')
  const unrelated = start(conversations, { assets: [left, right] })
  assert.equal(context.prompt(unrelated.conversationId, endOfHistory, 'profile-a', [left, right], '下一问'), '下一问')
})

test('后台队列重启后继续，按当前模型配置领取已完成轮次', t => {
  const reopen = sqliteFixture(t)
  let db = reopen()
  let store = new ConversationStore(db)
  const first = start(store, { assets: [asset()], prompt: '需要提取稳定偏好' })
  complete(store, first, '已完成', true)
  const second = start(store, { prompt: '只维护摘要' })
  complete(store, second, '已完成')
  const otherProfile = start(store, { profileId: 'profile-b' })
  complete(store, otherProfile, '已完成')
  const interrupted = start(store, { prompt: '重启时尚未结束' })

  db = reopen()
  store = new ConversationStore(db)
  assert.equal(store.activeRun().runId, interrupted.event.runId)
  db.exec('BEGIN IMMEDIATE')
  store.recoverInterrupted()
  db.exec('COMMIT')
  assert.equal(store.activeRun(), null)
  assert.equal(store.page({ conversationId: interrupted.conversationId }).events.at(-1).event.status, 'cancelled')
  assert.equal(store.nextMaintenance('profile-a').runId, first.event.runId)
  assert.equal(store.nextMaintenance('profile-a').learnMemory, true)
  assert.equal(store.nextMaintenance('profile-b').runId, otherProfile.event.runId)
  store.finishMaintenance(first.event.runId)
  store = new ConversationStore(reopen())
  assert.equal(store.nextMaintenance('profile-a').runId, second.event.runId)
  assert.equal(store.nextMaintenance('profile-a').learnMemory, false)
  store.finishMaintenance(second.event.runId)
  assert.equal(store.nextMaintenance('profile-a'), null)
})

test('全局记忆只收录可溯源候选，重复候选、人工修改和删除均能持久化', t => {
  const reopen = sqliteFixture(t)
  let memory = new MemoryStore(reopen())
  const conversationId = randomUUID()
  const quote = '以后代码解释先用中文说结论'
  const updatedQuote = '从现在起，请先用中文简述结论'
  function save(turn, text, { key = 'JAVA 风格', prompt = quote, candidateQuote = prompt } = {}) {
    memory.saveCandidates({
      profileId: 'profile-a', conversationId, runId: randomUUID(), turn, prompt,
      candidates: [{ category: 'preference', key, text, quote: candidateQuote }],
    })
  }
  save(1, '凭空提取的要求', { candidateQuote: '原文没有这一句' })
  save(1, quote, { prompt: quote + '。密码：测试专用字符串', candidateQuote: quote })
  assert.deepEqual(memory.state('profile-a').items, [])
  save(2, '解释代码时先给中文结论')
  const first = memory.state('profile-a').items[0]
  assert.equal(first.text, quote)
  save(3, '先用中文简述结论', { key: ' Ｊａｖａ  风格 ', prompt: updatedQuote })
  save(2, '较早任务的迟到结果')
  const updated = memory.state('profile-a').items
  assert.equal(updated.length, 1)
  assert.equal(updated[0].id, first.id)
  assert.equal(updated[0].revision, first.revision + 1)
  assert.equal(updated[0].text, '先用中文简述结论')
  assert.equal(updated[0].source.quote, updatedQuote)
  assert.deepEqual(memory.select('profile-b', '代码风格'), [])

  memory.edit({ id: first.id, revision: updated[0].revision, text: '先用中文简述结论和风险' })
  assert.throws(() => memory.edit({ id: first.id, revision: updated[0].revision, text: '过期的手工修改' }), /刷新/)
  save(4, '不应覆盖人工修改')
  assert.equal(memory.state('profile-a').items[0].text, '先用中文简述结论和风险')
  memory.remove(first.id)
  memory = new MemoryStore(reopen())
  save(5, '不应恢复已删除的偏好', { key: 'java 风格' })
  assert.deepEqual(memory.state('profile-a').items, [])
})

test('摘要游标只允许基于当前版本前进，并隔离模型和资产范围', t => {
  const reopen = sqliteFixture(t)
  let memory = new MemoryStore(reopen())
  const conversationId = randomUUID()
  memory.saveSummary(conversationId, 'profile-a', 'scope-a', 0, { through: 5, text: '首次摘要' })
  memory.saveSummary(conversationId, 'profile-a', 'scope-a', 0, { through: 6, text: '过期的首次写入' })
  memory.saveSummary(conversationId, 'profile-a', 'scope-a', 5, { through: 8, text: '最新摘要' })
  memory.saveSummary(conversationId, 'profile-a', 'scope-a', 5, { through: 9, text: '迟到覆盖' })
  memory.saveSummary(conversationId, 'profile-a', 'scope-a', 8, { through: 7, text: '倒退游标' })
  memory = new MemoryStore(reopen())
  assert.deepEqual(memory.getSummary(conversationId, 'profile-a', 'scope-a'), { through: 8, text: '最新摘要' })
  assert.equal(memory.getSummary(conversationId, 'profile-a', 'scope-b'), null)
  assert.equal(memory.getSummary(conversationId, 'profile-b', 'scope-a'), null)
})
