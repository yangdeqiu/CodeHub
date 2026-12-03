import { contextBridge, ipcRenderer } from 'electron'
import type { ChatUpdate, DesktopApi } from '../shared/contracts'

const api: DesktopApi = {
  snapshot: () => ipcRenderer.invoke('codehub:snapshot'),
  listConversations: input => ipcRenderer.invoke('codehub:list-conversations', input),
  loadConversation: input => ipcRenderer.invoke('codehub:load-conversation', input),
  setConversationArchived: input => ipcRenderer.invoke('codehub:set-conversation-archived', input),
  saveAsset: input => ipcRenderer.invoke('codehub:save-asset', input),
  deleteAsset: id => ipcRenderer.invoke('codehub:delete-asset', id),
  testAsset: id => ipcRenderer.invoke('codehub:test-asset', id),
  saveModel: input => ipcRenderer.invoke('codehub:save-model', input),
  testModel: input => ipcRenderer.invoke('codehub:test-model', input),
  setLlmLogging: enabled => ipcRenderer.invoke('codehub:set-llm-logging', enabled),
  openLlmLogFolder: () => ipcRenderer.invoke('codehub:open-llm-log-folder'),
  listLlmLogs: input => ipcRenderer.invoke('codehub:list-llm-logs', input),
  getLlmLog: input => ipcRenderer.invoke('codehub:get-llm-log', input),
  start: input => ipcRenderer.invoke('codehub:start', input),
  steerRun: input => ipcRenderer.invoke('codehub:steer-run', input),
  resume: runId => ipcRenderer.invoke('codehub:resume', runId),
  stop: id => ipcRenderer.invoke('codehub:stop', id),
  decide: input => ipcRenderer.invoke('codehub:decide', input),
  setMcp: enabled => ipcRenderer.invoke('codehub:set-mcp', enabled),
  addGrant: input => ipcRenderer.invoke('codehub:add-grant', input),
  revokeGrant: id => ipcRenderer.invoke('codehub:revoke-grant', id),
  memory: () => ipcRenderer.invoke('codehub:memory'),
  setMemory: input => ipcRenderer.invoke('codehub:set-memory', input),
  editMemory: input => ipcRenderer.invoke('codehub:edit-memory', input),
  deleteMemory: id => ipcRenderer.invoke('codehub:delete-memory', id),
  onChat: listener => {
    const forward = (_event: Electron.IpcRendererEvent, message: ChatUpdate) => listener(message)
    ipcRenderer.on('codehub:chat', forward)
    return () => ipcRenderer.removeListener('codehub:chat', forward)
  },
}

contextBridge.exposeInMainWorld('codehub', api)
