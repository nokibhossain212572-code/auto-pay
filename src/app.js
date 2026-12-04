const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const { pool } = require('./db');
const { getEnv } = require('./runtime');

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

app.use('/api/auth', rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false
}));

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, service: 'Auto Pay PRO API', database: 'connected' });
  } catch (_) {
    res.status(503).json({ ok: false, database: 'unavailable' });
  }
});

app.use('/api/auth', require('./routes/auth'));
app.use('/api/wallet', require('./routes/wallet'));
app.use('/api/admin', require('./routes/admin'));

app.use((err, req, res, _next) => {
  if (err instanceof z.ZodError) {
    return res.status(400).json({
      error: 'Validation failed',
      details: err.issues.map(x => ({ path: x.path, message: x.message }))
    });
  }

  console.error('API error:', err.message);
  const status = err.message.includes('credentials are not configured') ? 503 : 400;
  res.status(status).json({ error: err.message || 'Request failed' });
});

module.exports = app;
