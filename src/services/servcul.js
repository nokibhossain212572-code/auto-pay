const crypto = require('node:crypto');
const { pool } = require('../db');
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

let companyApiSettingsReady = null;

async function ensureCompanyApiSettingsSchema() {
  if (!companyApiSettingsReady) {
    companyApiSettingsReady = pool.query(`
      CREATE TABLE IF NOT EXISTS company_api_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        hash_ciphertext TEXT NOT NULL,
        cashierpass_ciphertext TEXT NOT NULL,
        login_ciphertext TEXT NOT NULL,
        cashdeskid_ciphertext TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `).catch(error => {
      companyApiSettingsReady = null;
      throw error;
    });
  }
  return companyApiSettingsReady;
}

function credentialEncryptionKey() {
  const raw = String(getEnv('AGENT_CREDENTIAL_ENCRYPTION_KEY') || '').trim();
  const key = /^[a-f0-9]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    throw new Error('Company API credential encryption is not configured; set AGENT_CREDENTIAL_ENCRYPTION_KEY.');
  }
  return key;
}

// This is intentionally compatible with the encrypted company_api_settings
// format used by the original MobCash server.
function decryptCompanySecret(value) {
  const [iv, tag, encrypted] = String(value || '').split('.');
  if (!iv || !tag || !encrypted) throw new Error('Invalid encrypted company API credential.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', credentialEncryptionKey(), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(encrypted, 'base64')),
    decipher.final()
  ]).toString('utf8');
}

async function config() {
  // Cloudflare Worker secrets/vars take precedence so rotated credentials
  // are used immediately. The encrypted Admin Panel row remains a fallback.
  const envConfig = {
    hash: String(getEnv('SERVCUL_HASH') || '').trim(),
    cashierpass: String(getEnv('SERVCUL_CASHIERPASS') || '').trim(),
    login: String(getEnv('SERVCUL_LOGIN') || '').trim(),
    cashdeskid: String(getEnv('SERVCUL_CASHDESKID') || getEnv('SERVCUL_CASHDESK_ID') || '').trim()
  };

  let c = envConfig;
  if (!c.hash || !c.cashierpass || !c.cashdeskid) {
    await ensureCompanyApiSettingsSchema();
    const stored = await pool.query(
      'SELECT hash_ciphertext,cashierpass_ciphertext,login_ciphertext,cashdeskid_ciphertext FROM company_api_settings WHERE id=1'
    );
    if (stored.rowCount) {
      const dbConfig = {
        hash: decryptCompanySecret(stored.rows[0].hash_ciphertext).trim(),
        cashierpass: decryptCompanySecret(stored.rows[0].cashierpass_ciphertext).trim(),
        login: decryptCompanySecret(stored.rows[0].login_ciphertext).trim(),
        cashdeskid: decryptCompanySecret(stored.rows[0].cashdeskid_ciphertext).trim()
      };
      c = {
        hash: envConfig.hash || dbConfig.hash,
        cashierpass: envConfig.cashierpass || dbConfig.cashierpass,
        login: envConfig.login || dbConfig.login,
        cashdeskid: envConfig.cashdeskid || dbConfig.cashdeskid
      };
    }
  }

  if (!c.hash || !c.cashierpass || !c.cashdeskid) {
    throw new Error('Servcul credentials are not configured in Cloudflare secrets or the Admin Panel.');
  }
  if (!/^\d+$/.test(String(c.cashdeskid))) {
    throw new Error('SERVCUL_CASHDESKID must be numeric');
  }
  return c;
}

function baseUrl() {
  return (getEnv('SERVCUL_BASE_URL') || 'https://partners.servcul.com/CashdeskBotAPI').replace(/\/+$/, '');
}

function playerConfirm(userId, hash) {
  return md5(`${userId}:${hash}`);
}

// Retain the cashdesk confirmation helper used by the existing signature tests
// and legacy integrations.
function cashdeskConfirm(cashdeskId, hash) {
  return md5(`${cashdeskId}:${hash}`);
}


// Servcul responses may wrap payout fields in several nested JSON envelopes.
function findDeepValue(root, keys) {
  const queue = [root];
  const seen = new Set();
  while (queue.length) {
    const value = queue.shift();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(value, key)) return value[key];
    }
    for (const child of Object.values(value)) {
      if (child && typeof child === 'object') queue.push(child);
    }
  }
  return undefined;
}

async function request(path, method, body, sign, acceptHttpSuccessWithoutFlag = false) {
  let response;
  try {
    response = await fetch(baseUrl() + path, {
      method,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', sign },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000)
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
  // Servcul may return the documented fields at the root or inside a
  // common JSON envelope. Normalize both camelCase and PascalCase fields.
  const nested = [data.data, data.Data, data.result, data.Result, data.response, data.Response]
    .find(value => value && typeof value === 'object' && !Array.isArray(value)) || {};
  const successFlag = findDeepValue(data, ['success', 'Success']);
  const message = findDeepValue(data, ['message', 'Message', 'error', 'Error']);
  const summa = findDeepValue(data, ['summa', 'Summa', 'amount', 'Amount']);
  if (successFlag === false || successFlag === 'false') {
    throw new ProviderError(message || 'Servcul rejected the operation', false, providerResponse);
  }
  if (acceptHttpSuccessWithoutFlag && successFlag !== true && successFlag !== 'true') {
    // Deposit/Add may return HTTP 2xx without a boolean success field.
    return { ...data, ...nested, success: true, summa, message, httpStatus: response.status, confirmation: 'http_2xx' };
  }
  return {
    ...data,
    ...nested,
    ...(successFlag !== undefined ? { success: successFlag === 'true' ? true : successFlag } : {}),
    ...(summa !== undefined ? { summa } : {}),
    ...(message !== undefined ? { message } : {}),
    httpStatus: response.status
  };
}

async function player(userId) {
  const c = await config();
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
  const c = await config();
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
  const c = await config();
  const lng = 'en';
  const confirm = playerConfirm(userId, c.hash);
  const sign = servculSign(
    `hash=${c.hash}&lng=${lng}&userid=${userId}`,
    `code=${code}&cashierpass=${c.cashierpass}&cashdeskid=${c.cashdeskid}`
  );
  // Match the legacy MobCash payout contract: only an explicit provider
  // success flag is accepted. A generic HTTP 2xx response is not a payout.
  let result;
  try {
    result = await request(
      `/Deposit/${encodeURIComponent(userId)}/Payout`,
      'POST',
      { cashdeskId: Number(c.cashdeskid), lng, code, confirm },
      sign,
      false
    );
  } catch (error) {
    // Servcul's duplicate/cooldown reply may follow an already-issued payout.
    // Treat it as unresolved, not rejected, until the cashdesk reconciles it.
    const message = String(error && error.message || '').toLowerCase();
    const duplicatePayout = /withdrawal for customer|already (?:been )?(?:made|processed|paid|completed)|try again in\s*5\s*minutes?|payout already/.test(message);
    if (duplicatePayout) {
      throw new ProviderError(
        'Servcul reports a payout already exists for this customer. The result and amount must be reconciled with the cashdesk; do not resubmit the code.',
        true,
        error.providerResponse || { message: error.message }
      );
    }
    throw error;
  }
  // Some Servcul cashdesk deployments report the final payout state as
  // a text status (for example "Received") instead of a boolean Success flag.
  // Only explicit terminal provider states are normalized; pending/unknown
  // responses remain unresolved and must never be credited.
  const rawStatus = findDeepValue(result, ['status', 'Status', 'state', 'State']);
  const normalizedStatus = String(rawStatus ?? '').trim().toLowerCase();
  const receivedStates = new Set(['received', 'paid', 'successful', 'success', 'completed', 'complete']);
  const rejectedStates = new Set(['rejected', 'failed', 'declined', 'cancelled', 'canceled', 'expired']);
  if (receivedStates.has(normalizedStatus)) {
    result = { ...result, success: true, status: normalizedStatus };
  } else if (rejectedStates.has(normalizedStatus)) {
    throw new ProviderError(
      result.message || result.Message || 'Servcul rejected this payout.',
      false,
      result
    );
  } else if (result.success !== true) {
    throw new ProviderError(
      result.message || result.Message || 'Servcul did not confirm this payout as successful.',
      false,
      result
    );
  }
  return result;
}

async function cashdeskBalance() {
  const c = await config();
  // Servcul requires the operation timestamp in UTC+0 as yyyy.MM.dd HH:mm:ss.
  const dt = new Date().toISOString().slice(0, 19).replace('T', '.').replace(/^(\\d{4})-(\\d{2})-(\\d{2})\\./, '$1.$2.$3 ');
  const confirm = cashdeskConfirm(c.cashdeskid, c.hash);
  const sign = servculSign(
    `hash=${c.hash}&cashdeskid=${c.cashdeskid}&dt=${dt}`,
    `dt=${dt}&cashierpass=${c.cashierpass}&cashdeskid=${c.cashdeskid}`
  );
  const data = await request(
    `/Cashdesk/${encodeURIComponent(c.cashdeskid)}/Balance?confirm=${encodeURIComponent(confirm)}&dt=${encodeURIComponent(dt)}`,
    'GET', null, sign
  );
  const balance = data.Balance ?? data.balance;
  const limit = data.Limit ?? data.limit;
  return { ...data, balance: balance ?? null, limit: limit ?? null, dt };
}

module.exports = { player, deposit, payout, cashdeskBalance, ProviderError, playerConfirm, cashdeskConfirm };
