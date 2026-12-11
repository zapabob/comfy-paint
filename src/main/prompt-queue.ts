// Serial prompt queue + history, mirroring ComfyUI semantics.
// Pure state — no electron, no network — so node:test drives it directly.

export interface QueuedPrompt {
  prompt_id: string;
  number: number;
  graph: unknown;             // validated prompt graph
  client_id?: string;
}

export interface ExecutedImage { filename: string; subfolder: string; type: 'output' | 'temp' }

export interface HistoryEntry {
  prompt: [number, string, unknown, unknown, unknown]; // [number, prompt_id, graph, extra, outputs]
  outputs: Record<string, Record<string, unknown>>;
  // 'running' = provisional entry while the prompt is executing (completed=false)
  status: { status_str: 'success' | 'error' | 'running'; completed: boolean; messages: unknown[] };
}

let counter = 0;

export class PromptQueue {
  pending: QueuedPrompt[] = [];
  running: QueuedPrompt | null = null;
  history = new Map<string, HistoryEntry>();
  historyOrder: string[] = [];
  private listeners: ((event: Record<string, unknown>) => void)[] = [];
  private maxHistory: number;

  constructor(maxHistory = 128) {
    this.maxHistory = maxHistory;
  }

  on(fn: (event: Record<string, unknown>) => void): () => void {
    this.listeners.push(fn);
    return () => { this.listeners = this.listeners.filter(l => l !== fn); };
  }

  private emit(event: Record<string, unknown>) { for (const l of this.listeners) l(event); }

  enqueue(graph: unknown, clientId?: string): QueuedPrompt {
    const prompt_id = `${Date.now()}-${++counter}`;
    const item: QueuedPrompt = { prompt_id, number: ++counter, graph, client_id: clientId };
    this.pending.push(item);
    this.emit({ type: 'status', status: 'queued', prompt_id });
    this.maybeStartNext();
    return item;
  }

  private maybeStartNext() {
    if (this.running || this.pending.length === 0) return;
    const next = this.pending.shift()!;
    this.running = next;
    // provisional history record so /history lists running prompts too; finish() overwrites it
    if (!this.history.has(next.prompt_id)) {
      this.history.set(next.prompt_id, {
        prompt: [next.number, next.prompt_id, next.graph, {}, {}],
        outputs: {},
        status: { status_str: 'running', completed: false, messages: [] },
      });
      this.historyOrder.push(next.prompt_id);
      this.trimHistory();
    }
    this.emit({ type: 'executing-start', prompt_id: next.prompt_id, graph: next.graph });
  }

  /** Called when the executor finished node `node`; returns the running prompt id or null. */
  markExecuting(node: string | null): string | null {
    if (node === null) return this.running?.prompt_id ?? null;
    this.emit({ type: 'executing', node });
    return this.running?.prompt_id ?? null;
  }

  markProgress(node: string, value: number, max: number) {
    this.emit({ type: 'progress', node, value, max, prompt_id: this.running?.prompt_id });
  }

  markExecuted(node: string, outputs: Record<string, unknown> = {}) {
    this.emit({ type: 'executed', node, outputs, prompt_id: this.running?.prompt_id });
  }

  finish(success: boolean, nodeOutputs: Record<string, Record<string, unknown>>, messages: unknown[] = []) {
    const item = this.running;
    if (!item) return;
    this.running = null;
    const entry: HistoryEntry = {
      prompt: [item.number, item.prompt_id, item.graph, {}, nodeOutputs],
      outputs: nodeOutputs,
      status: { status_str: success ? 'success' : 'error', completed: true, messages },
    };
    this.history.set(item.prompt_id, entry);
    if (!this.historyOrder.includes(item.prompt_id)) this.historyOrder.push(item.prompt_id);
    this.trimHistory();
    this.emit({ type: 'status', status: success ? 'success' : 'error', prompt_id: item.prompt_id });
    this.emit({ type: 'executing', node: null, prompt_id: item.prompt_id });
    this.maybeStartNext();
  }

  private trimHistory() {
    while (this.historyOrder.length > this.maxHistory) {
      const old = this.historyOrder.shift()!;
      this.history.delete(old);
    }
  }

  /** drop pending execution matching prompt_id; returns true if a running/pending job was removed */
  remove(promptId: string): boolean {
    const before = this.pending.length;
    this.pending = this.pending.filter(p => p.prompt_id !== promptId);
    const removed = this.pending.length !== before;
    if (this.running?.prompt_id === promptId) {
      this.running = null;
      // the prompt will never complete normally — drop its provisional record
      this.history.delete(promptId);
      this.historyOrder = this.historyOrder.filter(h => h !== promptId);
      this.maybeStartNext();
      return true;
    }
    return removed;
  }

  clearPending() { this.pending = []; }

  historyFor(id: string): HistoryEntry | undefined { return this.history.get(id); }

  historyAll(): Record<string, HistoryEntry> {
    const out: Record<string, HistoryEntry> = {};
    for (const id of this.historyOrder) out[id] = this.history.get(id)!;
    return out;
  }

  deleteHistory(ids: string[], clearAll = false): void {
    if (clearAll) { this.history.clear(); this.historyOrder = []; return; }
    for (const id of ids) { this.history.delete(id); this.historyOrder = this.historyOrder.filter(h => h !== id); }
  }

  snapshot() {
    return {
      queue_running: this.running ? [{ prompt_id: this.running.prompt_id, number: this.running.number, client_id: this.running.client_id }] : [],
      queue_pending: this.pending.map(p => ({ prompt_id: p.prompt_id, number: p.number, client_id: p.client_id })),
    };
  }
}
