/* PROTECTS: every screen opens without a script error in a real browser, and
   two open screens really do share the unsent edits.

   Uses the Chrome or Edge already on the computer, hidden. Every outside
   address is blocked, so it cannot reach the live app or a real building. */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const BROWSER = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
].find((file) => file && fs.existsSync(file));

// On GitHub a missing browser is a failure, so this check cannot quietly stop.
const skip = !BROWSER && !process.env.CI && 'no Chrome or Edge on this computer';

const FRAME = `<body><script>onerror = (m) => parent.errors.push(m)</script>
  <script src="/control/shared/common.js"></script>`;

// Two copies of the app's code side by side, like two open screens.
const TWO_SCREENS = `<body><pre></pre><script>
  var errors = [];
  const open = () => new Promise((done) => {
    const f = document.createElement('iframe');
    f.src = '/frame'; f.onload = () => done(f.contentWindow); document.body.append(f);
  });
  (async () => {
    const older = await open();
    older.Store.jobs();
    const newer = await open();
    const redrawn = new Promise((done) => older.Queue.onChange(() => done(true)));
    newer.queueRecord('x', newer.makeRecord({ record_id: 'd-1', unit: '1' }));
    await redrawn;
    older.Store.putJob({ key: 'x|1|doors', kind: 'item', projectId: 'x', at: 1 });
    const saved = Object.keys(JSON.parse(localStorage['pfc.control.v1.outbox']));
    document.querySelector('pre').textContent = 'RESULT' + JSON.stringify({ saved, errors }) + 'END';
  })();
</script>`;

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
let server, base, profiles;

before(async () => {
  profiles = fs.mkdtempSync(path.join(os.tmpdir(), 'pfc-browser-'));
  server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://localhost');
    if (pathname === '/two' || pathname === '/frame') {
      response.setHeader('content-type', 'text/html');
      return response.end(pathname === '/two' ? TWO_SCREENS : FRAME);
    }
    fs.readFile(path.join(ROOT, pathname), (error, data) => {
      response.statusCode = error ? 404 : 200;
      response.setHeader('content-type', TYPES[path.extname(pathname)] || 'application/octet-stream');
      response.end(data);
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  base = 'http://localhost:' + server.address().port;
});

after(() => {
  server.close();
  fs.rmSync(profiles, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** Opens one address in a fresh hidden browser. Answers with the finished page. */
function visit(address) {
  return new Promise((resolve, reject) => {
    const child = spawn(BROWSER, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--enable-logging=stderr',
      '--user-data-dir=' + fs.mkdtempSync(path.join(profiles, 'p-')),
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost',
      '--virtual-time-budget=3000', '--dump-dom', base + address,
    ]);
    let html = '';
    let log = '';
    child.stdout.on('data', (data) => { html += data; });
    child.stderr.on('data', (data) => { log += data; });
    child.on('error', reject);
    child.on('close', () => resolve({ html, scriptErrors: log.match(/Uncaught[^\n]*/g) || [] }));
  });
}

const SCREENS = fs.readdirSync(path.join(ROOT, 'control'), { recursive: true })
  .filter((file) => file.endsWith('.html')).map((file) => file.replaceAll('\\', '/'));

// Four hidden browsers at a time: quick, without swamping the computer.
test('in a real browser', { skip, concurrency: 4, timeout: 60000 }, async (t) => {
  const checks = SCREENS.map((screen) => t.test('opens cleanly: ' + screen, async () => {
    const { html, scriptErrors } = await visit(`/control/${screen}?p=x&u=1`);
    assert.deepEqual(scriptErrors, []);
    assert.match(html, /common\.js/);
  }));
  checks.push(t.test('two open screens share the unsent edits', async () => {
    const { html } = await visit('/two');
    const result = html.match(/RESULT(\{.*?\})END/);
    assert.ok(result, 'the older screen never heard about the new edit');
    assert.deepEqual(JSON.parse(result[1]), { saved: ['rec|d-1', 'x|1|doors'], errors: [] });
  }));
  await Promise.all(checks);
});
