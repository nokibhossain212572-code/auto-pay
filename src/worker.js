import { httpServerHandler } from 'cloudflare:node';
import runtime from './runtime.js';
import app from './app.js';
import migrations from './migrations.js';
import db from './db.js';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';

const { runtimeContext } = runtime;
const { ensureSchema } = migrations;
const { pool } = db;
const { getEnv } = runtime;
const adminLoginAttempts = new Map();

async function handleAdminTokenLogin(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const now = Date.now();
  let rate = adminLoginAttempts.get(ip);
  if (!rate || now - rate.start >= 15 * 60 * 1000) rate = { start: now, count: 0 };
  rate.count++;
  adminLoginAttempts.set(ip, rate);
  if (rate.count > 20) return Response.json({ error: 'Too many requests. Try again later.' }, { status: 429 });
  try {
    const body = await request.json();
    const configured = getEnv('ADMIN_LOGIN_TOKEN');
    const supplied = String(body?.token || '');
    if (!configured || String(configured).length < 32) return Response.json({ error: 'Admin token login is not configured' }, { status: 503 });
    if (!supplied || supplied.length > 512) return Response.json({ error: 'Invalid admin token' }, { status: 401 });
    const expected = crypto.createHash('sha256').update(String(configured)).digest();
    const actual = crypto.createHash('sha256').update(supplied).digest();
    if (!crypto.timingSafeEqual(expected, actual)) return Response.json({ error: 'Invalid admin token' }, { status: 401 });
    const { rows } = await pool.query("SELECT id,name,identifier,role,status FROM users WHERE role='admin' AND status='active' ORDER BY id ASC LIMIT 1");
    const user = rows[0];
    if (!user) return Response.json({ error: 'No active admin account exists' }, { status: 503 });
    const secret = getEnv('JWT_SECRET');
    if (!secret) return Response.json({ error: 'JWT secret is not configured' }, { status: 503 });
    const token = jwt.sign({ sub: user.id }, secret, { expiresIn: getEnv('JWT_EXPIRES_IN') || '7d' });
    return Response.json({ token, user });
  } catch (error) {
    console.error('Admin token login failed:', error?.message || error);
    return Response.json({ error: 'Admin login service failed' }, { status: 500 });
  }
}

app.listen(3000);

const handler = httpServerHandler({ port: 3000 });

export default {
  fetch(request, env, ctx) {
    return runtimeContext.run(env, async () => {
      const url = new URL(request.url);
      if (url.pathname === '/api/auth/admin-token-login' && request.method === 'POST') {
        // Login only reads the already-provisioned users table. Do not run the
        // full application migration before authentication; it can block login.
        return handleAdminTokenLogin(request);
      }
      await ensureSchema();
      return handler.fetch(request, env, ctx);
    });
  }
};
