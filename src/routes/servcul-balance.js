const router = require('express').Router();
const { auth, admin } = require('../middleware/auth');
const servcul = require('../services/servcul');

// Cashdesk balance is company-wide financial information; keep it admin-only.
router.get('/balance', auth, admin, async (_req, res, next) => {
  try {
    const result = await servcul.cashdeskBalance();
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      balance: result.balance,
      limit: result.limit,
      currency: result.currency ?? result.Currency ?? null,
      dt: result.dt
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
