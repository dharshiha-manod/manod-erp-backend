/**
 * ====================================================
 * services/activityLogService.js
 *
 * Single write-path for the activity_logs table.
 * Every controller that mutates data calls logActivity()
 * fire-and-forget (never blocks or fails the main request).
 * ====================================================
 */

'use strict';

const pool = require('../config/database');
const { getContext } = require('./requestContext');

// "::1" -> "127.0.0.1", "::ffff:192.168.1.5" -> "192.168.1.5"
const normalizeIp = (raw) => {
  if (!raw) return null;
  let ip = String(raw).trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') ip = '127.0.0.1';
  return ip;
};

const logActivity = async ({ userId = null, userName = null, module, action, detail = null, req = null, industryId = null, ip: ipOverride = null }) => {
  // Tell autoActivityLog this request already has its own log entry.
  const reqCtx = getContext();
  if (reqCtx) reqCtx.logged = true;
  try {
    const ip = normalizeIp(
      ipOverride || req?.headers?.['x-forwarded-for']?.split(',')[0]?.trim() || req?.ip || req?.socket?.remoteAddress || null
    );

    // Industry Workspace Isolation: req.industryId is already set by the
    // requireIndustry middleware on every route that calls logActivity(),
    // so it's captured automatically — no changes needed at any of the
    // existing call sites. Callers without req (e.g. registerService)
    // can still pass industryId explicitly.
    const resolvedIndustryId = industryId ?? req?.industryId ?? getContext()?.industryId ?? null;

    const resolvedUserId = userId ?? req?.user?.id ?? getContext()?.userId ?? null;
    let resolvedName = userName;
    if (!resolvedName && resolvedUserId) {
      const { rows } = await pool.query('SELECT full_name FROM users WHERE id = $1', [resolvedUserId]);
      resolvedName = rows[0]?.full_name || null;
    }

    await pool.query(
      `INSERT INTO activity_logs (user_id, user_name, module, action, detail, ip_address, industry_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [resolvedUserId, resolvedName, module, action, detail, ip, resolvedIndustryId]
    );
  } catch (err) {
    // Never let logging break the actual request
    console.error('⚠️ [activityLogService.logActivity]', err.message);
  }
};
module.exports = { logActivity };