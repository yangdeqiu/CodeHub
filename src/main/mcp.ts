import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler, McpServer, type CallToolResult, type ServerContext } from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { AssetConfig, Evidence } from '../shared/contracts'
import { isReadTool, readTools, type ReadToolName } from '../shared/tools'

export type McpAccess = {
  clientId: string
  assets: Array<{ id: string; name: string; kind: AssetConfig['kind']; revision: number }>
}

type LocalMcpOptions = {
  authenticate(token: string): McpAccess | null
  read(access: McpAccess, tool: ReadToolName, input: unknown, signal: AbortSignal): Promise<Evidence>
}

const address = '127.0.0.1'
const maxBodyBytes = 32_768
const maxConcurrentRequests = 8
const allowedMethods = new Set([
  'initialize',
  'notifications/initialized',
  'notifications/cancelled',
  'server/discover',
  'ping',
  'tools/list',
  'tools/call',
])
const requestEnvelope = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.string(),
  id: z.union([z.string(), z.number()]).optional(),
})

export class LocalMcp {
  #server: Server | undefined
  #port = 0
  #inFlightRequests = 0
  #lifecycle: Promise<unknown> = Promise.resolve()
  readonly #options: LocalMcpOptions

  constructor(options: LocalMcpOptions) {
    this.#options = options
  }

  get url() {
    return this.#port === 0 ? '' : `http://${address}:${this.#port}/mcp`
  }

  get enabled() {
    return this.#server !== undefined
  }

  start(port: number): Promise<number> {
    return this.#change(async () => {
      if (this.#server) return this.#port
      const server = createServer({
        headersTimeout: 5_000,
        requestTimeout: 10_000,
        keepAliveTimeout: 3_000,
        maxHeaderSize: 8_192,
      }, (request, response) => {
        void this.#handle(request, response).catch(() => {
          if (response.headersSent) response.destroy()
          else response.writeHead(500).end('MCP 请求失败')
        })
      })
      server.maxConnections = 24
      // 限制仍在接收请求体的连接，避免慢客户端长期占住并发名额。
      server.setTimeout(18_000, socket => socket.destroy())
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen({ host: address, port }, () => {
          server.off('error', reject)
          resolve()
        })
      })
      const bound = server.address()
      if (!bound || typeof bound === 'string') {
        server.close()
        throw new Error('无法获取 MCP 回环端口')
      }
      this.#port = bound.port
      this.#server = server
      return bound.port
    })
  }

  stop(): Promise<void> {
    return this.#change(async () => {
      const server = this.#server
      if (!server) return
      this.#server = undefined
      this.#port = 0
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    })
  }

  #change<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#lifecycle.then(operation)
    this.#lifecycle = result.catch(() => undefined)
    return result
  }

  async #handle(request: IncomingMessage, response: ServerResponse) {
    response.setHeader('Cache-Control', 'no-store')
    const host = request.headersDistinct.host
    const origin = request.headersDistinct.origin
    const authority = `${address}:${request.socket.localPort}`
    if (host?.length !== 1 || host[0] !== authority
      || (origin && (origin.length !== 1 || origin[0] !== `http://${authority}`))) {
      response.writeHead(403).end('MCP 请求来源不受信任')
      return
    }
    if (request.url !== '/mcp') {
      response.writeHead(404).end()
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' }).end()
      return
    }
    const authorization = request.headersDistinct.authorization
    const token = authorization?.length === 1
      ? /^Bearer ([A-Za-z0-9_.~+/-]{1,256}={0,2})$/i.exec(authorization[0] ?? '')?.[1]
      : undefined
    if (!token || !this.#options.authenticate(token)) {
      response.writeHead(401, { 'WWW-Authenticate': 'Bearer realm="CodeHub MCP"' }).end()
      return
    }
    if (Number(request.headers['content-length']) > maxBodyBytes) {
      response.writeHead(413, { Connection: 'close' }).end()
      return
    }
    if (this.#inFlightRequests >= maxConcurrentRequests) {
      response.writeHead(429, { 'Retry-After': '1', Connection: 'close' }).end()
      return
    }

    this.#inFlightRequests++
    const connection = new AbortController()
    const disconnect = () => {
      if (!response.writableFinished) connection.abort()
    }
    response.once('close', disconnect)
    const signal = AbortSignal.any([connection.signal, AbortSignal.timeout(15_000)])
    let dispose: (() => Promise<void>) | undefined
    const node = toNodeHandler({
      fetch: async webRequest => {
        signal.throwIfAborted()
        const envelope = requestEnvelope.safeParse(await webRequest.clone().json().catch(() => null))
        if (!envelope.success) {
          return Response.json({
            jsonrpc: '2.0', id: null, error: { code: -32600, message: '无效的 MCP 请求' },
          }, { status: 400 })
        }
        if (!allowedMethods.has(envelope.data.method)) {
          if (envelope.data.id === undefined) return new Response(null, { status: 202 })
          return Response.json({
            jsonrpc: '2.0',
            id: envelope.data.id,
            error: { code: -32601, message: 'MCP 仅支持发现和调用只读工具' },
          })
        }

        // 请求体读完后重新取授权，客户端撤销和资产改绑须立即对后续操作生效。
        const access = this.#options.authenticate(token)
        if (!access) return new Response(null, { status: 401 })
        const handler = createMcpHandler(() => this.#toolServer(access, token, signal), {
          legacy: 'stateless',
          maxRequestBodySize: maxBodyBytes,
        })
        // 旧版可用 SSE 回复，等适配器转发响应后再释放处理器。
        dispose = () => handler.close()
        return handler.fetch(webRequest)
      },
    }, { maxRequestBodySize: maxBodyBytes })

    try {
      await node(request, response)
    } finally {
      response.off('close', disconnect)
      this.#inFlightRequests--
      await dispose?.()
    }
  }

  #toolServer(access: McpAccess, token: string, signal: AbortSignal) {
    const server = new McpServer({ name: 'codehub', version: '0.1.0' }, {
      capabilities: { tools: {} },
    })
    for (const name of Object.keys(readTools)) {
      if (!isReadTool(name)) continue
      const tool = readTools[name]
      const assets = access.assets.filter(asset => tool.kinds.includes(asset.kind))
      if (assets.length === 0) continue
      const names = assets.map(asset => ({ assetId: asset.id, name: asset.name }))
      server.registerTool(name, {
        description: `${tool.description} 已授权资产 ${JSON.stringify(names)}`,
        inputSchema: tool.inputSchema,
        annotations: { readOnlyHint: true },
      }, async (input: { assetId: string }, context: ServerContext): Promise<CallToolResult> => {
        const current = this.#options.authenticate(token)
        const scoped = assets.find(asset => asset.id === input.assetId)
        const stillAuthorized = current && scoped && current.assets.some(asset =>
          asset.id === scoped.id && asset.revision === scoped.revision && asset.kind === scoped.kind,
        )
        if (!stillAuthorized) return toolFailure('资产未授权或配置已变化')
        const cancelled = AbortSignal.any([signal, context.mcpReq.signal])
        try {
          cancelled.throwIfAborted()
          const evidence = await this.#options.read(current, name, input, cancelled)
          return {
            content: [{ type: 'text', text: JSON.stringify(evidence) }],
            structuredContent: evidence,
            isError: !evidence.ok,
          }
        } catch {
          return toolFailure(cancelled.aborted ? '调用已取消或超时' : '无法读取资产')
        }
      })
    }
    return server
  }
}

function toolFailure(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}
