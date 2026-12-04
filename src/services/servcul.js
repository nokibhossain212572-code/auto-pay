const { sha256, md5, servculSign } = require('../utils');
const { getEnv } = require('../runtime');

function config() {
  const c = {
    hash: getEnv('SERVCUL_HASH'),
    cashierpass: getEnv('SERVCUL_CASHIERPASS'),
    cashdeskid: getEnv('SERVCUL_CASHDESK_ID')
  };

  if (!c.hash || !c.cashierpass || !c.cashdeskid) {
    throw new Error('Servcul credentials are not configured on the server');
  }

  return c;
}

function baseUrl() {
  return (getEnv('SERVCUL_BASE_URL') ||
    'https://partners.servcul.com/CashdeskBotAPI').replace(/\/+$/, '');
}

async function request(path, method, body, sign) {
  const response = await fetch(baseUrl() + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      sign
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000)
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok || data.success === false || data.success === 'false') {
    throw new Error(data.message || `Servcul API error (${response.status})`);
  }

  return data;
}

async function player(userId) {
  const c = config();
  const confirm = md5(`${userId}:${c.hash}`);
  const sign = servculSign(
    `hash=${c.hash}&userid=${userId}&cashdeskid=${c.cashdeskid}`,
    `userid=${userId}&cashierpass=${c.cashierpass}&hash=${c.hash}`
  );

  return request(
    `/Users/${encodeURIComponent(userId)}?confirm=${encodeURIComponent(confirm)}&cashdeskid=${encodeURIComponent(c.cashdeskid)}`,
    'GET',
    null,
    sign
  );
}

async function deposit(userId, amount) {
  const c = config();
  const lng = 'en';
  const confirm = md5(`${c.cashdeskid}:${c.hash}`);
  const sign = servculSign(
    `hash=${c.hash}&lng=${lng}&userid=${userId}`,
    `summa=${amount}&cashierpass=${c.cashierpass}&cashdeskid=${c.cashdeskid}`
  );

  return request(
    `/Deposit/${encodeURIComponent(userId)}/Add`,
    'POST',
    { cashdeskid: Number(c.cashdeskid), lng, summa: Number(amount), confirm },
    sign
  );
}

async function payout(userId, code) {
  const c = config();
  const lng = 'en';
  const confirm = md5(`${c.cashdeskid}:${c.hash}`);
  const sign = servculSign(
    `hash=${c.hash}&lng=${lng}&userid=${userId}`,
    `code=${code}&cashierpass=${c.cashierpass}&cashdeskid=${c.cashdeskid}`
  );

  return request(
    `/Deposit/${encodeURIComponent(userId)}/Payout`,
    'POST',
    { cashdeskid: Number(c.cashdeskid), lng, code, confirm },
    sign
  );
}

async function balance() {
  const c = config();
  const dt = new Date().toISOString().replace('T', ' ').slice(0, 19).replaceAll('-', '.');
  const confirm = md5(`${c.cashdeskid}:${c.hash}`);
  const sign = servculSign(
    `hash=${c.hash}&cashdeskid=${c.cashdeskid}&dt=${dt}`,
    `dt=${dt}&cashierpass=${c.cashierpass}&cashdeskid=${c.cashdeskid}`
  );

  return request(
    `/Cashdesk/${encodeURIComponent(c.cashdeskid)}/Balance?confirm=${encodeURIComponent(confirm)}&dt=${encodeURIComponent(dt)}`,
    'GET',
    null,
    sign
  );
}

module.exports = { player, deposit, payout, balance };
