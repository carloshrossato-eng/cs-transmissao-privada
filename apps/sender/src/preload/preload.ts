import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { SenderApi } from '../shared/api';

function on<T>(channel: string, cb: (v: T) => void) {
  const handler = (_e: IpcRendererEvent, v: T) => cb(v);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

// As portas de áudio (MessagePort) não atravessam o contextBridge; repassa ao mundo da página via postMessage.
ipcRenderer.on('audio:port', (e, info: { slot: string }) => {
  window.postMessage({ type: 'audio:port', slot: String(info?.slot ?? '') }, '*', e.ports);
});

const api: SenderApi = {
  appInfo: () => ipcRenderer.invoke('app:info'),
  listSources: () => ipcRenderer.invoke('sources:list'),
  selectSource: (id) => ipcRenderer.invoke('sources:select', id),
  startSession: () => ipcRenderer.invoke('session:start'),
  endSession: () => ipcRenderer.invoke('session:end'),
  onSignal: (cb) => on('signal:message', cb),
  relayConnect: (sdp, targetKbps, maxKbps) => ipcRenderer.invoke('relay:connect', sdp, targetKbps, maxKbps),
  relayControl: (msg) => ipcRenderer.send('relay:control', msg),
  relayTracks: (list) => ipcRenderer.send('relay:tracks', list),
  onViewers: (cb) => on('relay:viewers', cb),
  onLinks: (cb) => on('relay:links', cb),
  onTunnel: (cb) => on('tunnel:event', cb),
  listAudioWindows: () => ipcRenderer.invoke('audio:windows'),
  findAudioApp: (app) => ipcRenderer.invoke('audio:find-app', app),
  startAudio: (slot, hwnd) => ipcRenderer.invoke('audio:start', slot, hwnd),
  stopAudio: (slot) => ipcRenderer.invoke('audio:stop', slot),
  onAudioEvent: (cb) => on('audio:event', cb),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (s, secrets) => ipcRenderer.invoke('settings:save', s, secrets),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
  setCapturing: (on) => ipcRenderer.send('capture:state', on),
  reportEncoder: (c) => ipcRenderer.send('perf:encoder', c),
  logEvent: (event, data) => ipcRenderer.send('log:event', event, data),
  openLogs: () => ipcRenderer.invoke('logs:open'),
  onFocus: (cb) => on('focus:changed', cb),
};

contextBridge.exposeInMainWorld('api', api);
