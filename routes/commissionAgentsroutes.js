/**
 * ====================================================
 * SALES COMMISSION AGENT ROUTES
 * /api/sales-commission-agents endpoints
 * ====================================================
 */

const express = require('express');
const router = express.Router();
const authenticateToken = require('../middleware/auth');
const requireIndustry = require('../middleware/industry');
const { requirePermission } = require('../middleware/permission');
const {
  getAllAgents,
  getAgentById,
  createAgent,
  updateAgent,
  deleteAgent,
  getDashboardStats,
  recalculateCommissions,
  getAgentStatement,
  addAgentPayment,
  deleteAgentPayment
} = require('../controllers/commissionAgentController');

// ───────────────────────────────────────────────────
// PUBLIC ENDPOINTS (no permission check)
// ───────────────────────────────────────────────────

// ── GET /api/sales-commission-agents/stats ──
// Get dashboard statistics (aggregate data)
router.get('/stats', authenticateToken, requireIndustry, getDashboardStats);

// ───────────────────────────────────────────────────
// PROTECTED ENDPOINTS (with permission checks)
// ───────────────────────────────────────────────────

// ── GET /api/sales-commission-agents ──
// Get all agents with pagination, search, filters
router.get('/', 
  authenticateToken, 
  requireIndustry,
  requirePermission('Sales Commission', 'View agents'), 
  getAllAgents
);

// ── GET /api/sales-commission-agents/:id ──
// Get single agent by ID
router.get('/:id', 
  authenticateToken, 
  requireIndustry,
  requirePermission('Sales Commission', 'View agents'), 
  getAgentById
);

// ── POST /api/sales-commission-agents ──
// Create new agent
router.post('/', 
  authenticateToken, 
  requireIndustry,
  requirePermission('Sales Commission', 'Add agent'), 
  createAgent
);

// ── PUT /api/sales-commission-agents/:id ──
// Update agent
router.put('/:id', 
  authenticateToken, 
  requireIndustry,
  requirePermission('Sales Commission', 'Edit agent'), 
  updateAgent
);

// ── DELETE /api/sales-commission-agents/:id ──
// Delete agent
router.delete('/:id', 
  authenticateToken, 
  requireIndustry,
  requirePermission('Sales Commission', 'Delete agent'), 
  deleteAgent
);

// ── POST /api/sales-commission-agents/:id/recalculate ──
// Recalculate commission for an agent
router.post('/:id/recalculate', 
  authenticateToken, 
  requireIndustry,
  requirePermission('Sales Commission', 'Edit agent'), 
  recalculateCommissions
);

// ── GET /api/sales-commission-agents/:id/statement ──
// Invoices, commission earned, payments & balance for one agent
router.get('/:id/statement',
  authenticateToken,
  requireIndustry,
  requirePermission('Sales Commission', 'View agents'),
  getAgentStatement
);

// ── POST /api/sales-commission-agents/:id/payments ──
// Record a commission payment made to the agent
router.post('/:id/payments',
  authenticateToken,
  requireIndustry,
  requirePermission('Sales Commission', 'Edit agent'),
  addAgentPayment
);

// ── DELETE /api/sales-commission-agents/:id/payments/:paymentId ──
router.delete('/:id/payments/:paymentId',
  authenticateToken,
  requireIndustry,
  requirePermission('Sales Commission', 'Edit agent'),
  deleteAgentPayment
);

module.exports = router;