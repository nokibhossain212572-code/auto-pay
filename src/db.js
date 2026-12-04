const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : undefined, max: 10, idleTimeoutMillis: 30000 });
pool.on('error', err => console.error('Unexpected PostgreSQL pool error:', err.message));
module.exports = { pool };
