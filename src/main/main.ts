import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, safeStorage, session } from 'electron'
import { z } from 'zod'
import { assetInput, decisionInput, grantInput, modelConfig, startInput } from '../shared/contracts'
import type { ActionResult, McpState, Snapshot } from '../shared/contracts'
import { Agent } from './agent'
import { checkConnection } from './drivers'
import { OperationError, publicMessage } from './errors'
import { LocalMcp } from './mcp'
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
  let window: BrowserWindow | undefined
  const agent = new Agent(store, tools, event => {
    if (window && !window.isDestroyed()) window.webContents.send('codehub:chat', event)
  })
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
    assets: store.listAssets(), model: store.getModel(), mcp: mcpState(), history: store.history(), audit: store.listAudit(),
  }))
  handle('save-asset', async input => {
    const asset = await store.saveAsset(assetInput.parse(input))
    tools.invalidateAsset(asset.id)
    return asset
  })
  handle('delete-asset', input => {
    const id = z.uuid().parse(input)
    store.deleteAsset(id)
    tools.invalidateAsset(id)
    return null
  })
  handle('test-asset', async input => {
    const asset = store.getAsset(z.uuid().parse(input))
    if (!asset) throw new OperationError('该资产已不存在')
    await checkConnection(await store.resolveAsset(asset), AbortSignal.timeout(8000))
    return { message: '连接成功' }
  })
  handle('save-model', input => store.saveModel(modelConfig.parse(input)))
  handle('start', input => ({ runId: agent.start(startInput.parse(input)) }))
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
  app.on('before-quit', () => {
    agent.shutdown()
    void mcp.stop()
  })
  app.on('window-all-closed', () => app.quit())
  await window.loadFile(page)
}

if (app.requestSingleInstanceLock()) {
  void app.whenReady().then(openApp).catch(() => {
    dialog.showErrorBox('CodeHub 启动失败', '请检查本机数据目录权限并重新启动 CodeHub。')
    app.quit()
  })
} else {
  app.quit()
}
