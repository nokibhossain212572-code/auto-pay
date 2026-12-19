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
    // Idempotent numeric six-digit public account IDs for every existing user.
    await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS account_code VARCHAR(6)");
    await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_account_code_unique ON users(account_code) WHERE account_code IS NOT NULL");
    await pool.query("DO $$ DECLARE r RECORD; candidate TEXT; BEGIN FOR r IN SELECT id FROM users WHERE account_code IS NULL OR account_code !~ '^[0-9]{6}$' LOOP LOOP candidate := LPAD((FLOOR(RANDOM() * 900000) + 100000)::INTEGER::TEXT, 6, '0'); EXIT WHEN NOT EXISTS (SELECT 1 FROM users WHERE account_code = candidate); END LOOP; UPDATE users SET account_code = candidate WHERE id = r.id; END LOOP; END $$");
    await pool.query("CREATE TABLE IF NOT EXISTS wallet_transfers (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), sender_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT, recipient_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT, amount NUMERIC(18,2) NOT NULL CHECK (amount > 0), idempotency_key VARCHAR(100) NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(sender_user_id, idempotency_key), CHECK (sender_user_id <> recipient_user_id))");
    await pool.query("CREATE INDEX IF NOT EXISTS idx_wallet_transfers_recipient_created ON wallet_transfers(recipient_user_id, created_at DESC)");
    const check = await pool.query(
      "SELECT to_regclass('public.users') AS users_table, to_regclass('public.wallets') AS wallets_table, to_regclass('public.wallet_transactions') AS transactions_table, to_regclass('public.servcul_operations') AS servcul_operations_table"
    );
    const schema = check.rows[0] || {};
    const ready = Boolean(schema.users_table && schema.wallets_table && schema.transactions_table && schema.servcul_operations_table);
    if (!ready) {
      return res.status(503).json({ ok: false, service: 'Auto Pay PRO API', database: 'connected', schema: 'migration_required' });
    }
    res.json({ ok: true, service: 'Auto Pay PRO API', database: 'connected', schema: 'ready' });
  } catch (error) {
    console.error('Health check database failure:', error?.message || error);
    res.status(503).json({ ok: false, database: 'unavailable' });
  }
});


function publicConfigText(value, max = 500) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

function publicConfigUrl(value) {
  const raw = publicConfigText(value, 1000);
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return ['https:', 'http:'].includes(parsed.protocol) ? parsed.href : '';
  } catch (_) {
    return '';
  }
}

// Public, read-only settings consumed by the Mini App. Never return arbitrary
// admin payloads: only explicitly approved display fields leave the database.
app.get('/api/app-config', async (_req, res, next) => {
  try {
    const result = await pool.query(
      "SELECT kind, content_key, payload, enabled, sort_order FROM admin_content WHERE kind IN ('app_settings','payment_methods','notices','banners','features') ORDER BY sort_order ASC, updated_at DESC"
    );
    const config = {
      branding: { appName: 'AUTO PAY PRO', appVersion: '1.0.0' },
      platformLimits: { minDeposit: 50, maxWithdrawal: 100000, feePercent: 0 },
      maintenance: { enabled: false, message: '' },
      managerContact: { enabled: true, username: 'autopay_manager', title: 'Contact Our Manager', button_text: 'Contact Our Manager' },
      notices: [],
      banners: [],
      features: { cash_out: true },
      paymentMethods: {
        bkash: { enabled: false, number: '', account_type: 'Personal', instructions: '' },
        nagad: { enabled: false, number: '', account_type: 'Personal', instructions: '' }
      }
    };

    for (const row of result.rows) {
      const payload = row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
        ? row.payload : {};


      if (row.kind === 'payment_methods') {
        const method = publicConfigText(row.content_key, 20).toLowerCase();
        if (!['bkash', 'nagad'].includes(method)) continue;
        const number = publicConfigText(payload.number, 20);
        config.paymentMethods[method] = {
          enabled: Boolean(row.enabled && /^01\d{9}$/.test(number)),
          number: /^01\d{9}$/.test(number) ? number : '',
          account_type: ['Personal', 'Merchant'].includes(payload.account_type) ? payload.account_type : 'Personal',
          instructions: publicConfigText(payload.instructions, 300)
        };
        continue;
      }

      if (row.kind === 'features') {
        const key = publicConfigText(row.content_key, 80);
        const enabled = Boolean(row.enabled && payload.enabled !== false);
        config.features[key] = enabled;
        // Translate the Admin Panel's original feature labels to the Mini App's
        // public service switches without changing the saved admin keys.
        if (key === 'instantWithdraw') config.features.withdraw = enabled;
        if (key === 'cashOut') config.features.cash_out = enabled;
        // autoDeposit controls server-side automatic SMS credit only; it must not hide the Add Balance request UI.
        if (key === 'referralBonus') config.features.referral = enabled;
        continue;
      }

      if (row.kind === 'app_settings' && row.content_key === 'branding') {
        config.branding = {
          appName: publicConfigText(payload.appName, 80) || 'AUTO PAY PRO',
          appVersion: publicConfigText(payload.appVersion, 32) || '1.0.0'
        };
        continue;
      }

      if (row.kind === 'app_settings' && row.content_key === 'platform_limits') {
        const minDeposit = Number(payload.minDeposit);
        const maxWithdrawal = Number(payload.maxWithdrawal);
        const feePercent = Number(payload.feePercent);
        if (Number.isFinite(minDeposit) && minDeposit >= 0 && minDeposit <= 1000000) config.platformLimits.minDeposit = minDeposit;
        if (Number.isFinite(maxWithdrawal) && maxWithdrawal > 0 && maxWithdrawal <= 10000000) config.platformLimits.maxWithdrawal = maxWithdrawal;
        if (Number.isFinite(feePercent) && feePercent >= 0 && feePercent <= 100) config.platformLimits.feePercent = feePercent;
        continue;
      }

      if (row.kind === 'app_settings' && row.content_key === 'manager_contact') {
        const username = publicConfigText(payload.username, 32).replace(/^@+/, '');
        config.managerContact = {
          enabled: Boolean(row.enabled && payload.enabled !== false && /^[a-zA-Z0-9_]{5,32}$/.test(username)),
          username: /^[a-zA-Z0-9_]{5,32}$/.test(username) ? username : '',
          title: publicConfigText(payload.title, 60) || 'Contact Our Manager',
          button_text: publicConfigText(payload.button_text, 60) || 'Contact Our Manager'
        };
        continue;
      }

      if (row.kind === 'app_settings' && row.content_key === 'maintenance') {
        config.maintenance = {
          enabled: Boolean(row.enabled && payload.enabled === true),
          message: publicConfigText(payload.message, 300)
        };
        continue;
      }

      if (!row.enabled || !['notices', 'banners'].includes(row.kind)) continue;
      const item = {
        kind: row.kind,
        key: publicConfigText(row.content_key, 80),
        title: publicConfigText(payload.title, 120),
        message: publicConfigText(payload.message ?? payload.body ?? payload.text ?? payload.subtitle, 500),
        subtitle: publicConfigText(payload.subtitle, 300),
        tag: publicConfigText(payload.tag, 24),
        button_text: publicConfigText(payload.button_text, 40),
        image_url: publicConfigUrl(payload.image_url),
        link_url: publicConfigUrl(payload.link_url)
      };
      if (item.title || item.message || item.image_url) config[row.kind].push(item);
    }

    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, config });
  } catch (error) {
    next(error);
  }
});

// Enforce Admin maintenance mode at the API boundary, not only as a browser overlay.
app.use(async (req, res, next) => {
  if (!/^\/api\/(?:wallet|add-balance|servcul|mobcash)(?:\/|$)/.test(req.path)) return next();
  try {
    const result = await pool.query("SELECT enabled,payload FROM admin_content WHERE kind='app_settings' AND content_key='maintenance' LIMIT 1");
    const row = result.rows[0];
    if (row?.enabled && row.payload?.enabled === true) {
      return res.status(503).json({
        error: String(row.payload.message || 'AUTO PAY PRO is temporarily under maintenance. Please try again later.').slice(0, 300),
        maintenance: true
      });
    }
    next();
  } catch (error) { next(error); }
});

app.use('/api/auth', require('./routes/auth'));
app.use('/api/wallet', require('./routes/wallet'));
app.use('/api/add-balance', require('./routes/add-balance'));
app.use('/api/sms-bridge', require('./routes/sms-bridge'));
app.use('/api/nbotxsmsdata', require('./routes/nbotxsmsdata'));
app.use('/api/servcul', require('./routes/servcul-api'));
app.use('/api/mobcash', require('./routes/mobcash-api'));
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
 LOOP
        LOOP
          candidate := LPAD((FLOOR(RANDOM() * 900000) + 100000)::INTEGER::TEXT, 6, '0');
          EXIT WHEN NOT EXISTS (SELECT 1 FROM users WHERE account_code = candidate);
        END LOOP;
        UPDATE users SET account_code = candidate WHERE id = r.id;
      END LOOP;
    END $`);
    await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_account_code_unique ON users(account_code) WHERE account_code IS NOT NULL");
    await pool.query(`CREATE TABLE IF NOT EXISTS wallet_transfers (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      sender_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      recipient_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      amount NUMERIC(18,2) NOT NULL CHECK (amount > 0),
      idempotency_key VARCHAR(100) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(sender_user_id, idempotency_key),
      CHECK (sender_user_id <> recipient_user_id)
    )`);
    await pool.query("CREATE INDEX IF NOT EXISTS idx_wallet_transfers_recipient_created ON wallet_transfers(recipient_user_id, created_at DESC)");
    const check = await pool.query(
      "SELECT to_regclass('public.users') AS users_table, to_regclass('public.wallets') AS wallets_table, to_regclass('public.wallet_transactions') AS transactions_table, to_regclass('public.servcul_operations') AS servcul_operations_table"
    );
    const schema = check.rows[0] || {};
    const ready = Boolean(schema.users_table && schema.wallets_table && schema.transactions_table && schema.servcul_operations_table);
    if (!ready) {
      return res.status(503).json({ ok: false, service: 'Auto Pay PRO API', database: 'connected', schema: 'migration_required' });
    }
    res.json({ ok: true, service: 'Auto Pay PRO API', database: 'connected', schema: 'ready' });
  } catch (error) {
    console.error('Health check database failure:', error?.message || error);
    res.status(503).json({ ok: false, database: 'unavailable' });
  }
});


function publicConfigText(value, max = 500) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

function publicConfigUrl(value) {
  const raw = publicConfigText(value, 1000);
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return ['https:', 'http:'].includes(parsed.protocol) ? parsed.href : '';
  } catch (_) {
    return '';
  }
}

// Public, read-only settings consumed by the Mini App. Never return arbitrary
// admin payloads: only explicitly approved display fields leave the database.
app.get('/api/app-config', async (_req, res, next) => {
  try {
    const result = await pool.query(
      "SELECT kind, content_key, payload, enabled, sort_order FROM admin_content WHERE kind IN ('app_settings','payment_methods','notices','banners','features') ORDER BY sort_order ASC, updated_at DESC"
    );
    const config = {
      branding: { appName: 'AUTO PAY PRO', appVersion: '1.0.0' },
      platformLimits: { minDeposit: 50, maxWithdrawal: 100000, feePercent: 0 },
      maintenance: { enabled: false, message: '' },
      managerContact: { enabled: true, username: 'autopay_manager', title: 'Contact Our Manager', button_text: 'Contact Our Manager' },
      notices: [],
      banners: [],
      features: { cash_out: true },
      paymentMethods: {
        bkash: { enabled: false, number: '', account_type: 'Personal', instructions: '' },
        nagad: { enabled: false, number: '', account_type: 'Personal', instructions: '' }
      }
    };

    for (const row of result.rows) {
      const payload = row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
        ? row.payload : {};


      if (row.kind === 'payment_methods') {
        const method = publicConfigText(row.content_key, 20).toLowerCase();
        if (!['bkash', 'nagad'].includes(method)) continue;
        const number = publicConfigText(payload.number, 20);
        config.paymentMethods[method] = {
          enabled: Boolean(row.enabled && /^01\d{9}$/.test(number)),
          number: /^01\d{9}$/.test(number) ? number : '',
          account_type: ['Personal', 'Merchant'].includes(payload.account_type) ? payload.account_type : 'Personal',
          instructions: publicConfigText(payload.instructions, 300)
        };
        continue;
      }

      if (row.kind === 'features') {
        const key = publicConfigText(row.content_key, 80);
        const enabled = Boolean(row.enabled && payload.enabled !== false);
        config.features[key] = enabled;
        // Translate the Admin Panel's original feature labels to the Mini App's
        // public service switches without changing the saved admin keys.
        if (key === 'instantWithdraw') config.features.withdraw = enabled;
        if (key === 'cashOut') config.features.cash_out = enabled;
        // autoDeposit controls server-side automatic SMS credit only; it must not hide the Add Balance request UI.
        if (key === 'referralBonus') config.features.referral = enabled;
        continue;
      }

      if (row.kind === 'app_settings' && row.content_key === 'branding') {
        config.branding = {
          appName: publicConfigText(payload.appName, 80) || 'AUTO PAY PRO',
          appVersion: publicConfigText(payload.appVersion, 32) || '1.0.0'
        };
        continue;
      }

      if (row.kind === 'app_settings' && row.content_key === 'platform_limits') {
        const minDeposit = Number(payload.minDeposit);
        const maxWithdrawal = Number(payload.maxWithdrawal);
        const feePercent = Number(payload.feePercent);
        if (Number.isFinite(minDeposit) && minDeposit >= 0 && minDeposit <= 1000000) config.platformLimits.minDeposit = minDeposit;
        if (Number.isFinite(maxWithdrawal) && maxWithdrawal > 0 && maxWithdrawal <= 10000000) config.platformLimits.maxWithdrawal = maxWithdrawal;
        if (Number.isFinite(feePercent) && feePercent >= 0 && feePercent <= 100) config.platformLimits.feePercent = feePercent;
        continue;
      }

      if (row.kind === 'app_settings' && row.content_key === 'manager_contact') {
        const username = publicConfigText(payload.username, 32).replace(/^@+/, '');
        config.managerContact = {
          enabled: Boolean(row.enabled && payload.enabled !== false && /^[a-zA-Z0-9_]{5,32}$/.test(username)),
          username: /^[a-zA-Z0-9_]{5,32}$/.test(username) ? username : '',
          title: publicConfigText(payload.title, 60) || 'Contact Our Manager',
          button_text: publicConfigText(payload.button_text, 60) || 'Contact Our Manager'
        };
        continue;
      }

      if (row.kind === 'app_settings' && row.content_key === 'maintenance') {
        config.maintenance = {
          enabled: Boolean(row.enabled && payload.enabled === true),
          message: publicConfigText(payload.message, 300)
        };
        continue;
      }

      if (!row.enabled || !['notices', 'banners'].includes(row.kind)) continue;
      const item = {
        kind: row.kind,
        key: publicConfigText(row.content_key, 80),
        title: publicConfigText(payload.title, 120),
        message: publicConfigText(payload.message ?? payload.body ?? payload.text ?? payload.subtitle, 500),
        subtitle: publicConfigText(payload.subtitle, 300),
        tag: publicConfigText(payload.tag, 24),
        button_text: publicConfigText(payload.button_text, 40),
        image_url: publicConfigUrl(payload.image_url),
        link_url: publicConfigUrl(payload.link_url)
      };
      if (item.title || item.message || item.image_url) config[row.kind].push(item);
    }

    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, config });
  } catch (error) {
    next(error);
  }
});

// Enforce Admin maintenance mode at the API boundary, not only as a browser overlay.
app.use(async (req, res, next) => {
  if (!/^\/api\/(?:wallet|add-balance|servcul|mobcash)(?:\/|$)/.test(req.path)) return next();
  try {
    const result = await pool.query("SELECT enabled,payload FROM admin_content WHERE kind='app_settings' AND content_key='maintenance' LIMIT 1");
    const row = result.rows[0];
    if (row?.enabled && row.payload?.enabled === true) {
      return res.status(503).json({
        error: String(row.payload.message || 'AUTO PAY PRO is temporarily under maintenance. Please try again later.').slice(0, 300),
        maintenance: true
      });
    }
    next();
  } catch (error) { next(error); }
});

app.use('/api/auth', require('./routes/auth'));
app.use('/api/wallet', require('./routes/wallet'));
app.use('/api/add-balance', require('./routes/add-balance'));
app.use('/api/sms-bridge', require('./routes/sms-bridge'));
app.use('/api/nbotxsmsdata', require('./routes/nbotxsmsdata'));
app.use('/api/servcul', require('./routes/servcul-api'));
app.use('/api/mobcash', require('./routes/mobcash-api'));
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
