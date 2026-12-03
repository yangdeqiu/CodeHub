const assert = require('node:assert/strict')
const { test } = require('node:test')
const { Client } = require('pg')
const { withRankSnapshot } = require('../dist/main/postgres-ranking.js')
const { Store } = require('../dist/main/store.js')
const { Tools } = require('../dist/main/tools.js')
const { readTools, postgresTableRowsTool } = require('../dist/shared/tools.js')
const { postgresFixture } = require('./fixtures/postgres.cjs')

test('工作台用完整的 PostgreSQL 统计范围查询表行数', {
  skip: !process.env.CODEHUB_PG_BIN && '设置 CODEHUB_PG_BIN 以启动独立测试集群',
  timeout: 45_000,
}, async t => {
  const pg = await postgresFixture()
  t.after(() => pg.close())
  const schemaName = 'row metrics'
  await pg.runAdminSql(`
    CREATE SCHEMA "row metrics";
    CREATE TABLE "row metrics"."event root" (n integer) PARTITION BY RANGE (n);
    CREATE TABLE public.metrics_recent PARTITION OF "row metrics"."event root" FOR VALUES FROM (10) TO (20);
    CREATE TABLE "row metrics".metrics_old PARTITION OF "row metrics"."event root" FOR VALUES FROM (0) TO (10);
    INSERT INTO "row metrics"."event root" VALUES (1), (10), (11), (12);
    CREATE TABLE "row metrics"."empty table" (n integer);
    CREATE VIEW "row metrics".ignored_view AS SELECT 1;
    GRANT USAGE ON SCHEMA "row metrics" TO ${pg.username};
    GRANT SELECT ON "row metrics"."event root", "row metrics"."empty table" TO ${pg.username};
  `)

  const store = new Store(':memory:', { seal: async value => value, open: async value => value })
  t.after(() => store.close())
  const asset = await store.saveAsset({
    config: {
      kind: 'postgres', environment: 'test', name: '行数工具测试库', host: '127.0.0.1', port: pg.port,
      tls: false, username: pg.username, database: pg.database,
    },
    secret: pg.password,
  })
  const tools = new Tools(store)
  const scope = {
    principal: { kind: 'chat', runId: 'fixture' },
    assets: new Map([[asset.id, { id: asset.id, revision: asset.revision }]]),
  }
  const name = postgresTableRowsTool.name
  assert.equal(Object.hasOwn(readTools, name), false)

  async function read(options, queryLimit = 8) {
    const budget = { remainingQueries: queryLimit, remainingMs: 8000 }
    const evidence = await tools.read(scope, name, {
      assetId: asset.id, schemaName, tableScope: 'logical', order: 'rows_desc', limit: 1, ...options,
    }, new AbortController().signal, budget)
    assert.equal(evidence.data.queries, queryLimit - budget.remainingQueries)
    return evidence
  }

  const logical = await read({})
  assert.equal(logical.ok, true)
  assert.equal(logical.data.complete, true)
  assert.equal(logical.data.matchedTableCount, 2)
  assert.deepEqual(logical.data.counts, [{ schema: schemaName, table: 'event root', rows: '4' }])

  const lowest = await read({ order: 'rows_asc', limit: 2 })
  assert.equal(lowest.ok, true)
  assert.deepEqual(lowest.data.counts, [
    { schema: schemaName, table: 'empty table', rows: '0' },
    { schema: schemaName, table: 'event root', rows: '4' },
  ])

  const capped = await read({}, 1)
  assert.equal(capped.ok, false)
  assert.equal(capped.data.matchedTableCount, 2)
  assert.equal(capped.data.countedTableCount, 0)
  assert.equal(capped.data.counts, undefined)

  const forbiddenLeaf = await read({ tableScope: 'physical' })
  assert.equal(forbiddenLeaf.ok, false)
  assert.equal(forbiddenLeaf.data.complete, false)
  assert.equal(forbiddenLeaf.data.counts, undefined)
  assert.match(forbiddenLeaf.data.error, /权限/)

  await pg.runAdminSql('GRANT SELECT ON "row metrics".metrics_old TO ' + pg.username)
  const physical = await read({ tableScope: 'physical', order: 'name', limit: 2 })
  assert.equal(physical.ok, true)
  assert.deepEqual(physical.data.counts, [
    { schema: schemaName, table: 'empty table', rows: '0' },
    { schema: schemaName, table: 'metrics_old', rows: '1' },
  ])

  const client = new Client({
    host: '127.0.0.1', port: pg.port, user: pg.username, database: pg.database, password: pg.password,
    statement_timeout: 3000, lock_timeout: 3000,
  })
  await client.connect()
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    let directoryRead = false
    const changed = await withRankSnapshot({ schema: schemaName, top: 2, tableScope: 'logical' }, () => true,
      new AbortController().signal, undefined, { sqlBytes: 4096, rows: 100, columns: 64, resultBytes: 12 * 1024 },
      execute => execute({
        read: async (text, values) => {
          const { rows } = await client.query({ text, values, rowMode: 'array' })
          if (!directoryRead) {
            directoryRead = true
            await pg.runAdminSql('TRUNCATE TABLE public.metrics_recent')
          }
          return rows
        },
        savepoint: command => client.query(command),
      }))
    assert.equal(changed.kind, 'incomplete')
    assert.match(changed.reason, /分区存储发生变化/)
    assert.equal(changed.top, undefined)
  } finally {
    await client.end()
  }
})
