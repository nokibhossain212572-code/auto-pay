const crypto = require('crypto');
function money(v) { const n = Number(v); if (!Number.isFinite(n) || n <= 0 || Math.round(n * 100) !== n * 100) throw new Error('Amount must be a positive amount with at most 2 decimals'); return n.toFixed(2); }
function ref(prefix='AP') { return `${prefix}-${Date.now()}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`; }
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function md5(s) { return crypto.createHash('md5').update(String(s)).digest('hex'); }
function servculSign(first, second) { return sha256(sha256(first) + md5(second)); }
module.exports = { money, ref, sha256, md5, servculSign };
