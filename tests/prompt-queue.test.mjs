import test from 'node:test';
import assert from 'node:assert/strict';
import { PromptQueue } from '../src/main/prompt-queue.ts';

test('enqueue -> run -> finish lifecycle with history', () => {
  const q = new PromptQueue();
  const events = [];
  q.on(e => events.push(e));
  const item = q.enqueue({ '1': { class_type: 'NewImage', inputs: {} } }, 'client-1');
  assert.equal(q.running, item);
  assert.equal(item.client_id, 'client-1');
  assert.ok(item.number > 0);
  // executing-start emitted, then mark* calls flow through
  assert.equal(events[0].type, 'status');
  assert.equal(events[1].type, 'executing-start');
  q.markExecuting('1');
  q.markProgress('1', 1, 2);
  q.markExecuted('1', { IMAGE: {} });
  q.finish(true, { '2': { images: [{ filename: 'a.png', subfolder: '', type: 'output' }] } });
  assert.equal(q.running, null);
  const h = q.historyFor(item.prompt_id);
  assert.ok(h);
  assert.equal(h.status.status_str, 'success');
  assert.equal(h.status.completed, true);
  assert.ok(h.outputs['2'].images[0].filename === 'a.png');
  assert.deepEqual(q.snapshot().queue_running, []);
});

test('queue serializes: second prompt waits until first finishes', () => {
  const q = new PromptQueue();
  const a = q.enqueue({});
  const b = q.enqueue({});
  assert.equal(q.running, a);
  assert.deepEqual(q.pending.map(p => p.prompt_id), [b.prompt_id]);
  q.finish(true, {});
  assert.equal(q.running, b);
  q.finish(true, {});
  assert.equal(q.running, null);
});

test('validation failure still records error history', () => {
  const q = new PromptQueue();
  const item = q.enqueue({ '1': { class_type: 'NewImage', inputs: {} } });
  q.finish(false, {}, [{ type: 'validation', message: 'bad' }]);
  const h = q.historyFor(item.prompt_id);
  assert.equal(h.status.status_str, 'error');
  assert.match(JSON.stringify(h.status.messages), /validation/);
});

test('remove drops pending job and history cap applies', () => {
  const q = new PromptQueue(2);
  const a = q.enqueue({});
  const b = q.enqueue({});
  const c = q.enqueue({});
  assert.equal(q.remove(a.prompt_id + '-nope'), false);
  q.remove(c.prompt_id);
  assert.equal(q.pending.length, 1);
  q.finish(true, {}); // a done
  q.finish(true, {}); // b done
  const d = q.enqueue({});
  q.finish(true, {});
  assert.equal(q.historyAll()[a.prompt_id], undefined); // capped at 2
  assert.ok(q.historyFor(d.prompt_id));
  q.deleteHistory([d.prompt_id]);
  assert.equal(q.historyFor(d.prompt_id), undefined);
  q.clearPending();
});
