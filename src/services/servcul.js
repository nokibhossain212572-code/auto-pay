const { sha256, md5, servculSign } = require('../utils');
const { getEnv } = require('../runtime');

class ProviderError extends Error {
  constructor(message, outcomeUnknown = false) {
    super(message);
    this.name = 'ProviderError';
    this.outcomeUnknown = outcomeUnknown;
  }
}

function config() {
  const c = {
    hash: getEnv('SERVCUL_HASH'),
    cashierpass: getEnv('SERVCUL_CASHIERPASS'),
    cashdeskid: getEnv('SERVCUL_CASHDESK_ID')
  };
  if (!c.hash || !c.cashierpass || !c.cashdeskid) {
    throw new Error('Servcul credentials are not configured on the server');
  }
  if (!/^\d+$/.test(String(c.cashdeskid))) {
    throw new Error('SERVCUL_CASHDESK_ID must be numeric');
  }
  return c;
}

function baseUrl() {
  return (getEnv('SERVCUL_BASE_URL') || 'https://partners.servcul.com/CashdeskBotAPI').replace(/\/+$/, '');
}

function playerConfirm(userId, hash) {
  return md5(`${userId}:${hash}`);
}

function cashdeskConfirm(cashdeskId, hash) {
  return md5(`${cashdeskId}:${hash}`);
}

async function request(path, method, body, sign, acceptHttpSuccessWithoutFlag = false) {
  let response;
  try {
    response = await fetch(baseUrl() + path, {
      method,
      headers: { 'Content-Type': 'application/json', sign },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000)
    });
  } catch (error) {
    // A network failure/timeout does not prove that a money operation was rejected.
    throw new ProviderError(error.message || 'Servcul network error; outcome unknown', true);
  }

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const message = data && data.message ? data.message : `Servcul API error (${response.status})`;
    throw new ProviderError(message, response.status >= 500);
  }
  if (!data || typeof data !== 'object') {
    if (acceptHttpSuccessWithoutFlag) return { success: true, providerAccepted: true, httpStatus: response.status };
    throw new ProviderError('Servcul returned an unreadable response; outcome unknown', true);
  }
  if (data.success === false || data.success === 'false') {
    throw new ProviderError(data.message || 'Servcul rejected the operation', false);
  }
  if (acceptHttpSuccessWithoutFlag && data.success !== true && data.success !== 'true') {
    // The supplied Servcul PDF does not define the Add endpoint response schema.
    // A successful HTTP 2xx response without an explicit rejection is treated as accepted.
    return { ...data, success: true, providerAccepted: true, httpStatus: response.status };
  }
  return data;
}

async function player(userId) {
  const c = config();
  const confirm = playerConfirm(userId, c.hash);
  const sign = servculSign(
    `hash=${c.hash}&userid=${userId}&cashdeskid=${c.cashdeskid}`,
    `userid=${userId}&cashierpass=${c.cashierpass}&hash=${c.hash}`
  );
  const data = await request(
    `/Users/${encodeURIComponent(userId)}?confirm=${encodeURIComponent(confirm)}&cashdeskid=${encodeURIComponent(c.cashdeskid)}`,
    'GET', null, sign
  );

  // Servcul deployments may return PascalCase fields (UserId/Name).
  // Normalize the response before the route verifies the requested player ID.
  const returnedId = data.userId ?? data.UserId ?? data.userid ?? data.user_id ?? userId;
  return {
    ...data,
    userId: String(returnedId),
    name: data.name ?? data.Name ?? data.username ?? data.UserName ?? ''
  };
}

async function deposit(userId, amount) {
  const c = config();
  const lng = 'en';
  const numericAmount = Number(amount);
  const confirm = playerConfirm(userId, c.hash);
  const sign = servculSign(
    `hash=${c.hash}&lng=${lng}&userid=${userId}`,
    `summa=${numericAmount}&cashierpass=${c.cashierpass}&cashdeskid=${c.cashdeskid}`
  );
  return request(
    `/Deposit/${encodeURIComponent(userId)}/Add`,
    'POST',
    { cashdeskid: Number(c.cashdeskid), lng, summa: numericAmount, confirm },
    sign,
    true
  );
}

async function payout(userId, code) {
  const c = config();
  const lng = 'en';
  const confirm = playerConfirm(userId, c.hash);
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
  const confirm = cashdeskConfirm(c.cashdeskid, c.hash);
  const sign = servculSign(
    `hash=${c.hash}&cashdeskid=${c.cashdeskid}&dt=${dt}`,
    `dt=${dt}&cashierpass=${c.cashierpass}&cashdeskid=${c.cashdeskid}`
  );
  return request(
    `/Cashdesk/${encodeURIComponent(c.cashdeskid)}/Balance?confirm=${encodeURIComponent(confirm)}&dt=${encodeURIComponent(dt)}`,
    'GET', null, sign
  );
}

module.exports = { player, deposit, payout, balance, ProviderError, playerConfirm, cashdeskConfirm };
