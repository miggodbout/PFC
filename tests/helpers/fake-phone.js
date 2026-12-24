/* A pretend phone that runs the REAL control/shared/common.js.

   Storage, the clock and the network are fakes held in memory. The app code
   runs in a sealed box (node:vm) that has no real internet access, so a test
   cannot reach the live Apps Script or a real building, even by mistake. */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Site time, on any computer. Date mistakes hide on a machine set to UTC.
process.env.TZ = 'America/Moncton';

const COMMON_JS = path.join(__dirname, '../../control/shared/common.js');
const script = new vm.Script(fs.readFileSync(COMMON_JS, 'utf8'), { filename: COMMON_JS });

/** Lets every finished promise run its next step. */
async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((done) => setImmediate(done));
}

/** A clock that only moves when a test moves it. */
class Clock {
  constructor() {
    this.now = new Date(2026, 0, 15, 9, 0, 0).getTime();
    this.timers = new Map();
    this.nextId = 1;
  }

  set(owner, fn, wait) {
    const id = this.nextId++;
    this.timers.set(id, { owner, fn, at: this.now + (wait || 0) });
    return id;
  }

  clear(id) { this.timers.delete(id); }

  clearOwner(owner) {
    for (const [id, timer] of this.timers) if (timer.owner === owner) this.timers.delete(id);
  }

  /** Moves time forward, running each timer when its moment comes. */
  async advance(ms) {
    const end = this.now + ms;
    await settle();
    for (;;) {
      const due = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = Math.max(this.now, due[1].at);
      due[1].fn();
      await settle();
    }
    this.now = end;
  }
}

/** localStorage with a size limit that a test can set. */
class FakeStorage {
  constructor() { this.map = new Map(); this.limit = Infinity; }
  get length() { return this.map.size; }
  key(i) { return [...this.map.keys()][i] ?? null; }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  removeItem(key) { this.map.delete(key); }
  setItem(key, value) {
    let size = String(value).length;
    for (const [k, v] of this.map) if (k !== key) size += v.length;
    if (size > this.limit) throw new Error('QuotaExceededError');
    this.map.set(key, String(value));
  }
}

/**
 * phone.signal decides what the network does:
 *   'good'        everything works
 *   'offline'     the phone knows it has no connection
 *   'weak'        the phone thinks it is online, but nothing gets through
 *   'reply-lost'  the server does the work, but its answer never comes back
 *   'post-blocked' normal saves are blocked, only the script-tag path works
 */
class FakePhone {
  constructor(server) {
    this.server = server;
    this.clock = new Clock();
    this.storage = new FakeStorage();
    this.signal = 'good';
    this.sent = [];          // every request that reached the server
    this.attempts = 0;       // every request the app tried to make
  }

  /** Opens a screen. Every page shares the phone's storage and clock. */
  open() {
    const page = makePage(this);
    script.runInContext(page.context);
    return page;
  }

  /** The unsent edits as they are saved on the phone, not in memory. */
  savedQueue() {
    return JSON.parse(this.storage.getItem('pfc.control.v1.outbox') || '{}');
  }
}

function makePage(phone) {
  const { clock } = phone;
  const page = {};
  const listeners = {};
  const listen = (type, fn) => (listeners[type] = listeners[type] || []).push(fn);

  const element = () => ({
    style: {}, className: '', innerHTML: '', parentNode: null,
    classList: { add() {}, remove() {} },
    appendChild() {}, removeChild() {},
  });

  function answer(method, action, payload) {
    phone.sent.push({ method, action, payload });
    return phone.server.call(method, action, payload);
  }

  function fetch(url, options = {}) {
    phone.attempts += 1;
    const signal = phone.signal;

    return new Promise((resolve, reject) => {
      if (options.signal) options.signal.addEventListener('abort', () => reject(new Error('aborted')));
      if (signal === 'offline' || signal === 'weak') return reject(new TypeError('Failed to fetch'));

      const query = new URL(url).searchParams;
      const isPost = options.method === 'POST';
      if (isPost && signal === 'post-blocked') return reject(new TypeError('Failed to fetch'));

      const body = isPost ? JSON.parse(options.body) : JSON.parse(query.get('payload'));
      // Sent to the server before any reply can come back, as in real life.
      const reply = answer(isPost ? 'POST' : 'GET', isPost ? body.action : query.get('action'), body);
      if (signal === 'reply-lost') return;      // hangs until the app gives up
      resolve({ ok: true, status: 200, json: async () => JSON.parse(reply) });
    });
  }

  // The script-tag fallback: adding the tag to the page sends the request.
  const head = {
    appendChild(tag) {
      phone.attempts += 1;
      Promise.resolve().then(() => {
        if (phone.signal === 'offline' || phone.signal === 'weak') return tag.onerror();
        const query = new URL(tag.src).searchParams;
        page.longestAddress = Math.max(page.longestAddress || 0, tag.src.length);
        const reply = answer('SCRIPT', query.get('action'), JSON.parse(query.get('payload')));
        if (phone.signal !== 'reply-lost') page.app[query.get('callback')](JSON.parse(reply));
      });
    },
  };

  const context = vm.createContext({
    localStorage: phone.storage,
    fetch,
    AbortController,
    console: { warn() {}, log() {}, error() {} },
    navigator: { get onLine() { return phone.signal !== 'offline'; }, userAgent: 'test' },
    document: { hidden: false, head, body: element(), createElement: element, addEventListener: listen },
    addEventListener: listen,
    setTimeout: (fn, wait) => clock.set(page, fn, wait),
    clearTimeout: (id) => clock.clear(id),
    __now: () => clock.now,
  });
  vm.runInContext(`
    var window = globalThis;
    Date = class extends Date {
      constructor(...args) { if (args.length) super(...args); else super(__now()); }
      static now() { return __now(); }
    };`, context);

  page.context = context;
  page.app = context;                       // the app's own functions live here
  page.fire = (type, event = {}) => (listeners[type] || []).forEach((fn) => fn(event));
  page.close = () => clock.clearOwner(page);

  /** The same job a tap on a status makes in tracker/unit.html. */
  page.setStatus = (projectId, unitKey, itemKey, progress) => {
    const stored = context.Store.putJob({
      key: context.itemJobKey(projectId, unitKey, itemKey), kind: 'item',
      projectId, unitKey, itemKey, progress,
      at: clock.now, tries: 0, held: false, error: '',
    });
    if (stored) context.Queue.wake();
    return stored;
  };

  /** The same steps logging/index.html takes to save an issue. */
  page.logIssue = (projectId, fields) => {
    const record = context.makeRecord(fields);
    const stored = context.queueRecord(projectId, record);
    if (stored) context.Queue.wake();
    return stored ? record : null;
  };

  return page;
}

module.exports = { FakePhone, settle };
