const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { createServer } = require('node:net')
const { Server, utils } = require('ssh2')

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve(server.address().port)
    })
  })
}

function readRespArray(buffer) {
  let eol = buffer.indexOf('\r\n')
  if (eol < 0) return null
  const count = Number(buffer.toString('ascii', 1, eol))
  let start = eol + 2
  const args = []
  for (let i = 0; i < count; i++) {
    eol = buffer.indexOf('\r\n', start)
    if (eol < 0) return null
    const size = Number(buffer.toString('ascii', start + 1, eol))
    start = eol + 2
    if (buffer.length < start + size + 2) return null
    args.push(buffer.toString('utf8', start, start + size))
    start += size + 2
  }
  return { args, rest: buffer.subarray(start) }
}

function redisFixture() {
  const key = 'test:cache:settings'
  let value = JSON.stringify({ version: 1, internal: 'fixture-secret' })
  let revision = 0
  let applied = 0
  let mode = 'ok'
  const sockets = new Set()
  const server = createServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    let incoming = Buffer.alloc(0)
    let user
    let watched = null
    let queued = false
    let inTransaction = false
    function dispatch([command, arg, first, last]) {
      switch (command.toUpperCase()) {
        case 'AUTH':
          user = arg
          return '+OK\r\n'
        case 'CLIENT': return '+OK\r\n'
        case 'PING': return '+PONG\r\n'
        case 'TYPE': return value === null ? '+none\r\n' : '+string\r\n'
        case 'PTTL': return value === null ? ':-2\r\n' : ':60000\r\n'
        case 'GETRANGE': {
          const part = Buffer.from(value ?? '').subarray(Number(first), Number(last) + 1)
          return Buffer.concat([Buffer.from(`$${part.length}\r\n`), part, Buffer.from('\r\n')])
        }
        case 'WATCH':
          assert.equal(user, 'writer')
          assert.equal(arg, key)
          watched = revision
          return '+OK\r\n'
        case 'MULTI':
          inTransaction = true
          return '+OK\r\n'
        case 'UNLINK':
          assert.equal(user, 'writer')
          assert.equal(arg, key)
          assert.equal(inTransaction, true)
          queued = true
          return '+QUEUED\r\n'
        case 'EXEC':
          assert.equal(queued, true)
          if (watched !== revision) return '*-1\r\n'
          if (mode === 'denied') return '*1\r\n-NOPERM fixture denied\r\n'
          applied++
          value = null
          revision++
          if (mode === 'lost') {
            socket.destroy()
            return null
          }
          return '*1\r\n:1\r\n'
        default: return '-ERR unknown fixture command\r\n'
      }
    }
    socket.on('data', chunk => {
      incoming = Buffer.concat([incoming, chunk])
      for (let request = readRespArray(incoming); request; request = readRespArray(incoming)) {
        incoming = request.rest
        const reply = dispatch(request.args)
        if (reply === null) break
        socket.write(reply)
      }
    })
  })
  return {
    key,
    server,
    applied: () => applied,
    recreate(version = 1) {
      value = JSON.stringify({ version, internal: 'fixture-secret' })
      revision++
    },
    mode(next) { mode = next },
    close() {
      for (const socket of sockets) socket.destroy()
      return new Promise(resolve => server.close(resolve))
    },
  }
}

function sshFixture() {
  const hostKey = utils.generateKeyPairSync('ed25519').private
  const clientKey = utils.generateKeyPairSync('ed25519').private
  const fingerprint = `SHA256:${createHash('sha256').update(utils.parseKey(hostKey).getPublicSSH()).digest('base64').replace(/=+$/, '')}`
  const logPath = '/srv/codehub.jsonl'
  let content
  let authentications = 0
  const connections = new Set()
  function changeVersion(version) {
    content = Buffer.from([
      { event: 'cache_hit', version, level: 'INFO', timestamp: '2026-12-01T00:00:00Z', secret: 'fixture-secret' },
      { event: 'not an event identifier', message: 'raw diagnostic' },
    ].map(JSON.stringify).join('\n'))
  }
  changeVersion(1)
  const server = new Server({ hostKeys: [hostKey] }, connection => {
    connections.add(connection)
    connection.on('close', () => connections.delete(connection))
    connection.on('error', () => {})
    connection.on('authentication', context => {
      authentications++
      if (context.method === 'publickey') context.accept()
      else context.reject(['publickey'])
    })
    connection.on('ready', () => connection.on('session', accept => {
      accept().on('sftp', acceptSftp => {
        const sftp = acceptSftp()
        sftp.on('OPEN', (id, path) => {
          assert.equal(path, logPath)
          sftp.handle(id, Buffer.from('log'))
        })
        sftp.on('FSTAT', id => sftp.attrs(id, { mode: 0o100644, size: content.length }))
        sftp.on('READ', (id, _handle, offset, length) => sftp.data(id, content.subarray(offset, offset + length)))
      })
    }))
  })
  return {
    server,
    fingerprint,
    clientKey,
    logPath,
    changeVersion,
    authentications: () => authentications,
    close() {
      for (const connection of connections) connection.end()
      return new Promise(resolve => server.close(resolve))
    },
  }
}

module.exports = { listen, redisFixture, sshFixture }
