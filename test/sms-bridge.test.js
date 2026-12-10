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
