/**
 * Matched Betting app – data link
 *
 * This file lives on GitHub (script/DashboardData.gs in the mb-stats repo). Every change committed
 * there is uploaded and deployed automatically by .github/workflows/deploy-script.yml, which replaces
 * only this file in the Apps Script project (Code.gs and addBet are left alone).
 *
 * Your private app link is the Web app URL with ?key=<your key> on the end. The key is NOT stored in
 * this file (the repo is public): it lives in Apps Script > Project Settings > Script Properties,
 * as a property named MB_KEY. To change it, edit that property; the app link must then use the new key.
 *
 * Anyone with the full link (URL + key) can read your bets and add or settle bets, so keep it to yourself.
 */

// Read on every request. If MB_KEY is missing, every request is refused rather than left open.
const MB_KEY = PropertiesService.getScriptProperties().getProperty('MB_KEY') || '';
const MB_BETS_SHEET = 'Bets';
const MB_GUBBED_SHEET = 'Gubbed';
const MB_COLUMNS = 13;     // A to M: Date ... Status
const MB_FIRST_BET_ROW = 3; // row 1 = headers, row 2 = your Add Bet entry row
const MB_HEADERS = ['Date', 'Bookmaker', 'Match', 'Bet Type', 'Back Odds', 'Back Stake', 'Free Bet Amount',
  'Lay Odds', 'Lay Return', 'Lay Liability', 'Expected Profit', 'Actual Profit', 'Status']; // columns A to M

function doGet(e) {
  if (!MB_KEY || !e || !e.parameter || e.parameter.key !== MB_KEY) {
    return json_({ ok: false, error: 'Wrong or missing key' });
  }
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const tz = ss.getSpreadsheetTimeZone();
    return json_({
      ok: true,
      updated: new Date().toISOString(),
      bets: readBets_(ss, tz),
      gubbed: readGubbed_(ss),
      wallet: readWallet_(ss, tz),
      casino: readCasino_(ss, tz)
    });
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

/**
 * Called by the app's Add tab and Settle button.
 * add:    puts a new open bet in row 3, shifting the bets below down,
 *         exactly like your addBet button (row 2, your entry row, is left alone).
 * settle: writes Actual Profit and Status = Settled on that open bet.
 */
function doPost(e) {
  var body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: 'Bad request' }); }
  var key = (e.parameter && e.parameter.key) || body.key;
  if (!MB_KEY || key !== MB_KEY) return json_({ ok: false, error: 'Wrong or missing key' });
  var lock = LockService.getDocumentLock();
  if (!lock.tryLock(20000)) return json_({ ok: false, error: 'Your sheet is busy, try again in a moment' });
  try {
    // Requests sent from the app's offline queue carry an id, so a retry can never add the same bet twice.
    var cache = CacheService.getScriptCache();
    if (body.clientId) {
      var seen = cache.get('mb_' + body.clientId);
      if (seen) return json_(JSON.parse(seen));
    }
    var result = handle_(body);
    if (body.clientId && result.ok) cache.put('mb_' + body.clientId, JSON.stringify({ ok: true, duplicate: true }), 21600);
    return json_(result);
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    lock.releaseLock();
  }
}

function handle_(body) {
  {
    var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MB_BETS_SHEET);
    if (!sh) throw new Error('No sheet called ' + MB_BETS_SHEET);
    if (body.action === 'add') {
      var added = addBetFromApp_(sh, body.bet || {});
      if (body.useFreeBet) removeFreeBet_(SpreadsheetApp.getActiveSpreadsheet(), body.useFreeBet);
      added.moved = applyMoves_(SpreadsheetApp.getActiveSpreadsheet(), body.moves, 'bet');
      return added;
    }
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var tz = ss.getSpreadsheetTimeZone();
    if (body.action === 'setBalance') { setBalance_(ss, body); return { ok: true, wallet: readWallet_(ss, tz) }; }
    if (body.action === 'adjustBalance') { var mv = applyMoves_(ss, body.moves, 'cash'); return { ok: true, moved: mv, wallet: readWallet_(ss, tz) }; }
    if (body.action === 'addFreeBet') { addFreeBet_(ss, body); return { ok: true, wallet: readWallet_(ss, tz) }; }
    if (body.action === 'removeFreeBet') { removeFreeBet_(ss, body.id); return { ok: true, wallet: readWallet_(ss, tz) }; }
    if (body.action === 'saveNotes') { saveNotes_(ss, body.text); return { ok: true, wallet: readWallet_(ss, tz) }; }
    if (body.action === 'ignoreCheck') { setIgnoredCheck_(ss, body.key, body.ignore !== false); return { ok: true, wallet: readWallet_(ss, tz) }; }
    if (body.action === 'setBank') { setBank_(ss, body.bank, body.pending); return { ok: true, wallet: readWallet_(ss, tz) }; }
    if (body.action === 'setTarget') { setTarget_(ss, body.target); return { ok: true, wallet: readWallet_(ss, tz) }; }
    if (body.action === 'casinoAdd') { casinoAdd_(ss, body.offer || {}); return { ok: true, casino: readCasino_(ss, tz) }; }
    if (body.action === 'casinoUpdate') { casinoUpdate_(ss, body.id, body.offer || {}); return { ok: true, casino: readCasino_(ss, tz) }; }
    if (body.action === 'casinoDelete') { casinoDelete_(ss, body.id); return { ok: true, casino: readCasino_(ss, tz) }; }
    if (body.action === 'settle') { var st = settleBetFromApp_(sh, body); st.moved = applyMoves_(ss, body.moves); return st; }
    if (body.action === 'edit') { var ed = editBetFromApp_(sh, body); ed.moved = applyMoves_(ss, body.moves, 'bet'); return ed; }
    return { ok: false, error: 'Unknown action' };
  }
}

// Finds a bet's row: the row the app last saw, if it still holds that bet, otherwise the nearest row with the same
// bookmaker, event and date (rows move down by one each time a bet is added).
function findBetRow_(sh, b, tz) {
  var first = MB_FIRST_BET_ROW, last = sh.getLastRow();
  if (last < first) return -1;
  var vals = sh.getRange(first, 1, last - first + 1, 3).getValues();
  var book = String(b.bookmaker || '').trim(), match = String(b.match || '').trim(), date = String(b.date || '');
  var wanted = Number(b.row) || first, best = -1, bestDist = Infinity;
  for (var i = 0; i < vals.length; i++) {
    var v = vals[i];
    if (String(v[1]).trim() !== book || String(v[2]).trim() !== match) continue;
    if (date && v[0] instanceof Date && Utilities.formatDate(v[0], tz, 'yyyy-MM-dd') !== date) continue;
    var r = i + first, d = Math.abs(r - wanted);
    if (d < bestDist) { best = r; bestDist = d; }
  }
  return best;
}

function editBetFromApp_(sh, b) {
  var tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  var row = findBetRow_(sh, b, tz);
  if (row < 0) throw new Error('Could not find that bet in your sheet. Refresh and try again.');
  var f = b.fields || {};
  var bookmaker = String(f.bookmaker || '').trim();
  if (!bookmaker) throw new Error('Bookmaker is missing');
  var status = String(f.status || 'Open').trim();
  status = status.toLowerCase() === 'settled' ? 'Settled' : 'Open';
  var values = [[
    bookmaker, String(f.match || '').trim(), String(f.type || '').trim(),
    mbNum_(f.backOdds), mbNum_(f.stake, true), mbNum_(f.freeBet, true), f.layOdds === '' || f.layOdds == null ? '' : (isFinite(Number(f.layOdds)) ? mbNum_(f.layOdds) : String(f.layOdds)),
    mbNum_(f.layReturn), mbNum_(f.liability), mbNum_(f.expected), status === 'Settled' ? mbNum_(f.profit) : '', status
  ]];
  sh.getRange(row, 2, 1, 12).setValues(values);
  return { ok: true, row: row };
}

function mbNum_(v, blankAsZero) {
  if (v === '' || v === null || v === undefined) return blankAsZero ? 0 : '';
  var n = Number(v);
  if (!isFinite(n)) throw new Error('Not a number: ' + v);
  return Math.round(n * 100) / 100;
}

function addBetFromApp_(sh, b) {
  var bookmaker = String(b.bookmaker || '').trim();
  var type = String(b.type || '').trim();
  if (!bookmaker) throw new Error('Bookmaker is missing');
  if (!type) throw new Error('Bet type is missing');
  var row = [
    new Date(), bookmaker, String(b.match || '').trim(), type,
    mbNum_(b.backOdds), mbNum_(b.stake, true), mbNum_(b.freeBet, true), b.layOdds === '' || b.layOdds == null ? '' : (isFinite(Number(b.layOdds)) ? mbNum_(b.layOdds) : String(b.layOdds)),
    mbNum_(b.layReturn), mbNum_(b.liability), mbNum_(b.expected), '', 'Open'
  ];
  var first = MB_FIRST_BET_ROW;
  var last = sh.getLastRow();
  if (last >= first) {
    sh.getRange(first, 1, last - first + 1, MB_COLUMNS).copyTo(sh.getRange(first + 1, 1), { contentsOnly: true });
  }
  sh.getRange(first, 1, 1, MB_COLUMNS).setValues([row]);
  return { ok: true, row: first };
}

function settleBetFromApp_(sh, b) {
  var profit = Number(b.profit);
  if (b.profit === '' || b.profit === null || !isFinite(profit)) throw new Error('Enter the profit as a number');
  var book = String(b.bookmaker || '').trim();
  var match = String(b.match || '').trim();
  var first = MB_FIRST_BET_ROW;
  var last = sh.getLastRow();
  if (last < first) throw new Error('No bets in the sheet');
  var vals = sh.getRange(first, 1, last - first + 1, MB_COLUMNS).getValues();
  var wanted = Number(b.row) || first;
  var best = -1, bestDist = Infinity;
  for (var i = 0; i < vals.length; i++) {
    var v = vals[i];
    if (String(v[1]).trim() === book && String(v[2]).trim() === match && String(v[12]).trim().toLowerCase() === 'open') {
      var r = i + first, d = Math.abs(r - wanted);
      if (d < bestDist) { best = r; bestDist = d; }
    }
  }
  if (best < 0) throw new Error('Could not find that open bet in your sheet (maybe it is already settled)');
  sh.getRange(best, 12, 1, 2).setValues([[Math.round(profit * 100) / 100, 'Settled']]);
  return { ok: true, row: best };
}

function readBets_(ss, tz) {
  const sh = ss.getSheetByName(MB_BETS_SHEET);
  if (!sh) throw new Error('No sheet called ' + MB_BETS_SHEET);
  const last = sh.getLastRow();
  if (last < MB_FIRST_BET_ROW) return [];
  const values = sh.getRange(1, 1, last, MB_COLUMNS).getValues();
  // Columns are read by position (A to M), so renaming a heading can't break the app.
  const head = MB_HEADERS;
  const out = [];
  for (var i = MB_FIRST_BET_ROW - 1; i < values.length; i++) {
    const r = values[i];
    const o = {};
    head.forEach(function (h, j) {
      if (!h) return;
      var v = r[j];
      if (v instanceof Date) {
        if (h === 'Date') o.Time = Utilities.formatDate(v, tz, 'HH:mm');
        v = Utilities.formatDate(v, tz, 'yyyy-MM-dd');
      }
      o[h] = v;
    });
    if (!String(o.Bookmaker || '').trim()) continue;
    o.Row = i + 1;
    out.push(o);
  }
  return out;
}

function readGubbed_(ss) {
  const sh = ss.getSheetByName(MB_GUBBED_SHEET);
  if (!sh || sh.getLastRow() < 1) return [];
  return sh.getRange(1, 1, sh.getLastRow(), 1).getValues()
    .map(function (r) { return String(r[0]).trim(); })
    .filter(function (s) { return s; });
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/** Optional: run this once (Run button) to check the script can read your sheet. */
function testRead() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const bets = readBets_(ss, ss.getSpreadsheetTimeZone());
  Logger.log('Read ' + bets.length + ' bets. Newest: ' + JSON.stringify(bets[0]));
}

/* ---------- Wallet tab (balances + free bets) and Notes tab ---------- */
// Wallet tab layout: A-C = balances (Bookie, Balance, Updated); E-J = free bets (ID, Bookie, Amount, Expiry, Note, Added).
// Notes tab: everything in cell A1 (Google Sheets allows up to 50,000 characters in one cell).
const MB_WALLET_SHEET = 'Wallet';
const MB_NOTES_SHEET = 'Notes';
const MB_NOTES_LIMIT = 50000;

function walletSheet_(ss) {
  var sh = ss.getSheetByName(MB_WALLET_SHEET);
  if (!sh) {
    sh = ss.insertSheet(MB_WALLET_SHEET);
    sh.getRange(1, 1, 1, 3).setValues([['Bookie', 'Balance', 'Updated']]);
    sh.getRange(1, 5, 1, 6).setValues([['Free bet ID', 'Bookie', 'Amount', 'Expiry', 'Note', 'Added']]);
    sh.getRange(1, 1, 1, 10).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.getRange('B:B').setNumberFormat('£#,##0.00');
    sh.getRange('G:G').setNumberFormat('£#,##0.00');
    sh.getRange('C:C').setNumberFormat('dd/mm/yyyy hh:mm');
    sh.getRange('H:H').setNumberFormat('dd/mm/yyyy');
    sh.getRange('J:J').setNumberFormat('dd/mm/yyyy hh:mm');
  }
  return sh;
}

function notesSheet_(ss) {
  var sh = ss.getSheetByName(MB_NOTES_SHEET);
  if (!sh) {
    sh = ss.insertSheet(MB_NOTES_SHEET);
    sh.setColumnWidth(1, 700);
    sh.getRange('A1').setWrap(true).setVerticalAlignment('top');
  }
  return sh;
}

function readTable_(sh, col, width) {
  var last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, col, last - 1, width).getValues().filter(function (r) { return String(r[0]).trim() !== ''; });
}

function writeTable_(sh, col, width, rows) {
  var last = sh.getLastRow();
  if (last >= 2) sh.getRange(2, col, last - 1, width).clearContent();
  if (rows.length) sh.getRange(2, col, rows.length, width).setValues(rows);
}

function readWallet_(ss, tz) {
  var fmt = function (v, pattern) { return v instanceof Date ? Utilities.formatDate(v, tz, pattern) : String(v || ''); };
  var w = ss.getSheetByName(MB_WALLET_SHEET);
  var n = ss.getSheetByName(MB_NOTES_SHEET);
  var balances = w ? readTable_(w, 1, 3).map(function (r) {
    return { bookie: String(r[0]).trim(), balance: Number(r[1]) || 0, updated: fmt(r[2], "yyyy-MM-dd'T'HH:mm") };
  }) : [];
  var freeBets = w ? readTable_(w, 5, 6).map(function (r) {
    return { id: String(r[0]), bookie: String(r[1]).trim(), amount: Number(r[2]) || 0, expiry: fmt(r[3], 'yyyy-MM-dd'), note: String(r[4] || ''), added: fmt(r[5], "yyyy-MM-dd'T'HH:mm") };
  }) : [];
  var target = w ? Number(w.getRange('M1').getValue()) || 0 : 0;
  var bankCells = w ? w.getRange('M2:N3').getValues() : [['', ''], ['', '']];
  return { balances: balances, freeBets: freeBets, notes: n ? String(n.getRange('A1').getValue() || '') : '', target: target,
    bank: bankCells[0][0] === '' ? null : Number(bankCells[0][0]) || 0, pending: Number(bankCells[1][0]) || 0,
    bankUpdated: fmt(bankCells[0][1], "yyyy-MM-dd'T'HH:mm"), ignoredChecks: readIgnoredChecks_(w) };
}

function setBalance_(ss, b) {
  var bookie = String(b.bookie || '').trim();
  if (!bookie) throw new Error('Bookie is missing');
  var sh = walletSheet_(ss);
  var rows = readTable_(sh, 1, 3);
  var i = rows.findIndex(function (r) { return String(r[0]).trim().toLowerCase() === bookie.toLowerCase(); });
  if (b.remove) {
    if (i >= 0) rows.splice(i, 1);
  } else {
    var bal = Number(b.balance);
    if (b.balance === '' || b.balance === null || !isFinite(bal)) throw new Error('Balance must be a number');
    // Setting an account to £0: whatever was there went to (or, if negative, came from) your bank.
    if (bal === 0 && i >= 0) {
      var old = Number(rows[i][1]) || 0;
      if (old) adjustBank_(sh, old);
    }
    var row = [i >= 0 ? rows[i][0] : bookie, Math.round(bal * 100) / 100, new Date()];
    if (i >= 0) rows[i] = row; else rows.push(row);
  }
  rows.sort(function (a, b2) { return String(a[0]).toLowerCase() < String(b2[0]).toLowerCase() ? -1 : 1; });
  writeTable_(sh, 1, 3, rows);
}

// Adds to the bank balance in Wallet!M2 (only if you've entered one). Positive = money into the bank.
function adjustBank_(sh, delta) {
  var cell = sh.getRange('M2'), cur = cell.getValue();
  if (cur === '' || cur === null || !isFinite(Number(cur)) || !delta) return false;
  cell.setValue(Math.round((Number(cur) + delta) * 100) / 100);
  sh.getRange('N2').setValue(new Date());
  return true;
}

// Automatic balance tracking: adds each move to that account's balance.
// mode 'bet': money leaving for a bet. If the account doesn't have enough, assume you deposited
//   the full amount from your bank first (so the balance doesn't go negative).
// mode 'cash': a deposit or withdrawal you logged, so the bank moves the opposite way.
function applyMoves_(ss, moves, mode) {
  if (!moves || !moves.length) return [];
  var sh = walletSheet_(ss);
  var rows = readTable_(sh, 1, 3), done = [];
  var key = function (x) { return String(x || '').toLowerCase().replace(/[^a-z0-9]/g, ''); };
  moves.forEach(function (m) {
    var delta = Number(m.delta);
    if (!isFinite(delta) || !delta) return;
    var name = String(m.bookie || '').trim();
    if (!name) return;
    var i = rows.findIndex(function (r) { return key(r[0]) === key(name); });
    if (i < 0) { rows.push([name, 0, new Date()]); i = rows.length - 1; }
    var cur = Number(rows[i][1]) || 0, deposit = 0;
    if (mode === 'bet' && delta < 0 && cur < -delta) {
      deposit = Math.round(-delta * 100) / 100;
      adjustBank_(sh, -deposit);
    }
    if (mode === 'cash') adjustBank_(sh, -delta);
    rows[i][1] = Math.round((cur + deposit + delta) * 100) / 100;
    rows[i][2] = new Date();
    var item = { bookie: String(rows[i][0]), delta: Math.round(delta * 100) / 100 };
    if (deposit) item.deposit = deposit;
    done.push(item);
  });
  if (done.length) {
    rows.sort(function (a, b2) { return String(a[0]).toLowerCase() < String(b2[0]).toLowerCase() ? -1 : 1; });
    writeTable_(sh, 1, 3, rows);
  }
  return done;
}

function addFreeBet_(ss, b) {
  var bookie = String(b.bookie || '').trim();
  var amount = Number(b.amount);
  if (!bookie) throw new Error('Bookie is missing');
  if (!isFinite(amount) || amount <= 0) throw new Error('Amount must be a number');
  var expiry = '';
  if (b.expiry) {
    var p = String(b.expiry).split('-').map(Number);
    if (p.length !== 3 || !p[0]) throw new Error('Expiry date not understood');
    expiry = new Date(p[0], p[1] - 1, p[2]);
  }
  var sh = walletSheet_(ss);
  var rows = readTable_(sh, 5, 6);
  rows.push([Utilities.getUuid().slice(0, 8), bookie, Math.round(amount * 100) / 100, expiry, String(b.note || '').slice(0, 500), new Date()]);
  writeTable_(sh, 5, 6, rows);
}

function removeFreeBet_(ss, id) {
  var sh = ss.getSheetByName(MB_WALLET_SHEET);
  if (!sh) return;
  var rows = readTable_(sh, 5, 6).filter(function (r) { return String(r[0]) !== String(id); });
  writeTable_(sh, 5, 6, rows);
}

function saveNotes_(ss, text) {
  text = String(text || '');
  if (text.length > MB_NOTES_LIMIT) throw new Error('Notes are over the ' + MB_NOTES_LIMIT + ' character limit');
  var sh = notesSheet_(ss);
  // A leading = + - or @ would be read as a formula, so store it as plain text.
  sh.getRange('A1').setNumberFormat('@').setValue(text);
}

// Monthly target lives in Wallet!M1 (label in L1).
// Bank account balance and pending withdrawals, kept beside the monthly target (L2:N3).
// Bets whose "doesn't add up" warning you chose to ignore, one fingerprint per row in Wallet!P2:P.
function readIgnoredChecks_(w) {
  if (!w) return [];
  var last = w.getLastRow();
  if (last < 2) return [];
  return w.getRange(2, 16, last - 1, 1).getValues().map(function (r) { return String(r[0] || '').trim(); }).filter(String);
}
function setIgnoredCheck_(ss, key, ignore) {
  key = String(key || '').trim();
  if (!key) throw new Error('Missing bet');
  var sh = walletSheet_(ss);
  var list = readIgnoredChecks_(sh).filter(function (k) { return k !== key; });
  if (ignore) list.push(key);
  var last = Math.max(sh.getLastRow(), 2);
  sh.getRange('P1').setValue('Ignored checks').setFontWeight('bold');
  sh.getRange(2, 16, last - 1, 1).clearContent();
  if (list.length) sh.getRange(2, 16, list.length, 1).setValues(list.map(function (k) { return [k]; }));
}

function setBank_(ss, bank, pending) {
  var b = Number(bank), p = Number(pending || 0);
  if (!isFinite(b) || !isFinite(p)) throw new Error('Amounts must be numbers');
  var sh = walletSheet_(ss);
  sh.getRange('L2:N3').setValues([['Bank', Math.round(b * 100) / 100, new Date()], ['Pending withdrawals', Math.round(p * 100) / 100, '']]);
  sh.getRange('L2:L3').setFontWeight('bold');
  sh.getRange('M2:M3').setNumberFormat('£#,##0.00');
  sh.getRange('N2').setNumberFormat('dd/MM/yyyy HH:mm');
}

function setTarget_(ss, target) {
  var t = Number(target);
  if (!isFinite(t) || t < 0) throw new Error('Target must be a number');
  var sh = walletSheet_(ss);
  sh.getRange('L1:M1').setValues([['Monthly target', Math.round(t * 100) / 100]]);
  sh.getRange('L1').setFontWeight('bold');
  sh.getRange('M1').setNumberFormat('£#,##0.00');
}

/* ---------- Casino tab ---------- */
// One row per casino offer: ID, Date, Site, Type, Deposit, Bonus, Wagering required, Wagered, Expected, Result, Status, Notes.
const MB_CASINO_SHEET = 'Casino';
const MB_CASINO_HEAD = ['ID', 'Date', 'Site', 'Offer type', 'Deposit', 'Bonus / spins value', 'Wagering required', 'Wagered so far', 'Expected profit', 'Result', 'Status', 'Notes'];

function casinoSheet_(ss) {
  var sh = ss.getSheetByName(MB_CASINO_SHEET);
  if (!sh) {
    sh = ss.insertSheet(MB_CASINO_SHEET);
    sh.getRange(1, 1, 1, 12).setValues([MB_CASINO_HEAD]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.getRange('B:B').setNumberFormat('dd/mm/yyyy');
    sh.getRange('E:J').setNumberFormat('£#,##0.00');
  }
  return sh;
}

function readCasino_(ss, tz) {
  var sh = ss.getSheetByName(MB_CASINO_SHEET);
  if (!sh) return [];
  return readTable_(sh, 1, 12).map(function (r) {
    var num = function (v) { return v === '' || v === null ? null : Number(v); };
    return {
      id: String(r[0]), date: r[1] instanceof Date ? Utilities.formatDate(r[1], tz, 'yyyy-MM-dd') : String(r[1] || ''),
      site: String(r[2] || '').trim(), type: String(r[3] || ''), deposit: num(r[4]), bonus: num(r[5]),
      wagerReq: num(r[6]), wagered: num(r[7]), expected: num(r[8]), result: num(r[9]),
      status: String(r[10] || 'In progress'), notes: String(r[11] || '')
    };
  });
}

function casinoRow_(id, date, o) {
  var n = function (v) { return v === '' || v === null || v === undefined ? '' : mbNum_(v); };
  var site = String(o.site || '').trim();
  if (!site) throw new Error('Site is missing');
  var status = String(o.status || 'In progress') === 'Done' ? 'Done' : 'In progress';
  return [id, date, site, String(o.type || '').trim(), n(o.deposit), n(o.bonus), n(o.wagerReq), n(o.wagered), n(o.expected),
    status === 'Done' ? n(o.result) : '', status, String(o.notes || '').slice(0, 1000)];
}

function casinoAdd_(ss, o) {
  var sh = casinoSheet_(ss);
  var rows = readTable_(sh, 1, 12);
  rows.unshift(casinoRow_(Utilities.getUuid().slice(0, 8), new Date(), o));
  writeTable_(sh, 1, 12, rows);
}

function casinoUpdate_(ss, id, o) {
  var sh = casinoSheet_(ss);
  var rows = readTable_(sh, 1, 12);
  var i = rows.findIndex(function (r) { return String(r[0]) === String(id); });
  if (i < 0) throw new Error('Could not find that casino offer. Refresh and try again.');
  rows[i] = casinoRow_(rows[i][0], rows[i][1], o);
  writeTable_(sh, 1, 12, rows);
}

function casinoDelete_(ss, id) {
  var sh = ss.getSheetByName(MB_CASINO_SHEET);
  if (!sh) return;
  writeTable_(sh, 1, 12, readTable_(sh, 1, 12).filter(function (r) { return String(r[0]) !== String(id); }));
}
