const test = require('node:test');
const assert = require('node:assert/strict');
const { sha256, md5, servculSign } = require('../src/utils');

// Values are taken from the official Servcul API example supplied for this project.
test('Servcul player confirmation matches the documented example', () => {
  assert.equal(md5('76:fhd.ncbf9hf2ythr'), 'c7fe6da2e22cd27895d46f5d851f1ae1');
});

test('Servcul signature matches the documented payout/reception example', () => {
  const first = 'hash=fhd.ncbf9hf2ythr&lng=ru&userid=76';
  const second = 'summa=100&cashierpass=123123&cashdeskid=77';
  assert.equal(
    sha256(first),
    '2c85cd8b2667ef9d8d1afb8780f2129fc82eea84fdfc71f5cc6d6869c1eed901'
  );
  assert.equal(md5(second), 'c62f2599297398178325c0291cefca32');
  assert.equal(
    servculSign(first, second),
    'dde32c2c20a446b242357da2d96e2ba28851d04ade05e7c316784081377b8307'
  );
});
