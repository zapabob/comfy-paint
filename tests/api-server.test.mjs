import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApiServer } from '../src/main/api-server.ts';
import { makeImg } from '../src/shared/imageops.ts';
import { encodePng } from '../src/main/pnglite.ts';

const VALID_GRAPH = {
  '1': { class_type: 'NewImage', inputs: { width: 32, height: 32, color: '#202020' } },
  '2': { class_type: 'Invert', inputs: { image: ['1', 0] } },
  '3': { class_type: 'SaveImage', inputs: { image: ['2', 0], filename_prefix: 'Test' } },
};

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `comfypaint-${tag}-`));
}

function makeExecutor() {
  const jobs = [];
  return {
    jobs,
    interrupts: 0,
    execute(job, onEvent) {
      return new Promise(resolve => {
        jobs.push({ job, onEvent, resolve: r => { onEvent({ type: 'executing', node: null }); resolve(r); } });
      });
    },
    interrupt() { this.interrupts++; },
  };
}

async function until(fn, ms = 4000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error('timeout waiting for condition');
    await new Promise(r => setTimeout(r, 25));
  }
}

function wsOpen(socket) {
  return new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
}

test('HTTP contract: object_info, system_stats, upload, view, prompt lifecycle, history, queue, interrupt, ws, llm', async t => {
  const uploads = tmpDir('uploads');
  const outputs = tmpDir('outputs');
  const executor = makeExecutor();
  let llmCalls = 0;
  const server = await createApiServer({
    port: 0,
    uploadsDir: uploads,
    outputsDir: outputs,
    executor,
    llmProviders: async () => [{ id: 'mock@1', kind: 'openai-compat', baseUrl: 'http://127.0.0.1:1/v1', source: 'manual' }],
    llmChat: async () => { llmCalls++; return 'hi from mock llm'; },
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;

  // -- root + registry
  const root = await fetch(base);
  assert.equal(root.status, 200);
  assert.match(await root.text(), /ComfyPaint API/);
  const info = await (await fetch(`${base}/object_info`)).json();
  assert.ok(info.NewImage && info.SaveImage && info.LLMText);
  const stats = await (await fetch(`${base}/system_stats`)).json();
  assert.equal(stats.system.comfyui_version, 'comfypaint-1.0.0');

  // -- websocket: first frame is a status
  const { WebSocket } = await import('ws');
  const ws = await new Promise((resolve, reject) => {
    const s = new WebSocket(`ws://127.0.0.1:${server.port}/ws?clientId=tester`);
    s.once('message', d => resolve(JSON.parse(String(d))));
    s.once('error', reject);
  });
  assert.equal(ws.type, 'status');
  assert.ok(['idle', 'executing'].includes(ws.status));

  // -- upload (multipart)
  const bytes = Buffer.from([1, 2, 3, 4, 250]);
  const boundary = '----comfypaint-test-boundary';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="upload one.png"\r\nContent-Type: image/png\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const up = await fetch(`${base}/upload/image`, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body,
  });
  assert.equal(up.status, 200);
  const upJson = await up.json();
  assert.equal(upJson.name, 'upload_one.png');
  assert.equal(upJson.type, 'input');
  assert.deepEqual(fs.readFileSync(path.join(uploads, 'upload_one.png')), bytes);
  // duplicate upload dedups
  const up2 = await fetch(`${base}/upload/image`, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body,
  });
  assert.equal((await up2.json()).name, 'upload_one_1.png');

  // -- /view from input dir
  const view = await fetch(`${base}/view?filename=upload_one.png&type=input`);
  assert.equal(view.status, 200);
  assert.deepEqual(Buffer.from(await view.arrayBuffer()), bytes);
  const missing = await fetch(`${base}/view?filename=nope.png&type=output`);
  assert.equal(missing.status, 404);

  // -- invalid prompt -> 400 with structured errors
  const bad = await fetch(`${base}/prompt`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: { '1': { class_type: 'Ghost', inputs: {} } } }),
  });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error.errors[0].message, /unknown class_type/);

  // -- LoadImage referencing an un-uploaded file -> value_not_in_list
  const badUpload = await fetch(`${base}/prompt`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: { '1': { class_type: 'LoadImage', inputs: { image: 'ghost.png' } }, '2': { class_type: 'SaveImage', inputs: { image: ['1', 0] } } } }),
  });
  assert.equal(badUpload.status, 400);
  assert.match((await badUpload.json()).error.message, /value_not_in_list|not in list/i);

  // -- queue empty
  const q0 = await (await fetch(`${base}/queue`)).json();
  assert.deepEqual(q0.queue_running, []);

  // -- valid prompt runs through the fake executor
  const prompt = await fetch(`${base}/prompt`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: VALID_GRAPH, client_id: 'tester' }),
  });
  assert.equal(prompt.status, 200);
  const { prompt_id, number } = await prompt.json();
  assert.ok(prompt_id && number > 0);

  await until(() => executor.jobs.length === 1 ? true : null);
  const running = executor.jobs;
  assert.equal(running[0].job.prompt_id, prompt_id);
  assert.equal(running[0].job.order[0], '1');
  const q1 = await (await fetch(`${base}/queue`)).json();
  assert.equal(q1.queue_running[0].prompt_id, prompt_id);

  // second prompt queues behind the first
  const p2 = await (await fetch(`${base}/prompt`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: VALID_GRAPH }),
  })).json();
  assert.equal(executor.jobs.length, 1, 'executor stays serial');
  const q2 = await (await fetch(`${base}/queue`)).json();
  assert.equal(q2.queue_pending[0].prompt_id, p2.prompt_id);

  // progress events broadcast to the WS (wait for the socket to be connected first)
  const frames = [];
  const ws2 = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  ws2.on('message', d => frames.push(JSON.parse(String(d))));
  await wsOpen(ws2);
  running[0].onEvent({ type: 'executing', node: '1' });
  running[0].onEvent({ type: 'progress', node: '1', value: 1, max: 2 });
  await until(() => frames.some(f => f.type === 'progress'));

  // -- interrupt flags the run and pokes the executor
  await fetch(`${base}/interrupt`, { method: 'POST' });
  assert.equal(executor.interrupts, 1);

  running[0].resolve({
    success: true,
    outputs: { '3': { images: [{ filename: 'Test_00001_.png', subfolder: '', type: 'output' }] } },
  });

  const entry = await until(async () => {
    const h = await (await fetch(`${base}/history/${prompt_id}`)).json();
    return h[prompt_id];
  });
  assert.equal(entry.status.completed, true);
  // the run was interrupted before completion -> error status with an interrupted marker
  assert.equal(entry.status.status_str, 'error');
  assert.match(JSON.stringify(entry.status.messages), /interrupted/);
  assert.equal(entry.prompt[1], prompt_id);
  assert.equal(entry.outputs['3'].images[0].filename, 'Test_00001_.png');
  const all = await (await fetch(`${base}/history`)).json();
  assert.ok(all[prompt_id] && all[p2.prompt_id]);

  // -- /view serves a real output file written into outputsDir
  fs.writeFileSync(path.join(outputs, 'Test_00001_.png'), encodePng(makeImg(4, 4, [9, 9, 9, 255])));
  const outView = await fetch(`${base}/view?filename=Test_00001_.png&type=output`);
  assert.equal(outView.status, 200);
  assert.equal(outView.headers.get('content-type'), 'image/png');
  assert.equal(outView.headers.get('access-control-allow-origin'), '*');

  // serial handoff: after finishing the first, the second starts
  await until(() => executor.jobs.length === 2);
  executor.jobs[1].resolve({ success: true, outputs: {} });
  await until(async () => {
    const h = await (await fetch(`${base}/history/${p2.prompt_id}`)).json();
    return h[p2.prompt_id]?.status?.completed;
  });

  // -- history delete
  await fetch(`${base}/history`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ delete: [prompt_id] }),
  });
  assert.equal((await (await fetch(`${base}/history/${prompt_id}`)).json())[prompt_id], undefined);

  // -- queue delete of a pending prompt
  const p3 = await (await fetch(`${base}/prompt`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: VALID_GRAPH }),
  })).json();
  await fetch(`${base}/queue`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ delete: [p3.prompt_id] }),
  });
  const q3 = await (await fetch(`${base}/queue`)).json();
  assert.ok(!q3.queue_pending.some(x => x.prompt_id === p3.prompt_id));

  // -- LLM endpoints
  const chat = await fetch(`${base}/llm/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }], provider: 'mock@1' }),
  });
  assert.equal(chat.status, 200);
  assert.equal((await chat.json()).text, 'hi from mock llm');
  assert.equal(llmCalls, 1);
  const providers = await (await fetch(`${base}/llm/providers`)).json();
  assert.equal(providers.providers[0].id, 'mock@1');

  // -- unknown route
  const nf = await fetch(`${base}/definitely-not-a-route`);
  assert.equal(nf.status, 404);

  ws2.close();
});
