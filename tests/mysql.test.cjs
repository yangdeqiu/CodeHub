const assert = require('node:assert/strict')
const { test } = require('node:test')
const mysql = require('mysql2')
const { checkConnection, readSql, readSqlQuery } = require('../dist/main/drivers.js')

const characterSet = mysql.Charsets.UTF8MB4_GENERAL_CI
const statementId = 9
const capabilities = 0x00088208 // 协议 4.1、认证插件、安全握手与连接时选择数据库。

function writePacket(connection, payload) {
  const buffer = Buffer.alloc(payload.length + 4)
  payload.copy(buffer, 4)
  connection.writePacket({
    buffer,
    length: () => payload.length,
    writeHeader(sequenceId) {
      buffer.writeUIntLE(payload.length, 0, 3)
      buffer[3] = sequenceId
    },
  })
}

function columnPacket(name) {
  const fields = ['def', 'fixture', 'releases', 'releases', name, name]
    .map(field => Buffer.concat([Buffer.from([Buffer.byteLength(field)]), Buffer.from(field)]))
  const details = Buffer.alloc(13)
  details[0] = 12
  details.writeUInt16LE(characterSet, 1)
  details.writeUInt32LE(128, 3)
  details[7] = mysql.Types.VAR_STRING
  return Buffer.concat([...fields, details])
}

function prepareOneParameter(connection, columns) {
  const header = Buffer.alloc(12)
  header.writeUInt32LE(statementId, 1)
  header.writeUInt16LE(columns.length, 5)
  header.writeUInt16LE(1, 7)
  writePacket(connection, header)
  writePacket(connection, columnPacket('?'))
  connection.writeEof()
  for (const name of columns) writePacket(connection, columnPacket(name))
  connection.writeEof()
}

test('MySQL 协议夹具检验握手、拒绝登录和预处理参数', { timeout: 15_000 }, async t => {
  const commands = []
  const sockets = new Set()
  const server = mysql.createServer(connection => {
    let entries
    const socket = connection.stream
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    connection.on('error', () => {})
    connection.serverHandshake({
      protocolVersion: 10,
      serverVersion: '8.4.0-codehub-fixture',
      connectionId: 123,
      statusFlags: 2,
      characterSet,
      capabilityFlags: capabilities,
      authCallback({ user, database }, callback) {
        commands.push(['auth', user, database])
        callback(null, user === 'reader' ? null : { code: 1045, message: 'fixture refused login' })
        connection.sequenceId = 0
      },
    })
    connection.on('ping', () => {
      commands.push(['ping'])
      connection.writeOk()
      connection.sequenceId = 0
    })
    connection.on('query', sql => {
      commands.push(['query', sql])
      connection.writeOk()
      connection.sequenceId = 0
    })
    connection.on('stmt_prepare', sql => {
      // mysql2 的模拟服务器把文本 SET 也转交给这个事件，真实服务端返回普通 OK。
      if (sql === 'SET SESSION max_execution_time = 5000') {
        commands.push(['query', sql])
        connection.writeOk()
        connection.sequenceId = 0
        return
      }
      commands.push(['prepare', sql])
      entries = sql.includes('release_version') ? [['release_version', '2'], ['service', 'fleet']]
        : sql.includes('table_count') ? [['table_count', '1']] : [['value', '2']]
      prepareOneParameter(connection, entries.map(([name]) => name))
      connection.sequenceId = 0
    })
    connection.on('stmt_execute', (id, _flags, _iterationCount, values) => {
      commands.push(['execute', id, values])
      writePacket(connection, Buffer.from([entries.length]))
      for (const [name] of entries) writePacket(connection, columnPacket(name))
      connection.writeEof()
      connection.writeBinaryRow(entries.map(([, value]) => value))
      connection.writeEof()
      connection.sequenceId = 0
    })
  })
  const port = await new Promise((resolve, reject) => {
    server._server.once('error', reject)
    server.listen(0, '127.0.0.1', function () {
      this.off('error', reject)
      resolve(this.address().port)
    })
  })
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    return new Promise(resolve => server.close(resolve))
  })
  const config = {
    kind: 'mysql', name: 'MySQL 协议夹具', environment: 'test', host: '127.0.0.1', port, tls: false,
    username: 'reader', database: 'fixture',
  }
  const asset = { id: 'asset', revision: 1, config, secret: 'fixture-password' }
  const signal = new AbortController().signal
  await checkConnection(asset, signal)
  const filter = "Fleet's test"
  const lookup = { table: 'releases', filterColumn: 'service', resultColumn: 'version', value: filter }
  assert.deepEqual(await readSql(asset, lookup, signal), { rows: [{ value: '2' }], truncated: false })
  await assert.rejects(readSql(asset, { ...lookup, schemaName: 'other_db' }, signal), /请省略 Schema/)
  await assert.rejects(checkConnection({ ...asset, config: { ...config, username: 'denied' } }, signal), /账号认证失败/)
  assert.deepEqual(commands.slice(0, 4), [
    ['auth', 'reader', 'fixture'], ['ping'], ['auth', 'reader', 'fixture'], ['query', 'START TRANSACTION READ ONLY'],
  ])
  assert.equal(commands[4][0], 'prepare')
  assert.match(commands[4][1], /FROM `fixture`\.`releases` WHERE `service` = \? LIMIT \d+$/)
  assert.ok(!commands[4][1].includes(filter))
  assert.deepEqual(commands.slice(5), [
    ['execute', statementId, [filter]], ['query', 'ROLLBACK'], ['auth', 'denied', 'fixture'],
  ])

  const query = (sql, params) => readSqlQuery(asset, { sql, params }, signal)
  const commandOffset = commands.length
  const release = await query('SELECT version AS release_version, service FROM releases WHERE service = ?', [filter])
  assert.deepEqual(release, { columns: ['release_version', 'service'], rows: [['2', 'fleet']], truncated: false })
  const queryCommands = commands.slice(commandOffset)
  assert.deepEqual(queryCommands.slice(0, 3), [
    ['auth', 'reader', 'fixture'], ['query', 'SET SESSION max_execution_time = 5000'], ['query', 'START TRANSACTION READ ONLY'],
  ])
  assert.equal(queryCommands[3][0], 'prepare')
  assert.match(queryCommands[3][1], /WHERE service = \?\s+LIMIT 101$/i)
  assert.ok(!queryCommands[3][1].includes(filter))
  assert.deepEqual(queryCommands.slice(4), [['execute', statementId, [filter]], ['query', 'ROLLBACK']])

  const metadataOffset = commands.length
  const count = await query('SELECT COUNT(*) AS table_count FROM information_schema.tables WHERE table_type = ?', ['BASE TABLE'])
  assert.deepEqual(count, { columns: ['table_count'], rows: [['1']], truncated: false })
  const metadata = commands.slice(metadataOffset).find(command => command[0] === 'prepare')[1]
  assert.match(metadata, /table_schema.*DATABASE\(\)/i)
  await assert.rejects(query('SELECT version FROM another_database.releases WHERE service = ?', [filter]))
})
