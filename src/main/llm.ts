// Local LLM client: auto-detects Ollama, LM Studio, llama.cpp /v1 endpoints,
// lists models, and performs chat completions. Also knows how to find and
// launch a bundled llama-server with a local GGUF model.
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import os from 'node:os';

export interface LlmProvider {
  id: string;              // e.g. ollama, openai-compat@1234
  kind: 'ollama' | 'openai-compat';
  baseUrl: string;         // no trailing slash
  model?: string;
  source: 'detected' | 'manual' | 'bundled';
}

export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }

function probePort(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise(resolve => {
    const sock = net.connect({ port, host: '127.0.0.1' });
    const done = (ok: boolean) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

export async function detectProviders(manual?: LlmProvider[]): Promise<LlmProvider[]> {
  const found: LlmProvider[] = [];
  const checks: { port: number; kind: 'ollama' | 'openai-compat'; baseUrl: string }[] = [
    { port: 11434, kind: 'ollama', baseUrl: 'http://127.0.0.1:11434' },
    { port: 1234, kind: 'openai-compat', baseUrl: 'http://127.0.0.1:1234/v1' }, // LM Studio
    { port: 8080, kind: 'openai-compat', baseUrl: 'http://127.0.0.1:8080/v1' }, // llama.cpp / llamafile
    { port: 8000, kind: 'openai-compat', baseUrl: 'http://127.0.0.1:8000/v1' },
    { port: 1337, kind: 'openai-compat', baseUrl: 'http://127.0.0.1:1337/v1' },
  ];
  for (const c of checks) {
    if (await probePort(c.port)) found.push({ id: `${c.kind}@${c.port}`, kind: c.kind, baseUrl: c.baseUrl, source: 'detected' });
  }
  for (const m of manual ?? []) found.push(m);
  return found;
}

export async function listModels(p: LlmProvider): Promise<string[]> {
  try {
    if (p.kind === 'ollama') {
      const res = await fetch(`${p.baseUrl}/api/tags`, { signal: AbortSignal.timeout(2500) });
      if (!res.ok) return [];
      const j = await res.json() as { models?: { name: string }[] };
      return (j.models ?? []).map(m => m.name);
    }
    const res = await fetch(`${p.baseUrl}/models`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return [];
    const j = await res.json() as { data?: { id: string }[] };
    return (j.data ?? []).map(m => m.id);
  } catch {
    return [];
  }
}

export interface ChatOptions {
  model?: string;
  max_tokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export async function chatComplete(p: LlmProvider, messages: ChatMessage[], opts: ChatOptions = {}): Promise<string> {
  const model = opts.model || p.model || (await listModels(p))[0] || '';
  if (p.kind === 'ollama') {
    const res = await fetch(`${p.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages, stream: false, options: { num_predict: opts.max_tokens ?? 256, temperature: opts.temperature ?? 0.8 } }),
      signal: opts.signal ?? AbortSignal.timeout(120000),
    });
    if (!res.ok) throw new Error(`ollama ${res.status}: ${await res.text()}`);
    const j = await res.json() as { message?: { content?: string } };
    return j.message?.content ?? '';
  }
  const res = await fetch(`${p.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: model || 'local', messages, max_tokens: opts.max_tokens ?? 256, temperature: opts.temperature ?? 0.8, stream: false }),
    signal: opts.signal ?? AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`llm ${res.status}: ${await res.text()}`);
  const j = await res.json() as { choices?: { message?: { content?: string } }[] };
  return j.choices?.[0]?.message?.content ?? '';
}

// ---- bundled llama-server discovery / launch -------------------------------

export function findLlamaServer(): string | null {
  const candidates: string[] = [];
  const home = os.homedir();
  candidates.push(path.join(home, '.hermes', 'llama'));
  candidates.push(path.join(process.env.LOCALAPPDATA ?? '', 'Programs'));
  candidates.push(path.join(home, '.llama'));
  for (const dir of candidates) {
    try {
      if (!dir || !fs.existsSync(dir)) continue;
      const stack = [dir];
      while (stack.length) {
        const d = stack.pop()!;
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
        for (const e of entries) {
          const full = path.join(d, e.name);
          if (e.isDirectory()) stack.push(full);
          else if (e.isFile() && e.name.toLowerCase() === 'llama-server.exe') return full;
        }
      }
    } catch { /* ignore */ }
  }
  return null;
}

export function findGgufModels(max = 24): string[] {
  const out: string[] = [];
  const roots = [
    path.join(os.homedir(), '.hermes', 'llama'),
    path.join(os.homedir(), '.ollama', 'models'),
    path.join(process.env.LOCALAPPDATA ?? '', 'llama'),
    path.join(os.homedir(), 'models'),
  ];
  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue;
    const stack = [root];
    while (stack.length && out.length < max) {
      const d = stack.pop()!;
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) stack.push(full);
        else if (e.isFile() && e.name.toLowerCase().endsWith('.gguf')) out.push(full);
      }
    }
  }
  return out;
}

let bundledServer: { child: ReturnType<typeof spawn>; port: number } | null = null;

export function bundledServerStatus(): { running: boolean; port?: number } {
  return bundledServer ? { running: true, port: bundledServer.port } : { running: false };
}

export function launchBundledLlamaServer(modelPath: string, opts: { port?: number; ctxSize?: number } = {}): Promise<LlmProvider> {
  return new Promise((resolve, reject) => {
    const exe = findLlamaServer();
    if (!exe) return reject(new Error('llama-server.exe not found on this machine'));
    if (bundledServer) return reject(new Error(`already running on port ${bundledServer.port}`));
    const port = opts.port ?? 8199;
    const child = spawn(exe, ['-m', modelPath, '--port', String(port), '-c', String(opts.ctxSize ?? 4096), '--host', '127.0.0.1'], { stdio: 'ignore', detached: false });
    const fail = setTimeout(() => { child.kill(); reject(new Error('llama-server did not open its port in 30s')); }, 30000);
    const poll = setInterval(async () => {
      if (await probePort(port, 300)) {
        clearInterval(poll); clearTimeout(fail);
        bundledServer = { child, port };
        resolve({ id: `bundled@${port}`, kind: 'openai-compat', baseUrl: `http://127.0.0.1:${port}/v1`, model: path.basename(modelPath, '.gguf'), source: 'bundled' });
      }
    }, 500);
    child.once('exit', () => { clearInterval(poll); clearTimeout(fail); bundledServer = null; });
  });
}

export function stopBundledServer(): boolean {
  if (!bundledServer) return false;
  bundledServer.child.kill();
  bundledServer = null;
  return true;
}
