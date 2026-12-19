const jwt = require('jsonwebtoken');
const { pool } = require('../db');
const { getEnv } = require('../runtime');

async function auth(req, res, next) {
  try {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');

    if (!token) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const jwtSecret = getEnv('JWT_SECRET');

    if (!jwtSecret) {
      throw new Error('JWT secret is not configured');
    }

    const payload = jwt.verify(token, jwtSecret);

    const { rows } = await pool.query(
      'SELECT id,name,identifier,role,status,servcul_user_id,servcul_player_name,referral_code,account_code FROM users WHERE id=$1',
      [payload.sub]
    );

    if (!rows[0] || rows[0].status !== 'active') {
      return res.status(401).json({ error: 'Account unavailable' });
    }

    req.user = rows[0];
    next();
  } catch (_) {
    return res.status(401).json({ error: 'Invalid or expired session' });
  }
}

function admin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required' });
  }

  next();
}

module.exports = { auth, admin };
