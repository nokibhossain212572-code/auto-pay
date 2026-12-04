const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { z } = require('zod');
const { pool } = require('./db');
const { getEnv } = require('./runtime');

const authRateLimitStore = new Map();

const app = express();

app.set('trust proxy', 1);
app.use(helmet());

app.use(cors({
  origin: (origin, cb) => {
    const origins = (getEnv('CORS_ORIGINS') || '')
      .split(',').map(x => x.trim()).filter(Boolean);

    if (!origin || origins.includes(origin)) return cb(null, true);
    cb(new Error('Origin not allowed by CORS'));
  },
  credentials: false
}));

app.use(express.json({ limit: '32kb' }));

app.use('/api/auth', (req, res, next) => {
  const now = Date.now();
  const key = req.ip || 'unknown';
  let entry = authRateLimitStore.get(key);

  if (!entry || now - entry.start >= 15 * 60 * 1000) {
    entry = { start: now, count: 0 };
  }

  entry.count++;
  authRateLimitStore.set(key, entry);

  if (entry.count > 20) {
    return res.status(429).json({ error: 'Too many requests. Try again later.' });
  }

  if (authRateLimitStore.size > 10000) {
    for (const [k, v] of authRateLimitStore) {
      if (now - v.start >= 15 * 60 * 1000) authRateLimitStore.delete(k);
    }
  }

  next();
});

app.get('/health', async (_req, res) => {
  try {
    const check = await pool.query(
      "SELECT to_regclass('public.users') AS users_table, to_regclass('public.wallets') AS wallets_table, to_regclass('public.wallet_transactions') AS transactions_table, to_regclass('public.servcul_operations') AS servcul_operations_table"
    );
    const schema = check.rows[0] || {};
    const ready = Boolean(schema.users_table && schema.wallets_table && schema.transactions_table && schema.servcul_operations_table);
    if (!ready) {
      return res.status(503).json({ ok: false, service: 'Auto Pay PRO API', database: 'connected', schema: 'migration_required' });
    }
    res.json({ ok: true, service: 'Auto Pay PRO API', database: 'connected', schema: 'ready' });
  } catch (_) {
    res.status(503).json({ ok: false, database: 'unavailable' });
  }
});

app.use('/api/auth', require('./routes/auth'));
app.use('/api/wallet', require('./routes/wallet'));
app.use('/api/servcul', require('./routes/servcul-api'));
app.use('/api/admin', require('./routes/admin'));

app.use((err, req, res, _next) => {
  if (err instanceof z.ZodError) {
    return res.status(400).json({
      error: 'Validation failed',
      details: err.issues.map(x => ({ path: x.path, message: x.message }))
    });
  }

  console.error('API error:', err.message);
  const status = Number.isInteger(err.statusCode)
    ? err.statusCode
    : (String(err.message || '').includes('credentials are not configured') ? 503 : 500);
  res.status(status).json({
    error: status >= 500 ? 'Internal server error' : (err.message || 'Request failed')
  });
});

module.exports = app;
