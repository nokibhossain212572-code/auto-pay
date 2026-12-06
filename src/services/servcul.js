const { sha256, md5, servculSign } = require('../utils');
const { getEnv } = require('../runtime');

class ProviderError extends Error {
  constructor(message, outcomeUnknown = false, providerResponse = null) {
    super(message);
    this.name = 'ProviderError';
    this.outcomeUnknown = outcomeUnknown;
    this.providerResponse = providerResponse;
  }
}

function config() {
  const c = {
    hash: String(getEnv('SERVCUL_HASH') || '').trim(),
    cashierpass: String(getEnv('SERVCUL_CASHIERPASS') || '').trim(),
    // Support both the current name and the legacy MobCash environment variable.
    cashdeskid: String(getEnv('SERVCUL_CASHDESK_ID') || getEnv('SERVCUL_CASHDESKID') || '').trim()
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

  const rawText = await response.text();
  let data = null;
  try { data = rawText ? JSON.parse(rawText) : null; } catch (_) {}
  const providerResponse = {
    httpStatus: response.status,
    body: data && typeof data === 'object' ? data : String(rawText || '').slice(0, 3000)
  };
  if (!response.ok) {
    // Servcul may return PascalCase or plain-text error bodies; preserve the actual
    // provider diagnostic instead of hiding it behind a generic HTTP status.
    const messageValue = data && typeof data === 'object'
      ? (data.message || data.Message || data.error || data.Error || data.title)
      : null;
    const message = String(messageValue || rawText || `Servcul API error (${response.status})`).slice(0, 500);
    throw new ProviderError(message, response.status >= 500, providerResponse);
  }
  if (!data || typeof data !== 'object') {
    if (acceptHttpSuccessWithoutFlag) {
      throw new ProviderError('Servcul returned no structured confirmation; outcome unknown', true, providerResponse);
    }
    throw new ProviderError('Servcul returned an unreadable response; outcome unknown', true, providerResponse);
  }
  // The older Mini App handled both camelCase and PascalCase provider fields.
  // Normalize them here so Deposit and Payout keep the same response contract.
  const successFlag = data.success ?? data.Success;
  if (successFlag === false || successFlag === 'false') {
    throw new ProviderError(data.message || data.Message || 'Servcul rejected the operation', false, providerResponse);
  }
  if (acceptHttpSuccessWithoutFlag && successFlag !== true && successFlag !== 'true') {
    // For Deposit/Add, Servcul's documented success response may be HTTP 2xx
    // without a boolean success field. An explicit false above remains a rejection.
    // Therefore a structured HTTP 2xx response without an explicit failure is accepted.
    return { ...data, success: true, summa: data.summa ?? data.Summa, message: data.message ?? data.Message, httpStatus: response.status, confirmation: 'http_2xx' };
  }
  return {
    ...data,
    ...(successFlag !== undefined ? { success: successFlag } : {}),
    ...(data.summa === undefined && data.Summa !== undefined ? { summa: data.Summa } : {}),
    ...(data.message === undefined && data.Message !== undefined ? { message: data.Message } : {}),
    httpStatus: response.status
  };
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
