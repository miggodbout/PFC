/* PROTECTS: the app itself opens with no signal, and never passes off old
   data as current. Runs the REAL control/sw.js, the part that keeps a copy of
   the app's files on the phone. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CONTROL = path.join(__dirname, '../control');
const SITE = 'https://site.invalid/control/';

function makeWorker() {
  const boxes = new Map();
  const listeners = {};
  const net = { online: true, text: 'first version', asked: [] };

  const urlOf = (request) => new URL(typeof request === 'string' ? request : request.url, SITE).href;

  async function fetch(request) {
    net.asked.push(urlOf(request));
    if (!net.online) throw new TypeError('Failed to fetch');
    return new Response(net.text);
  }

  const open = async (name) => {
    if (!boxes.has(name)) boxes.set(name, new Map());
    const box = boxes.get(name);
    return {
      add: async (p) => { box.set(urlOf(p), await fetch(p)); },
      put: async (key, response) => { box.set(urlOf(key), response); },
    };
  };
  const caches = {
    open,
    keys: async () => [...boxes.keys()],
    delete: async (name) => boxes.delete(name),
    match: async (key) => {
      for (const box of boxes.values()) if (box.has(urlOf(key))) return box.get(urlOf(key)).clone();
    },
  };

  const context = vm.createContext({ caches, fetch, URL, Response });
  context.self = {
    addEventListener: (type, fn) => { listeners[type] = fn; },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
    location: new URL(SITE + 'sw.js'),
    registration: { scope: SITE },
  };
  vm.runInContext(fs.readFileSync(path.join(CONTROL, 'sw.js'), 'utf8'), context);

  async function fire(type, request) {
    const waits = [];
    let answer;
    listeners[type]({ request, waitUntil: (p) => waits.push(p), respondWith: (p) => { answer = p; } });
    await Promise.all(waits);
    return answer;
  }

  return { boxes, net, context, fire, open };
}

const get = (url) => ({ url, method: 'GET', mode: 'navigate' });

test('every screen, and every file a screen loads, is kept for offline use', () => {
  const { context } = makeWorker();
  const kept = new Set(context.SHELL.map((p) => path.join(CONTROL, p)));

  for (const file of kept) assert.ok(fs.existsSync(file), 'listed but missing: ' + file);

  const screens = fs.readdirSync(CONTROL, { recursive: true }).filter((f) => f.endsWith('.html'));
  assert.ok(screens.length >= 7);
  for (const screen of screens) {
    const full = path.join(CONTROL, screen);
    assert.ok(kept.has(full), 'screen not kept offline: ' + screen);
    const html = fs.readFileSync(full, 'utf8');
    for (const [, tag] of html.matchAll(/<((?:script|link|img)\b[^>]*)>/g)) {
      const link = tag.match(/\b(?:src|href)="([^"]+)"/);
      if (!link || link[1].includes("'")) continue;         // built by code, not a fixed file
      assert.ok(kept.has(path.join(path.dirname(full), link[1])), `${screen} needs ${link[1]}`);
    }
  }
});

test('a unit screen opens with no signal', async () => {
  const worker = makeWorker();
  await worker.fire('install');
  worker.net.online = false;
  const page = await worker.fire('fetch', get(SITE + 'tracker/unit.html?p=b1&u=205'));
  assert.equal(await page.text(), 'first version');
});

test('building data is never answered from an old copy', async () => {
  const worker = makeWorker();
  await worker.fire('install');
  const before = worker.net.asked.length;
  const answer = await worker.fire('fetch', get('https://script.google.com/macros/s/x/exec?action=get-project'));
  assert.equal(answer, undefined);                          // left to the normal network
  assert.equal(worker.net.asked.length, before);
});

test('an update is saved for the next open, and old versions are cleared', async () => {
  const worker = makeWorker();
  await worker.open('pfc-control-old');
  await worker.fire('install');
  await worker.fire('activate');
  assert.deepEqual([...worker.boxes.keys()], [worker.context.CACHE_NAME]);

  worker.net.text = 'second version';
  await worker.fire('fetch', get(SITE + 'tracker/unit.html?p=b1&u=205'));
  worker.net.online = false;
  const page = await worker.fire('fetch', get(SITE + 'tracker/unit.html?p=b1&u=101'));
  assert.equal(await page.text(), 'second version');
});
