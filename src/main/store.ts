// App settings persisted in the Electron userData directory.
import fs from 'node:fs';
import path from 'node:path';
import type { LlmProvider } from './llm.js';

export interface AppSettings {
  apiPort: number;
  providers: LlmProvider[];
  llmModel: string;
  lastDir: string;
}

export function settingsFile(userDataDir: string): string {
  return path.join(userDataDir, 'settings.json');
}

export function loadSettings(userDataDir: string): AppSettings {
  const defaults: AppSettings = { apiPort: 8188, providers: [], llmModel: '', lastDir: '' };
  try {
    const raw = fs.readFileSync(settingsFile(userDataDir), 'utf8');
    return { ...defaults, ...JSON.parse(raw) };
  } catch {
    return defaults;
  }
}

export function saveSettings(userDataDir: string, s: AppSettings): void {
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(settingsFile(userDataDir), JSON.stringify(s, null, 2));
  } catch { /* best effort */ }
}
