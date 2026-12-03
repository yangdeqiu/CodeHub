import { mkdirSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, safeStorage, session, shell } from 'electron'
import { z } from 'zod'
import {
  assetInput, conversationArchiveInput, conversationListInput, conversationPageInput, decisionInput, grantInput, memoryEditInput,
  llmLogDetailInput, llmLogPageInput, memoryOptionsInput, modelConfig, startInput, steerRunInput,
} from '../shared/contracts'
import type { ActionResult, McpState, Snapshot } from '../shared/contracts'
import { Agent } from './agent'
import { checkConnection } from './drivers'
import { OperationError, publicMessage } from './errors'
import { LlmLogReader } from './llm-log-reader'
import { LlmRequestLog } from './llm-request-log'
import { LocalMcp } from './mcp'
import { checkModelConnection } from './model'
import { Store } from './store'
import { Tools } from './tools'

const page = join(__dirname, '../renderer/index.html')
const trustedURL = pathToFileURL(page).href
const dataDirectory = app.commandLine.getSwitchValue('user-data-dir')
if (dataDirectory) {
  mkdirSync(resolve(dataDirectory), { recursive: true })
  app.setPath('userData', resolve(dataDirectory))
}
app.setName('CodeHub')

async function openApp(): Promise<void> {
  const store = new Store(join(app.getPath('userData'), 'codehub.sqlite'), {
    async seal(value) {
      if (!await safeStorage.isAsyncEncryptionAvailable()) throw new OperationError('系统加密不可用，无法保存凭据')
      return (await safeStorage.encryptStringAsync(value)).toString('base64')
    },
    async open(value) {
      if (!await safeStorage.isAsyncEncryptionAvailable()) throw new OperationError('系统加密不可用，无法读取凭据')
      return (await safeStorage.decryptStringAsync(Buffer.from(value, 'base64'))).result
    },
  })
  const tools = new Tools(store)
  const requestLog = new LlmRequestLog(join(app.getPath('userData'), 'logs'), () => store.getLlmLogging())
  const logReader = new LlmLogReader(() => requestLog.readGenerations())
  let window: BrowserWindow | undefined
  const agent = new Agent(store, tools, event => {
    if (window && !window.isDestroyed()) window.webContents.send('codehub:chat', event)
  }, requestLog)
  const mcp = new LocalMcp({
    authenticate(token) {
      const access = store.authenticate(token)
      return access && {
        clientId: access.clientId,
        assets: access.assets.map(asset => ({
          id: asset.id, name: asset.config.name, kind: asset.config.kind, revision: asset.revision,
        })),
      }
    },
    read(access, name, input, signal) {
      return tools.read({
        principal: { kind: 'mcp', clientId: access.clientId },
        assets: new Map(access.assets.map(asset => [asset.id, asset])),
      }, name, input, signal)
    },
  })
  store.recoverInterruptedRuns()
  const preference = store.getMcpPreference()
  let startupMcpIssue: string | undefined
  if (preference.enabled) {
    try {
      await mcp.start(preference.port)
    } catch {
      startupMcpIssue = 'MCP 原端口不可用，服务已关闭。可在设置中重新启用并生成客户端配置。'
      store.saveMcpPreference(false, 0)
    }
  }

  function handle<T>(name: string, fn: (input: unknown) => T | Promise<T>): void {
    ipcMain.handle(`codehub:${name}`, async (event, input: unknown): Promise<ActionResult<T>> => {
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame
        || event.senderFrame.url !== trustedURL) {
        return { ok: false, message: '此页面无权操作本机资产' }
      }
      try {
        return { ok: true, value: await fn(input) }
      } catch (error) {
        return { ok: false, message: publicMessage(error, '操作失败，请核对设置后重试') }
      }
    })
  }

  const mcpState = (): McpState => ({ enabled: mcp.enabled, url: mcp.url, grants: store.listGrants() })
  handle('snapshot', (): Snapshot => ({
    version: app.getVersion(),
    llmLogging: store.getLlmLogging(),
    assets: store.listAssets(), model: store.getModel(), mcp: mcpState(),
    activeRun: store.conversations.activeRun(), audit: store.listAudit(),
  }))
  handle('list-conversations', input => store.conversations.list(conversationListInput.parse(input)))
  handle('load-conversation', input => store.conversations.page(conversationPageInput.parse(input)))
  handle('set-conversation-archived', input => store.conversations.setArchived(conversationArchiveInput.parse(input)))
  handle('save-asset', async input => {
    const asset = await store.saveAsset(assetInput.parse(input))
    tools.invalidateAsset(asset.id)
    agent.interruptMaintenance()
    return asset
  })
  handle('delete-asset', input => {
    const id = z.uuid().parse(input)
    store.deleteAsset(id)
    tools.invalidateAsset(id)
    agent.interruptMaintenance()
    return null
  })
  handle('test-asset', async input => {
    const asset = store.getAsset(z.uuid().parse(input))
    if (!asset) throw new OperationError('该资产已不存在')
    await checkConnection(await store.resolveAsset(asset), AbortSignal.timeout(8000))
    return { message: '连接成功' }
  })
  handle('save-model', async input => {
    const previous = store.modelProfile()
    const saved = await store.saveModel(modelConfig.parse(input))
    if (previous !== store.modelProfile()) agent.interruptMaintenance()
    return saved
  })
  handle('test-model', async input => {
    await checkModelConnection(await store.resolveModelDraft(modelConfig.parse(input)))
    return { message: '模型连接成功，已收到回复。' }
  })
  handle('set-llm-logging', input => {
    const enabled = z.boolean().parse(input)
    store.setLlmLogging(enabled)
    return enabled
  })
  handle('open-llm-log-folder', async () => {
    await mkdir(requestLog.directory, { recursive: true, mode: 0o700 })
    if (await shell.openPath(requestLog.directory)) throw new OperationError('无法打开日志目录')
    return null
  })
  handle('list-llm-logs', input => logReader.list(llmLogPageInput.parse(input)))
  handle('get-llm-log', input => logReader.detail(llmLogDetailInput.parse(input)))
  handle('start', input => agent.start(startInput.parse(input)))
  handle('steer-run', input => {
    agent.steerRun(steerRunInput.parse(input))
    return null
  })
  handle('resume', input => agent.resume(z.uuid().parse(input)))
  handle('memory', () => store.memory.state(store.modelProfile()))
  handle('set-memory', input => {
    const options = memoryOptionsInput.parse(input)
    const state = store.memory.setOptions(store.modelProfile(), options)
    if (!state.enabled) agent.interruptMaintenance()
    return state
  })
  handle('edit-memory', input => {
    store.memory.edit(memoryEditInput.parse(input))
    return store.memory.state(store.modelProfile())
  })
  handle('delete-memory', input => {
    store.memory.remove(z.uuid().parse(input))
    return store.memory.state(store.modelProfile())
  })
  handle('stop', input => {
    agent.stop(z.uuid().parse(input))
    return null
  })
  handle('decide', async input => {
    const { id, approve } = decisionInput.parse(input)
    await tools.decide(id, approve)
    return null
  })
  let changingService = false
  handle('set-mcp', async input => {
    const enabled = z.boolean().parse(input)
    if (changingService) throw new OperationError('MCP 状态正在更新')
    if (enabled === mcp.enabled) return mcpState()
    changingService = true
    try {
      if (enabled) {
        const port = await mcp.start(store.getMcpPreference().port)
        store.saveMcpPreference(true, port)
      } else {
        await mcp.stop()
        store.saveMcpPreference(false, store.getMcpPreference().port)
      }
      return mcpState()
    } catch {
      throw new OperationError('MCP 端口当前不可用，请关闭占用端口的程序或重启 CodeHub')
    } finally {
      changingService = false
    }
  })
  handle('add-grant', input => {
    if (!mcp.enabled) throw new OperationError('请先启用 MCP')
    return { ...store.createGrant(grantInput.parse(input)), url: mcp.url }
  })
  handle('revoke-grant', input => {
    store.revokeGrant(z.uuid().parse(input))
    return mcpState()
  })

  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(permission === 'clipboard-sanitized-write' && contents === window?.webContents
      && details.isMainFrame && details.requestingUrl === trustedURL)
  })
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) => {
    return permission === 'clipboard-sanitized-write' && contents === window?.webContents
      && details.isMainFrame && contents.getURL() === trustedURL
  })
  window = new BrowserWindow({
    title: 'CodeHub', width: 1310, height: 860, minWidth: 900, minHeight: 625,
    backgroundColor: '#f5f6f9', show: false, autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
    },
  })
  window.setMenu(null)
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.webContents.on('will-attach-webview', event => event.preventDefault())
  window.once('ready-to-show', () => {
    window?.show()
    if (startupMcpIssue && window) void dialog.showMessageBox(window, { type: 'warning', message: startupMcpIssue })
  })
  app.on('second-instance', () => {
    if (!window || window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.focus()
  })
  let quitting = false
  app.on('before-quit', event => {
    if (quitting) return
    quitting = true
    agent.shutdown()
    void mcp.stop()
    const pending = requestLog.flush()
    if (!pending) return
    event.preventDefault()
    void Promise.race([pending, delay(1000, undefined, { ref: false })]).then(() => app.quit())
  })
  app.on('window-all-closed', () => app.quit())
  await window.loadFile(page)
  agent.resumeMaintenance()
}

if (app.requestSingleInstanceLock()) {
  void app.whenReady().then(openApp).catch(() => {
    dialog.showErrorBox('CodeHub 启动失败', '请检查本机数据目录权限并重新启动 CodeHub。')
    app.quit()
  })
} else {
  app.quit()
}
