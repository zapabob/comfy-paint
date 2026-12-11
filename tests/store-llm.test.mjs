import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadSettings, saveSettings, settingsFile } from '../src/main/store.ts';
import { detectProviders } from '../src/main/llm.ts';

test('settings round-trip and defaults', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'comfypaint-settings-'));
  const s = loadSettings(dir);
  assert.equal(s.apiPort, 8188);
  assert.deepEqual(s.providers, []);
  s.apiPort = 9999;
  s.providers = [{ id: 'manual@x', kind: 'openai-compat', baseUrl: 'http://127.0.0.1:9/x/v1', source: 'manual' }];
  saveSettings(dir, s);
  const again = loadSettings(dir);
  assert.equal(again.apiPort, 9999);
  assert.equal(again.providers[0].id, 'manual@x');
  assert.equal(settingsFile(dir), path.join(dir, 'settings.json'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('corrupt settings fall back to defaults', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'comfypaint-settings-'));
  fs.writeFileSync(settingsFile(dir), '{broken json');
  const s = loadSettings(dir);
  assert.equal(s.apiPort, 8188);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('detectProviders merges manual endpoints without needing live ports', () => {
  const manual = [{ id: 'manual@1239', kind: 'openai-compat', baseUrl: 'http://127.0.0.1:1239/v1', source: 'manual' }];
  return detectProviders(manual).then(found => {
    assert.ok(found.some(p => p.id === 'manual@1239'));
  });
});
