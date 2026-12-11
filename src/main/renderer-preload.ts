// Preload for the main studio window.
import { contextBridge, ipcRenderer, shell, dialog } from 'electron';
import fs from 'node:fs';

contextBridge.exposeInMainWorld('comfyApp', {
  getApiBase: () => ipcRenderer.invoke('get-api-base'),
  getAppInfo: () => ipcRenderer.invoke('get-app-info'),
  pickOpen: (opts: unknown) => dialog.showOpenDialog(opts as Electron.OpenDialogOptions).then(r => r.canceled ? null : r.filePaths[0]),
  pickSave: (opts: unknown) => dialog.showSaveDialog(opts as Electron.SaveDialogOptions).then(r => r.canceled ? null : r.filePath ?? null),
  writeFile: async (filePath: string, base64: string) => { fs.writeFileSync(filePath, Buffer.from(base64, 'base64')); return true; },
  readFile: async (filePath: string) => fs.readFileSync(filePath, 'base64'),
  readTextFile: async (filePath: string) => fs.readFileSync(filePath, 'utf8'),
  openExternal: (url: string) => shell.openExternal(url),
  onMenuAction: (cb: (action: string) => void) => { ipcRenderer.on('menu-action', (_e, action) => cb(action)); },
});
