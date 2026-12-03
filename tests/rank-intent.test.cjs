const assert = require('node:assert/strict')
const { test } = require('node:test')
const { resolveRankScope, suggestDiskRanking } = require('../dist/main/rank-intent.js')

const noHistory = () => []

test('查表提示沿用排行数量和范围，已有明确口径时留空', () => {
  assert.equal(suggestDiskRanking('数据量最大的3张表是哪些?', 'public'), '按磁盘占用查 public 下最大的 3 张表')
  assert.equal(suggestDiskRanking('查 ops 下最大的两张表', 'ops'), '按磁盘占用查 ops 下最大的 2 张表')
  for (const prompt of ['ops 下最大的三张表', '按精确行数查最大的三张表', '最大的 21 张表', 'public 下有多少张表？']) {
    assert.equal(suggestDiskRanking(prompt, 'public'), undefined, prompt)
  }
})

test('仅在范围清楚时接管 PostgreSQL 全范围精确排行', () => {
  assert.deepEqual(resolveRankScope('全库按真实行数排名前三张表', false, noHistory), { schema: null, top: 3 })
  assert.deepEqual(resolveRankScope('找出 public schema 里按精确行数最多的3张表', false, noHistory), {
    schema: 'public', top: 3,
  })
  assert.deepEqual(resolveRankScope('在 audit 下按实际行数排名前三张表', false, noHistory), {
    schema: 'audit', top: 3,
  })
  for (const prompt of [
    '只给 SQL，不要执行，查询全库精确行数前三张表',
    '统计前 3 张表的记录数',
    '看前3天的表，按精确行数排名',
    '只对 orders 和 users 两张表按精确行数排前三',
    '想看 student 开头的表按行数排名前3',
    '全库估算行数排名前三张表',
  ]) {
    assert.equal(resolveRankScope(prompt, false, noHistory), undefined, prompt)
  }
})

test('原提问和明确计数的追问确定名次和口径，续办沿用已存目标', () => {
  const history = () => [{ prompt: '数据量最大的3张表是哪些?', goal: undefined }]
  assert.deepEqual(resolveRankScope('你不可以直接count每张表吗？', false, history), { schema: null, top: 3 })
  const goal = { assetId: '10000000-0000-4000-8000-000000000001', revision: 2, schema: 'ops', top: 3 }
  assert.deepEqual(resolveRankScope('继续', true, () => [{ prompt: '继续', goal }]), { schema: 'ops', top: 3, tableScope: 'physical' })
  assert.deepEqual(resolveRankScope('继续', true, () => [{ prompt: '继续', goal: { ...goal, tableScope: 'logical' } }]), {
    schema: 'ops', top: 3, tableScope: 'logical',
  })
  assert.deepEqual(resolveRankScope('继续', true, () => [{ prompt: '继续', goal, sameAsset: false }]), {
    schema: 'ops', top: 3, tableScope: 'physical', needsScopeConfirmation: true,
  })
  assert.equal(resolveRankScope('继续', true, noHistory), undefined)
})
