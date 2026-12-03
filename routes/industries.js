const express = require('express');
const router = express.Router();
const authenticateToken = require('../middleware/auth');
const requireIndustry = require('../middleware/industry');
const { requireSuperAdmin } = require('../middleware/requireAdmin');
const ctrl = require('../controllers/industryController');

router.use(authenticateToken);

// GET runs requireIndustry so req.industryId / req.userRoleName are
// populated — getIndustries uses them to filter the list for non-admins.
router.get('/', requireIndustry, ctrl.getIndustries);

// Creating/editing/deleting industry workspaces, and switching between
// them, are Super Admin-only actions.
router.post('/', requireIndustry, requireSuperAdmin, ctrl.createIndustry);
router.put('/:id', requireIndustry, requireSuperAdmin, ctrl.updateIndustry);
router.delete('/:id', requireIndustry, requireSuperAdmin, ctrl.deleteIndustry);
router.post('/set-active', requireIndustry, requireSuperAdmin, ctrl.setActiveIndustry);

module.exports = router;