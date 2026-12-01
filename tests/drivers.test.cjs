const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createServer } = require('node:net')
const { test } = require('node:test')
const { utils } = require('ssh2')
const { checkConnection, openWatchedRedis, readRedis, readSsh, RedisCommitRejected } = require('../dist/main/drivers.js')
const { listen, redisFixture, sshFixture } = require('./fixtures/protocol.cjs')

test('Redis 驱动经 RESP 只返回登记字段，并区分 WATCH 冲突、已应用、明确拒绝和回包丢失', async t => {
  const fixture = redisFixture()
  const port = await listen(fixture.server)
  t.after(() => fixture.close())
  const config = {
    kind: 'redis', name: '缓存', environment: 'test', host: '127.0.0.1', port, username: 'reader',
    database: 0, tls: false, key: fixture.key, valueField: 'version', writePrefix: 'test:cache:', writeUsername: 'writer',
  }
  const asset = { id: 'asset', revision: 1, config, hasSecret: true, hasWriteSecret: true, secret: 'read', writeSecret: 'write' }
  const setup = new AbortController()
  const projected = await readRedis(asset, setup.signal)
  assert.deepEqual(projected, { type: 'string', ttlMs: 60000, value: 1 })
  await assert.rejects(openWatchedRedis({ ...asset, config: { ...config, environment: 'production' } }, setup.signal), /专用写入权限/)

  const stale = await openWatchedRedis(asset, setup.signal)
  fixture.recreate()
  assert.equal(await stale.commit(), 'stale')
  assert.equal(fixture.applied(), 0)

  const approved = await openWatchedRedis(asset, setup.signal)
  setup.abort()
  assert.equal(approved.isOpen(), true)
  assert.equal(await approved.commit(), 'invalidated')
  await assert.rejects(approved.commit(), /确认连接已失效/)
  assert.equal(fixture.applied(), 1)

  fixture.recreate()
  fixture.mode('denied')
  const denied = await openWatchedRedis(asset, new AbortController().signal)
  await assert.rejects(denied.commit(), RedisCommitRejected)
  assert.equal(fixture.applied(), 1)

  fixture.mode('lost')
  const uncertain = await openWatchedRedis(asset, new AbortController().signal)
  await assert.rejects(uncertain.commit(), error => !(error instanceof RedisCommitRejected))
  assert.equal(fixture.applied(), 2)
  assert.equal(uncertain.isOpen(), false)
  assert.deepEqual(await readRedis(asset, new AbortController().signal), { type: 'none', ttlMs: -2, value: null })
})

test('SSH 驱动通过实际 SSH/SFTP 协议投影日志，错误指纹在认证前被拒绝', async t => {
  const fixture = sshFixture()
  const port = await listen(fixture.server)
  t.after(() => fixture.close())
  const config = {
    kind: 'ssh', name: '日志', environment: 'test', host: '127.0.0.1', port, username: 'reader',
    fingerprint: fixture.fingerprint, logPath: fixture.logPath,
  }
  const asset = { id: 'asset', revision: 1, config, hasSecret: true, hasWriteSecret: false, secret: fixture.clientKey }
  const signal = new AbortController().signal
  assert.deepEqual(await readSsh(asset, signal), {
    events: [{ event: 'cache_hit', timestamp: '2026-12-01T00:00:00Z', level: 'INFO', version: '1' }], truncated: false,
  })
  assert.ok(fixture.authentications() > 0)
  const previous = fixture.authentications()
  const wrongHostKey = `SHA256:${'A'.repeat(43)}`
  await assert.rejects(checkConnection({ ...asset, config: { ...config, fingerprint: wrongHostKey } }, signal), /SSH 主机指纹不符/)
  assert.equal(fixture.authentications(), previous)
})

test('SSH 等待握手时取消会实际关闭连接', async t => {
  const server = createServer()
  const port = await listen(server)
  t.after(() => new Promise(resolve => server.close(resolve)))
  const config = {
    kind: 'ssh', name: '阻塞连接', environment: 'test', host: '127.0.0.1', port, username: 'reader',
    fingerprint: `SHA256:${'A'.repeat(43)}`, logPath: '/srv/codehub.jsonl',
  }
  const asset = { id: 'asset', revision: 1, config, secret: utils.generateKeyPairSync('ed25519').private }
  const stop = new AbortController()
  const accepted = once(server, 'connection')
  const pending = checkConnection(asset, stop.signal)
  const [socket] = await accepted
  socket.resume()
  const closed = once(socket, 'close')
  stop.abort()
  await assert.rejects(pending, /操作已取消/)
  await closed
})
