// Hidden executor window: hosts the Canvas-capable workflow runner and
// implements the Executor interface consumed by the API server.
import { BrowserWindow, ipcMain } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { ExecuteEvent, ExecuteJob, Executor } from './api-server.js';
import { LlmProvider, ChatMessage, ChatOptions, chatComplete } from './llm.js';

interface DoneEvent { type: 'done'; success: boolean; outputs: Record<string, Record<string, unknown>>; error?: string }

export class ExecutorWindow implements Executor {
  private ready: Promise<BrowserWindow> | null = null;
  private win: BrowserWindow | null = null;
  private currentJob: { id: number; resolve: (r: { success: boolean; outputs: Record<string, Record<string, unknown>>; error?: string }) => void } | null = null;
  private onEvent: (e: ExecuteEvent) => void = () => {};

  constructor(
    private uploadsDir: string,
    private outputsDir: string,
    private getProviders: () => Promise<LlmProvider[]>,
  ) {
    ipcMain.on('executor-event', (_e, ev) => {
      const ev2 = ev as ExecuteEvent & DoneEvent;
      if (ev2.type === 'done') {
        const job = this.currentJob;
        this.currentJob = null;
        if (job) job.resolve({ success: ev2.success, outputs: ev2.outputs ?? {}, error: ev2.error });
        this.onEvent({ type: 'status', status: ev2.success ? 'success' : 'error' });
      } else {
        this.onEvent(ev2);
      }
    });
    ipcMain.handle('executor-save-image', async (_e, bytes: ArrayBuffer, meta: { prompt_id?: string; prefix?: string; format?: string }) => {
      const ext = meta.format === 'jpg' ? 'jpg' : meta.format === 'webp' ? 'webp' : 'png';
      const safePrefix = String(meta.prefix ?? 'ComfyPaint').replace(/[^\w-]+/g, '_') || 'ComfyPaint';
      let filename = `${safePrefix}_00001_.${ext}`;
      for (let n = 1; fs.existsSync(path.join(this.outputsDir, filename)); n++) {
        filename = `${safePrefix}_${String(n).padStart(5, '0')}_.${ext}`;
      }
      fs.writeFileSync(path.join(this.outputsDir, filename), Buffer.from(bytes));
      return filename;
    });
    ipcMain.handle('executor-llm-request', async (_e, payload: { system: string; prompt: string; model?: string; max_tokens?: number; temperature?: number }) => {
      const providers = await this.getProviders();
      const provider = providers.find(p => p.source === 'bundled') ?? providers[0];
      if (!provider) throw new Error('no local LLM connected. Start Ollama / LM Studio / llama-server or add a manual endpoint in Settings.');
      const messages: ChatMessage[] = [
        { role: 'system', content: payload.system },
        { role: 'user', content: payload.prompt },
      ];
      const opts: ChatOptions = { model: payload.model, max_tokens: payload.max_tokens, temperature: payload.temperature };
      return chatComplete(provider, messages, opts);
    });
  }

  private ensureWindow(): Promise<BrowserWindow> {
    if (this.ready) return this.ready;
    this.ready = new Promise(resolve => {
      const win = new BrowserWindow({
        show: false,
        width: 800, height: 600,
        webPreferences: {
          preload: path.join(__dirname, 'executor-preload.js'),
          backgroundThrottling: false,
          sandbox: false,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      this.win = win;
      win.loadFile(path.join(__dirname, 'executor.html'));
      win.webContents.once('did-finish-load', () => resolve(win));
    });
    return this.ready;
  }

  async execute(job: ExecuteJob, onEvent: (e: ExecuteEvent) => void): Promise<{ success: boolean; outputs: Record<string, Record<string, unknown>>; error?: string }> {
    const win = await this.ensureWindow();
    // the queue is serial, so one job routes events at a time
    this.onEvent = onEvent;
    return new Promise(resolve => {
      this.currentJob = { id: Date.now(), resolve };
      win.webContents.send('execute-job', {
        prompt_id: job.prompt_id,
        graph: job.graph,
        order: job.order,
        uploadsDir: this.uploadsDir,
      });
    });
  }

  interrupt(): void {
    this.win?.webContents.send('interrupt');
  }

  /** kick the hidden window eagerly so the first /prompt is fast */
  async warmup(): Promise<void> { await this.ensureWindow(); }
}
