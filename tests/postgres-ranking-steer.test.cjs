const assert = require('node:assert/strict')
const { test } = require('node:test')
const { withRankSnapshot } = require('../dist/main/postgres-ranking.js')

const catalog = [
  ['11', 'public', 'first_table', '8192', false, '101'],
  ['12', 'public', 'second_table', '8192', false, '102'],
]
const limits = { sqlBytes: 4096, rows: 100, columns: 2, resultBytes: 8192 }
const steerReason = '已收到补充提示，原范围的精确计数已暂停'

test('精确排行等待当前 SQL 完成并保留覆盖数，再结束快照', async () => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const commands = []
  let queued = false
  let spent = 0

  const pending = withRankSnapshot({ top: 2 }, () => { spent += 1; return true }, new AbortController().signal,
    () => 8 - spent, limits, async execute => {
      const outcome = await execute({
        read: async (_sql, parameters) => {
          commands.push('SELECT')
          if (spent === 1) return catalog
          assert.deepEqual(parameters, [['"public"."first_table"']])
          started.resolve()
          await release.promise
          return [[['11:101'], '10']]
        },
        savepoint: async command => { commands.push(command) },
      })
      commands.push('ROLLBACK')
      return outcome
    }, () => queued)

  await started.promise
  queued = true
  assert.deepEqual(commands, ['SELECT', 'SAVEPOINT rank_batch', 'SELECT'])
  release.resolve()

  assert.deepEqual(await pending, { kind: 'incomplete', expected: 2, counted: 1, queries: 2, reason: steerReason })
  assert.equal(spent, 2)
  assert.deepEqual(commands, ['SELECT', 'SAVEPOINT rank_batch', 'SELECT', 'RELEASE SAVEPOINT rank_batch', 'ROLLBACK'])
})

test('待生效提示阻止超时后拆批重试', async () => {
  const commands = []
  let queued = false
  let spent = 0
  const outcome = await withRankSnapshot({ top: 2 }, () => { spent += 1; return true }, new AbortController().signal,
    () => 8 - spent, { ...limits, columns: 3 }, async execute => {
      const result = await execute({
        read: async () => {
          commands.push('SELECT')
          if (spent === 1) return catalog
          queued = true
          throw Object.assign(new Error('statement timeout'), { code: '57014' })
        },
        savepoint: async command => { commands.push(command) },
      })
      commands.push('ROLLBACK')
      return result
    }, () => queued)

  assert.deepEqual(outcome, { kind: 'incomplete', expected: 2, counted: 0, queries: 2, reason: steerReason })
  assert.deepEqual(commands, ['SELECT', 'SAVEPOINT rank_batch', 'SELECT', 'ROLLBACK'])
})
