// ComfyUI-compatible HTTP + WebSocket API server. Electron-free: `executor`
// and `llm` are injected, which lets node:test drive the whole HTTP contract.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { WebSocketServer, WebSocket } from 'ws';
import { objectInfo } from '../shared/nodes.js';
import { validatePrompt, topoSort } from '../shared/validate.js';
import type { PromptGraph } from '../shared/validate.js';
import { PromptQueue } from './prompt-queue.js';
import type { LlmProvider, ChatMessage, ChatOptions } from './llm.js';
import { detectProviders, listModels, chatComplete, findLlamaServer, findGgufModels, launchBundledLlamaServer, bundledServerStatus } from './llm.js';

export interface ExecuteJob {
  prompt_id: string;
  graph: PromptGraph;
  order: string[];
  uploads: string[];
}

export interface ExecuteEvent {
  type: 'executing' | 'progress' | 'executed' | 'exec_error' | 'status';
  node?: string;
  value?: number;
  max?: number;
  outputs?: Record<string, Record<string, unknown>>;
  error?: string;
  prompt_id?: string;
  status?: string;
}

export interface Executor {
  execute(job: ExecuteJob, onEvent: (e: ExecuteEvent) => void): Promise<{ success: boolean; outputs: Record<string, Record<string, unknown>>; error?: string }>;
  interrupt(): void;
}

export interface ApiServerOptions {
  port?: number;
  host?: string;
  uploadsDir: string;
  outputsDir: string;
  executor: Executor;
  llmProviders?: () => Promise<LlmProvider[]>;
  llmChat?: (provider: LlmProvider, messages: ChatMessage[], opts?: ChatOptions) => Promise<string>;
  queue?: PromptQueue;
}

const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.json': 'application/json' };

export class ApiServer {
  queue: PromptQueue;
  private server: http.Server;
  private wss: WebSocketServer;
  private sockets = new Set<WebSocket>();
  private interrupted = new Set<string>();
  uploadsDir: string;
  outputsDir: string;
  port = 0;
  host = '127.0.0.1';
  private llmProviders?: () => Promise<LlmProvider[]>;
  private llmChat?: (p: LlmProvider, m: ChatMessage[], o?: ChatOptions) => Promise<string>;
  private manualProviders: LlmProvider[] = [];
  private executing = false;

  constructor(opts: ApiServerOptions) {
    this.uploadsDir = opts.uploadsDir;
    this.outputsDir = opts.outputsDir;
    this.llmProviders = opts.llmProviders;
    this.llmChat = opts.llmChat;
    this.queue = opts.queue ?? new PromptQueue();
    fs.mkdirSync(this.uploadsDir, { recursive: true });
    fs.mkdirSync(this.outputsDir, { recursive: true });

    this.server = http.createServer((req, res) => void this.route(req, res));
    this.wss = new WebSocketServer({ noServer: true });
    this.server.on('upgrade', (req, socket, head) => {
      if (req.url?.startsWith('/ws')) {
        this.wss.handleUpgrade(req, socket, head, ws => {
          this.sockets.add(ws);
          ws.on('close', () => this.sockets.delete(ws));
          this.send(ws, { type: 'status', status: this.queue.running ? 'executing' : 'idle' });
        });
      } else socket.destroy();
    });
  }

  broadcast(event: unknown) {
    for (const ws of [...this.sockets]) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
    }
  }

  private send(ws: WebSocket, data: unknown) { try { ws.send(JSON.stringify(data)); } catch { /* ignore */ } }

  async listen(port?: number, host?: string): Promise<number> {
    this.port = port ?? this.port;
    this.host = host ?? this.host;
    // wire queue execution to the injected executor
    this.queue.on(async event => {
      if (event.type === 'executing-start') {
        await this.runGraph(event.graph as PromptGraph, event.prompt_id as string);
      } else if (event.type === 'status' || event.type === 'executing' || event.type === 'progress' || event.type === 'executed') {
        this.broadcast(event);
      }
    });
    return new Promise(resolve => {
      this.server.listen(this.port, this.host, () => {
        const addr = this.server.address();
        const p = typeof addr === 'object' && addr ? addr.port : this.port;
        this.port = p;
        resolve(p);
      });
    });
  }

  close(): Promise<void> {
    for (const ws of this.sockets) ws.close();
    this.wss.close();
    return new Promise(resolve => this.server.close(() => resolve()));
  }

  private async runGraph(graph: PromptGraph, promptId: string) {
    this.executing = true;
    try {
      const { errors } = validatePrompt(graph, this.listUploads());
      if (errors.length) { this.queue.finish(false, {}, errors.map(e => ({ type: 'validation', message: e.message }))); return; }
      const order = topoSort(graph);
      const result = await this.optsExecutor().execute(
        { prompt_id: promptId, graph, order, uploads: this.listUploads() },
        e => {
          if (e.type === 'executing') {
            if (this.interrupted.has(promptId)) return;
            this.queue.markExecuting(e.node ?? null);
          } else if (e.type === 'progress') this.queue.markProgress(e.node!, e.value ?? 0, e.max ?? 1);
          else if (e.type === 'executed') this.queue.markExecuted(e.node!, e.outputs ?? {});
          else if (e.type === 'exec_error') this.broadcast({ type: 'exec_error', node: e.node, error: e.error, prompt_id: promptId });
        },
      );
      if (this.interrupted.has(promptId)) {
        this.interrupted.delete(promptId);
        this.queue.finish(false, result.outputs, [{ type: 'interrupted' }]);
      } else {
        this.queue.finish(result.success, result.outputs, result.error ? [{ type: 'execution_error', message: result.error }] : []);
      }
    } catch (err) {
      this.queue.finish(false, {}, [{ type: 'execution_error', message: String((err as Error).message ?? err) }]);
    } finally {
      this.executing = false;
    }
  }

  private optsExecutor(): Executor { return this.executorRef!; }
  private executorRef: Executor | null = null;
  /** set lazily because constructor arg order */
  setExecutor(e: Executor) { this.executorRef = e; }

  listUploads(): string[] {
    try { return fs.readdirSync(this.uploadsDir); } catch { return []; }
  }

  private parseBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  private parseMultipart(req: http.IncomingMessage, body: Buffer): { name: string; data: Buffer } | null {
    const ct = String(req.headers['content-type'] ?? '');
    const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
    if (!m) return null;
    const boundary = Buffer.from(`--${m[1] ?? m[2]}`);
    // find parts
    let idx = body.indexOf(boundary);
    while (idx !== -1) {
      const next = body.indexOf(boundary, idx + boundary.length);
      if (next === -1) break;
      const part = body.subarray(idx + boundary.length + 2, next - 2); // strip CRLF
      const headerEnd = part.indexOf('\r\n\r\n');
      if (headerEnd !== -1) {
        const headers = part.subarray(0, headerEnd).toString('utf8');
        const data = part.subarray(headerEnd + 4);
        const cd = /filename="([^"]*)"/i.exec(headers);
        if (cd) return { name: cd[1] || 'upload.bin', data };
      }
      idx = next;
    }
    return null;
  }

  private json(res: http.ServerResponse, code: number, body: unknown) {
    const buf = Buffer.from(JSON.stringify(body));
    res.writeHead(code, { 'content-type': 'application/json', 'content-length': buf.length, 'access-control-allow-origin': '*' });
    res.end(buf);
  }

  private serveFile(res: http.ServerResponse, file: string, type: 'output' | 'input') {
    const base = type === 'output' ? this.outputsDir : this.uploadsDir;
    const full = path.resolve(base, path.basename(file));
    if (!fs.existsSync(full)) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(full).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
    fs.createReadStream(full).pipe(res);
  }

  private async route(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const p = url.pathname;
    res.setHeader('access-control-allow-origin', '*');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS', 'access-control-allow-headers': 'content-type' });
      res.end();
      return;
    }
    try {
      if (p === '/' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>ComfyPaint API</title><h1>ComfyPaint API</h1><p>ComfyUI-compatible endpoint. See /object_info, /prompt, /queue, /history, /ws.</p>');
        return;
      }
      if (p === '/object_info') return this.json(res, 200, objectInfo());
      if (p === '/system_stats') {
        return this.json(res, 200, {
          system: { os: `${os.platform()}-${os.arch()}`, ram_total: os.totalmem(), ram_free: os.freemem(), comfyui_version: 'comfypaint-1.0.0', python_version: process.version },
          devices: [{ name: 'cpu', type: 'cpu', state: 'idle' }],
        });
      }
      if (p === '/prompt' && req.method === 'POST') {
        const body = JSON.parse(await this.parseBody(req) || '{}');
        const graph: PromptGraph = body.prompt ?? body;
        const { errors, missingImages } = validatePrompt(graph, this.listUploads());
        if (errors.length) return this.json(res, 400, { error: { errors, node_errors: {} }, node_errors: {} });
        if (missingImages.length) return this.json(res, 400, { error: { type: 'value_not_in_list', message: `Value not in list: ${missingImages.join(', ')}`, details: '' }, node_errors: {} });
        const item = this.queue.enqueue(graph, body.client_id);
        return this.json(res, 200, { prompt_id: item.prompt_id, number: item.number, node_errors: {} });
      }
      if (p === '/queue' && req.method === 'GET') return this.json(res, 200, this.queue.snapshot());
      if (p === '/queue' && req.method === 'POST') {
        const body = JSON.parse(await this.parseBody(req) || '{}');
        if (Array.isArray(body.delete)) for (const id of body.delete) this.queue.remove(String(id));
        if (body.clear) this.queue.clearPending();
        return this.json(res, 200, {});
      }
      if (p === '/interrupt' && req.method === 'POST') {
        if (this.queue.running) this.interrupted.add(this.queue.running.prompt_id);
        this.optsExecutor()?.interrupt?.();
        return this.json(res, 200, {});
      }
      if (p === '/free' && req.method === 'POST') return this.json(res, 200, {});
      if (p === '/history' && req.method === 'GET') return this.json(res, 200, this.queue.historyAll());
      if (p.startsWith('/history/')) {
        const id = p.split('/')[2];
        const entry = this.queue.historyFor(id);
        return this.json(res, 200, entry ? { [id]: entry } : {});
      }
      if (p === '/history' && req.method === 'POST') {
        const body = JSON.parse(await this.parseBody(req) || '{}');
        this.queue.deleteHistory((body.delete ?? []).map(String), !!body.clear);
        return this.json(res, 200, {});
      }
      if (p === '/upload/image' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const parsed = this.parseMultipart(req, Buffer.concat(chunks));
        if (!parsed) return this.json(res, 400, { error: 'multipart/form-data with a file part required' });
        let name = path.basename(parsed.name).replace(/[^\w.\-]+/g, '_') || 'upload.png';
        let finalName = name;
        let n = 1;
        while (fs.existsSync(path.join(this.uploadsDir, finalName))) {
          finalName = `${path.basename(name, path.extname(name))}_${n++}${path.extname(name)}`;
        }
        fs.writeFileSync(path.join(this.uploadsDir, finalName), parsed.data);
        return this.json(res, 200, { name: finalName, subfolder: '', type: 'input' });
      }
      if (p === '/view') {
        const type = (url.searchParams.get('type') ?? 'output') as 'output' | 'input';
        return this.serveFile(res, url.searchParams.get('filename') ?? '', type === 'input' ? 'input' : 'output');
      }
      if (p === '/llm/providers' && req.method === 'GET') {
        const providers = (await this.llmProviders?.()) ?? this.manualProviders;
        const withModels = await Promise.all(providers.map(async pr => ({ ...pr, models: await listModels(pr) })));
        return this.json(res, 200, { providers: withModels });
      }
      if (p === '/llm/chat' && req.method === 'POST') {
        const body = JSON.parse(await this.parseBody(req) || '{}');
        const providers = (await this.llmProviders?.()) ?? this.manualProviders;
        const provider = providers.find(x => x.id === body.provider) ?? providers[0];
        if (!provider) return this.json(res, 503, { error: 'no local LLM provider available' });
        try {
          const text = await (this.llmChat ?? chatComplete)(provider, body.messages ?? [], { model: body.model, max_tokens: body.max_tokens, temperature: body.temperature });
          return this.json(res, 200, { text, provider: provider.id });
        } catch (err) {
          return this.json(res, 502, { error: String((err as Error).message ?? err) });
        }
      }
      if (p === '/llm/detect' && req.method === 'POST') {
        const body = JSON.parse(await this.parseBody(req) || '{}');
        this.manualProviders = body.providers ?? this.manualProviders;
        const providers = (await this.llmProviders?.()) ?? this.manualProviders;
        const withModels = await Promise.all(providers.map(async pr => ({ ...pr, models: await listModels(pr) })));
        return this.json(res, 200, { providers: withModels });
      }
      if (p === '/llm/bundled/find' && req.method === 'GET') {
        return this.json(res, 200, { server: findLlamaServer(), models: findGgufModels(), running: bundledServerStatus() });
      }
      if (p === '/llm/bundled/launch' && req.method === 'POST') {
        const body = JSON.parse(await this.parseBody(req) || '{}');
        if (!body.model) return this.json(res, 400, { error: 'model (gguf path) required' });
        try {
          const provider = await launchBundledLlamaServer(String(body.model));
          if (!this.manualProviders.some(x => x.id === provider.id)) this.manualProviders.push(provider);
          return this.json(res, 200, { provider });
        } catch (err) {
          return this.json(res, 500, { error: String((err as Error).message ?? err) });
        }
      }
      this.json(res, 404, { error: `no route: ${req.method} ${p}` });
    } catch (err) {
      this.json(res, 500, { error: String((err as Error).message ?? err) });
    }
  }
}

export async function createApiServer(opts: ApiServerOptions): Promise<ApiServer> {
  const server = new ApiServer(opts);
  server.setExecutor(opts.executor);
  await server.listen(opts.port, opts.host);
  return server;
}

export { detectProviders };
