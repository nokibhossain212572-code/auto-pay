const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMoneySms } = require('../src/routes/sms-bridge');

test('parses the supplied bKash incoming-money SMS', () => {
  const result = parseMoneySms({
    raw_message: 'bkash\nYou have received Tk 9,800.00 from 01980858927. Fee Tk 0.00. Balance Tk 9,808.91. TrxID DL70HYDOSE at 07/12/2026 12:22'
  });
  assert.equal(result.method, 'bKash');
  assert.equal(result.payer, '01980858927');
  assert.equal(result.amount, '9800.00');
  assert.equal(result.trxId, 'DL70HYDOSE');
});

test('rejects the supplied Nagad mobile recharge request SMS', () => {
  const result = parseMoneySms({
    raw_message: 'NAGAD\nMobile Recharge Request Received.\nAmount: Tk 60.00\nMobile:01720912355\nTxnID: 76FUY4UB\nBalance: Tk 0.10\n06/12/2026 18:11'
  });
  assert.equal(result, null);
});

test('rejects SMS without an incoming-money phrase', () => {
  const result = parseMoneySms({
    raw_message: 'bKash Payment Request Tk 500.00 from 01980858927 TrxID ABCD1234'
  });
  assert.equal(result, null);
});

test('rejects incoming-money SMS without a transaction ID', () => {
  const result = parseMoneySms({
    raw_message: 'bkash You have received Tk 100.00 from 01980858927.'
  });
  assert.equal(result, null);
});

test('parses the supplied Nagad money received SMS', () => {
  const result = parseMoneySms({
    raw_message: 'Money Received.\\nAmount: Tk 50.00\\nSender: 01633030041\\nRef: N/A\\nTxnID: 76FMTHMF\\nBalance: Tk 60.10\\n05/12/2026 16:10'
  });
  assert.equal(result.method, 'Nagad');
  assert.equal(result.payer, '01633030041');
  assert.equal(result.amount, '50.00');
  assert.equal(result.trxId, '76FMTHMF');
});


test('preserves and accepts an older Nagad Inbox SMS timestamp for reconciliation', () => {
  const receivedAt = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const result = parseMoneySms({
    provider: 'Nagad',
    received_at_ms: receivedAt,
    raw_message: 'Money Received.\\nAmount: Tk 50.00\\nSender: 01633030041\\nTxnID: OLD7DAY123\\nBalance: Tk 60.10'
  });
  assert.equal(result.method, 'Nagad');
  assert.equal(result.trxId, 'OLD7DAY123');
  assert.ok(Math.abs(result.receivedAt - receivedAt) < 1000);
});


test('parses the supplied Nagad Cash In SMS using Uddokta as sender label', () => {
  const result = parseMoneySms({
    provider: 'Nagad',
    received_at_ms: Date.now() - 4 * 24 * 60 * 60 * 1000,
    raw_message: 'NAGAD\\nCash In Received.\\nAmount: Tk 1010.00\\nUddokta: 01805825127\\nTxnID: 76G6MNLO\\nBalance: 1018.65\\n08/12/2026 09:10'
  });
  assert.equal(result.method, 'Nagad');
  assert.equal(result.payer, '01805825127');
  assert.equal(result.amount, '1010.00');
  assert.equal(result.trxId, '76G6MNLO');
});



test('uses one provider-independent wallet reference for a transaction ID', () => {
  const { transactionReferences } = require('../src/routes/sms-bridge');
  assert.deepEqual(transactionReferences('Nagad', '76G6MNLO'), [
    'MFS-TXN-76G6MNLO',
    'MFS-NAGAD-76G6MNLO',
    'MFS-BKASH-76G6MNLO'
  ]);
  assert.deepEqual(transactionReferences('bKash', '76G6MNLO'), transactionReferences('Nagad', '76G6MNLO'));
});

test('parses the second real bKash SMS with the same sender but a different TxID', () => {
  const result = parseMoneySms({
    provider: 'bKash',
    received_at_ms: Date.now() - 5 * 24 * 60 * 60 * 1000,
    raw_message: 'You have received Tk 4,500.00 from 01980858927. Fee Tk 0.00. Balance Tk 14,308.91. TrxID DL76HYMTK4 at 07/12/2026 12:26'
  });
  assert.equal(result.method, 'bKash');
  assert.equal(result.payer, '01980858927');
  assert.equal(result.amount, '4500.00');
  assert.equal(result.trxId, 'DL76HYMTK4');
});

test('same sender can make multiple payments with independent transaction IDs', () => {
  const first = parseMoneySms({
    provider: 'bKash',
    raw_message: 'You have received Tk 9,800.00 from 01980858927. TrxID DL70HYDOSE'
  });
  const second = parseMoneySms({
    provider: 'bKash',
    raw_message: 'You have received Tk 4,500.00 from 01980858927. TrxID DL76HYMTK4'
  });
  assert.equal(first.payer, second.payer);
  assert.notEqual(first.trxId, second.trxId);
  assert.notEqual(first.amount, second.amount);
});
