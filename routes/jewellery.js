/**
 * routes/jewellery.js — Mount point: /api/jewellery
 * requireIndustry is applied at the server.js app.use level.
 * Every route is additionally locked to industry_type = 'jewellery_manufacturing'.
 */
const express = require('express');
const router = express.Router();
const pool = require('../config/database');
const authenticateToken = require('../middleware/auth');
const svc = require('../services/jewelleryService');

// Only the Jewellery workspace may use this module (other industries get 403, nothing else is affected)
const requireJewellery = async (req, res, next) => {
  try {
    const r = await pool.query('SELECT industry_type FROM industries WHERE id = $1', [req.industryId]);
    if (r.rows[0]?.industry_type !== 'jewellery_manufacturing') {
      return res.status(403).json({ success: false, error: 'Jewellery module is available only in a Jewellery Manufacturing workspace' });
    }
    await svc.ensureSchema();
    next();
  } catch (err) {
    console.error('❌ Jewellery gate error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to open Jewellery module' });
  }
};

// small wrapper: { success:true, ...data } or { success:false, error }
const h = (fn) => async (req, res) => {
  try {
    const data = await fn(req);
    res.json({ success: true, ...data });
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error('❌ Jewellery error:', e.message);
    res.status(status).json({ success: false, error: status === 500 ? 'Something went wrong' : e.message });
  }
};

const ind = (req) => req.industryId;
const uid = (req) => req.user?.id;
const id = (req) => parseInt(req.params.id, 10);

router.use(authenticateToken, requireJewellery);

// Dashboard
router.get('/dashboard', h((req) => svc.dashboard(ind(req))));

// Karigar
router.get('/karigars', h((req) => svc.listKarigars(ind(req), { includeInactive: req.query.all === 'true' })));
router.post('/karigars', h((req) => svc.saveKarigar(ind(req), null, req.body)));
router.put('/karigars/:id', h((req) => svc.saveKarigar(ind(req), id(req), req.body)));
router.delete('/karigars/:id', h((req) => svc.deleteKarigar(ind(req), id(req))));
router.get('/karigars/:id/ledger', h((req) => svc.karigarLedger(ind(req), id(req))));

// Metal ledger
router.get('/metal/stock', h((req) => svc.metalStock(ind(req))));
router.get('/metal/txns', h((req) => svc.listMetalTxns(ind(req), req.query)));
router.post('/metal/txns', h((req) => svc.addManualMetalTxn(ind(req), uid(req), req.body)));

// Stones / diamonds
router.get('/stones/lots', h((req) => svc.listStoneLots(ind(req), req.query)));
router.post('/stones/lots', h((req) => svc.saveStoneLot(ind(req), null, req.body)));
router.put('/stones/lots/:id', h((req) => svc.saveStoneLot(ind(req), id(req), req.body)));
router.delete('/stones/lots/:id', h((req) => svc.deleteStoneLot(ind(req), id(req))));
router.get('/stones/txns', h((req) => svc.listStoneTxns(ind(req), req.query)));
router.post('/stones/txns', h((req) => svc.addStoneTxn(ind(req), uid(req), req.body)));

// Jobs (job work + production stages)
router.get('/jobs', h((req) => svc.listJobs(ind(req), req.query)));
router.post('/jobs', h((req) => svc.createJob(ind(req), uid(req), req.body)));
router.get('/jobs/:id', h((req) => svc.getJob(ind(req), id(req))));
router.put('/jobs/:id', h((req) => svc.updateJob(ind(req), id(req), req.body)));
router.put('/jobs/:id/stage', h((req) => svc.setJobStage(ind(req), id(req), req.body.stage)));
router.post('/jobs/:id/issue-metal', h((req) => svc.issueMetalToJob(ind(req), uid(req), id(req), req.body)));
router.post('/jobs/:id/receive', h((req) => svc.receiveFromKarigar(ind(req), uid(req), id(req), req.body)));
router.put('/jobs/:id/cancel', h((req) => svc.cancelJob(ind(req), id(req))));
router.delete('/jobs/:id', h((req) => svc.deleteJob(ind(req), id(req))));

// Daily rates + bill calculator
router.get('/rates', h((req) => svc.listRates(ind(req), req.query)));
router.get('/rates/latest', h((req) => svc.latestRates(ind(req))));
router.post('/rates', h((req) => svc.saveRate(ind(req), req.body)));
router.post('/rates/calc', h((req) => svc.calcBill(ind(req), req.body)));

module.exports = router;