/**
 * ====================================================
 * controllers/purchaseReturnController.js
 * Thin HTTP layer for Purchase Returns.
 * ====================================================
 */

const service = require('../services/purchaseReturnService');
const { logActivity } = require('../services/activityLogService');
// GET /api/purchase-returns
const getAllReturns = async (req, res) => {
  try {
    const { page = 1, limit = 25, search = '', supplier_id = '', date_from = '', date_to = '', payment_status = '' } = req.query;
    const { rows, total } = await service.fetchAllReturns(req.industryId, { page, limit, search, supplier_id, date_from, date_to, payment_status });
    res.status(200).json({
      success: true,
      total,
      page: parseInt(page, 10),
      limit: parseInt(limit, 10),
      returns: rows,
    });
  } catch (err) {
    console.error('❌ Get All Purchase Returns Error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch purchase returns' });
  }
};

// GET /api/purchase-returns/:id
const getReturnById = async (req, res) => {
  try {
    const ret = await service.fetchReturnById(req.industryId, req.params.id);
    if (!ret) return res.status(404).json({ success: false, error: 'Purchase return not found' });
    res.status(200).json({ success: true, purchaseReturn: ret });
  } catch (err) {
    console.error('❌ Get Purchase Return By ID Error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch purchase return' });
  }
};

// POST /api/purchase-returns
const createReturn = async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.userId || null;
    const userName = req.user?.name || req.user?.full_name || req.user?.username || req.user?.email || null;
    if (!req.body.supplier_id && !req.body.supplier_name) {
      return res.status(400).json({ success: false, error: 'Supplier is required' });
    }
    if (!Array.isArray(req.body.items) || req.body.items.length === 0) {
      return res.status(400).json({ success: false, error: 'At least one product item is required' });
    }
const ret = await service.createReturn(req.industryId, req.body, userId, userName);
    logActivity({ userId, module: 'Purchase Returns', action: `Created Return ${ret.reference_no || ret.return_no || ret.id}`, detail: `Supplier: ${req.body.supplier_name || req.body.supplier_id || ''}`, req });
    let mail = { sent: false };
    try {
      const m = await service.sendReturnToSupplier(req.industryId, ret.id, userName);
      mail = { sent: true, to: m.sentTo };
    } catch (e) {
      mail = { sent: false, error: e.message };   // return save aagum, mail fail aanaalum
    }
    res.status(201).json({ success: true, message: 'Purchase return created', purchaseReturn: ret, mail });
  } catch (err) {
    console.error('❌ Create Purchase Return Error:', err.message);
    const status = err.message.includes('already exists') ? 409 : 400;
    res.status(status).json({ success: false, error: err.message || 'Failed to create purchase return' });
  }
};

// PUT /api/purchase-returns/:id
const updateReturn = async (req, res) => {
  try {
const ret = await service.updateReturn(req.industryId, req.params.id, req.body);
    logActivity({ userId: req.user?.id || req.user?.userId || null, module: 'Purchase Returns', action: `Updated Return ${ret.reference_no || ret.return_no || req.params.id}`, req });
    res.status(200).json({ success: true, message: 'Purchase return updated', purchaseReturn: ret });
  } catch (err) {
    console.error('❌ Update Purchase Return Error:', err.message);
    const status = err.message === 'Purchase return not found' ? 404 : 400;
    res.status(status).json({ success: false, error: err.message || 'Failed to update purchase return' });
  }
};

// DELETE /api/purchase-returns/:id
const deleteReturn = async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.userId || null;
    const userName = req.user?.name || req.user?.full_name || req.user?.username || req.user?.email || null;
  const result = await service.deleteReturn(req.industryId, req.params.id, userId, userName);
    res.status(200).json({ success: true, message: 'Purchase return deleted', deleted: result });
  } catch (err) {
    console.error('❌ Delete Purchase Return Error:', err.message);
    const status = err.message === 'Purchase return not found' ? 404 : 500;
    res.status(status).json({ success: false, error: err.message || 'Failed to delete purchase return' });
  }
};

// POST /api/purchase-returns/bulk-delete   body: { ids: [1,2,3] }
const bulkDeleteReturns = async (req, res) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, error: 'No return IDs provided' });
    }
    const userId = req.user?.id || req.user?.userId || null;
    const userName = req.user?.name || req.user?.full_name || req.user?.username || req.user?.email || null;
  const result = await service.bulkDeleteReturns(req.industryId, ids, userId, userName);
    res.status(200).json({ success: true, message: `Deleted ${result.deleted.length} return(s)`, ...result });
  } catch (err) {
    console.error('❌ Bulk Delete Purchase Returns Error:', err.message);
    res.status(500).json({ success: false, error: err.message || 'Failed to bulk delete purchase returns' });
  }
};
// POST /api/purchase-returns/:id/send-to-supplier
const sendToSupplier = async (req, res) => {
  try {
    const userName = req.user?.name || req.user?.full_name || req.user?.username || req.user?.email || null;
    const result = await service.sendReturnToSupplier(req.industryId, req.params.id, userName);
    res.status(200).json({ success: true, message: `Return notice sent to ${result.sentTo}` });
  } catch (err) {
    console.error('❌ Send Return To Supplier Error:', err.message);
    res.status(400).json({ success: false, error: err.message || 'Failed to send email' });
  }
};
module.exports = { getAllReturns, getReturnById, createReturn, updateReturn, deleteReturn, bulkDeleteReturns, sendToSupplier };