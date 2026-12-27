const crypto = require('node:crypto');
const { pool } = require('../db');
const { sha256, md5, servculSign, money } = require('../utils');
const { getEnv } = require('../runtime');

class ProviderError extends Error {
  constructor(message, outcomeUnknown = false, providerResponse = null, statusCode = null, retryAfterMs = null) {
    super(message);
    this.name = 'ProviderError';
    this.outcomeUnknown = outcomeUnknown;
    this.providerResponse = providerResponse;
    this.statusCode = statusCode;
    this.retryAfterMs = retryAfterMs;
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

// Convert only an explicit provider amount field. Accept ordinary decimal
// values and correctly grouped thousands (e.g. "1,250.00"); never guess
// an amount from a balance, code, or unrelated numeric field.
function normalizeProviderAmount(value) {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(text)) return Number(text.replace(/,/g, ''));
  return text;
}

const PAYOUT_AMOUNT_KEYS = new Set([
  'summa', 'amount', 'transactionamount', 'payoutamount', 'paidamount',
  'withdrawalamount', 'withdrawamount', 'creditedamount', 'creditamount',
  'payoutsum', 'withdrawsum'
]);
const PAYOUT_CONTAINERS = new Set([
  'provider', 'providerresponse', 'body', 'data', 'result', 'response',
  'payload', 'responsedata', 'resultdata', 'payout', 'payoutdata',
  'operation', 'transaction', 'transactiondata', 'details', 'item'
]);

// Read only explicit payout-amount fields. Never infer an amount from a balance,
// player ID, code, or arbitrary numeric property.
function extractPayoutAmount(value) {
  const queue = [value];
  const seen = new Set();
  for (let i = 0; i < queue.length && i < 100; i += 1) {
    const item = queue[i];
    if (!item || typeof item !== 'object' || seen.has(item)) continue;
    seen.add(item);
    if (Array.isArray(item)) {
      for (const child of item) if (child && typeof child === 'object') queue.push(child);
      continue;
    }
    for (const [key, raw] of Object.entries(item)) {
      const normalizedKey = key.replace(/[^a-z0-9]/gi, '').toLowerCase();
      if (PAYOUT_AMOUNT_KEYS.has(normalizedKey) && raw !== undefined && raw !== null && raw !== '') {
        const candidate = normalizeProviderAmount(raw);
        try {
          // Servcul may report a completed payout as a negative cashdesk Summa
          // (for example, -253). The payout credited to the user's wallet is positive.
          const numericCandidate = Number(candidate);
          if (!Number.isFinite(numericCandidate) || numericCandidate === 0) continue;
          const amount = money(Math.abs(numericCandidate));
          if (Number(amount) <= 100000000) return amount;
        } catch (_) {}
      }
      if (PAYOUT_CONTAINERS.has(normalizedKey) && raw && typeof raw === 'object') queue.push(raw);
    }
  }
  return null;
}

async function request(path, method, body, sign, acceptHttpSuccessWithoutFlag = false, strictBooleanSuccess = false) {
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
    const retryHeader = response.headers.get('retry-after');
    let retryAfterMs = null;
    if (retryHeader) {
      const seconds = Number(retryHeader);
      const retryAt = Date.parse(retryHeader);
      if (Number.isFinite(seconds) && seconds >= 0) retryAfterMs = Math.min(300000, Math.ceil(seconds * 1000));
      else if (Number.isFinite(retryAt)) retryAfterMs = Math.min(300000, Math.max(1000, retryAt - Date.now()));
    }
    throw new ProviderError(message, response.status >= 500, providerResponse, response.status, retryAfterMs);
  }
  if (!data || typeof data !== 'object') {
    if (acceptHttpSuccessWithoutFlag) {
      throw new ProviderError('Servcul returned no structured confirmation; outcome unknown', true, providerResponse);
    }
    throw new ProviderError('Servcul returned an unreadable response; outcome unknown', true, providerResponse);
  }
  // Servcul-compatible gateways may wrap the documented {success,summa}
  // object inside data/result/response. Read only known response containers.
  const layers = [data];
  const seenLayers = new Set(layers);
  const containerKeys = new Set(['data','result','response','provider','providerResponse','body','payload','responseData','resultData','payout','operation','transaction','details','item']);
  for (let cursor = 0; cursor < layers.length && cursor < 50; cursor += 1) {
    const current = layers[cursor];
    const children = Array.isArray(current) ? current : Object.entries(current || {}).filter(([key, value]) => containerKeys.has(key.replace(/[^a-z0-9]/gi, '').toLowerCase()) && value && typeof value === 'object').map(([, value]) => value);
    for (const nested of children) {
      if (nested && typeof nested === 'object' && !seenLayers.has(nested)) { seenLayers.add(nested); layers.push(nested); }
    }
  }
  const firstValue = keys => {
    for (const layer of layers) {
      if (!layer || typeof layer !== 'object' || Array.isArray(layer)) continue;
      for (const key of keys) if (layer[key] !== undefined && layer[key] !== null && layer[key] !== '') return layer[key];
    }
    return undefined;
  };
  const rawSuccessFlag = firstValue(['success', 'Success', 'isSuccess', 'IsSuccess']);
  const successText = String(rawSuccessFlag ?? '').trim().toLowerCase();
  const statusText = String(firstValue(['status', 'Status']) ?? '').trim().toLowerCase();
  const successFlag = rawSuccessFlag === true || rawSuccessFlag === 1 ||
    ['true', '1', 'yes', 'success', 'successful'].includes(successText) ||
    (rawSuccessFlag === undefined && ['success', 'successful', 'completed'].includes(statusText));
  const explicitFailure = rawSuccessFlag === false || rawSuccessFlag === 0 ||
    ['false', '0', 'no', 'failed', 'failure', 'rejected', 'error'].includes(successText) ||
    ['failed', 'failure', 'rejected', 'error'].includes(statusText);
  const normalizedSumma = normalizeProviderAmount(firstValue(['summa', 'Summa', 'amount', 'Amount', 'transactionAmount', 'TransactionAmount', 'payoutAmount', 'PayoutAmount', 'paidAmount', 'PaidAmount', 'withdrawalAmount', 'WithdrawalAmount', 'withdrawAmount', 'WithdrawAmount', 'creditedAmount', 'CreditedAmount', 'creditAmount', 'CreditAmount', 'payoutSum', 'PayoutSum', 'withdrawSum', 'WithdrawSum']));
  if (explicitFailure) {
    throw new ProviderError(data.message || data.Message || data.error || data.Error || 'Servcul rejected the operation', false, providerResponse);
  }
  if (acceptHttpSuccessWithoutFlag && rawSuccessFlag === undefined && !['failed', 'failure', 'rejected', 'error'].includes(statusText)) {
    // Deposit/Add accepts a structured HTTP 2xx response unless the provider explicitly rejects it.
    return { ...data, success: true, summa: normalizedSumma, message: data.message ?? data.Message, httpStatus: response.status, confirmation: 'http_2xx' };
  }
  return {
    ...data,
    ...(strictBooleanSuccess ? { success: rawSuccessFlag === true } : (rawSuccessFlag !== undefined || successFlag ? { success: successFlag } : {})),
    ...(normalizedSumma !== undefined ? { summa: normalizedSumma } : {}),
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
  const confirm = playerConfirm(userId, c.hash);
  const sign = servculSign(
    `hash=${c.hash}&lng=${lng}&userid=${userId}`,
    `code=${code}&cashierpass=${c.cashierpass}&cashdeskid=${c.cashdeskid}`
  );
  return request(
    `/Deposit/${encodeURIComponent(userId)}/Payout`,
    'POST',
    { cashdeskId: Number(c.cashdeskid), lng, code, confirm },
    sign,
    false,
    false
  );
}


module.exports = { player, deposit, payout, ProviderError, playerConfirm, cashdeskConfirm, normalizeProviderAmount, extractPayoutAmount };
