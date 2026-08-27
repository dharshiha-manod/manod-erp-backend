const express = require('express');
const router = express.Router();
const authenticateToken = require('../middleware/auth');
const requireIndustry = require('../middleware/industry');
const { requireAdmin } = require('../middleware/requireAdmin');
const ctrl = require('../controllers/industryController');

router.use(authenticateToken);

// GET runs requireIndustry so req.industryId / req.userRoleName are
// populated — getIndustries uses them to filter the list for non-admins.
router.get('/', requireIndustry, ctrl.getIndustries);

// Creating/editing/deleting industry workspaces, and switching between
// them, are admin-only actions — normal users must never call these.
router.post('/', requireIndustry, requireAdmin, ctrl.createIndustry);
router.put('/:id', requireIndustry, requireAdmin, ctrl.updateIndustry);
router.delete('/:id', requireIndustry, requireAdmin, ctrl.deleteIndustry);
router.post('/set-active', requireIndustry, requireAdmin, ctrl.setActiveIndustry);

module.exports = router;