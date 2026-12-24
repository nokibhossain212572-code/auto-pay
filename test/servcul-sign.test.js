const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { money, md5, sha256, servculSign } = require('../src/utils');
const { playerConfirm, cashdeskConfirm, normalizeProviderAmount, extractPayoutAmount } = require('../src/services/servcul');

test('Servcul player confirm uses MD5(userId:hash)', () => {
  const expected = crypto.createHash('md5').update('76:fhd.ncbf9hf2ythr').digest('hex');
  assert.equal(playerConfirm('76', 'fhd.ncbf9hf2ythr'), expected);
});

test('Servcul cashdesk confirm uses MD5(cashdeskid:hash)', () => {
  const expected = crypto.createHash('md5').update('77:fhd.ncbf9hf2ythr').digest('hex');
  assert.equal(cashdeskConfirm('77', 'fhd.ncbf9hf2ythr'), expected);
});

test('Servcul signature follows SHA256(SHA256(first) + MD5(second))', () => {
  const first = 'hash=fhd.ncbf9hf2ythr&lng=en&userid=76';
  const second = 'summa=100&cashierpass=123123&cashdeskid=77';
  const expected = sha256(sha256(first) + md5(second));
  assert.equal(servculSign(first, second), expected);
});

test('money normalizes to two decimal places and rejects invalid values', () => {
  assert.equal(money('100'), '100.00');
  assert.equal(money('12.5'), '12.50');
  assert.throws(() => money('0'));
  assert.throws(() => money('1.001'));
});


test('Servcul payout amount accepts grouped thousands without changing value', () => {
  assert.equal(normalizeProviderAmount('1,250.00'), 1250);
  assert.equal(normalizeProviderAmount('250'), '250');
  assert.equal(normalizeProviderAmount(99.5), 99.5);
  assert.equal(normalizeProviderAmount(undefined), undefined);
});

test('payout amount extraction finds explicit nested provider fields', () => {
  assert.equal(extractPayoutAmount({ data: { Result: [{ PayoutAmount: '1,250.00' }] } }), '1250.00');
  assert.equal(extractPayoutAmount({ providerResponse: { body: { credited_amount: 375 } } }), '375.00');
  assert.equal(extractPayoutAmount({ response: { transaction: { WithdrawalAmount: '99.50' } } }), '99.50');
  assert.equal(extractPayoutAmount({ result: [{ data: { summa: '45.25' } }] }), '45.25');
});

test('payout amount extraction never guesses from balances or unrelated numbers', () => {
  assert.equal(extractPayoutAmount({ balance: 900, playerId: 12345, code: '777' }), null);
  assert.equal(extractPayoutAmount({ data: { balance: 500, available: 200 } }), null);
});
