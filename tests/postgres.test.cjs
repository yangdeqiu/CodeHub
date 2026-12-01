const assert = require('node:assert/strict')
const { test } = require('node:test')
const { checkConnection, readSql } = require('../dist/main/drivers.js')
const { postgresFixture } = require('./fixtures/postgres.cjs')

test('PostgreSQL 真连接使用参数绑定，只返回登记列并拒绝错误凭据', {
  skip: !process.env.CODEHUB_PG_BIN && '设置 CODEHUB_PG_BIN 以启动独立测试集群',
  timeout: 60_000,
}, async t => {
  const { password, close, ...connection } = await postgresFixture()
  t.after(close)
  const config = {
    ...connection, kind: 'postgres', name: '测试发布库', environment: 'test', host: '127.0.0.1', tls: false,
  }
  const asset = { id: 'fixture', revision: 1, config, secret: password, hasSecret: true, hasWriteSecret: false }
  const signal = new AbortController().signal
  await checkConnection(asset, signal)
  assert.deepEqual(await readSql(asset, 'fleet', signal), { rows: [{ value: '2' }], truncated: false })
  assert.deepEqual(await readSql(asset, "fleet's test", signal), { rows: [{ value: '3' }], truncated: false })
  await assert.rejects(checkConnection({ ...asset, secret: 'wrong-password' }, signal), /账号认证失败/)
  await assert.rejects(readSql({ ...asset, config: { ...config, resultColumn: 'internal' } }, 'fleet', signal), { code: '42501' })
})
