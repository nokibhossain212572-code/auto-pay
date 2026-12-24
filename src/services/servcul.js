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


function normalizeProviderPayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  let current = value;
  // Some Cashdesk installations wrap the documented response in data/result.
  // Unwrap only when the nested object contains an explicit provider result.
  for (let depth = 0; depth < 3; depth += 1) {
    const flag = current.success ?? current.Success;
    const hasFlag = flag === true || flag === false || flag === 'true' || flag === 'false' || flag === 0 || flag === 1 || flag === '0' || flag === '1';
    const hasAmount = current.summa !== undefined || current.Summa !== undefined;
    if (hasFlag || hasAmount) break;
    const nested = current.data ?? current.Data ?? current.result ?? current.Result ?? current.response ?? current.Response;
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) break;
    current = nested;
  }
  return current === value ? value : { ...value, ...current };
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
  if (data && typeof data === 'object' && !Array.isArray(data)) data = normalizeProviderPayload(data);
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
  // Normalize provider responses for the remaining Deposit flow.
  const rawSuccessFlag = data.success ?? data.Success;
  const successFlag = typeof rawSuccessFlag === 'string' ? rawSuccessFlag.trim().toLowerCase() : rawSuccessFlag;
  if (successFlag === false || successFlag === 'false' || successFlag === 0 || successFlag === '0') {
    throw new ProviderError(data.message || data.Message || data.error || data.Error || 'Servcul rejected the operation', false, providerResponse);
  }
  if (acceptHttpSuccessWithoutFlag && successFlag !== true && successFlag !== 'true') {
    // For Deposit/Add, Servcul's documented success response may be HTTP 2xx
    // without a boolean success field. An explicit false above remains a rejection.
    // Therefore a structured HTTP 2xx response without an explicit failure is accepted.
    return { ...data, success: true, summa: data.summa ?? data.Summa, message: data.message ?? data.Message, httpStatus: response.status, confirmation: 'http_2xx' };
  }
  return {
    ...data,
    ...(successFlag !== undefined ? { success: (successFlag === true || successFlag === 'true' || successFlag === 1 || successFlag === '1') ? true : (successFlag === false || successFlag === 'false' || successFlag === 0 || successFlag === '0') ? false : successFlag } : {}),
    ...(data.summa === undefined && data.Summa !== undefined ? { summa: data.Summa } : {}),
    ...(data.message === undefined && data.Message !== undefined ? { message: data.Message } : {}),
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
  const cleanCode = String(code || '').trim();
  if (!cleanCode || cleanCode.length > 120) throw new ProviderError('Enter a valid withdrawal code.', false);
  const confirm = playerConfirm(userId, c.hash);
  const sign = servculSign(
    `hash=${c.hash}&lng=${lng}&userid=${userId}`,
    `code=${cleanCode}&cashierpass=${c.cashierpass}&cashdeskid=${c.cashdeskid}`
  );
  return request(
    `/Deposit/${encodeURIComponent(userId)}/Payout`,
    'POST',
    { cashdeskid: Number(c.cashdeskid), lng, code: cleanCode, confirm },
    sign,
    false
  );
}

module.exports = { player, deposit, payout, ProviderError, playerConfirm, cashdeskConfirm };
