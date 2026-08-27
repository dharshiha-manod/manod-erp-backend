/**
 * ====================================================
 * scripts/clone-default-roles-to-all-industries.js
 *
 * One-time: copies every role from the "Default Industry"
 * workspace into every OTHER active industry that doesn't
 * already have a role with that name. Does not touch or
 * duplicate roles that already exist per-industry.
 *
 * Usage: node scripts/clone-default-roles-to-all-industries.js
 * ====================================================
 */
const pool = require('../config/database');
const DEFAULT_BUSINESS_ID = 1;

(async () => {
  try {
    const { rows: sourceRoles } = await pool.query(
      `SELECT r.id, r.role_name, r.deletable
       FROM roles r
       JOIN industries i ON i.id = r.industry_id
       WHERE i.code = 'default_industry' AND i.business_id = $1`,
      [DEFAULT_BUSINESS_ID]
    );

    if (sourceRoles.length === 0) {
      console.log('No roles found under Default Industry — nothing to clone.');
      process.exit(0);
    }

    const { rows: targetIndustries } = await pool.query(
      `SELECT id, name FROM industries
       WHERE business_id = $1 AND is_active = true AND code != 'default_industry'`,
      [DEFAULT_BUSINESS_ID]
    );

    for (const industry of targetIndustries) {
      let cloned = 0;
      for (const role of sourceRoles) {
        const exists = await pool.query(
          `SELECT id FROM roles WHERE LOWER(role_name) = LOWER($1) AND industry_id = $2`,
          [role.role_name, industry.id]
        );
        if (exists.rows.length > 0) continue;

        const inserted = await pool.query(
          `INSERT INTO roles (role_name, deletable, created_at, updated_at, industry_id)
           VALUES ($1, $2, NOW(), NOW(), $3) RETURNING id`,
          [role.role_name, role.deletable, industry.id]
        );

        // Clone role_permissions too, so the new role isn't empty of permissions.
        await pool.query(
          `INSERT INTO role_permissions (role_id, permission_id)
           SELECT $1, permission_id FROM role_permissions WHERE role_id = $2`,
          [inserted.rows[0].id, role.id]
        );

        cloned++;
      }
      console.log(`${industry.name}: ${cloned} role(s) cloned`);
    }

    console.log('✅ Role clone complete.');
    process.exit(0);
  } catch (err) {
    console.error('❌ Clone failed:', err.message);
    process.exit(1);
  }
})();