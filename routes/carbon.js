/**
 * routes/carbon.js — Mount point: /api/carbon
 * requireIndustry is applied at the server.js app.use level (same as
 * Manufacturing / Stock Adjustment / etc.), not per-route here.
 */
const express = require('express');
const router = express.Router();
const authenticateToken = require('../middleware/auth');
const ctrl = require('../controllers/carboncontroller');

router.get('/template', authenticateToken, ctrl.getTemplate);

router.get('/process-config', authenticateToken, ctrl.getProcessConfig);
router.put('/process-config', authenticateToken, ctrl.putProcessConfig);

router.get('/machines', authenticateToken, ctrl.getMachines);
router.post('/machines', authenticateToken, ctrl.postMachine);
router.put('/machines/:id', authenticateToken, ctrl.putMachine);
router.delete('/machines/:id', authenticateToken, ctrl.deleteMachine);
router.post('/machines/:id/regenerate-token', authenticateToken, ctrl.regenerateToken);

router.get('/emission-factors', authenticateToken, ctrl.getEmissionFactors);
router.put('/emission-factors', authenticateToken, ctrl.putEmissionFactor);

router.get('/batches', authenticateToken, ctrl.getBatches);
router.post('/batches', authenticateToken, ctrl.postBatch);
router.put('/batches/:id', authenticateToken, ctrl.putBatch);
router.delete('/batches/:id', authenticateToken, ctrl.deleteBatch);
router.get('/batches/:id/summary', authenticateToken, ctrl.getBatchSummary);

router.get('/consumption', authenticateToken, ctrl.getConsumption);
router.post('/consumption', authenticateToken, ctrl.postConsumption);

// Size-wise fabric consumption / BOM yield plans
// (Available Fabric ÷ Consumption per Size × Cutting Efficiency = Expected Qty)
router.get('/fabric-plans', authenticateToken, ctrl.getFabricPlans);
router.get('/fabric-plans/:id', authenticateToken, ctrl.getFabricPlanDetail);
router.post('/fabric-plans', authenticateToken, ctrl.postFabricPlan);
router.put('/fabric-plans/:id', authenticateToken, ctrl.putFabricPlan);
router.delete('/fabric-plans/:id', authenticateToken, ctrl.deleteFabricPlan);

router.get('/dashboard', authenticateToken, ctrl.getDashboard);

module.exports = router;
