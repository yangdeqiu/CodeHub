import { contextBridge, ipcRenderer } from 'electron'
import type { ChatEvent, DesktopApi } from '../shared/contracts'

const api: DesktopApi = {
  snapshot: () => ipcRenderer.invoke('codehub:snapshot'),
  saveAsset: input => ipcRenderer.invoke('codehub:save-asset', input),
  deleteAsset: id => ipcRenderer.invoke('codehub:delete-asset', id),
  testAsset: id => ipcRenderer.invoke('codehub:test-asset', id),
  saveModel: input => ipcRenderer.invoke('codehub:save-model', input),
  start: input => ipcRenderer.invoke('codehub:start', input),
  stop: id => ipcRenderer.invoke('codehub:stop', id),
  decide: input => ipcRenderer.invoke('codehub:decide', input),
  setMcp: enabled => ipcRenderer.invoke('codehub:set-mcp', enabled),
  addGrant: input => ipcRenderer.invoke('codehub:add-grant', input),
  revokeGrant: id => ipcRenderer.invoke('codehub:revoke-grant', id),
  onChat: listener => {
    const forward = (_event: Electron.IpcRendererEvent, message: ChatEvent) => listener(message)
    ipcRenderer.on('codehub:chat', forward)
    return () => ipcRenderer.removeListener('codehub:chat', forward)
  },
}

contextBridge.exposeInMainWorld('codehub', api)
