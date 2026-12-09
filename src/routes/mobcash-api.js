const router = require('express').Router();
const { z } = require('zod');
const { auth } = require('../middleware/auth');
const { getEnv } = require('../runtime');

function createRateLimiter(limit, windowMs) {
  const buckets = new Map();
  return (req, res, next) => {
    const key = String(req.user && req.user.id || 'unknown');
    const now = Date.now();
    let entry = buckets.get(key);
    if (!entry || now - entry.startedAt >= windowMs) entry = { startedAt: now, count: 0 };
    entry.count += 1;
    buckets.set(key, entry);
    if (buckets.size > 2000) {
      for (const [k, v] of buckets) if (now - v.startedAt >= windowMs) buckets.delete(k);
    }
    if (entry.count > limit) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((windowMs - (now - entry.startedAt)) / 1000))));
      return res.status(429).json({ ok: false, error: 'Too many notification requests. Try again later.' });
    }
    next();
  };
}

const playerIdSchema = z.string().trim().regex(/^\\d{1,20}$/);
const sendLimit = createRateLimiter(5, 60000);

router.use(auth);

// Uses the same partner-check endpoint found in the MobCash Android client.
// Configure the company's approved API base URL and authentication in Worker secrets.
router.post('/send', sendLimit, async (req, res) => {
  const parsed = playerIdSchema.safeParse(String(req.body && req.body.playerId || ''));
  if (!parsed.success) return res.status(400).json({ ok: false, error: 'Enter a valid numeric Player ID.' });

  const base = String(getEnv('MOBCASH_API_BASE_URL') || '').trim();
  if (!base) return res.status(503).json({ ok: false, error: 'MobCash notification API is not configured on the server.' });

  let endpoint;
  try {
    const normalizedBase = base.endsWith('/') ? base : base + '/';
    endpoint = new URL('cashdbcore/VerifyAgent', normalizedBase);
    endpoint.searchParams.set('userId', parsed.data);
    if (endpoint.protocol !== 'https:') {
      return res.status(503).json({ ok: false, error: 'MobCash API base URL must use HTTPS.' });
    }
  } catch (_) {
    return res.status(503).json({ ok: false, error: 'MobCash API base URL is invalid.' });
  }

  const headers = { Accept: 'application/json' };
  const authHeaderName = String(getEnv('MOBCASH_API_AUTH_HEADER') || '').trim();
  const authHeaderValue = String(getEnv('MOBCASH_API_AUTH_VALUE') || '');
  if (authHeaderName && authHeaderValue) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(authHeaderName) || /[\\r\\n]/.test(authHeaderValue)) {
      return res.status(503).json({ ok: false, error: 'MobCash API authentication settings are invalid.' });
    }
    headers[authHeaderName] = authHeaderValue;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const upstream = await fetch(endpoint.toString(), {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: controller.signal
    });
    const data = await upstream.json().catch(() => null);
    if (!upstream.ok || !data || typeof data !== 'object') {
      return res.status(502).json({ ok: false, error: 'MobCash notification service returned an unreadable or unsuccessful response.' });
    }

    // MobCash Android response model: { Success: boolean, Message: { MesId, Message } }
    const success = data.Success === true;
    const messageData = data.Message && typeof data.Message === 'object' ? data.Message : {};
    const message = typeof messageData.Message === 'string' ? messageData.Message : '';
    const mesId = Number.isInteger(Number(messageData.MesId)) ? Number(messageData.MesId) : null;

    if (!success) {
      return res.status(400).json({
        ok: false,
        status: 'rejected',
        error: message || 'MobCash did not confirm the partner notification.'
      });
    }

    return res.json({
      ok: true,
      status: 'sent',
      playerId: parsed.data,
      message: message || 'MobCash accepted the notification request.',
      messageId: mesId
    });
  } catch (error) {
    const timedOut = error && error.name === 'AbortError';
    return res.status(502).json({
      ok: false,
      status: 'unknown',
      error: timedOut
        ? 'MobCash response timed out. Check the player message before retrying.'
        : 'Could not reach MobCash notification service.'
    });
  } finally {
    clearTimeout(timeout);
  }
});

router.get('/status', (_req, res) => {
  res.json({
    ok: true,
    configured: Boolean(String(getEnv('MOBCASH_API_BASE_URL') || '').trim()),
    endpoint: 'cashdbcore/VerifyAgent'
  });
});

module.exports = router;
