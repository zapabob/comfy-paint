// ComfyPaint — Electron entry point. Boots the studio window, the hidden
// workflow executor and the ComfyUI-compatible API server.
import { app, BrowserWindow, Menu, ipcMain } from 'electron';
import path from 'node:path';
import { createApiServer, ApiServer } from './api-server.js';
import { ExecutorWindow } from './executor-window.js';
import { detectProviders, LlmProvider } from './llm.js';
import { loadSettings, saveSettings, AppSettings } from './store.js';

let mainWin: BrowserWindow | null = null;
let api: ApiServer | null = null;
let executor: ExecutorWindow | null = null;
let settings: AppSettings;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWin) { if (mainWin.isMinimized()) mainWin.restore(); mainWin.focus(); }
  });
}

function createWindow(): void {
  mainWin = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1080,
    minHeight: 640,
    backgroundColor: '#17181d',
    title: 'ComfyPaint Studio',
    webPreferences: {
      preload: path.join(__dirname, 'renderer-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Keep rAF/timers running while the window is occluded or minimized:
      // without this Chromium pauses requestAnimationFrame, so canvas
      // recompositing (tools.ts render queue) freezes and strokes committed
      // via the API or pen input only appear after the window is shown again.
      backgroundThrottling: false,
    },
  });
  mainWin.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWin.setMenuBarVisibility(true);
}

function buildMenu(): void {
  const send = (action: string) => () => mainWin?.webContents.send('menu-action', action);
  const menu = Menu.buildFromTemplate([
    {
      label: 'File',
      submenu: [
        { label: 'New Canvas…', accelerator: 'CmdOrCtrl+N', click: send('new') },
        { label: 'Open Image…', accelerator: 'CmdOrCtrl+O', click: send('open') },
        { label: 'Open Project…', accelerator: 'CmdOrCtrl+Shift+O', click: send('open-project') },
        { label: 'Import PSD…', accelerator: 'CmdOrCtrl+Shift+I', click: send('import-psd') },
        { label: 'Save Project', accelerator: 'CmdOrCtrl+S', click: send('save-project') },
        { label: 'Export PNG…', accelerator: 'CmdOrCtrl+E', click: send('export-png') },
        { label: 'Export PSD…', accelerator: 'CmdOrCtrl+Shift+E', click: send('export-psd') },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { label: 'Undo', accelerator: 'CmdOrCtrl+Z', click: send('undo') },
        { label: 'Redo', accelerator: 'CmdOrCtrl+Y', click: send('redo') },
        { type: 'separator' },
        { label: 'Node Graph', accelerator: 'CmdOrCtrl+G', click: send('toggle-graph') },
      ],
    },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] },
    { label: 'Help', submenu: [{ label: 'About', click: send('about') }] },
  ]);
  Menu.setApplicationMenu(menu);
}

app.whenReady().then(async () => {
  settings = loadSettings(app.getPath('userData'));
  const providers = (): Promise<LlmProvider[]> => detectProviders(settings.providers);

  const uploadsDir = path.join(app.getPath('userData'), 'uploads');
  const outputsDir = path.join(app.getPath('userData'), 'outputs');

  executor = new ExecutorWindow(uploadsDir, outputsDir, providers);
  api = await createApiServer({
    port: settings.apiPort,
    uploadsDir,
    outputsDir,
    executor,
    llmProviders: providers,
  });
  settings.apiPort = api.port;
  saveSettings(app.getPath('userData'), settings);

  ipcMain.handle('get-api-base', () => `http://127.0.0.1:${api!.port}`);
  ipcMain.handle('get-app-info', () => ({ version: app.getVersion(), apiPort: api!.port, outputsDir, uploadsDir }));
  ipcMain.handle('update-settings', (_e, patch: Partial<AppSettings>) => {
    settings = { ...settings, ...patch };
    saveSettings(app.getPath('userData'), settings);
    return settings;
  });
  ipcMain.handle('get-settings', () => settings);

  await executor.warmup();
  buildMenu();
  createWindow();

  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  app.quit();
});
