/**
 * controllers/carbonController.js
 */
'use strict';

const svc = require('../services/carbonService');

const getTemplate = async (req, res) => {
  try {
    const template = await svc.fetchTemplate(req.industryId);
    res.json({ success: true, template });
  } catch (err) {
    console.error('getTemplate:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch industry template' });
  }
};

const getProcessConfig = async (req, res) => {
  try {
    const processes = await svc.fetchProcessConfig(req.industryId);
    res.json({ success: true, processes });
  } catch (err) {
    console.error('getProcessConfig:', err.message);
    // Surface the real DB reason (missing column/table) in dev so it's
    // actionable, while keeping a friendly message for the UI toast.
    const isSchemaIssue = /column .* does not exist|relation .* does not exist/i.test(err.message);
    res.status(500).json({
      success: false,
      error: isSchemaIssue
        ? 'Unable to load process configuration. Reason: database schema is out of date — run scripts/fix-carbon-schema-migration.js.'
        : 'Failed to fetch process config',
      detail: process.env.NODE_ENV !== 'production' ? err.message : undefined,
    });
  }
};

const putProcessConfig = async (req, res) => {
  try {
    const processes = await svc.saveProcessConfig(req.industryId, req.body.processes || []);
    res.json({ success: true, processes });
  } catch (err) {
    console.error('putProcessConfig:', err.message);
    res.status(400).json({ success: false, error: err.message });
  }
};

const getMachines = async (req, res) => {
  try {
    const machines = await svc.fetchMachines(req.industryId, req.query.process_key);
    res.json({ success: true, machines });
  } catch (err) {
    console.error('getMachines:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch machines' });
  }
};

const postMachine = async (req, res) => {
  try {
    const machine = await svc.createMachine(req.industryId, req.body);
    res.status(201).json({ success: true, machine });
  } catch (err) {
    console.error('postMachine:', err.message);
    res.status(400).json({ success: false, error: err.message });
  }
};

const putMachine = async (req, res) => {
  try {
    const machine = await svc.updateMachine(req.industryId, req.params.id, req.body);
    res.json({ success: true, machine });
  } catch (err) {
    console.error('putMachine:', err.message);
    res.status(err.message === 'Machine not found' ? 404 : 400).json({ success: false, error: err.message });
  }
};

const deleteMachine = async (req, res) => {
  try {
    await svc.deleteMachine(req.industryId, req.params.id);
    res.json({ success: true, message: 'Machine deleted' });
  } catch (err) {
    console.error('deleteMachine:', err.message);
    res.status(err.message === 'Machine not found' ? 404 : 500).json({ success: false, error: err.message });
  }
};

const regenerateToken = async (req, res) => {
  try {
    const machine = await svc.regenerateDeviceToken(req.industryId, req.params.id);
    res.json({ success: true, machine });
  } catch (err) {
    console.error('regenerateToken:', err.message);
    res.status(err.message === 'Machine not found' ? 404 : 400).json({ success: false, error: err.message });
  }
};

const getEmissionFactors = async (req, res) => {
  try {
    const factors = await svc.fetchEmissionFactors(req.industryId);
    res.json({ success: true, factors });
  } catch (err) {
    console.error('getEmissionFactors:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch emission factors' });
  }
};

const putEmissionFactor = async (req, res) => {
  try {
    const { resource_type, unit, factor, notes } = req.body || {};

    if (!resource_type) {
      return res.status(400).json({ success: false, error: 'Resource type is required' });
    }
    if (!unit) {
      return res.status(400).json({ success: false, error: 'Unit is required' });
    }

    // Reject non-numeric input like "e42", "abc" — Number() and parseFloat()
    // are both too permissive on their own (parseFloat("42abc") === 42), so
    // validate against a strict numeric pattern before parsing.
    const numericPattern = /^-?\d+(\.\d+)?$/;
    if (factor === undefined || factor === null || factor === '' || !numericPattern.test(String(factor).trim())) {
      return res.status(400).json({ success: false, error: 'Factor must be a valid number (e.g. 0.42, 2.68)' });
    }
    const parsedFactor = parseFloat(factor);
    if (parsedFactor <= 0) {
      return res.status(400).json({ success: false, error: 'Factor must be a positive number' });
    }
    if (parsedFactor > 100000) {
      return res.status(400).json({ success: false, error: 'Factor value looks unrealistic — please double-check it' });
    }

    const saved = await svc.saveEmissionFactor(req.industryId, {
      resource_type,
      unit,
      factor: parsedFactor,
      notes: notes || null,
    });
    res.json({ success: true, factor: saved });
  } catch (err) {
    console.error('putEmissionFactor:', err.message);
    const isSchemaIssue = /column .* does not exist|relation .* does not exist/i.test(err.message);
    res.status(400).json({
      success: false,
      error: isSchemaIssue
        ? 'Unable to save emission factor. Reason: database schema is out of date — run scripts/fix-carbon-schema-migration.js.'
        : err.message,
    });
  }
};
const getBatches = async (req, res) => {
  try {
    const batches = await svc.fetchBatches(req.industryId);
    res.json({ success: true, batches });
  } catch (err) {
    console.error('getBatches:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch batches' });
  }
};

const postBatch = async (req, res) => {
  try {
    const batch = await svc.createBatch(req.industryId, req.body);
    res.status(201).json({ success: true, batch });
  } catch (err) {
    console.error('postBatch:', err.message);
    res.status(400).json({ success: false, error: err.message });
  }
};

const putBatch = async (req, res) => {
  try {
    const batch = await svc.updateBatch(req.industryId, req.params.id, req.body);
    res.json({ success: true, batch });
  } catch (err) {
    console.error('putBatch:', err.message);
    res.status(err.message === 'Batch not found' ? 404 : 400).json({ success: false, error: err.message });
  }
};

const deleteBatch = async (req, res) => {
  try {
    await svc.deleteBatch(req.industryId, req.params.id);
    res.json({ success: true, message: 'Batch deleted' });
  } catch (err) {
    console.error('deleteBatch:', err.message);
    res.status(err.message === 'Batch not found' ? 404 : 500).json({ success: false, error: err.message });
  }
};

const getBatchSummary = async (req, res) => {
  try {
    const summary = await svc.fetchBatchSummary(req.industryId, req.params.id);
    res.json({ success: true, summary });
  } catch (err) {
    console.error('getBatchSummary:', err.message);
    res.status(err.message === 'Batch not found' ? 404 : 500).json({ success: false, error: err.message });
  }
};

const getConsumption = async (req, res) => {
  try {
    const logs = await svc.fetchConsumption(req.industryId, req.query);
    res.json({ success: true, logs });
  } catch (err) {
    console.error('getConsumption:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch consumption logs' });
  }
};

const postConsumption = async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.userId || null;
    const log = await svc.logConsumption(req.industryId, { ...req.body, source: req.body.source || 'manual' }, userId);
    res.status(201).json({ success: true, log });
  } catch (err) {
    console.error('postConsumption:', err.message);
    res.status(400).json({ success: false, error: err.message });
  }
};

// IoT gateways hit this directly with a device token — no user JWT.
// industry_id is resolved from the machine the token belongs to.
const ingestIot = async (req, res) => {
  try {
    const token = req.headers['x-device-token'] || req.body.device_token;
    if (!token) return res.status(401).json({ success: false, error: 'Device token required' });
    const machine = await svc.fetchMachineByToken(token);
    if (!machine) return res.status(403).json({ success: false, error: 'Invalid device token' });

    const log = await svc.logConsumption(machine.industry_id, {
      ...req.body,
      machine_id: machine.id,
      process_key: machine.process_key,
      source: 'iot',
    }, null);
    res.status(201).json({ success: true, log });
  } catch (err) {
    console.error('ingestIot:', err.message);
    res.status(400).json({ success: false, error: err.message });
  }
};

// ═══════════════════════════════════════════════════════════════
// NEW: FABRIC CONSUMPTION PLANS (size-wise BOM / yield calculator)
// ═══════════════════════════════════════════════════════════════
const getFabricPlans = async (req, res) => {
  try {
    const plans = await svc.fetchFabricPlans(req.industryId, req.query.batch_id);
    res.json({ success: true, plans });
  } catch (err) {
    console.error('getFabricPlans:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch fabric plans' });
  }
};

const getFabricPlanDetail = async (req, res) => {
  try {
    const detail = await svc.fetchFabricPlanDetail(req.industryId, req.params.id);
    res.json({ success: true, ...detail });
  } catch (err) {
    console.error('getFabricPlanDetail:', err.message);
    res.status(err.message === 'Fabric plan not found' ? 404 : 500).json({ success: false, error: err.message });
  }
};

const postFabricPlan = async (req, res) => {
  try {
    const detail = await svc.createFabricPlan(req.industryId, req.body);
    res.status(201).json({ success: true, ...detail });
  } catch (err) {
    console.error('postFabricPlan:', err.message);
    res.status(400).json({ success: false, error: err.message });
  }
};

const putFabricPlan = async (req, res) => {
  try {
    const detail = await svc.updateFabricPlan(req.industryId, req.params.id, req.body);
    res.json({ success: true, ...detail });
  } catch (err) {
    console.error('putFabricPlan:', err.message);
    res.status(err.message === 'Fabric plan not found' ? 404 : 400).json({ success: false, error: err.message });
  }
};

const deleteFabricPlan = async (req, res) => {
  try {
    await svc.deleteFabricPlan(req.industryId, req.params.id);
    res.json({ success: true, message: 'Fabric plan deleted' });
  } catch (err) {
    console.error('deleteFabricPlan:', err.message);
    res.status(err.message === 'Fabric plan not found' ? 404 : 500).json({ success: false, error: err.message });
  }
};

const getDashboard = async (req, res) => {
  try {
    const dashboard = await svc.fetchDashboard(req.industryId, req.query);
    res.json({ success: true, dashboard });
  } catch (err) {
    console.error('getDashboard:', err.message);
    res.status(500).json({ success: false, error: 'Failed to build dashboard' });
  }
};

module.exports = {
  getTemplate,
  getProcessConfig, putProcessConfig,
  getMachines, postMachine, putMachine, deleteMachine, regenerateToken,
  getEmissionFactors, putEmissionFactor,
  getBatches, postBatch, putBatch, deleteBatch, getBatchSummary,
  getConsumption, postConsumption, ingestIot,
  getFabricPlans, getFabricPlanDetail, postFabricPlan, putFabricPlan, deleteFabricPlan,
  getDashboard,
};
