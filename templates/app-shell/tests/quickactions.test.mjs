import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startQuickActions } from '../web/quickactions.js';

function fakeCap(held) {
  const listeners = {};
  const QuickActions = {
    addListener(ev, fn) { listeners[ev] = fn; },
    async take() { const a = held; held = null; return a ? { action: a } : {}; },
  };
  return { cap: { Plugins: { QuickActions } }, fire: (a) => listeners.action && listeners.action(a), listeners };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test('a held action from a cold launch reaches the page once', async () => {
  const f = fakeCap({ type: 'new-photo', userInfo: { route: '#/new?mode=camera' }, route: '#/new?mode=camera' });
  const got = [];
  assert.equal(startQuickActions((a) => got.push(a), f.cap), true);
  await tick();
  assert.deepEqual(got.map((a) => a.route), ['#/new?mode=camera']);
});

test('the listener is in place before take(), and warm actions arrive by event', async () => {
  const f = fakeCap(null);
  const got = [];
  startQuickActions((a) => got.push(a.type), f.cap);
  assert.ok(f.listeners.action, 'listener registered at once');
  f.fire({ type: 'today' });
  await tick();
  assert.deepEqual(got, ['today']);
});

test('no plugin (browser or older shell): false, nothing thrown', () => {
  assert.equal(startQuickActions(() => {}, undefined), false);
  assert.equal(startQuickActions(() => {}, { Plugins: {} }), false);
});

test('an empty answer is ignored', async () => {
  const f = fakeCap(null);
  const got = [];
  startQuickActions((a) => got.push(a), f.cap);
  f.fire(null); f.fire({});
  await tick();
  assert.deepEqual(got, []);
});
