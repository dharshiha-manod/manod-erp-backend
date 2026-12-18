/**
 * services/mfgEstimateService.js
 * Printing & Packaging — COSTING / ESTIMATE (per-carton rate).
 * Sheets come from the SAME maths the Job Order uses (calcSheets).
 * Tables self-heal on first use (no manual migration).
 */
const pool = require('../config/database');
const { logActivity } = require('./activityLogService');
const jobs = require('./mfgJobService');

const n = (v, d = 0) => (v === undefined || v === null || v === '' ? d : parseFloat(v));
const r2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;
const r4 = (v) => Math.round((v + Number.EPSILON) * 10000) / 10000;

const CATEGORIES = ['board', 'ink', 'coating', 'process', 'outsource', 'other'];
const BASES = ['per_board_sheet', 'per_sheet', 'per_1000_boxes', 'per_box', 'lump'];
const STATUSES = ['draft', 'sent', 'accepted', 'rejected', 'converted'];

let schemaPromise = null;
const ensureSchema = () => {
  if (schemaPromise) return schemaPromise;
  schemaPromise = pool.query(`
    CREATE TABLE IF NOT EXISTS mfg_estimates (
      id               SERIAL PRIMARY KEY,
      industry_id      INTEGER NOT NULL,
      est_no           VARCHAR(30) NOT NULL,
      customer_id      TEXT,
      customer_name    VARCHAR(200),
      job_name         VARCHAR(200) NOT NULL,
      product_id       TEXT,
      board_product_id TEXT,
      box_size         VARCHAR(100),
      colours          VARCHAR(100),
      finishing        VARCHAR(200),
      qty_boxes        NUMERIC(14,2) NOT NULL,
      ups              INTEGER NOT NULL DEFAULT 1,
      sheet_type       VARCHAR(10) NOT NULL DEFAULT 'full',
      wastage_pct      NUMERIC(6,2) NOT NULL DEFAULT 5,
      overhead_pct     NUMERIC(6,2) NOT NULL DEFAULT 0,
      margin_pct       NUMERIC(6,2) NOT NULL DEFAULT 0,
      status           VARCHAR(20) NOT NULL DEFAULT 'draft',
      valid_until      DATE,
      notes            TEXT,
      sheets_gross     NUMERIC(14,2) DEFAULT 0,
      total_cost       NUMERIC(14,2) DEFAULT 0,
      cost_per_box     NUMERIC(14,4) DEFAULT 0,
      rate_per_box     NUMERIC(14,4) DEFAULT 0,
      total_price      NUMERIC(14,2) DEFAULT 0,
      job_id           TEXT,
      created_by       TEXT,
      created_at       TIMESTAMP DEFAULT NOW(),
      updated_at       TIMESTAMP DEFAULT NOW(),
      UNIQUE (industry_id, est_no)
    );
    CREATE TABLE IF NOT EXISTS mfg_estimate_lines (
      id          SERIAL PRIMARY KEY,
      industry_id INTEGER NOT NULL,
      estimate_id INTEGER NOT NULL REFERENCES mfg_estimates(id) ON DELETE CASCADE,
      seq         INTEGER NOT NULL DEFAULT 0,
      category    VARCHAR(20) NOT NULL DEFAULT 'other',
      description VARCHAR(200) NOT NULL,
      basis       VARCHAR(20) NOT NULL DEFAULT 'lump',
      rate        NUMERIC(14,4) NOT NULL DEFAULT 0,
      qty         NUMERIC(16,4) NOT NULL DEFAULT 0,
      amount      NUMERIC(16,2) NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS mfg_rate_card (
      id          SERIAL PRIMARY KEY,
      industry_id INTEGER NOT NULL,
      name        VARCHAR(200) NOT NULL,
      category    VARCHAR(20) NOT NULL DEFAULT 'process',
      basis       VARCHAR(20) NOT NULL DEFAULT 'per_sheet',
      rate        NUMERIC(14,4) NOT NULL DEFAULT 0,
      UNIQUE (industry_id, name)
    );
    CREATE INDEX IF NOT EXISTS idx_mfg_est_ind   ON mfg_estimates(industry_id, status);
    CREATE INDEX IF NOT EXISTS idx_mfg_estl_est  ON mfg_estimate_lines(estimate_id);
  `).catch((e) => { schemaPromise = null; throw e; });
  return schemaPromise;
};

// ── PURE MATHS (exported for tests) ───────────────────────────────
const calcEstimate = ({ qty_boxes, ups, sheet_type, wastage_pct, overhead_pct, margin_pct, lines = [] }) => {
  const q = n(qty_boxes);
  const sh = jobs.calcSheets({ qty_boxes: q, ups, wastage_pct, sheet_type });
  const qtyFor = (basis) => {
    switch (basis) {
      case 'per_board_sheet': return sh.sheets_gross;      // board taken from stock (incl. wastage)
      case 'per_sheet':       return sh.printed_sheets;    // sheets that go through the press
      case 'per_1000_boxes':  return q / 1000;
      case 'per_box':         return q;
      default:                return 1;                    // lump
    }
  };
  const out = lines.map((l, i) => {
    const basis = BASES.includes(l.basis) ? l.basis : 'lump';
    const qty = r4(qtyFor(basis));
    return { ...l, seq: i, basis, rate: n(l.rate), qty, amount: r2(qty * n(l.rate)) };
  });
  const byCategory = {};
  out.forEach((l) => { byCategory[l.category] = r2((byCategory[l.category] || 0) + l.amount); });
  const subtotal = r2(out.reduce((a, l) => a + l.amount, 0));
  const overhead = r2(subtotal * n(overhead_pct) / 100);
  const total_cost = r2(subtotal + overhead);
  const cost_per_box = q > 0 ? r4(total_cost / q) : 0;
  const rate_per_box = r4(cost_per_box * (1 + n(margin_pct) / 100));   // margin is mark-up on cost
  const total_price = r2(rate_per_box * q);
  return {
    ...sh,
    lines: out, by_category: byCategory,
    subtotal, overhead, total_cost, cost_per_box,
    rate_per_box, rate_per_1000: r2(rate_per_box * 1000),
    total_price, profit: r2(total_price - total_cost),
    margin_on_price_pct: total_price > 0 ? r2((total_price - total_cost) / total_price * 100) : 0,
  };
};

// ── helpers ───────────────────────────────────────────────────────
const _validate = (d) => {
  if (!String(d.job_name || '').trim()) throw new Error('Job / carton name is required');
  if (!(n(d.qty_boxes) > 0)) throw new Error('Quantity must be greater than 0');
  if (!d.board_product_id && !(d.lines || []).some((l) => l.category === 'board'))
    throw new Error('Select the board, otherwise board cost is missing from the estimate.');
  if (!(n(d.ups, 1) >= 1)) throw new Error('Ups (boxes per sheet) must be at least 1');
  const w = n(d.wastage_pct, 5);
  if (w < 0 || w > 50) throw new Error('Wastage % must be between 0 and 50');
  if (n(d.overhead_pct) < 0 || n(d.overhead_pct) > 200) throw new Error('Overhead % must be between 0 and 200');
  if (n(d.margin_pct) < 0 || n(d.margin_pct) > 500) throw new Error('Margin % must be between 0 and 500');
  (d.lines || []).forEach((l, i) => {
    if (!String(l.description || '').trim()) throw new Error(`Line ${i + 1}: description is required`);
    if (n(l.rate) < 0) throw new Error(`Line ${i + 1}: rate cannot be negative`);
  });
};

const _clean = (d) => ({
  ...d,
  ups: Math.max(1, Math.floor(n(d.ups, 1))),
  wastage_pct: n(d.wastage_pct, 5),
  sheet_type: d.sheet_type === 'half' ? 'half' : 'full',
  lines: (d.lines || []).map((l) => ({
    category: CATEGORIES.includes(l.category) ? l.category : 'other',
    description: String(l.description || '').trim(), basis: l.basis, rate: n(l.rate), auto: !!l.auto,
  })),
});

// Board line comes from the board product (purchase price is per SHEET, same as stock) when the user has not typed one
const _withBoardLine = async (industryId, d) => {
  if (!d.board_product_id || d.lines.some((l) => l.category === 'board')) return d;
  const p = (await pool.query('SELECT name, purchase_price_exc_tax FROM products WHERE id=$1 AND industry_id=$2',
    [d.board_product_id, industryId])).rows[0];
  if (!p) return d;
  return { ...d, lines: [{ category: 'board', description: `Board — ${p.name}`, basis: 'per_board_sheet', rate: n(p.purchase_price_exc_tax), auto: true }, ...d.lines] };
};

const _nextNo = async (client, industryId) => {
  await client.query('SELECT pg_advisory_xact_lock($1, 7001)', [industryId]);
  const r = await client.query(
    `SELECT COALESCE(MAX(NULLIF(regexp_replace(est_no,'\\D','','g'),'')::int),0)+1 AS nx FROM mfg_estimates WHERE industry_id=$1`, [industryId]);
  return `EST-${String(r.rows[0].nx).padStart(4, '0')}`;
};

const _saveLines = async (client, industryId, estId, lines) => {
  await client.query('DELETE FROM mfg_estimate_lines WHERE estimate_id=$1 AND industry_id=$2', [estId, industryId]);
  for (const l of lines) {
    await client.query(
      `INSERT INTO mfg_estimate_lines (industry_id, estimate_id, seq, category, description, basis, rate, qty, amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [industryId, estId, l.seq, l.category, l.description, l.basis, l.rate, l.qty, l.amount]);
  }
};

// ── reads ─────────────────────────────────────────────────────────
const fetchEstimates = async (industryId) => {
  await ensureSchema();
  return (await pool.query('SELECT * FROM mfg_estimates WHERE industry_id=$1 ORDER BY created_at DESC', [industryId])).rows;
};

const fetchEstimate = async (industryId, id) => {
  await ensureSchema();
  const est = (await pool.query('SELECT * FROM mfg_estimates WHERE id=$1 AND industry_id=$2', [id, industryId])).rows[0];
  if (!est) throw new Error('Estimate not found');
  const lines = (await pool.query('SELECT * FROM mfg_estimate_lines WHERE estimate_id=$1 AND industry_id=$2 ORDER BY seq, id', [id, industryId])).rows;
  return { ...est, ...calcEstimate({ ...est, lines }) };
};

// live preview (nothing saved)
const preview = async (industryId, data = {}) => {
  await ensureSchema();
  const d = await _withBoardLine(industryId, _clean(data));
  return calcEstimate(d);
};

// ── create / update / delete ──────────────────────────────────────
const _write = async (client, industryId, d, calc, estId, userId) => {
  const vals = [d.customer_id || null, d.customer_name || null, String(d.job_name).trim(), d.product_id || null, d.board_product_id || null,
    d.box_size || null, d.colours || null, d.finishing || null, n(d.qty_boxes), d.ups, d.sheet_type, d.wastage_pct,
    n(d.overhead_pct), n(d.margin_pct), d.valid_until || null, d.notes || null,
    calc.sheets_gross, calc.total_cost, calc.cost_per_box, calc.rate_per_box, calc.total_price];
  if (estId) {
    await client.query(
      `UPDATE mfg_estimates SET customer_id=$1, customer_name=$2, job_name=$3, product_id=$4, board_product_id=$5, box_size=$6, colours=$7,
              finishing=$8, qty_boxes=$9, ups=$10, sheet_type=$11, wastage_pct=$12, overhead_pct=$13, margin_pct=$14, valid_until=$15, notes=$16,
              sheets_gross=$17, total_cost=$18, cost_per_box=$19, rate_per_box=$20, total_price=$21, updated_at=NOW()
        WHERE id=$22 AND industry_id=$23`, [...vals, estId, industryId]);
    return estId;
  }
  const estNo = await _nextNo(client, industryId);
  const r = await client.query(
    `INSERT INTO mfg_estimates (customer_id, customer_name, job_name, product_id, board_product_id, box_size, colours, finishing,
        qty_boxes, ups, sheet_type, wastage_pct, overhead_pct, margin_pct, valid_until, notes,
        sheets_gross, total_cost, cost_per_box, rate_per_box, total_price, industry_id, est_no, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24) RETURNING id`,
    [...vals, industryId, estNo, userId || null]);
  return r.rows[0].id;
};

const _save = async (industryId, data, estId, user) => {
  await ensureSchema();
  _validate(data);
  const d = await _withBoardLine(industryId, _clean(data));
  const calc = calcEstimate(d);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (estId) {
      const cur = (await client.query('SELECT status FROM mfg_estimates WHERE id=$1 AND industry_id=$2 FOR UPDATE', [estId, industryId])).rows[0];
      if (!cur) throw new Error('Estimate not found');
      if (cur.status === 'converted') throw new Error('This estimate is already converted to a job and cannot be edited.');
    }
    const id = await _write(client, industryId, d, calc, estId, user?.id);
    await _saveLines(client, industryId, id, calc.lines);
    await client.query('COMMIT');
    logActivity({ module: 'Manufacturing', action: `${estId ? 'Updated' : 'Created'} Estimate`, detail: `${d.job_name} × ${d.qty_boxes}` });
    return fetchEstimate(industryId, id);
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
};

const createEstimate = (industryId, data, user) => _save(industryId, data, null, user);
const updateEstimate = (industryId, id, data, user) => _save(industryId, data, id, user);

const deleteEstimate = async (industryId, id) => {
  await ensureSchema();
  const est = (await pool.query('SELECT status FROM mfg_estimates WHERE id=$1 AND industry_id=$2', [id, industryId])).rows[0];
  if (!est) throw new Error('Estimate not found');
  if (est.status === 'converted') throw new Error('A converted estimate is linked to a job and cannot be deleted.');
  await pool.query('DELETE FROM mfg_estimates WHERE id=$1 AND industry_id=$2', [id, industryId]);
  return { success: true };
};

const setStatus = async (industryId, id, status) => {
  await ensureSchema();
  if (!['draft', 'sent', 'accepted', 'rejected'].includes(status)) throw new Error('Status must be draft, sent, accepted or rejected.');
  const est = (await pool.query('SELECT status FROM mfg_estimates WHERE id=$1 AND industry_id=$2', [id, industryId])).rows[0];
  if (!est) throw new Error('Estimate not found');
  if (est.status === 'converted') throw new Error('Already converted to a job.');
  await pool.query('UPDATE mfg_estimates SET status=$1, updated_at=NOW() WHERE id=$2 AND industry_id=$3', [status, id, industryId]);
  return fetchEstimate(industryId, id);
};

// ── estimate → Job Order ──────────────────────────────────────────
const convertToJob = async (industryId, id, { routing_id, delivery_date, priority } = {}, user) => {
  await ensureSchema();
  await jobs.ensureJobSchema();
  const est = await fetchEstimate(industryId, id);
  if (est.status === 'converted' || est.job_id) throw new Error('This estimate is already converted to a job.');
  if (est.status === 'rejected') throw new Error('A rejected estimate cannot be converted.');
  if (!String(est.customer_name || '').trim()) throw new Error('Add the customer to this estimate before creating the job.');
  const prevStatus = est.status;
  // claim the estimate first so a double click can never create two jobs
  const claim = await pool.query(
    `UPDATE mfg_estimates SET status='converted', updated_at=NOW() WHERE id=$1 AND industry_id=$2 AND status<>'converted' RETURNING id`, [id, industryId]);
  if (!claim.rows[0]) throw new Error('This estimate is already converted to a job.');
  try {
    const job = await jobs.createJob(industryId, {
      job_name: est.job_name, customer_id: est.customer_id, customer_name: est.customer_name,
      box_size: est.box_size, colours: est.colours, finishing: est.finishing,
      product_id: est.product_id, board_product_id: est.board_product_id,
      qty_boxes: est.qty_boxes, ups: est.ups, sheet_type: est.sheet_type, wastage_pct: est.wastage_pct,
      routing_id: routing_id || null, delivery_date: delivery_date || null, priority: priority || 'medium',
      notes: `From estimate ${est.est_no}`,
    }, user);
    // snapshot of the non-material cost lines, so the job can charge the same process rates when it finishes
    const snap = est.lines
      .filter((l) => l.category !== 'board' && l.category !== 'outsource')
      .map((l) => ({ category: l.category, description: l.description, basis: l.basis, rate: n(l.rate), qty: n(l.qty) }));
    await pool.query(
      `UPDATE mfg_job_orders SET estimate_id=$1, est_cost_per_box=$2, est_total_cost=$3, est_lines=$4::jsonb, est_overhead_pct=$5 WHERE id=$6 AND industry_id=$7`,
      [String(id), est.cost_per_box, est.total_cost, JSON.stringify(snap), n(est.overhead_pct), job.id, industryId]);
    await pool.query('UPDATE mfg_estimates SET job_id=$1 WHERE id=$2 AND industry_id=$3', [String(job.id), id, industryId]);
    return jobs.fetchJobDetail(industryId, job.id);
  } catch (e) {
    await pool.query(`UPDATE mfg_estimates SET status=$3, updated_at=NOW() WHERE id=$1 AND industry_id=$2`, [id, industryId, prevStatus]);   // un-claim
    throw e;
  }
};

// ── rate card ─────────────────────────────────────────────────────
const fetchRateCard = async (industryId) => {
  await ensureSchema();
  return (await pool.query('SELECT * FROM mfg_rate_card WHERE industry_id=$1 ORDER BY category, name', [industryId])).rows;
};
const saveRate = async (industryId, d = {}) => {
  await ensureSchema();
  const name = String(d.name || '').trim();
  if (!name) throw new Error('Rate name is required');
  if (n(d.rate) < 0) throw new Error('Rate cannot be negative');
  const r = await pool.query(
    `INSERT INTO mfg_rate_card (industry_id, name, category, basis, rate) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (industry_id, name) DO UPDATE SET category=EXCLUDED.category, basis=EXCLUDED.basis, rate=EXCLUDED.rate RETURNING *`,
    [industryId, name, CATEGORIES.includes(d.category) ? d.category : 'process', BASES.includes(d.basis) ? d.basis : 'per_sheet', n(d.rate)]);
  return r.rows[0];
};
const deleteRate = async (industryId, id) => {
  await ensureSchema();
  await pool.query('DELETE FROM mfg_rate_card WHERE id=$1 AND industry_id=$2', [id, industryId]);
  return { success: true };
};

module.exports = {
  ensureSchema, calcEstimate, CATEGORIES, BASES, STATUSES,
  fetchEstimates, fetchEstimate, preview, createEstimate, updateEstimate, deleteEstimate, setStatus, convertToJob,
  fetchRateCard, saveRate, deleteRate,
};