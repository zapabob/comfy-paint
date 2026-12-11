import * as esbuild from 'esbuild';
import { cpSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2] || 'all';

const common = { bundle: true, logLevel: 'info', target: ['chrome126', 'node22'], format: 'cjs', platform: 'node' };

async function buildMain() {
  await esbuild.build({
    ...common,
    entryPoints: ['src/main/main.ts', 'src/main/executor-work.ts', 'src/main/executor-preload.ts', 'src/main/renderer-preload.ts'],
    outdir: 'build/main',
    external: ['electron', 'ws'],
  });
  cpSync('src/main/executor.html', 'build/main/executor.html');
}

async function buildRenderer() {
  await esbuild.build({
    ...common,
    platform: 'browser',
    format: 'iife',
    entryPoints: ['src/renderer/main.ts'],
    outdir: 'build/renderer',
  });
  mkdirSync('build/renderer/static', { recursive: true });
  cpSync('src/renderer/index.html', 'build/renderer/index.html');
  cpSync('src/renderer/styles.css', 'build/renderer/styles.css');
}

if (!existsSync('node_modules')) { console.error('node_modules missing — run npm install first'); process.exit(1); }
if (mode === 'all' || mode === 'main') await buildMain();
if (mode === 'all' || mode === 'renderer') await buildRenderer();
