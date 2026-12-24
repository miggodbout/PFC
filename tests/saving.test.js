/* PROTECTS: what you enter reaches the Sheet correctly, once, and without
   disturbing anything else. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { FakePhone, settle } = require('./helpers/fake-phone');
const { FakeServer } = require('./helpers/fake-server');

function setUp() {
  const server = new FakeServer();
  server.addBuilding('b1');
  server.addBuilding('b2');
  const phone = new FakePhone(server);
  return { server, phone, page: phone.open() };
}

test('a status change reaches the right cell and leaves the queue', async () => {
  const { server, phone, page } = setUp();
  page.setStatus('b1', '102', 'doors', 'complete');
  await settle();

  assert.deepEqual(server.building('b1').status, {
    101: { doors: 'not_started', trim: 'not_started' },
    102: { doors: 'complete', trim: 'not_started' },
    201: { doors: 'not_started', trim: 'not_started' },
    202: { doors: 'not_started', trim: 'not_started' },
  });
  assert.equal(server.building('b2').status[102].doors, 'not_started');
  assert.deepEqual(phone.savedQueue(), {});
});

test('a logged issue arrives with every field and the right date', async () => {
  const { server, page } = setUp();
  const record = page.logIssue('b1', {
    unit: '101', phase: 'phase1', item: 'doors', reason: 'Other', other_text: 'Scratched, "badly"',
    subtype: 'Bifold', needed: 'New slab 30"', quantity: 3,
  });
  await settle();

  const [saved, ...others] = server.building('b1').records;
  assert.equal(others.length, 0);
  assert.deepEqual(saved, JSON.parse(JSON.stringify(record)));
  assert.equal(saved.created, '2026-01-15');
});

test('fixing an issue updates its row and leaves other issues alone', async () => {
  const { server, page } = setUp();
  const first = page.logIssue('b1', { unit: '101', phase: 'phase1', item: 'doors', reason: 'Missing' });
  const second = page.logIssue('b1', { unit: '102', phase: 'phase1', item: 'trim', reason: 'Damaged' });
  await settle();
  page.app.Queue.wake();
  await settle();

  page.logIssue('b1', { ...first, state: 'Fixed', closed: '2026-01-15' });
  await settle();

  const records = server.building('b1').records;
  assert.equal(records.length, 2);
  assert.equal(records.find((r) => r.record_id === first.record_id).state, 'Fixed');
  assert.equal(records.find((r) => r.record_id === second.record_id).state, 'Open');
});

test('the screen keeps showing a change after it has saved', async () => {
  const { page } = setUp();
  await page.app.fetchProject('b1');
  page.setStatus('b1', '101', 'doors', 'in_progress');
  await settle();
  assert.equal(page.app.itemStatus(page.app.Store.project('b1'), '101', 'doors'), 'in_progress');

  page.logIssue('b1', { unit: '101', phase: 'phase1', item: 'trim' });
  await settle();
  assert.equal(page.app.countFlags(page.app.Store.project('b1'), { unit: '101' }).deficiency, 1);
});

test('changing your mind while a save is in the air keeps the newer choice', async () => {
  const { server, phone, page } = setUp();
  page.setStatus('b1', '101', 'doors', 'in_progress');     // on its way
  phone.clock.now += 1000;
  page.setStatus('b1', '101', 'doors', 'complete');        // tapped before the answer
  await settle();
  assert.equal(Object.values(phone.savedQueue())[0].progress, 'complete');

  await phone.clock.advance(5000);
  assert.equal(server.building('b1').status[101].doors, 'complete');
  assert.deepEqual(phone.savedQueue(), {});
});

test('one bad edit is held for a person and the good ones still save', async () => {
  const { server, phone, page } = setUp();
  phone.signal = 'offline';
  page.setStatus('b1', '101', 'doors', 'complete');
  page.setStatus('b1', '999', 'doors', 'complete');        // a unit that was removed
  page.setStatus('b2', '201', 'trim', 'in_progress');
  phone.signal = 'good';
  page.fire('online');
  await settle();

  assert.equal(server.building('b1').status[101].doors, 'complete');
  assert.equal(server.building('b2').status[201].trim, 'in_progress');
  const left = Object.values(phone.savedQueue());
  assert.equal(left.length, 1);
  assert.equal(left[0].unitKey, '999');
  assert.equal(left[0].held, true);
  assert.match(left[0].error, /999/);
});

test('the server refuses values that are not allowed', () => {
  const { server } = setUp();
  const { results } = JSON.parse(server.call('POST', 'save-batch', { action: 'save-batch', jobs: [
    { key: 'a', kind: 'item', projectId: 'b1', unitKey: '101', itemKey: 'doors', progress: 'finished' },
    { key: 'b', kind: 'record', projectId: 'b1', record: { record_id: 'd-1', state: 'Gone' } },
    { key: 'c', kind: 'record', projectId: 'b1', record: { state: 'Open' } },
  ] }));

  assert.deepEqual(results.map((r) => [r.ok, r.retry]), [[false, false], [false, false], [false, false]]);
  assert.equal(server.building('b1').status[101].doors, 'not_started');
  assert.equal(server.building('b1').records.length, 0);
});

test('a full phone says the edit was not stored, and does not pretend', () => {
  const { phone, page } = setUp();
  phone.storage.limit = 10;
  assert.equal(page.setStatus('b1', '101', 'doors', 'complete'), false);
  assert.equal(page.app.paintedStatus('b1', '101', 'doors', 'not_started'), 'not_started');
  assert.equal(phone.sent.length, 0);
});

test('a full phone drops a re-downloadable copy before it drops an unsent edit', async () => {
  const { phone, page } = setUp();
  await page.app.fetchProject('b1');
  await page.app.fetchProject('b2');
  phone.signal = 'offline';
  page.setStatus('b2', '101', 'doors', 'complete');

  let used = 0;
  for (const value of phone.storage.map.values()) used += value.length;
  phone.storage.limit = used;                               // not one letter of room left

  assert.equal(page.setStatus('b2', '102', 'doors', 'complete'), true);
  assert.equal(Object.keys(phone.savedQueue()).length, 2);
  assert.equal(page.app.Store.project('b1'), null);         // only a copy, the Sheet has it
  assert.notEqual(page.app.Store.project('b2'), null);      // has unsent edits, so it stays
});
