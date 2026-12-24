/* A pretend Google that runs the REAL control/appscript/Code.js.

   Only the few Google Sheets features the save and read code uses exist here.
   Everything lives in memory. No Google account, login or address is used. */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CODE_JS = path.join(__dirname, '../../control/appscript/Code.js');
const script = new vm.Script(fs.readFileSync(CODE_JS, 'utf8'), { filename: CODE_JS });

class FakeSheet {
  constructor() { this.rows = []; this.maxRows = 1000; }

  getLastRow() {
    for (let r = this.rows.length; r > 0; r--) {
      if ((this.rows[r - 1] || []).some((cell) => cell !== '' && cell !== undefined)) return r;
    }
    return 0;
  }

  getMaxRows() { return this.maxRows; }
  insertRowsAfter(row, count) { this.maxRows += count; }

  getRange(row, col, height = 1, width = 1) {
    if (row === 'A1') return this.getRange(1, 1);
    if (!(row >= 1 && col >= 1 && height >= 1 && width >= 1)) throw new Error('Bad range');
    if (row + height - 1 > this.maxRows) throw new Error('Range is outside the sheet');
    const { rows } = this;
    const range = {
      getValues: () => Array.from({ length: height }, (_, r) =>
        Array.from({ length: width }, (_, c) => rows[row - 1 + r]?.[col - 1 + c] ?? '')),
      setValues(values) {
        if (values.length !== height || values.some((line) => line.length !== width)) {
          throw new Error('Values do not match the range size');
        }
        values.forEach((line, r) => line.forEach((value, c) => {
          (rows[row - 1 + r] = rows[row - 1 + r] || [])[col - 1 + c] = value;
        }));
      },
      getValue: () => range.getValues()[0][0],
      setValue: (value) => range.setValues([[value]]),
    };
    return range;
  }
}

class FakeServer {
  constructor() {
    this.files = {};
    this.busy = false;       // true: another save is holding the lock
    this.cacheCleared = 0;

    const server = this;
    const two = (n) => String(n).padStart(2, '0');
    const text = (body) => ({ body, setMimeType() { return this; } });

    this.context = vm.createContext({
      SpreadsheetApp: {
        openById(id) {
          if (!server.files[id]) throw new Error('No such file');
          return server.files[id];
        },
      },
      LockService: { getScriptLock: () => ({ tryLock: () => !server.busy, releaseLock() {} }) },
      CacheService: { getScriptCache: () => ({ remove() { server.cacheCleared += 1; } }) },
      Session: { getScriptTimeZone: () => 'local' },
      Utilities: {
        formatDate: (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`,
      },
      ContentService: { createTextOutput: text, MimeType: {} },
    });
    script.runInContext(this.context);
  }

  /** Makes a small invented building: 2 floors, 2 units each, 2 items. */
  addBuilding(id) {
    const code = this.context;
    const config = code.buildConfig({
      name: 'Test Building ' + id, mode: 'floors', floorCount: 2, unitsPerFloor: 2,
      phases: [{ key: 'phase1', label: 'Phase 1', items: [{ label: 'Doors' }, { label: 'Trim' }] }],
    });

    const sheets = {
      [code.CONFIG_SHEET_NAME]: new FakeSheet(),
      [code.TRACKER_SHEET_NAME]: new FakeSheet(),
      [code.DEFICIENCIES_SHEET_NAME]: new FakeSheet(),
    };
    sheets[code.CONFIG_SHEET_NAME].getRange(1, 1).setValue(JSON.stringify(config));
    sheets[code.DEFICIENCIES_SHEET_NAME]
      .getRange(1, 1, 1, code.DEFICIENCY_COLUMNS.length).setValues([[...code.DEFICIENCY_COLUMNS]]);

    this.files[id] = {
      getSheetByName: (name) => sheets[name] || null,
      getUrl: () => 'https://example.invalid/' + id,
    };
  }

  /** Goes through the real doGet or doPost and hands back the reply text. */
  call(method, action, payload) {
    if (method === 'POST') {
      return this.context.doPost({ postData: { contents: JSON.stringify(payload) } }).body;
    }
    return this.context.doGet({ parameter: { action, payload: JSON.stringify(payload) } }).body;
  }

  /** What the Sheet holds, read back through the app's own get-project. */
  building(id) {
    const reply = JSON.parse(this.call('GET', 'get-project', { id }));
    if (!reply.success) throw new Error(reply.error);
    return reply;
  }
}

module.exports = { FakeServer };
