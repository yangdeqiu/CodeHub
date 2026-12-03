const assert = require('node:assert/strict')
const { test } = require('node:test')
const { prepareReadSql } = require('../dist/main/sql-read.js')

const prepare = (kind, sql, params = []) => prepareReadSql({ kind, database: 'fixture' }, { sql, params })

test('通用查询保留聚合、绑定参数和排名顺序，MySQL 目录绑定登记库', () => {
  const grouped = 'WITH counts AS (SELECT state, COUNT(*) AS n FROM public.records WHERE category = $1 GROUP BY state) SELECT * FROM counts ORDER BY n DESC LIMIT 3'
  assert.deepEqual(prepare('postgres', grouped, ["text; with a ' quote"]), {
    text: grouped, values: ["text; with a ' quote"],
  })
  assert.match(prepare('postgres', 'SELECT COUNT(*) FROM pg_tables WHERE schemaname = $1', ['public']).text, /LIMIT 101$/)
  const mysql = prepare('mysql', 'SELECT t.table_name FROM information_schema.tables t WHERE t.table_type = ? ORDER BY t.data_length DESC LIMIT 3', ['BASE TABLE'])
  assert.match(mysql.text, /CAST\(table_schema AS BINARY\) = CAST\(DATABASE\(\) AS BINARY\)/)
  assert.match(mysql.text, /ORDER BY t.data_length DESC LIMIT 3$/)
  assert.deepEqual(mysql.values, ['BASE TABLE'])
})

test('通用查询拒绝修改、锁定、跨库、函数和不匹配的参数', () => {
  const rejected = [
    ['postgres', 'UPDATE public.records SET state = 2'],
    ['postgres', 'WITH changed AS (DELETE FROM public.records RETURNING state) SELECT * FROM changed'],
    ['postgres', 'SELECT state INTO new_table FROM public.records'],
    ['postgres', 'SELECT state FROM secret_records'],
    ['postgres', 'SELECT state FROM public.records FOR UPDATE'],
    ['postgres', 'SELECT public.count(state) FROM public.records'],
    ['postgres', 'SELECT * FROM pg_database'],
    ['postgres', 'SELECT $2', [1]],
    ['mysql', 'SELECT * FROM other_database.records'],
    ['mysql', 'SELECT * FROM (SELECT * FROM other_database.records) AS nested'],
    ['mysql', 'SELECT * FROM information_schema.schemata'],
    ['mysql', "SELECT state FROM records INTO OUTFILE '/tmp/test'"],
    ['mysql', 'SELECT state FROM records FOR UPDATE'],
    ['mysql', 'SELECT fixture.calculate(state) FROM records'],
    ['mysql', 'SELECT 1; SELECT 2'],
    ['mysql', 'SELECT /* comment */ 1'],
    ['mysql', 'SELECT ?'],
    ['mysql', 'SELECT state FROM records LIMIT 101'],
  ]
  for (const [kind, sql, params] of rejected) {
    assert.throws(() => prepare(kind, sql, params), /只读 SELECT|占位符|LIMIT 最多/, sql)
  }
})

test('集合运算返回具体原因并继续拒绝未支持的语法', () => {
  assert.throws(() => prepare('postgres', 'SELECT 1 UNION ALL SELECT 2'), {
    reason: 'unsupported-set-operation',
  })
})
