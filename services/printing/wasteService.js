/**
 * services/printing/wasteService.js
 * Printing & Packaging — waste paper / trim recovery on a Work Order.
 * kg + rate/kg (or amount). Total is CREDITED against FG cost when finished goods are posted.
 * Table self-heals. No rows => zero effect on any other industry.
 */
const pool = require('../../config/database');
const { logActivity } = require('../activityLogService');

const n = (v, d = 0) => (v === undefined || v === null || v === '' ? d : parseFloat(v));
const r2 = (v) => Math.round(v * 100) / 100;
const KINDS = ['trim', 'reject', 'makeready', 'other'];

let ready = false;
const ensureSchema = async () => {
  if (ready) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mfg_wo_waste (
      id          SERIAL PRIMARY KEY,
      industry_id INTEGER NOT NULL,
      wo_id       TEXT NOT NULL,
      kind        VARCHAR(20) NOT NULL DEFAULT 'trim',   -- trim | reject | makeready | other
      kg          NUMERIC(14,3) NOT NULL DEFAULT 0,
      rate        NUMERIC(14,4) NOT NULL DEFAULT 0,      -- per kg
      amount      NUMERIC(14,2) NOT NULL DEFAULT 0,      -- recovery value (credit)
      buyer       VARCHAR(200),
      notes       TEXT,
      created_by  TEXT,
      created_at  TIMESTAMP DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_mfg_waste_wo ON mfg_wo_waste(industry_id, wo_id);
  `);
  ready = true;
};

const list = async (industryId, woId) => {
  await ensureSchema();
  return (await pool.query('SELECT * FROM mfg_wo_waste WHERE industry_id=$1 AND wo_id=$2 ORDER BY id', [industryId, String(woId)])).rows;
};

// Used inside the FG-posting transaction
const total = async (client, industryId, woId) => {
  await ensureSchema();
  const r = await client.query('SELECT COALESCE(SUM(amount),0) AS t FROM mfg_wo_waste WHERE industry_id=$1 AND wo_id=$2', [industryId, String(woId)]);
  return n(r.rows[0].t);
};

const _openWo = async (industryId, woId) => {
  const wo = (await pool.query('SELECT id, wo_number, status, fg_posted_at FROM mfg_work_orders WHERE id::text=$1 AND industry_id=$2', [String(woId), industryId])).rows[0];
  if (!wo) throw new Error('Work order not found');
  if (wo.fg_posted_at || ['completed', 'cancelled'].includes(wo.status)) throw new Error('This Work Order is closed — waste entries cannot be changed.');
  return wo;
};

const add = async (industryId, woId, d = {}, user) => {
  await ensureSchema();
  const wo = await _openWo(industryId, woId);
  const kg = n(d.kg), rate = n(d.rate);
  if (!(kg > 0)) throw new Error('Enter the waste weight in Kg');
  const amount = n(d.amount) > 0 ? n(d.amount) : r2(kg * rate);
  await pool.query(
    `INSERT INTO mfg_wo_waste (industry_id, wo_id, kind, kg, rate, amount, buyer, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [industryId, String(woId), KINDS.includes(d.kind) ? d.kind : 'trim', kg, rate, amount, d.buyer || null, d.notes || null, user?.id || null]);
  logActivity({ module: 'Manufacturing', action: `Waste recorded on ${wo.wo_number || `WO #${wo.id}`}`, detail: `${kg} kg — ${amount}` });
  return list(industryId, woId);
};

const remove = async (industryId, wid) => {
  await ensureSchema();
  const row = (await pool.query('SELECT wo_id FROM mfg_wo_waste WHERE id=$1 AND industry_id=$2', [wid, industryId])).rows[0];
  if (!row) throw new Error('Waste entry not found');
  await _openWo(industryId, row.wo_id);
  await pool.query('DELETE FROM mfg_wo_waste WHERE id=$1 AND industry_id=$2', [wid, industryId]);
  return row.wo_id;
};

module.exports = { list, total, add, remove };