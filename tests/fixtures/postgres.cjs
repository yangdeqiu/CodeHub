const assert = require('node:assert/strict')
const { execFile, spawn } = require('node:child_process')
const { existsSync } = require('node:fs')
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const { createServer } = require('node:net')
const { tmpdir } = require('node:os')
const { basename, dirname, join, resolve } = require('node:path')
const { promisify } = require('node:util')
const { listen } = require('./protocol.cjs')

const exec = promisify(execFile)
const suffix = process.platform === 'win32' ? '.exe' : ''

async function postgresFixture(pgBin = process.env.CODEHUB_PG_BIN) {
  if (!pgBin) throw new Error('设置 CODEHUB_PG_BIN 以启动独立测试集群')
  const temporaryRoot = resolve(tmpdir())
  const folder = await mkdtemp(join(temporaryRoot, 'codehub-pg-test-'))
  const data = join(folder, 'data')
  const passwordFile = join(folder, 'initPassword.txt')
  const logFile = join(folder, 'server.log')
  const adminPassword = 'fixture-admin-password'
  const password = 'fixture-read-password'
  const username = 'codehub_reader'
  const database = 'postgres'
  const table = 'codehub_releases'
  const schemaName = 'public'
  const filterColumn = 'service'
  const resultColumn = 'release_version'
  const run = (command, args, env = process.env) => exec(join(pgBin, command + suffix), args, {
    env, windowsHide: true, timeout: 20_000,
  })
  async function close() {
    if (existsSync(join(data, 'postmaster.pid'))) {
      await run('pg_ctl', ['stop', '-D', data, '-m', 'fast', '-w'])
    }
    assert.equal(dirname(resolve(folder)), temporaryRoot)
    assert.ok(basename(folder).startsWith('codehub-pg-test-'))
    await rm(folder, { recursive: true, force: true, maxRetries: 3 })
  }
  try {
    await writeFile(passwordFile, adminPassword + '\n', 'utf8')
    await run('initdb', ['-D', data, '-U', 'postgres', '--locale=C', '-E', 'UTF8', '-A', 'scram-sha-256', '--pwfile', passwordFile])
    const reserve = createServer()
    const port = await listen(reserve)
    await new Promise((resolve, reject) => reserve.close(error => error ? reject(error) : resolve()))
    const startArgs = ['start', '-D', data, '-l', logFile, '-o', `-h 127.0.0.1 -p ${port} -c shared_buffers=16MB`, '-w']
    await new Promise((resolve, reject) => {
      // 便携 Windows 版可能将管道句柄交给服务进程，启动结果以 pg_ctl 的退出状态为准。
      const child = spawn(join(pgBin, 'pg_ctl' + suffix), startArgs, { stdio: 'ignore', windowsHide: true, timeout: 20_000 })
      child.once('error', reject)
      child.once('exit', code => code === 0 ? resolve() : reject(new Error('测试 PostgreSQL 启动失败')))
    })
    const adminSql = `
      CREATE ROLE ${username} LOGIN PASSWORD '${password}';
      CREATE TABLE ${table} (${filterColumn} text NOT NULL, ${resultColumn} text NOT NULL, internal text NOT NULL);
      INSERT INTO ${table} VALUES ('fleet', '2', 'fixture-secret'), ('fleet''s test', '3', 'fixture-secret'), ('other', '9', 'fixture-secret');
      GRANT SELECT (${filterColumn}, ${resultColumn}) ON ${table} TO ${username};
      CREATE SCHEMA ops;
      CREATE TABLE ops.release_checks (service text NOT NULL, status text NOT NULL);
      INSERT INTO ops.release_checks VALUES ('fleet', 'healthy');
      INSERT INTO ops.release_checks
        SELECT 'exact-100', 'OK' FROM generate_series(1, 100)
        UNION ALL
        SELECT 'more-than-100', 'OK' FROM generate_series(1, 150)
        UNION ALL
        SELECT 'wide-results', repeat('x', 128) FROM generate_series(1, 150)
        UNION ALL
        SELECT 'many-empty-results', '' FROM generate_series(1, 1500);
      GRANT USAGE ON SCHEMA ops TO ${username};
      GRANT SELECT ON ops.release_checks TO ${username};
    `
    const runAdminSql = (sql, databaseName = database) => run('psql', [
      '-X', '-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', databaseName,
      '-v', 'ON_ERROR_STOP=1', '-c', sql,
    ], { ...process.env, PGPASSWORD: adminPassword })
    await runAdminSql(adminSql)
    const fixture = { port, username, database, password, table, schemaName, filterColumn, resultColumn, close }
    return Object.defineProperty(fixture, 'runAdminSql', { value: runAdminSql })
  } catch (error) {
    const log = existsSync(logFile) ? await readFile(logFile, 'utf8') : ''
    await close()
    if (log) throw new Error(log.trim(), { cause: error })
    throw error
  }
}

module.exports = { postgresFixture }
