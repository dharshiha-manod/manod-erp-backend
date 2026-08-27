/**
 * ====================================================
 * middleware/requireAdmin.js
 * Blocks a route unless the authenticated user's role is
 * Admin / Super Admin / Administrator. Must run AFTER
 * requireIndustry (or anything that sets req.userRoleName),
 * so it has a role to check.
 * ====================================================
 */
const ADMIN_ROLES = ['super admin', 'administrator', 'admin'];

const requireAdmin = (req, res, next) => {
  const roleName = (req.userRoleName || '').toLowerCase();
  if (ADMIN_ROLES.includes(roleName)) return next();
  return res.status(403).json({
    success: false,
    error: 'Admin access required',
    code: 'ADMIN_ONLY',
  });
};

module.exports = { requireAdmin };