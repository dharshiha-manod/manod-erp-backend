/**
 * services/printing/jobWorkService.js
 * Printing & Packaging — job-work (outsourced process) charges on a Work Order.
 * Vendor + process + DC no + dates + charge. Total is added to FG cost when finished goods are posted.
 * Table self-heals on first use. No rows => zero effect on any other industry.
 */
const pool = require('../../config/database');
const { logActivity } = require('../activityLogService');

const n = (v, d = 0) => (v === undefined || v === null || v === '' ? d : parseFloat(v));
const r2 = (v) => Math.round(v * 100) / 100;

let ready = false;
const ensureSchema = async () => {
  if (ready) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mfg_wo_jobwork (
      id              SERIAL PRIMARY KEY,
      industry_id     INTEGER NOT NULL,
      wo_id           TEXT NOT NULL,
      wo_operation_id TEXT,
      vendor_id       TEXT,
      vendor_name     VARCHAR(200) NOT NULL,
      process         VARCHAR(100),
      dc_no           VARCHAR(60),
      qty             NUMERIC(14,2) DEFAULT 0,
      rate            NUMERIC(14,4) DEFAULT 0,
      amount          NUMERIC(14,2) NOT NULL DEFAULT 0,
      sent_date       DATE,
      received_date   DATE,
      status          VARCHAR(20) NOT NULL DEFAULT 'sent',   -- sent | received
      notes           TEXT,
      created_by      TEXT,
      created_at      TIMESTAMP DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_mfg_jobwork_wo ON mfg_wo_jobwork(industry_id, wo_id);
  `);
  ready = true;
};

const list = async (industryId, woId) => {
  await ensureSchema();
  return (await pool.query(
    `SELECT j.*, o.op_name AS stage_name
       FROM mfg_wo_jobwork j LEFT JOIN mfg_wo_operations o ON o.id::text = j.wo_operation_id
      WHERE j.industry_id=$1 AND j.wo_id=$2 ORDER BY j.id`, [industryId, String(woId)])).rows;
};

// Used inside the FG-posting transaction
const total = async (client, industryId, woId) => {
  await ensureSchema();
  const r = await client.query('SELECT COALESCE(SUM(amount),0) AS t FROM mfg_wo_jobwork WHERE industry_id=$1 AND wo_id=$2', [industryId, String(woId)]);
  return n(r.rows[0].t);
};

const _openWo = async (industryId, woId) => {
  const wo = (await pool.query('SELECT id, wo_number, status, fg_posted_at FROM mfg_work_orders WHERE id::text=$1 AND industry_id=$2', [String(woId), industryId])).rows[0];
  if (!wo) throw new Error('Work order not found');
  if (wo.fg_posted_at || ['completed', 'cancelled'].includes(wo.status)) throw new Error('This Work Order is closed — job work cannot be changed.');
  return wo;
};

const add = async (industryId, woId, d = {}, user) => {
  await ensureSchema();
  const wo = await _openWo(industryId, woId);
  const vendor = String(d.vendor_name || '').trim();
  if (!vendor) throw new Error('Vendor name is required');
  const qty = n(d.qty), rate = n(d.rate);
  const amount = n(d.amount) > 0 ? n(d.amount) : r2(qty * rate);
  if (!(amount > 0)) throw new Error('Enter the charge amount, or qty × rate');
  let opId = null;
  if (d.wo_operation_id) {
    const ok = (await pool.query('SELECT 1 FROM mfg_wo_operations WHERE id::text=$1 AND wo_id::text=$2 AND industry_id=$3', [String(d.wo_operation_id), String(woId), industryId])).rows[0];
    if (!ok) throw new Error('Selected stage does not belong to this Work Order');
    opId = String(d.wo_operation_id);
  }
  await pool.query(
    `INSERT INTO mfg_wo_jobwork (industry_id, wo_id, wo_operation_id, vendor_id, vendor_name, process, dc_no, qty, rate, amount, sent_date, received_date, status, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [industryId, String(woId), opId, d.vendor_id ? String(d.vendor_id) : null, vendor, d.process || null, d.dc_no || null,
     qty, rate, amount, d.sent_date || null, d.received_date || null, d.received_date ? 'received' : 'sent', d.notes || null, user?.id || null]);
  logActivity({ module: 'Manufacturing', action: `Job work added on ${wo.wo_number || `WO #${wo.id}`}`, detail: `${vendor} — ${amount}` });
  return list(industryId, woId);
};

const markReceived = async (industryId, jid, d = {}) => {
  await ensureSchema();
  const r = await pool.query(
    `UPDATE mfg_wo_jobwork SET status='received', received_date=COALESCE($3::date, CURRENT_DATE)
      WHERE id=$1 AND industry_id=$2 RETURNING wo_id`, [jid, industryId, d.received_date || null]);
  if (!r.rows[0]) throw new Error('Job work entry not found');
  return r.rows[0].wo_id;
};

const remove = async (industryId, jid) => {
  await ensureSchema();
  const row = (await pool.query('SELECT wo_id FROM mfg_wo_jobwork WHERE id=$1 AND industry_id=$2', [jid, industryId])).rows[0];
  if (!row) throw new Error('Job work entry not found');
  await _openWo(industryId, row.wo_id);
  await pool.query('DELETE FROM mfg_wo_jobwork WHERE id=$1 AND industry_id=$2', [jid, industryId]);
  return row.wo_id;
};

