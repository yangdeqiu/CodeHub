const assert = require('node:assert/strict')
const { test } = require('node:test')
const { checkConnection, readSql, readSqlQuery } = require('../dist/main/drivers.js')
const { postgresFixture } = require('./fixtures/postgres.cjs')

test('PostgreSQL 在同一库查询不同表和 Schema，保留账号权限和参数绑定', {
  skip: !process.env.CODEHUB_PG_BIN && '设置 CODEHUB_PG_BIN 以启动独立测试集群',
  timeout: 60_000,
}, async t => {
  const { password, close, schemaName, table, filterColumn, resultColumn, ...connection } = await postgresFixture()
  t.after(close)
  const config = {
    ...connection, kind: 'postgres', name: '测试发布库', environment: 'test', host: '127.0.0.1', tls: false,
  }
  const asset = { id: 'fixture', revision: 1, config, secret: password, hasSecret: true, hasWriteSecret: false }
  const signal = new AbortController().signal
  const lookup = { table, filterColumn, resultColumn, value: 'fleet' }
  await checkConnection(asset, signal)
  assert.deepEqual(await readSql(asset, lookup, signal), { rows: [{ value: '2' }], truncated: false })
  assert.deepEqual(await readSql(asset, { ...lookup, value: "fleet's test" }, signal), { rows: [{ value: '3' }], truncated: false })
  const releaseChecks = {
    schemaName: 'ops', table: 'release_checks', filterColumn: 'service', resultColumn: 'status', value: 'fleet',
  }
  assert.deepEqual(await readSql(asset, releaseChecks, signal), { rows: [{ value: 'healthy' }], truncated: false })
  for (const [value, count] of [['exact-100', 100], ['more-than-100', 150]]) {
    const result = await readSql(asset, { ...releaseChecks, value }, signal)
    assert.equal(result.rows.length, count)
    assert.equal(result.truncated, false, `${count} 条短记录都能放入结果大小上限`)
  }
  const wide = await readSql(asset, { ...releaseChecks, value: 'wide-results' }, signal)
  assert.equal(wide.truncated, true)
  assert.ok(wide.rows.length > 0 && wide.rows.length < 150)
  const empty = await readSql(asset, { ...releaseChecks, value: 'many-empty-results' }, signal)
  assert.equal(empty.truncated, true)
  assert.equal(empty.rows.length, 945)
  await assert.rejects(checkConnection({ ...asset, secret: 'wrong-password' }, signal), /账号认证失败/)
  await assert.rejects(checkConnection({ ...asset, config: { ...config, database: 'missing_db' } }, signal), /目标数据库不存在/)
  await assert.rejects(checkConnection({ ...asset, config: { ...config, tls: true } }, signal), /目标数据库未启用 TLS/)
  await assert.rejects(readSql(asset, { ...lookup, schemaName, resultColumn: 'internal' }, signal), { code: '42501' })

  const query = (sql, params = []) => readSqlQuery(asset, { sql, params }, signal)
  const release = await query(
    'SELECT release_version, service FROM public.codehub_releases WHERE service = $1', ["fleet's test"],
  )
  assert.deepEqual(release, { columns: ['release_version', 'service'], rows: [['3', "fleet's test"]], truncated: false })
  const count = await query(
    'SELECT COUNT(*) AS table_count FROM information_schema.tables WHERE table_schema = $1 AND table_type = $2',
    [schemaName, 'BASE TABLE'],
  )
  assert.deepEqual(count.columns, ['table_count'])
  assert.equal(String(count.rows[0][0]), '1')
  assert.equal(count.truncated, false)

  const ranking = await query([
    'SELECT n.nspname AS schema_name, c.relname AS table_name, pg_catalog.pg_total_relation_size(c.oid) AS total_bytes',
    'FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace',
    "WHERE c.relkind = 'r' AND n.nspname IN ('public', 'ops', 'pg_catalog')",
    'ORDER BY total_bytes DESC, schema_name, table_name LIMIT 3',
  ].join(' '))
  assert.deepEqual(ranking.columns, ['schema_name', 'table_name', 'total_bytes'])
  assert.equal(ranking.rows.length, 3)
  assert.ok(ranking.rows.every((row, i, rows) => i === 0 || BigInt(rows[i - 1][2]) >= BigInt(row[2])))
  assert.equal(ranking.truncated, false)

  const projection = 'SELECT status FROM ops.release_checks WHERE service = $1'
  assert.equal((await query(projection, ['exact-100'])).truncated, false)
  const bounded = await query(projection, ['more-than-100'])
  assert.equal(bounded.rows.length, 100)
  assert.equal(bounded.truncated, true)
})
