// Preload for the hidden executor window: a narrow bridge for job execution,
// progress events, saving images and LLM calls.
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('comfyExecutor', {
  onExecuteJob: (cb: (job: unknown) => void) => { ipcRenderer.on('execute-job', (_e, job) => cb(job)); },
  onInterrupt: (cb: () => void) => { ipcRenderer.on('interrupt', () => cb()); },
  emitEvent: (event: unknown) => { ipcRenderer.send('executor-event', event); },
  saveImage: (bytes: ArrayBuffer, meta: Record<string, unknown>) => ipcRenderer.invoke('executor-save-image', bytes, meta),
  llmRequest: (payload: unknown) => ipcRenderer.invoke('executor-llm-request', payload),
});
