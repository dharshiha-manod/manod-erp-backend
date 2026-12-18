/**
 * services/mfgJobService.js
 * ─────────────────────────────────────────────────────────────────
 * Printing & Packaging — JOB ORDERS + DESIGN APPROVAL.
 *
 *   Job (design) → Sent to customer → Approved / Revision
 *        → APPROVED  →  Release to production (routed Work Order)
 *
 * GATE: a routed Work Order can only be created from an APPROVED job.
 * Sits on top of the existing engine (mfgStageService) — nothing there
 * is bypassed. Tables self-heal on first use (no manual migration).
 *
 * PLANNING  boxes ÷ ups = sheets ; sheets × (1 + wastage%) = sheets to issue
 *           stock is kept in SHEETS (see lib/packQty on the frontend)
 * ─────────────────────────────────────────────────────────────────
 */
const pool = require('../config/database');
const { logActivity } = require('./activityLogService');
const stage = require('./mfgStageService');
const { sheetsToBundles } = require('./printing/bundleUtils');   // Printing only

const n = (v, d = 0) => (v === undefined || v === null || v === '' ? d : parseFloat(v));
const r2 = (v) => Math.round(v * 100) / 100;

// Extra materials (plates, ink, varnish, film…) → [{product_id, qty, unit}]. Board is excluded (handled separately).
const cleanExtras = (list, boardId) => {
  const seen = new Set(), out = [];
  for (const x of Array.isArray(list) ? list : []) {
    const pid = String(x?.product_id || '').trim(), q = n(x?.qty);
    if (!pid || !(q > 0) || pid === String(boardId || '') || seen.has(pid)) continue;
    seen.add(pid);
    out.push({ product_id: pid, qty: q, unit: String(x?.unit || 'Nos').slice(0, 20) });
  }
  return out;
};

// ── schema (self-healing) ─────────────────────────────────────────
let schemaPromise = null;
const ensureJobSchema = () => {
  if (schemaPromise) return schemaPromise;
  schemaPromise = pool.query(`
    CREATE TABLE IF NOT EXISTS mfg_job_orders (
      id               SERIAL PRIMARY KEY,
      industry_id      INTEGER NOT NULL,
      job_no           VARCHAR(30) NOT NULL,
      job_name         VARCHAR(200) NOT NULL,
      customer_id      TEXT,
      customer_name    VARCHAR(200),
      box_size         VARCHAR(100),
      colours          VARCHAR(100),
      finishing        VARCHAR(200),
      product_id       TEXT,
      board_product_id TEXT,
      qty_boxes        NUMERIC(14,2) NOT NULL,
      ups              INTEGER NOT NULL DEFAULT 1,
      wastage_pct      NUMERIC(6,2) NOT NULL DEFAULT 5,
      routing_id       TEXT,
      delivery_date    DATE,
      priority         VARCHAR(20) DEFAULT 'medium',
      status           VARCHAR(30) NOT NULL DEFAULT 'design',
      approved_at      TIMESTAMP,
      wo_id            TEXT,
      wo_number        VARCHAR(40),
      notes            TEXT,
      created_by       TEXT,
      created_at       TIMESTAMP DEFAULT NOW(),
      updated_at       TIMESTAMP DEFAULT NOW(),
      UNIQUE (industry_id, job_no)
    );
    CREATE TABLE IF NOT EXISTS mfg_job_designs (
      id             SERIAL PRIMARY KEY,
      industry_id    INTEGER NOT NULL,
      job_id         INTEGER NOT NULL REFERENCES mfg_job_orders(id) ON DELETE CASCADE,
      version        INTEGER NOT NULL,
      file_name      VARCHAR(255),
      file_url       TEXT,
      notes          TEXT,
      status         VARCHAR(20) NOT NULL DEFAULT 'draft',   -- draft|sent|approved|revision|superseded
      sent_at        TIMESTAMP,
      decided_at     TIMESTAMP,
      approved_by    VARCHAR(200),                           -- person at the customer who approved
      channel        VARCHAR(40),                            -- whatsapp|email|phone|signed_proof|in_person
      remarks        TEXT,
      logged_by_name VARCHAR(200),
      created_by     TEXT,
      created_at     TIMESTAMP DEFAULT NOW(),
      UNIQUE (job_id, version)
    );
    CREATE TABLE IF NOT EXISTS mfg_job_events (
      id          SERIAL PRIMARY KEY,
      industry_id INTEGER NOT NULL,
      job_id      INTEGER NOT NULL REFERENCES mfg_job_orders(id) ON DELETE CASCADE,
      event       VARCHAR(40) NOT NULL,
      detail      TEXT,
      user_name   VARCHAR(200),
      created_at  TIMESTAMP DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_mfg_jobs_ind    ON mfg_job_orders(industry_id, status);
    CREATE INDEX IF NOT EXISTS idx_mfg_designs_job ON mfg_job_designs(job_id);
    CREATE INDEX IF NOT EXISTS idx_mfg_events_job  ON mfg_job_events(job_id);
    ALTER TABLE mfg_work_orders ADD COLUMN IF NOT EXISTS job_id TEXT;
        ALTER TABLE mfg_job_orders  ADD COLUMN IF NOT EXISTS sheet_type VARCHAR(10) NOT NULL DEFAULT 'full';   -- full | half (full sheet cut into 2 at the Cutting stage)
    ALTER TABLE mfg_job_orders  ADD COLUMN IF NOT EXISTS estimate_id       TEXT;            -- estimate this job was created from
    ALTER TABLE mfg_job_orders  ADD COLUMN IF NOT EXISTS est_cost_per_box  NUMERIC(14,4);   -- estimated cost per carton (for estimate vs actual)
    ALTER TABLE mfg_job_orders  ADD COLUMN IF NOT EXISTS est_total_cost    NUMERIC(14,2);
    ALTER TABLE mfg_job_orders  ADD COLUMN IF NOT EXISTS extra_materials   JSONB NOT NULL DEFAULT '[]'::jsonb;   -- plates / ink / film: [{product_id, qty, unit}]
    ALTER TABLE mfg_job_orders  ADD COLUMN IF NOT EXISTS est_lines         JSONB NOT NULL DEFAULT '[]'::jsonb;   -- process cost lines copied from the estimate
    ALTER TABLE mfg_job_orders  ADD COLUMN IF NOT EXISTS est_overhead_pct  NUMERIC(6,2) NOT NULL DEFAULT 0;
  `).catch((e) => { schemaPromise = null; throw e; });
  return schemaPromise;
};

// ── helpers ───────────────────────────────────────────────────────
const _userName = async (client, userId) => {
  if (!userId) return null;
  try { return (await client.query('SELECT full_name FROM users WHERE id=$1', [userId])).rows[0]?.full_name || null; }
  catch { return null; }
};
const _event = (client, industryId, jobId, event, detail, userName) =>
  client.query(
    'INSERT INTO mfg_job_events (industry_id, job_id, event, detail, user_name) VALUES ($1,$2,$3,$4,$5)',
    [industryId, jobId, event, detail || null, userName || null]);

const _nextJobNo = async (client, industryId) => {
  await client.query('SELECT pg_advisory_xact_lock($1, 7002)', [industryId]);   // two users creating together can never get the same job no
  const r = await client.query(
    `SELECT COALESCE(MAX(NULLIF(regexp_replace(job_no,'\\D','','g'),'')::int),0)+1 AS nx
       FROM mfg_job_orders WHERE industry_id=$1`, [industryId]);
  return `JOB-${String(r.rows[0].nx).padStart(4, '0')}`;
};

const _lockJob = async (client, industryId, id) => {
  const r = await client.query('SELECT * FROM mfg_job_orders WHERE id=$1 AND industry_id=$2 FOR UPDATE', [id, industryId]);
  if (!r.rows[0]) throw new Error('Job order not found');
  return r.rows[0];
};

// ── planning ──────────────────────────────────────────────────────
// Pure maths (exported for tests)
// sheets_* are always FULL BOARD SHEETS (what comes out of stock).
// Half-sheet job: ups = boxes per HALF sheet; each full sheet is cut into 2 at the Cutting stage.
const calcSheets = ({ qty_boxes, ups, wastage_pct, sheet_type }) => {
  const q = n(qty_boxes), u = Math.max(1, Math.floor(n(ups, 1))), w = n(wastage_pct);
  const half = sheet_type === 'half';
  if (!(q > 0)) return { sheets_net: 0, sheets_gross: 0, wastage_sheets: 0, printed_sheets: 0, sheet_type: half ? 'half' : 'full' };
  const netP = Math.ceil(q / u);                              // sheets that go through the press
  const grossP = Math.ceil(netP * (1 + w / 100));
  if (!half) return { sheets_net: netP, sheets_gross: grossP, wastage_sheets: grossP - netP, printed_sheets: grossP, sheet_type: 'full' };
  const net = Math.ceil(netP / 2), gross = Math.ceil(grossP / 2);
  return { sheets_net: net, sheets_gross: gross, wastage_sheets: gross - net, printed_sheets: grossP, sheet_type: 'half' };
};

// "3 Grs 93 Sheet" — same style Tally shows
const packText = (total, per, label) => {
  const t = Math.round(n(total));
  if (!(per > 0)) return `${t} Sheet`;
  const p = Math.floor(t / per), l = t - p * per, parts = [];
  if (p || !l) parts.push(`${p} ${label || 'Pkt'}`);
  if (l) parts.push(`${l} Sheet`);
  return parts.join(' ');
};

const plan = async (industryId, data = {}) => {
  const base = calcSheets(data);
  const out = {
    ...base, board: null, packs: null, kg: null,
    bundles: null, loose_sheets: null, bundle_label: null,
    stock_sheets: null, shortfall_sheets: null,
  };
  if (data.board_product_id && base.sheets_gross > 0) {
    const p = (await pool.query(
      'SELECT id, name, current_stock, custom_fields FROM products WHERE id=$1 AND industry_id=$2',
      [data.board_product_id, industryId])).rows[0];
    if (p) {
      const cf = p.custom_fields || {};
      const packSheets = n(cf.pack_sheets), packKg = n(cf.pack_kg);
      out.board = p.name;
      out.stock_sheets = n(p.current_stock);
      out.shortfall_sheets = Math.max(0, base.sheets_gross - out.stock_sheets);
      if (packSheets > 0) {
        out.packs = r2(base.sheets_gross / packSheets);
        const split = sheetsToBundles(base.sheets_gross, packSheets);
        out.bundles = split.bundles;
        out.loose_sheets = split.loose;
        out.pack_label = cf.pack_label || 'Pkt';
        out.bundle_label = packText(base.sheets_gross, packSheets, out.pack_label);   // e.g. "10 Grs 94 Sheet"
        if (packKg > 0) out.kg = r2(base.sheets_gross * packKg / packSheets);
      }
    }
  }
  return out;
};

// ── reads ─────────────────────────────────────────────────────────
const _syncCompleted = (industryId) => pool.query(
  `UPDATE mfg_job_orders j SET status='completed', updated_at=NOW()
     FROM mfg_work_orders w
    WHERE j.industry_id=$1 AND j.status='in_progress' AND w.id::text=j.wo_id AND w.status='completed'`, [industryId]);

const fetchJobs = async (industryId) => {
  await ensureJobSchema();
  await _syncCompleted(industryId).catch(() => {});
  const r = await pool.query(
    `SELECT j.*,
            (SELECT version FROM mfg_job_designs d WHERE d.job_id=j.id ORDER BY version DESC LIMIT 1) AS latest_version,
            (SELECT status  FROM mfg_job_designs d WHERE d.job_id=j.id ORDER BY version DESC LIMIT 1) AS latest_design_status
       FROM mfg_job_orders j WHERE j.industry_id=$1 ORDER BY j.created_at DESC`, [industryId]);
  return r.rows;
};

const fetchJobDetail = async (industryId, id) => {
  await ensureJobSchema();
  await _syncCompleted(industryId).catch(() => {});
  const job = (await pool.query('SELECT * FROM mfg_job_orders WHERE id=$1 AND industry_id=$2', [id, industryId])).rows[0];
  if (!job) throw new Error('Job order not found');
  const [designs, events, pl] = await Promise.all([
    pool.query('SELECT * FROM mfg_job_designs WHERE job_id=$1 ORDER BY version DESC', [id]),
    pool.query('SELECT * FROM mfg_job_events WHERE job_id=$1 ORDER BY created_at DESC, id DESC', [id]),
    plan(industryId, job),
  ]);

  // Approval summary: only exists once a design version is approved
  const ad = designs.rows.find((d) => d.status === 'approved') || null;
  const approval_summary = ad ? {
    job_no: job.job_no,
    job_name: job.job_name,
    customer_name: job.customer_name,
    design_version: ad.version,
    design_file: ad.file_name,
    approved_by: ad.approved_by,
    channel: ad.channel,
    approved_at: ad.decided_at || job.approved_at,
    recorded_by: ad.logged_by_name,
    board: pl.board,
    sheets_to_issue: pl.sheets_gross,
    bundles: pl.bundles,
    loose_sheets: pl.loose_sheets,
    bundle_label: pl.bundle_label,
    kg: pl.kg,
  } : null;

    // estimate vs actual (actual exists only after finished goods are posted)
  let cost_variance = null;
  if (job.est_total_cost != null) {
    const w = job.wo_id ? (await pool.query('SELECT actual_cost, fg_posted_qty FROM mfg_work_orders WHERE id::text=$1 AND industry_id=$2', [job.wo_id, industryId])).rows[0] : null;
    const done = !!(w && w.actual_cost != null && n(w.fg_posted_qty) > 0);
    cost_variance = {
      est_total: n(job.est_total_cost), est_per_box: n(job.est_cost_per_box),
      actual_total: done ? n(w.actual_cost) : null,
      actual_per_box: done ? r2(n(w.actual_cost) / n(w.fg_posted_qty)) : null,
      diff_total: done ? r2(n(w.actual_cost) - n(job.est_total_cost)) : null,
    };
  }

  return { ...job, designs: designs.rows, events: events.rows, plan: pl, approval_summary, cost_variance };
};

// ── create / update ───────────────────────────────────────────────
const _validate = (d) => {
  if (!String(d.job_name || '').trim()) throw new Error('Job name is required');
  if (!String(d.customer_name || '').trim()) throw new Error('Customer is required');
  if (!(n(d.qty_boxes) > 0)) throw new Error('Quantity must be greater than 0');
  if (!(n(d.ups, 1) >= 1)) throw new Error('Ups (boxes per sheet) must be at least 1');
  const w = n(d.wastage_pct);
  if (w < 0 || w > 50) throw new Error('Wastage % must be between 0 and 50');
};

const createJob = async (industryId, d, user) => {
  await ensureJobSchema();
  _validate(d);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const uname = await _userName(client, user?.id);
    const jobNo = await _nextJobNo(client, industryId);
    const r = await client.query(
      `INSERT INTO mfg_job_orders
        (industry_id, job_no, job_name, customer_id, customer_name, box_size, colours, finishing,
         product_id, board_product_id, qty_boxes, ups, wastage_pct, routing_id, delivery_date, priority, notes, created_by, sheet_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *`,
      [industryId, jobNo, String(d.job_name).trim(), d.customer_id || null, d.customer_name || null,
       d.box_size || null, d.colours || null, d.finishing || null, d.product_id || null, d.board_product_id || null,
       n(d.qty_boxes), Math.floor(n(d.ups, 1)), n(d.wastage_pct, 5), d.routing_id || null,
       d.delivery_date || null, d.priority || 'medium', d.notes || null, user?.id || null, d.sheet_type === 'half' ? 'half' : 'full']);
    await _event(client, industryId, r.rows[0].id, 'CREATED', `${jobNo} created`, uname);
    await client.query('UPDATE mfg_job_orders SET extra_materials=$1::jsonb WHERE id=$2',
      [JSON.stringify(cleanExtras(d.extra_materials, d.board_product_id)), r.rows[0].id]);
    await client.query('COMMIT');
    logActivity({ module: 'Manufacturing', action: `Created Job Order ${jobNo}`, detail: `${r.rows[0].job_name} × ${r.rows[0].qty_boxes}` });
    return fetchJobDetail(industryId, r.rows[0].id);
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
};

const updateJob = async (industryId, id, d, user) => {
  await ensureJobSchema();
  _validate(d);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const job = await _lockJob(client, industryId, id);
    if (['in_progress', 'completed', 'cancelled'].includes(job.status))
      throw new Error(`A job that is ${job.status.replace('_', ' ')} cannot be edited.`);
    const uname = await _userName(client, user?.id);
    // Changing the box/print spec after approval would invalidate the approved artwork.
    const specChanged = job.status === 'approved' && (
      n(d.ups, 1) !== n(job.ups) || String(d.box_size || '') !== String(job.box_size || '') ||
      String(d.colours || '') !== String(job.colours || '') || String(d.finishing || '') !== String(job.finishing || '') ||
      (d.sheet_type === 'half' ? 'half' : 'full') !== (job.sheet_type || 'full'));
    if (specChanged) throw new Error('Box size / colours / finishing / ups cannot be changed after approval. Request a revision first.');
    await client.query(
      `UPDATE mfg_job_orders SET job_name=$1, customer_id=$2, customer_name=$3, box_size=$4, colours=$5, finishing=$6,
              product_id=$7, board_product_id=$8, qty_boxes=$9, ups=$10, wastage_pct=$11, routing_id=$12,
              delivery_date=$13, priority=$14, notes=$15, sheet_type=$16, updated_at=NOW()
        WHERE id=$17 AND industry_id=$18`,
      [String(d.job_name).trim(), d.customer_id || null, d.customer_name || null, d.box_size || null, d.colours || null,
       d.finishing || null, d.product_id || null, d.board_product_id || null, n(d.qty_boxes), Math.floor(n(d.ups, 1)),
       n(d.wastage_pct, 5), d.routing_id || null, d.delivery_date || null, d.priority || 'medium', d.notes || null,
       d.sheet_type === 'half' ? 'half' : 'full', id, industryId]);
      await _event(client, industryId, id, 'EDITED', 'Job details updated', uname);
    if (Array.isArray(d.extra_materials)) await client.query(
      'UPDATE mfg_job_orders SET extra_materials=$1::jsonb WHERE id=$2 AND industry_id=$3',
      [JSON.stringify(cleanExtras(d.extra_materials, d.board_product_id)), id, industryId]);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  return fetchJobDetail(industryId, id);
};

const cancelJob = async (industryId, id, { reason } = {}, user) => {
  await ensureJobSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const job = await _lockJob(client, industryId, id);
    if (['in_progress', 'completed'].includes(job.status)) throw new Error('A job already in production cannot be cancelled here — cancel its Work Order.');
    if (job.status === 'cancelled') throw new Error('Job is already cancelled.');
    await client.query(`UPDATE mfg_job_orders SET status='cancelled', updated_at=NOW() WHERE id=$1`, [id]);
    await _event(client, industryId, id, 'CANCELLED', reason || null, await _userName(client, user?.id));
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  return fetchJobDetail(industryId, id);
};

// ── design versions + approval ────────────────────────────────────
const addDesign = async (industryId, id, { file_name, file_url, notes } = {}, user) => {
  await ensureJobSchema();
  if (!file_url && !String(notes || '').trim()) throw new Error('Attach the artwork file (or add a note) for the new design version.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const job = await _lockJob(client, industryId, id);
    if (['in_progress', 'completed', 'cancelled'].includes(job.status)) throw new Error(`Design cannot be changed — job is ${job.status.replace('_', ' ')}.`);
    const uname = await _userName(client, user?.id);
    const v = (await client.query('SELECT COALESCE(MAX(version),0)+1 AS v FROM mfg_job_designs WHERE job_id=$1', [id])).rows[0].v;
    // Any earlier version that was not approved is now superseded; an approved one being replaced is too.
    await client.query(`UPDATE mfg_job_designs SET status='superseded' WHERE job_id=$1 AND status IN ('draft','sent','revision','approved')`, [id]);
    await client.query(
      `INSERT INTO mfg_job_designs (industry_id, job_id, version, file_name, file_url, notes, status, created_by, logged_by_name)
       VALUES ($1,$2,$3,$4,$5,$6,'draft',$7,$8)`,
      [industryId, id, v, file_name || null, file_url || null, notes || null, user?.id || null, uname]);
    await client.query(`UPDATE mfg_job_orders SET status='design', approved_at=NULL, updated_at=NOW() WHERE id=$1`, [id]);
    await _event(client, industryId, id, 'DESIGN_ADDED', `Design v${v}${file_name ? ` — ${file_name}` : ''}`, uname);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  return fetchJobDetail(industryId, id);
};

const sendForApproval = async (industryId, id, user) => {
  await ensureJobSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const job = await _lockJob(client, industryId, id);
    if (!['design', 'revision'].includes(job.status)) throw new Error('Only a job in the design stage can be sent for approval.');
    const d = (await client.query(`SELECT * FROM mfg_job_designs WHERE job_id=$1 AND status='draft' ORDER BY version DESC LIMIT 1`, [id])).rows[0];
    if (!d) throw new Error('Add a design version first.');
    if (!d.file_url) throw new Error('Attach the artwork file to this design version before sending it to the customer.');
    const uname = await _userName(client, user?.id);
    await client.query(`UPDATE mfg_job_designs SET status='sent', sent_at=NOW() WHERE id=$1`, [d.id]);
    await client.query(`UPDATE mfg_job_orders SET status='awaiting_approval', updated_at=NOW() WHERE id=$1`, [id]);
    await _event(client, industryId, id, 'SENT', `Design v${d.version} sent to customer for approval`, uname);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  return fetchJobDetail(industryId, id);
};

// decision = 'approved' | 'revision'  (recorded by staff on the customer's behalf)
const decideDesign = async (industryId, id, { decision, approved_by, channel, remarks } = {}, user) => {
  await ensureJobSchema();
  if (!['approved', 'revision'].includes(decision)) throw new Error("Decision must be 'approved' or 'revision'.");
  if (decision === 'revision' && !String(remarks || '').trim()) throw new Error('Enter what the customer wants changed.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const job = await _lockJob(client, industryId, id);
    if (job.status !== 'awaiting_approval') throw new Error('This job is not waiting for approval.');
    const d = (await client.query(`SELECT * FROM mfg_job_designs WHERE job_id=$1 AND status='sent' ORDER BY version DESC LIMIT 1`, [id])).rows[0];
    if (!d) throw new Error('No design version is awaiting approval.');
    const uname = await _userName(client, user?.id);
    // Simple flow: the admin who clicks Approve is the approver unless a customer contact is typed in
    const approver = String(approved_by || '').trim() || uname || 'Admin';
    await client.query(
      `UPDATE mfg_job_designs SET status=$1, decided_at=NOW(), approved_by=$2, channel=$3, remarks=$4, logged_by_name=$5 WHERE id=$6`,
      [decision, decision === 'approved' ? approver : null, channel || null, remarks || null, uname, d.id]);
    await client.query(
      `UPDATE mfg_job_orders SET status=$1, approved_at=${decision === 'approved' ? 'NOW()' : 'NULL'}, updated_at=NOW() WHERE id=$2`,
      [decision === 'approved' ? 'approved' : 'revision', id]);
    await _event(client, industryId, id, decision === 'approved' ? 'APPROVED' : 'REVISION',
      decision === 'approved'
        ? `Design v${d.version} approved by ${approver}${channel ? ` via ${channel}` : ''}`
        : `Design v${d.version}: revision requested — ${remarks}`, uname);
    await client.query('COMMIT');
    logActivity({ module: 'Manufacturing', action: `Job ${job.job_no} design v${d.version} ${decision}`, detail: (decision === 'approved' ? approver : remarks) || '' });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  return fetchJobDetail(industryId, id);
};

// ── release to production (the gate) ──────────────────────────────
const release = async (industryId, id, { routing_id } = {}, user) => {
  await ensureJobSchema();
  const job = (await pool.query('SELECT * FROM mfg_job_orders WHERE id=$1 AND industry_id=$2', [id, industryId])).rows[0];
  if (!job) throw new Error('Job order not found');
  if (job.status !== 'approved') throw new Error('Production cannot start — the design is not approved yet.');
  const ok = (await pool.query(`SELECT 1 FROM mfg_job_designs WHERE job_id=$1 AND status='approved' LIMIT 1`, [id])).rows[0];
  if (!ok) throw new Error('No approved design version found for this job.');
  const routingId = routing_id || job.routing_id;
  if (!routingId) throw new Error('Select a routing (production stages) for this job.');
  if (!job.product_id) throw new Error('Select the finished box product on the job (create it under Products if it does not exist).');
  if (!job.board_product_id) throw new Error('Select the board (raw material) for this job.');

  // Boxes-per-sheet only works if the routing has a Die Punching stage to apply it to
  if (n(job.ups, 1) > 1) {
    const hasDie = (await pool.query(
      `SELECT 1 FROM mfg_routing_steps s JOIN mfg_operations o ON o.id=s.operation_id
        WHERE s.routing_id=$1 AND s.industry_id=$2 AND o.code='DIE' LIMIT 1`, [routingId, industryId])).rows[0];
    if (!hasDie) throw new Error(`This job has ${job.ups} ups per sheet, so the routing must include Die Punching. Pick a routing with a die stage.`);
  }

  // Half-sheet job: the routing must START with Cutting (1 full sheet -> 2 half sheets)
  const isHalf = job.sheet_type === 'half';
  if (isHalf) {
    const hasCut = (await pool.query(
      `SELECT 1 FROM mfg_routing_steps s JOIN mfg_operations o ON o.id=s.operation_id
        WHERE s.routing_id=$1 AND s.industry_id=$2 AND o.code='CUT' LIMIT 1`, [routingId, industryId])).rows[0];
    if (!hasCut) throw new Error('This job uses HALF sheets, so the routing must include the Cutting stage. Pick a routing that starts with Cutting.');
  }

  const pl = calcSheets(job);
  // Idempotent: if an earlier release created the Work Order but did not finish, reuse it
  const prior = (await pool.query('SELECT id, wo_number FROM mfg_work_orders WHERE job_id=$1 AND industry_id=$2 LIMIT 1', [String(id), industryId])).rows[0];
  const wo = prior || await stage.createRoutedWorkOrder(industryId, {
    product_id: job.product_id,
    product_name: `${job.job_name}${job.customer_name ? ` — ${job.customer_name}` : ''}`,
    quantity: n(job.qty_boxes),
    unit: 'pcs',
    routing_id: routingId,
    uom_overrides: { DIE: Math.max(1, Math.floor(n(job.ups, 1))), ...(isHalf ? { CUT: 2 } : {}) },   // boxes per sheet for THIS job; Cutting: 1 full sheet -> 2 halves
    priority: job.priority || 'medium',
    end_date: job.delivery_date || null,
    notes: `Job ${job.job_no}`,
  }, user);
  const woId = wo?.id ?? wo?.work_order?.id;
  if (!woId) throw new Error('Work order was created but its id could not be read.');
  if (!prior) await pool.query('UPDATE mfg_work_orders SET job_id=$1 WHERE id=$2 AND industry_id=$3', [String(id), woId, industryId]);   // link immediately

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const uname = await _userName(client, user?.id);
    await client.query('UPDATE mfg_work_orders SET job_id=$1 WHERE id=$2 AND industry_id=$3', [String(id), woId, industryId]);
    // Board to be issued = sheets incl. wastage (stock is in sheets)
    const bp = (await client.query('SELECT name, purchase_price_exc_tax FROM products WHERE id=$1 AND industry_id=$2', [job.board_product_id, industryId])).rows[0];
    await client.query(
      `INSERT INTO mfg_wo_materials (industry_id, wo_id, product_id, item_name, unit, planned_qty, unit_cost)
       VALUES ($1,$2,$3,$4,'sheet',$5,$6) ON CONFLICT (wo_id, product_id) DO NOTHING`,
      [industryId, woId, job.board_product_id, bp?.name || 'Board', pl.sheets_gross, n(bp?.purchase_price_exc_tax)]);   // cost per sheet → planned material cost shows from release
    // Extra materials (plates, ink, film…) → same WO material list, so they are issued and costed too
    for (const x of cleanExtras(job.extra_materials, job.board_product_id)) {
      const xp = (await client.query('SELECT name, purchase_price_exc_tax FROM products WHERE id::text=$1 AND industry_id=$2', [x.product_id, industryId])).rows[0];
      if (!xp) continue;
      await client.query(
        `INSERT INTO mfg_wo_materials (industry_id, wo_id, product_id, item_name, unit, planned_qty, unit_cost)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (wo_id, product_id) DO NOTHING`,
        [industryId, woId, x.product_id, xp.name, x.unit, x.qty, n(xp.purchase_price_exc_tax)]);
    }
    await client.query(
      `UPDATE mfg_job_orders SET status='in_progress', wo_id=$1, wo_number=$2, routing_id=$3, updated_at=NOW() WHERE id=$4`,
      [String(woId), wo.wo_number || null, routingId, id]);
    await _event(client, industryId, id, 'RELEASED', `Released to production as ${wo.wo_number || `WO #${woId}`} — ${pl.sheets_gross} sheets planned`, uname);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  // planned time + expected wastage per stage (never blocks the release)
  try { await require('./mfgPlanService').buildPlan(industryId, woId); } catch (e) { console.error('Stage plan not built:', e.message); }
  logActivity({ module: 'Manufacturing', action: `Job ${job.job_no} released to production`, detail: wo.wo_number || '' });
  return fetchJobDetail(industryId, id);
};

// ── artwork file access (signed, short-lived link) ────────────────
// Files in /uploads/job-designs are NOT served publicly any more. A logged-in user with
// permission asks for a link; the link works for 10 minutes and only for that design.
const crypto = require('crypto');
const path = require('path');
const DESIGN_DIR = path.join(__dirname, '..', 'uploads', 'job-designs');
const LINK_TTL_MS = 10 * 60 * 1000;
const _sig = (designId, exp) =>
  crypto.createHmac('sha256', process.env.JWT_SECRET || 'dev-secret').update(`job-design:${designId}:${exp}`).digest('hex');

const designLink = async (industryId, designId) => {
  await ensureJobSchema();
  const d = (await pool.query('SELECT id, file_url FROM mfg_job_designs WHERE id=$1 AND industry_id=$2', [designId, industryId])).rows[0];
  if (!d || !d.file_url) throw new Error('Artwork file not found');
  const exp = Date.now() + LINK_TTL_MS;
  return { url: `/api/manufacturing/jobs/design-file/${d.id}?exp=${exp}&sig=${_sig(d.id, exp)}`, expires_at: new Date(exp).toISOString() };
};

const resolveDesignFile = async (designId, exp, sig) => {
  const e = Number(exp);
  const good = Buffer.from(_sig(designId, e));
  const given = Buffer.from(String(sig || ''));
  if (!(e > Date.now()) || good.length !== given.length || !crypto.timingSafeEqual(good, given)) throw new Error('This link has expired. Open the file again from the job.');
  const d = (await pool.query('SELECT file_name, file_url FROM mfg_job_designs WHERE id=$1', [designId])).rows[0];
  if (!d || !d.file_url) throw new Error('Artwork file not found');
  return { file: path.join(DESIGN_DIR, path.basename(d.file_url)), name: d.file_name || path.basename(d.file_url) };   // basename: no path tricks
};
// Process charges (printing, die, pasting, ink...) + overhead for a finished job, using the rates frozen on the estimate.
// per 1000 boxes / per box use the boxes ACTUALLY produced; per sheet / lump use the planned quantity.
// Ink and coating lines are skipped when the job issues ink/varnish from stock (extra materials), so they are never counted twice.
const processCharges = async (client, industryId, woId, fgQty, baseCost) => {
  const j = (await client.query(
    'SELECT est_lines, est_overhead_pct, extra_materials FROM mfg_job_orders WHERE industry_id=$1 AND wo_id=$2 LIMIT 1',
    [industryId, String(woId)])).rows[0];
  if (!j) return { process: 0, overhead: 0 };
  const lines = Array.isArray(j.est_lines) ? j.est_lines : [];
  const hasExtras = Array.isArray(j.extra_materials) && j.extra_materials.length > 0;
  let process = 0;
  for (const l of lines) {
    if (hasExtras && ['ink', 'coating'].includes(l.category)) continue;
    const q = l.basis === 'per_1000_boxes' ? n(fgQty) / 1000 : l.basis === 'per_box' ? n(fgQty) : n(l.qty);
    process += q * n(l.rate);
  }
  process = r2(process);
  const overhead = r2((n(baseCost) + process) * n(j.est_overhead_pct) / 100);
  return { process, overhead };
};

module.exports = {
  processCharges,
  designLink, resolveDesignFile,
  ensureJobSchema, calcSheets, plan,
  fetchJobs, fetchJobDetail, createJob, updateJob, cancelJob,
  addDesign, sendForApproval, decideDesign, release,
};