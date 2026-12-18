const jwt = require('jsonwebtoken');
const pool = require('../config/database');
const { runWithContext, getContext } = require('../services/requestContext');

const ADMIN_ROLES = ['super admin', 'administrator', 'admin'];
const SUPER_ADMIN_ROLE = 'super admin';

const requireIndustry = async (req, res, next) => {
  try {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) {
      return res.status(401).json({ success: false, error: 'Access token required', code: 'NO_TOKEN' });
    }

    let payload;
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET);
    } catch (e) {
      return res.status(401).json({ success: false, error: 'Invalid or expired token', code: 'INVALID_TOKEN' });
    }

    const businessId = payload.business_id || 1;

    // ── Always resolve the user's own role + assigned industry from the DB.
    //    The JWT may be stale (role/industry changed after the token was
    //    issued), so we never trust payload.role or payload.industry_id
    //    alone for an authorization decision — only as a fast hint.
      const u = await pool.query(
      `SELECT role, industry_id, last_active_industry_id, status FROM users WHERE id = $1`,
      [payload.id]
    );
    if (u.rows.length === 0) {
      return res.status(401).json({ success: false, error: 'User not found', code: 'INVALID_USER' });
    }
    if (String(u.rows[0].status || 'active').toLowerCase() === 'inactive') {
      return res.status(401).json({ success: false, error: 'Account inactive', code: 'INACTIVE_USER' });
    }

    const roleName = (u.rows[0].role || '').toLowerCase();
    const isAdmin = ADMIN_ROLES.includes(roleName);
    const isSuperAdmin = roleName === SUPER_ADMIN_ROLE;
    const assignedIndustryId = u.rows[0].industry_id || null;

    let industryId;

    if (isSuperAdmin) {
      // ONLY the Super Admin may switch workspaces via the header (or fall
      // back to the assigned / last-active industry if no header was sent).
      const headerIndustryId = req.headers['x-industry-id'];
      industryId = headerIndustryId
        ? parseInt(headerIndustryId, 10)
        : (assignedIndustryId || u.rows[0].last_active_industry_id || null);
    } else {
      // Everyone else (Admin, Administrator and normal users) is hard-locked
      // to the industry they were created in. The X-Industry-Id header is
      // deliberately ignored so nobody can manipulate a request to read or
      // write another industry's data.
      industryId = assignedIndustryId;
    }

    if (!industryId) {
      return res.status(428).json({
        success: false,
        code: 'NO_INDUSTRY_SELECTED',
        message: isSuperAdmin
          ? 'Please select an Industry workspace in General Settings before continuing.'
          : 'Your account has no Industry assigned. Please contact the Super Admin.'
      });
    }

    const check = await pool.query(
      `SELECT id FROM industries WHERE id = $1 AND business_id = $2 AND is_active = true`,
      [industryId, businessId]
    );
    if (check.rows.length === 0) {
      return res.status(403).json({ success: false, code: 'INVALID_INDUSTRY', message: 'Selected industry is invalid or no longer available.' });
    }

    req.industryId = industryId;
    req.isAdmin = isAdmin;
    req.isSuperAdmin = isSuperAdmin;
    req.userRoleName = u.rows[0].role;
    // Keep the industry available to everything this request calls (logging etc.)
    const ctx = getContext();
    if (ctx) { ctx.industryId = req.industryId; ctx.userId = payload.id; return next(); }
    runWithContext({ industryId: req.industryId, userId: payload.id }, () => next());
  } catch (err) {
    console.error('requireIndustry error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to resolve active industry' });
  }
};

module.exports = requireIndustry;