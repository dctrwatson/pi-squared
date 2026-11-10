import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeStartupFence } from '../../extensions/shared/startup-fence.ts';

function fixture(diagnostic = () => 'Role startup is unavailable.') {
  const handlers = new Map(); const seen = { notices: [], tools: [], aborts: 0, shutdowns: 0 };
  const pi = { on(name, handler) { handlers.set(name, handler); }, setActiveTools(names) { seen.tools.push(names); } };
  const context = { ui: { notify: (...args) => seen.notices.push(args) }, abort: () => { seen.aborts++; }, shutdown: () => { seen.shutdowns++; } };
  const fence = createNativeStartupFence(pi, diagnostic);
  const emit = (name, event = {}) => handlers.get(name)(event, context);
  return { pi, context, fence, emit, seen };
}

test('pending and failed startup refuse native input/tools and stop cache warming; admission is explicit', () => {
  const f = fixture();
  assert.equal(f.fence.state(), 'pending');
  for (const state of ['pending', 'failed']) {
    if (state === 'failed') f.fence.fail();
    assert.deepEqual(f.emit('input'), { action: 'handled' });
    assert.deepEqual(f.emit('tool_call'), { block: true, reason: 'Role startup is unavailable.' });
    assert.deepEqual(f.emit('cache_warming_decision', { action: 'warm' }), { action: 'stop' });
    f.emit('agent_start');
  }
  assert.equal(f.seen.aborts, 2);
  assert.equal(f.seen.shutdowns, 4);
  f.fence.admit();
  assert.equal(f.fence.state(), 'ready');
  assert.equal(f.emit('input'), undefined);
  assert.equal(f.emit('tool_call'), undefined);
  assert.equal(f.emit('cache_warming_decision'), undefined);
  f.emit('agent_start'); assert.equal(f.seen.aborts, 2);
  f.fence.pending(); assert.deepEqual(f.emit('input'), { action: 'handled' });
});

test('failed initialization waits for native binding to clear tools; a later failure clears immediately', () => {
  const early = fixture(); early.fence.fail(); assert.deepEqual(early.seen.tools, []);
  early.emit('session_start'); assert.deepEqual(early.seen.tools, [[]]);
  assert.equal(early.seen.shutdowns, 1);
  const late = fixture(); late.fence.admit(); late.emit('session_start'); assert.deepEqual(late.seen.tools, []);
  late.fence.fail(); assert.deepEqual(late.seen.tools, [[]]);
});

test('diagnostic errors and invalid UTF-8/oversized diagnostics cannot reopen input or expose their payload', () => {
  for (const diagnostic of [() => { throw new Error('PRIVATE_DIAGNOSTIC'); }, () => '\ud800', () => 'PRIVATE'.repeat(512), () => ({ private: true })]) {
    const f = fixture(diagnostic);
    assert.deepEqual(f.emit('input'), { action: 'handled' });
    assert.deepEqual(f.seen.notices, [['Managed startup is unavailable.', 'error']]);
    assert.deepEqual(f.emit('tool_call'), { block: true, reason: 'Managed startup is unavailable.' });
  }
});

test('UI, runtime, and shutdown failures do not turn a closed input/tool fence into an initializer error', () => {
  const f = fixture();
  f.context.ui.notify = () => { throw new Error('UI unavailable'); };
  f.context.shutdown = () => { throw new Error('Shutdown unavailable'); };
  f.context.abort = () => { throw new Error('Abort unavailable'); };
  f.pi.setActiveTools = () => { throw new Error('Runtime unavailable'); };
  f.fence.fail();
  assert.doesNotThrow(() => f.emit('session_start'));
  assert.doesNotThrow(() => f.emit('agent_start'));
  assert.deepEqual(f.emit('input'), { action: 'handled' });
  assert.equal(f.emit('tool_call').block, true);
});
