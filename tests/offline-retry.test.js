/* PROTECTS: work entered with bad or no signal is kept on the phone, sent
   when signal returns, and never saved twice. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { FakePhone, settle } = require('./helpers/fake-phone');
const { FakeServer } = require('./helpers/fake-server');

const MINUTE = 60 * 1000;

function setUp() {
  const server = new FakeServer();
  server.addBuilding('b1');
  const phone = new FakePhone(server);
  return { server, phone, page: phone.open() };
}

test('offline work survives closing the app and sends the next day', async () => {
  const { server, phone, page } = setUp();
  phone.signal = 'offline';
  page.setStatus('b1', '101', 'doors', 'complete');
  page.logIssue('b1', { unit: '102', phase: 'phase1', item: 'trim', needed: 'Casing' });
  await phone.clock.advance(MINUTE);
  page.close();
  assert.equal(phone.attempts, 0);

  await phone.clock.advance(24 * 60 * MINUTE);
  phone.signal = 'good';
  phone.open();                                             // no tap needed
  await settle();

  assert.equal(server.building('b1').status[101].doors, 'complete');
  assert.equal(server.building('b1').records[0].needed, 'Casing');
  assert.deepEqual(phone.savedQueue(), {});
});

test('offline changes show on the screen straight away', async () => {
  const { phone, page } = setUp();
  await page.app.fetchProject('b1');
  phone.signal = 'offline';
  page.setStatus('b1', '101', 'doors', 'complete');
  const copy = page.app.Store.project('b1');
  assert.equal(page.app.itemStatus(copy, '101', 'doors'), 'complete');

  page.logIssue('b1', { unit: '101', phase: 'phase1', item: 'doors' });
  assert.equal(page.app.itemStatus(copy, '101', 'doors'), 'in_progress');   // an open issue blocks Complete
});

test('several offline taps on one item send only the last choice', async () => {
  const { server, phone, page } = setUp();
  phone.signal = 'offline';
  for (const choice of ['in_progress', 'complete', 'in_progress']) {
    page.setStatus('b1', '101', 'doors', choice);
    await phone.clock.advance(100);
  }
  phone.signal = 'good';
  page.fire('online');
  await settle();

  assert.equal(phone.sent.length, 1);
  assert.equal(phone.sent[0].payload.jobs.length, 1);
  assert.equal(server.building('b1').status[101].doors, 'in_progress');
});

test('it sends by itself even if the phone never announces signal is back', async () => {
  const { server, phone, page } = setUp();
  phone.signal = 'offline';
  page.setStatus('b1', '101', 'doors', 'complete');
  await phone.clock.advance(20 * MINUTE);
  phone.signal = 'good';
  await phone.clock.advance(5 * MINUTE);
  assert.equal(server.building('b1').status[101].doors, 'complete');
});

test('a lost reply does not create the same issue twice', async () => {
  const { server, phone, page } = setUp();
  phone.signal = 'reply-lost';
  page.logIssue('b1', { unit: '101', phase: 'phase1', item: 'doors' });
  await phone.clock.advance(13 * 1000);                     // the app gives up waiting
  assert.equal(server.building('b1').records.length, 1);    // but it had arrived
  assert.equal(Object.keys(phone.savedQueue()).length, 1);  // the phone cannot know that

  phone.signal = 'good';
  await phone.clock.advance(MINUTE);
  assert.ok(phone.sent.length >= 2, 'it should have been sent again');
  assert.equal(server.building('b1').records.length, 1);
  assert.deepEqual(phone.savedQueue(), {});
});

test('hours of weak signal never put an edit on hold', async () => {
  const { server, phone, page } = setUp();
  await page.app.fetchProject('b1');                        // this phone has worked before
  phone.signal = 'weak';
  page.setStatus('b1', '101', 'doors', 'complete');
  await phone.clock.advance(3 * 60 * MINUTE);
  assert.ok(phone.attempts > 20);
  assert.equal(Object.values(phone.savedQueue())[0].held, false);

  phone.signal = 'good';
  await phone.clock.advance(5 * MINUTE);
  assert.equal(server.building('b1').status[101].doors, 'complete');
});

test('a server that keeps refusing puts the edit on hold, never deletes it', async () => {
  const { server, phone, page } = setUp();
  server.busy = true;
  page.setStatus('b1', '101', 'doors', 'complete');
  await phone.clock.advance(60 * MINUTE);

  const [job] = Object.values(phone.savedQueue());
  assert.equal(job.held, true);
  assert.equal(job.tries, 10);
  // A held edit must not look saved.
  assert.equal(page.app.paintedStatus('b1', '101', 'doors', 'not_started'), 'not_started');

  server.busy = false;
  page.app.Queue.retry(job.key);
  await settle();
  assert.equal(server.building('b1').status[101].doors, 'complete');
});

test('refreshing a building does not overwrite an unsent edit', async () => {
  const { server, phone, page } = setUp();
  server.busy = true;                                       // reading works, saving does not
  page.setStatus('b1', '101', 'doors', 'complete');
  await settle();
  await page.app.fetchProject('b1');
  assert.equal(page.app.itemStatus(page.app.Store.project('b1'), '101', 'doors'), 'complete');
  assert.equal(Object.keys(phone.savedQueue()).length, 1);
});

test('more than 100 waiting edits all arrive', async () => {
  const { server, phone, page } = setUp();
  phone.signal = 'offline';
  for (let i = 0; i < 230; i++) {
    page.app.queueRecord('b1', page.app.makeRecord({ record_id: 'd-' + i, unit: '101' }));
  }
  phone.signal = 'good';
  page.fire('online');
  await phone.clock.advance(MINUTE);
  assert.equal(server.building('b1').records.length, 230);
  assert.deepEqual(phone.savedQueue(), {});
});

test('on a network that blocks normal saves, long edits go in small enough pieces', async () => {
  const { server, phone, page } = setUp();
  phone.signal = 'offline';
  for (let i = 0; i < 12; i++) {
    page.app.queueRecord('b1', page.app.makeRecord({ record_id: 'd-' + i, unit: '101', needed: 'x'.repeat(1500) }));
  }
  const tooBig = page.app.makeRecord({ record_id: 'd-big', unit: '101', needed: 'x'.repeat(7000) });
  page.app.queueRecord('b1', tooBig);

  phone.signal = 'post-blocked';
  page.fire('online');
  await phone.clock.advance(MINUTE);

  assert.equal(server.building('b1').records.length, 12);
  assert.ok(page.longestAddress <= 6000, 'address was ' + page.longestAddress);
  const [left] = Object.values(phone.savedQueue());         // kept, and shown to a person
  assert.equal(left.record.record_id, 'd-big');
  assert.equal(left.held, true);
});

/* Each open screen used to remember the queue as it was when it loaded, so an
   older screen (a second tab, or a page behind the Back button) saved over the
   newer one's unsent work. */
test('two open screens do not erase each other\'s unsent work', async () => {
  const { server, phone, page: unitScreen } = setUp();
  phone.signal = 'offline';
  const logScreen = phone.open();
  logScreen.logIssue('b1', { unit: '101', phase: 'phase1', item: 'doors' });
  unitScreen.setStatus('b1', '101', 'trim', 'complete');
  assert.equal(Object.keys(phone.savedQueue()).length, 2);

  phone.signal = 'good';
  unitScreen.fire('online');
  await settle();
  assert.equal(server.building('b1').records.length, 1);
  assert.equal(server.building('b1').status[101].trim, 'complete');
});

test('an older screen does not send an old choice over a newer one', async () => {
  const { server, phone, page: oldScreen } = setUp();
  phone.signal = 'offline';
  oldScreen.setStatus('b1', '101', 'doors', 'in_progress');
  await phone.clock.advance(1000);
  const newScreen = phone.open();
  newScreen.setStatus('b1', '101', 'doors', 'complete');
  phone.signal = 'good';
  newScreen.fire('online');
  await settle();
  oldScreen.fire('online');
  await settle();
  assert.equal(server.building('b1').status[101].doors, 'complete');
});

test('coming back to an open screen shows an issue logged on another one', async () => {
  const { phone, page: unitScreen } = setUp();
  await unitScreen.app.fetchProject('b1');
  const flags = () => unitScreen.app.countFlags(unitScreen.app.Store.project('b1'), { unit: '101' }).deficiency;
  assert.equal(flags(), 0);
  phone.signal = 'offline';
  phone.open().logIssue('b1', { unit: '101', phase: 'phase1', item: 'doors' });

  let redrawn = 0;
  unitScreen.app.Queue.onChange(() => { redrawn += 1; });
  unitScreen.fire('pageshow', { persisted: true });
  assert.ok(redrawn > 0);
  assert.equal(flags(), 1);
});
