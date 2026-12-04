import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import crypto from 'node:crypto';

const app = express();
const port = Number(process.env.PORT || 3000);
const required = ['CASHDESK_API_BASE', 'CASHDESK_HASH', 'CASHDESK_PASS', 'CASHDESK_ID'];
const missing = required.filter((key) => !process.env[key]);

app.use(helmet());
app.use(express.json({ limit: '20kb' }));
const allowedOrigin = process.env.FRONTEND_ORIGIN;
app.use(cors({
  origin(origin, callback) {
    if (!origin || !allowedOrigin || origin === allowedOrigin) return callback(null, true);
    return callback(new Error('Origin not allowed'));
  }
}));

const md5 = (value) => crypto.createHash('md5').update(String(value), 'utf8').digest('hex');
const sha256 = (value) => crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');

// Health check only: confirms the server is running without exposing secrets.
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, configured: missing.length === 0 });
});

// Signature helper follows the supplied company examples.
// Do not enable payment routes until the provider confirms the exact request mapping,
// login field placement, and required header name/casing.
app.locals.signatureHelpers = { md5, sha256 };

app.use('/api', (_req, res) => {
  if (missing.length) {
    return res.status(503).json({
      ok: false,
      message: 'Backend is not configured. Set the private Render environment variables.'
    });
  }
  return res.status(501).json({
    ok: false,
    message: 'Company API routes are not enabled yet. Provider request details must be confirmed first.'
  });
});

app.listen(port, '0.0.0.0', () => {
  console.log(`Auto Pay backend listening on port ${port}`);
});
