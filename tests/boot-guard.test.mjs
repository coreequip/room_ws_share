import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// boot-guard.js is a classic script (it has to run even when the module graph
// cannot load), so it is evaluated here the way the browser does: as plain
// script text, which leaves installBootGuard on the global object.
const source = readFileSync(new URL('../js/boot-guard.js', import.meta.url), 'utf8');

function setup({ stored = {}, storageThrows = false } = {}) {
  const context = vm.createContext({});
  vm.runInContext(source, context);

  const listeners = {};
  const timers = [];
  const fetched = [];
  const storage = {
    getItem: (key) => { if (storageThrows) throw new Error('blocked'); return stored[key] ?? null; },
    setItem: (key, value) => { if (storageThrows) throw new Error('blocked'); stored[key] = value; },
    removeItem: (key) => { delete stored[key]; },
  };
  let reloads = 0;
  const env = {
    window: { addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); } },
    location: { href: 'https://share.room.ws/#abc', origin: 'https://share.room.ws', reload: () => { reloads += 1; } },
    storage,
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
    fetch: async (url, options) => { fetched.push({ url, options }); return {}; },
    resourceUrls: () => [
      'https://share.room.ws/js/app.js?v=1246fb',
      'https://share.room.ws/css/theme.css?v=5f8242',
      'https://wss.room.ws/whatever.js',
      'https://share.room.ws/fonts/x.woff2',
    ],
    log: () => {},
  };
  context.installBootGuard(env);

  const fire = (type, event = {}) => Promise.all((listeners[type] || []).map((fn) => fn(event)));
  const timeout = () => Promise.all(timers.map(({ fn }) => fn()));
  return { env, stored, fetched, fire, timeout, reloads: () => reloads, timers };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('boot guard does nothing when the app reports ready in time', async () => {
  const s = setup();
  await s.fire('roomshare:ready');
  await s.timeout();
  await flush();

  assert.equal(s.fetched.length, 0);
  assert.equal(s.reloads(), 0);
});

test('boot guard refetches page, scripts and styles past the cache and reloads once the app stays silent', async () => {
  const s = setup();
  await s.timeout();
  await flush();

  assert.deepEqual(s.fetched.map((f) => f.url), [
    'https://share.room.ws/',
    'https://share.room.ws/js/app.js?v=1246fb',
    'https://share.room.ws/css/theme.css?v=5f8242',
  ]);
  assert.ok(s.fetched.every((f) => f.options.cache === 'reload'));
  assert.equal(s.reloads(), 1);
});

test('boot guard repairs right away when a script error comes before ready', async () => {
  const s = setup();
  await s.fire('error', { message: 'SyntaxError: import not found' });
  await flush();

  assert.equal(s.reloads(), 1);
});

test('boot guard ignores errors once the app is up', async () => {
  const s = setup();
  await s.fire('roomshare:ready');
  await s.fire('error', { message: 'later' });
  await flush();

  assert.equal(s.reloads(), 0);
});

// The repair is a guess: if the page is broken for any other reason, a second
// reload would not help and would loop forever.
test('boot guard repairs at most once per session', async () => {
  const s = setup({ stored: { 'roomshare.bootRepair': '1' } });
  await s.timeout();
  await flush();

  assert.equal(s.reloads(), 0);
});

test('boot guard clears the marker after a successful start so a later deploy can be repaired too', async () => {
  const s = setup({ stored: { 'roomshare.bootRepair': '1' } });
  await s.fire('roomshare:ready');

  assert.equal(s.stored['roomshare.bootRepair'], undefined);
});

test('boot guard stays out of the way without session storage, since it could not stop a loop', async () => {
  const s = setup({ storageThrows: true });
  await s.timeout();
  await flush();

  assert.equal(s.reloads(), 0);
});

test('boot guard repairs only once even if error and timeout both fire', async () => {
  const s = setup();
  await s.fire('error', { message: 'x' });
  await s.timeout();
  await flush();

  assert.equal(s.reloads(), 1);
});
