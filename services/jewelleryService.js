/**
 * ====================================================
 * JEWELLERY SERVICE  (industry_type = 'jewellery_manufacturing' ONLY)
 * Metal (gold/silver/platinum) ledger, Karigar, Stones/Diamonds,
 * Job work + stages, Daily rates + billing calculator.
 *
 * - All tables are new (jw_*) and carry industry_id -> no other industry is touched.
 * - NO foreign key to users/contacts/products -> user delete is never blocked by this module.
 * - Schema self-migrates lazily (same pattern as carbonService).
 * ====================================================
 */
const pool = require('../config/database');

let schemaReady = false;

const ensureSchema = async () => {
  if (schemaReady) return;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS jw_karigars (
      id SERIAL PRIMARY KEY,
      industry_id INTEGER NOT NULL,
      name VARCHAR(150) NOT NULL,
      phone VARCHAR(30),
      address TEXT,
      labour_type VARCHAR(20) NOT NULL DEFAULT 'per_gram',   -- per_gram | per_piece | fixed
      labour_rate NUMERIC(14,2) NOT NULL DEFAULT 0,
      wastage_pct NUMERIC(6,2) NOT NULL DEFAULT 0,            -- allowed wastage %
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_jw_karigars_ind ON jw_karigars(industry_id);

    CREATE TABLE IF NOT EXISTS jw_jobs (
      id SERIAL PRIMARY KEY,
      industry_id INTEGER NOT NULL,
      job_no VARCHAR(30) NOT NULL,
      design_name VARCHAR(200),
      karigar_id INTEGER,
      stage VARCHAR(30) NOT NULL DEFAULT 'Design',
      status VARCHAR(20) NOT NULL DEFAULT 'open',             -- open | completed | cancelled
      issue_date DATE DEFAULT CURRENT_DATE,
      due_date DATE,
      target_weight NUMERIC(14,3),
      pieces INTEGER DEFAULT 0,
      labour_amount NUMERIC(14,2) DEFAULT 0,
      notes TEXT,
      created_by VARCHAR(64),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      completed_at TIMESTAMP,
      UNIQUE (industry_id, job_no)
    );
    CREATE INDEX IF NOT EXISTS idx_jw_jobs_ind ON jw_jobs(industry_id);

    CREATE TABLE IF NOT EXISTS jw_job_stage_log (
      id SERIAL PRIMARY KEY,
      industry_id INTEGER NOT NULL,
      job_id INTEGER NOT NULL,
      stage VARCHAR(30) NOT NULL,
      changed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_jw_stage_job ON jw_job_stage_log(job_id);

    CREATE TABLE IF NOT EXISTS jw_metal_txns (
      id SERIAL PRIMARY KEY,
      industry_id INTEGER NOT NULL,
      txn_date DATE NOT NULL DEFAULT CURRENT_DATE,
      metal VARCHAR(20) NOT NULL,                              -- gold | silver | platinum
      purity_pct NUMERIC(6,2) NOT NULL,                        -- e.g. 91.67 for 22K
      direction VARCHAR(5) NOT NULL,                           -- in | out | loss
      txn_type VARCHAR(30) NOT NULL,
      weight NUMERIC(14,3) NOT NULL,
      fine_weight NUMERIC(14,3) NOT NULL,
      karigar_id INTEGER,
      job_id INTEGER,
      ref_no VARCHAR(60),
      notes TEXT,
      created_by VARCHAR(64),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_jw_metal_ind ON jw_metal_txns(industry_id, metal, purity_pct);
    CREATE INDEX IF NOT EXISTS idx_jw_metal_karigar ON jw_metal_txns(karigar_id);
    CREATE INDEX IF NOT EXISTS idx_jw_metal_job ON jw_metal_txns(job_id);

    CREATE TABLE IF NOT EXISTS jw_stone_lots (
      id SERIAL PRIMARY KEY,
      industry_id INTEGER NOT NULL,
      lot_no VARCHAR(50) NOT NULL,
      stone_type VARCHAR(40) NOT NULL DEFAULT 'diamond',
      shape VARCHAR(40),
      color VARCHAR(20),
      clarity VARCHAR(20),
      cut VARCHAR(20),
      certificate_no VARCHAR(80),
      total_carat NUMERIC(12,3) NOT NULL DEFAULT 0,
      total_pcs INTEGER NOT NULL DEFAULT 0,
      available_carat NUMERIC(12,3) NOT NULL DEFAULT 0,
      available_pcs INTEGER NOT NULL DEFAULT 0,
      cost_per_carat NUMERIC(14,2) NOT NULL DEFAULT 0,
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (industry_id, lot_no)
    );

    CREATE TABLE IF NOT EXISTS jw_stone_txns (
      id SERIAL PRIMARY KEY,
      industry_id INTEGER NOT NULL,
      lot_id INTEGER NOT NULL,
      txn_date DATE NOT NULL DEFAULT CURRENT_DATE,
      txn_type VARCHAR(20) NOT NULL,                           -- ISSUE | RETURN | USED | SOLD
      carat NUMERIC(12,3) NOT NULL DEFAULT 0,
      pcs INTEGER NOT NULL DEFAULT 0,
      karigar_id INTEGER,
      job_id INTEGER,
      notes TEXT,
      created_by VARCHAR(64),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_jw_stone_txn_lot ON jw_stone_txns(lot_id);

    CREATE TABLE IF NOT EXISTS jw_rates (
      id SERIAL PRIMARY KEY,
      industry_id INTEGER NOT NULL,
      rate_date DATE NOT NULL DEFAULT CURRENT_DATE,
      metal VARCHAR(20) NOT NULL,
      purity_pct NUMERIC(6,2) NOT NULL,
      rate_per_gram NUMERIC(14,2) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (industry_id, rate_date, metal, purity_pct)
    );
  `);

  schemaReady = true;
};

// ── helpers ──────────────────────────────────────────────────
const httpError = (status, message) => Object.assign(new Error(message), { status });
const num = (v, d = 0) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };
const r3 = (n) => Math.round((n + Number.EPSILON) * 1000) / 1000;
const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

const METALS = ['gold', 'silver', 'platinum'];
const STAGES = ['Design', 'Casting', 'Filing', 'Setting', 'Polishing', 'Hallmark', 'QC', 'Completed'];
const MANUAL_TYPES = { OPENING_IN: 'in', PURCHASE_IN: 'in', ADJUST_IN: 'in', ADJUST_OUT: 'out', SALE_OUT: 'out' };

// purity can be sent as karat (22) or percent (91.67)
const purityOf = (b) => {
  if (b.purity_pct !== undefined && b.purity_pct !== '' && b.purity_pct !== null) return r2(num(b.purity_pct));
  if (b.karat) return r2((num(b.karat) / 24) * 100);
  return 100;
};
const metalOf = (b) => {
  const m = String(b.metal || 'gold').toLowerCase();
  if (!METALS.includes(m)) throw httpError(400, 'Metal must be gold, silver or platinum');
  return m;
};

const insertMetalTxn = async (db, industryId, userId, t) => {
  const weight = r3(num(t.weight));
  if (!(weight > 0)) throw httpError(400, 'Weight must be greater than 0');
  const pct = t.purity_pct;
  const fine = r3((weight * pct) / 100);
  const r = await db.query(
    `INSERT INTO jw_metal_txns
       (industry_id, txn_date, metal, purity_pct, direction, txn_type, weight, fine_weight,
        karigar_id, job_id, ref_no, notes, created_by)
     VALUES ($1, COALESCE($2::date, CURRENT_DATE), $3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     RETURNING *`,
    [industryId, t.txn_date || null, t.metal, pct, t.direction, t.txn_type, weight, fine,
     t.karigar_id || null, t.job_id || null, t.ref_no || null, t.notes || null, userId ? String(userId) : null]
  );
  return r.rows[0];
};

const stockBalance = async (db, industryId, metal, pct) => {
  const r = await db.query(
    `SELECT COALESCE(SUM(CASE direction WHEN 'in' THEN weight WHEN 'out' THEN -weight ELSE 0 END),0) AS bal
     FROM jw_metal_txns WHERE industry_id=$1 AND metal=$2 AND purity_pct=$3`,
    [industryId, metal, pct]
  );
  return num(r.rows[0].bal);
};

const withTx = async (fn) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
};

// ── KARIGAR ──────────────────────────────────────────────────
const listKarigars = async (ind, { includeInactive } = {}) => {
  const r = await pool.query(
    `SELECT k.*,
       COALESCE((SELECT SUM(CASE WHEN t.txn_type='ISSUE_KARIGAR' THEN t.fine_weight
                                 WHEN t.txn_type IN ('RECEIVE_FINISHED','RECEIVE_SCRAP','WASTAGE') THEN -t.fine_weight
                                 ELSE 0 END)
                 FROM jw_metal_txns t WHERE t.karigar_id = k.id AND t.industry_id = k.industry_id),0) AS fine_balance
     FROM jw_karigars k
     WHERE k.industry_id = $1 ${includeInactive ? '' : 'AND k.is_active = true'}
     ORDER BY k.name`,
    [ind]
  );
  return { karigars: r.rows };
};

const saveKarigar = async (ind, id, b) => {
  if (!b.name || !String(b.name).trim()) throw httpError(400, 'Karigar name is required');
  const labourType = ['per_gram', 'per_piece', 'fixed'].includes(b.labour_type) ? b.labour_type : 'per_gram';
  if (id) {
    const r = await pool.query(
      `UPDATE jw_karigars SET name=$1, phone=$2, address=$3, labour_type=$4, labour_rate=$5,
              wastage_pct=$6, is_active=COALESCE($7,is_active)
       WHERE id=$8 AND industry_id=$9 RETURNING *`,
      [String(b.name).trim(), b.phone || null, b.address || null, labourType, num(b.labour_rate),
       num(b.wastage_pct), typeof b.is_active === 'boolean' ? b.is_active : null, id, ind]
    );
    if (!r.rows.length) throw httpError(404, 'Karigar not found');
    return { karigar: r.rows[0] };
  }
  const r = await pool.query(
    `INSERT INTO jw_karigars (industry_id, name, phone, address, labour_type, labour_rate, wastage_pct)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [ind, String(b.name).trim(), b.phone || null, b.address || null, labourType, num(b.labour_rate), num(b.wastage_pct)]
  );
  return { karigar: r.rows[0] };
};

const deleteKarigar = async (ind, id) => {
  const used = await pool.query(
    `SELECT (SELECT COUNT(*) FROM jw_metal_txns WHERE karigar_id=$1 AND industry_id=$2) +
            (SELECT COUNT(*) FROM jw_jobs WHERE karigar_id=$1 AND industry_id=$2) AS n`,
    [id, ind]
  );
  if (num(used.rows[0].n) > 0) {
    const r = await pool.query(
      `UPDATE jw_karigars SET is_active=false WHERE id=$1 AND industry_id=$2 RETURNING id`, [id, ind]);
    if (!r.rows.length) throw httpError(404, 'Karigar not found');
    return { deactivated: true, message: 'Karigar has transactions, so he was made inactive (history preserved).' };
  }
  const r = await pool.query(`DELETE FROM jw_karigars WHERE id=$1 AND industry_id=$2 RETURNING id`, [id, ind]);
  if (!r.rows.length) throw httpError(404, 'Karigar not found');
  return { deleted: true };
};

const karigarLedger = async (ind, id) => {
  const k = await pool.query(`SELECT * FROM jw_karigars WHERE id=$1 AND industry_id=$2`, [id, ind]);
  if (!k.rows.length) throw httpError(404, 'Karigar not found');
  const bal = await pool.query(
    `SELECT metal, purity_pct,
       SUM(CASE WHEN txn_type='ISSUE_KARIGAR' THEN weight ELSE 0 END)                                   AS issued,
       SUM(CASE WHEN txn_type IN ('RECEIVE_FINISHED','RECEIVE_SCRAP') THEN weight ELSE 0 END)           AS received,
       SUM(CASE WHEN txn_type='WASTAGE' THEN weight ELSE 0 END)                                         AS wastage,
       SUM(CASE WHEN txn_type='ISSUE_KARIGAR' THEN weight
                WHEN txn_type IN ('RECEIVE_FINISHED','RECEIVE_SCRAP','WASTAGE') THEN -weight ELSE 0 END) AS balance,
       SUM(CASE WHEN txn_type='ISSUE_KARIGAR' THEN fine_weight
                WHEN txn_type IN ('RECEIVE_FINISHED','RECEIVE_SCRAP','WASTAGE') THEN -fine_weight ELSE 0 END) AS fine_balance
     FROM jw_metal_txns WHERE karigar_id=$1 AND industry_id=$2
     GROUP BY metal, purity_pct ORDER BY metal, purity_pct DESC`,
    [id, ind]
  );
  const txns = await pool.query(
    `SELECT t.*, j.job_no FROM jw_metal_txns t LEFT JOIN jw_jobs j ON j.id = t.job_id
     WHERE t.karigar_id=$1 AND t.industry_id=$2 ORDER BY t.txn_date DESC, t.id DESC LIMIT 300`,
    [id, ind]
  );
  return { karigar: k.rows[0], balances: bal.rows, transactions: txns.rows };
};

// ── METAL LEDGER ─────────────────────────────────────────────
const metalStock = async (ind) => {
  const r = await pool.query(
    `SELECT metal, purity_pct,
       SUM(CASE direction WHEN 'in' THEN weight WHEN 'out' THEN -weight ELSE 0 END)           AS weight,
       SUM(CASE direction WHEN 'in' THEN fine_weight WHEN 'out' THEN -fine_weight ELSE 0 END) AS fine_weight
     FROM jw_metal_txns WHERE industry_id=$1
     GROUP BY metal, purity_pct ORDER BY metal, purity_pct DESC`,
    [ind]
  );
  return { stock: r.rows };
};

const listMetalTxns = async (ind, q) => {
  const where = ['t.industry_id = $1'];
  const params = [ind];
  const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  if (q.metal) add('t.metal = ?', String(q.metal).toLowerCase());
  if (q.karigar_id) add('t.karigar_id = ?', parseInt(q.karigar_id, 10));
  if (q.job_id) add('t.job_id = ?', parseInt(q.job_id, 10));
  if (q.txn_type) add('t.txn_type = ?', String(q.txn_type));
  if (q.from) add('t.txn_date >= ?', q.from);
  if (q.to) add('t.txn_date <= ?', q.to);
  const r = await pool.query(
    `SELECT t.*, k.name AS karigar_name, j.job_no
     FROM jw_metal_txns t
     LEFT JOIN jw_karigars k ON k.id = t.karigar_id
     LEFT JOIN jw_jobs j ON j.id = t.job_id
     WHERE ${where.join(' AND ')}
     ORDER BY t.txn_date DESC, t.id DESC LIMIT 500`,
    params
  );
  return { transactions: r.rows };
};

const addManualMetalTxn = async (ind, userId, b) => {
  const direction = MANUAL_TYPES[b.txn_type];
  if (!direction) throw httpError(400, `txn_type must be one of ${Object.keys(MANUAL_TYPES).join(', ')}`);
  const metal = metalOf(b);
  const pct = purityOf(b);
  return withTx(async (db) => {
    if (direction === 'out') {
      const bal = await stockBalance(db, ind, metal, pct);
      if (bal < num(b.weight)) throw httpError(400, `Insufficient stock. Available ${r3(bal)} g of ${metal} ${pct}%`);
    }
    const txn = await insertMetalTxn(db, ind, userId, {
      txn_date: b.txn_date, metal, purity_pct: pct, direction, txn_type: b.txn_type,
      weight: b.weight, ref_no: b.ref_no, notes: b.notes,
    });
    return { transaction: txn };
  });
};

// ── STONES / DIAMONDS ────────────────────────────────────────
const listStoneLots = async (ind, q = {}) => {
  const params = [ind];
  let extra = '';
  if (q.stone_type) { params.push(String(q.stone_type).toLowerCase()); extra += ` AND LOWER(stone_type) = $${params.length}`; }
  if (q.available === 'true') extra += ' AND (available_carat > 0 OR available_pcs > 0)';
  const r = await pool.query(
    `SELECT * FROM jw_stone_lots WHERE industry_id=$1 ${extra} ORDER BY created_at DESC`, params);
  return { lots: r.rows };
};

const saveStoneLot = async (ind, id, b) => {
  if (!b.lot_no || !String(b.lot_no).trim()) throw httpError(400, 'Lot number is required');
  const carat = r3(num(b.total_carat));
  const pcs = parseInt(b.total_pcs, 10) || 0;
  try {
    if (id) {
      const cur = await pool.query(`SELECT * FROM jw_stone_lots WHERE id=$1 AND industry_id=$2`, [id, ind]);
      if (!cur.rows.length) throw httpError(404, 'Lot not found');
      // keep issued quantity: available = new total - already issued/used/sold
      const outC = num(cur.rows[0].total_carat) - num(cur.rows[0].available_carat);
      const outP = cur.rows[0].total_pcs - cur.rows[0].available_pcs;
      const r = await pool.query(
        `UPDATE jw_stone_lots SET lot_no=$1, stone_type=$2, shape=$3, color=$4, clarity=$5, cut=$6,
                certificate_no=$7, total_carat=$8, total_pcs=$9, available_carat=$10, available_pcs=$11,
                cost_per_carat=$12, notes=$13
         WHERE id=$14 AND industry_id=$15 RETURNING *`,
        [String(b.lot_no).trim(), b.stone_type || 'diamond', b.shape || null, b.color || null, b.clarity || null,
         b.cut || null, b.certificate_no || null, carat, pcs, r3(carat - outC), pcs - outP,
         num(b.cost_per_carat), b.notes || null, id, ind]
      );
      return { lot: r.rows[0] };
    }
    const r = await pool.query(
      `INSERT INTO jw_stone_lots (industry_id, lot_no, stone_type, shape, color, clarity, cut, certificate_no,
          total_carat, total_pcs, available_carat, available_pcs, cost_per_carat, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$9,$10,$11,$12) RETURNING *`,
      [ind, String(b.lot_no).trim(), b.stone_type || 'diamond', b.shape || null, b.color || null, b.clarity || null,
       b.cut || null, b.certificate_no || null, carat, pcs, num(b.cost_per_carat), b.notes || null]
    );
    return { lot: r.rows[0] };
  } catch (e) {
    if (e.code === '23505') throw httpError(400, 'Lot number already exists');
    throw e;
  }
};

const deleteStoneLot = async (ind, id) => {
  const used = await pool.query(`SELECT COUNT(*)::int AS n FROM jw_stone_txns WHERE lot_id=$1 AND industry_id=$2`, [id, ind]);
  if (used.rows[0].n > 0) throw httpError(400, 'This lot has issue/return history and cannot be deleted');
  const r = await pool.query(`DELETE FROM jw_stone_lots WHERE id=$1 AND industry_id=$2 RETURNING id`, [id, ind]);
  if (!r.rows.length) throw httpError(404, 'Lot not found');
  return { deleted: true };
};

const addStoneTxn = async (ind, userId, b) => {
  const type = String(b.txn_type || '').toUpperCase();
  if (!['ISSUE', 'RETURN', 'USED', 'SOLD'].includes(type)) throw httpError(400, 'txn_type must be ISSUE, RETURN, USED or SOLD');
  const carat = r3(num(b.carat));
  const pcs = parseInt(b.pcs, 10) || 0;
  if (!(carat > 0) && !(pcs > 0)) throw httpError(400, 'Enter carat or pieces');

  return withTx(async (db) => {
    const lot = await db.query(`SELECT * FROM jw_stone_lots WHERE id=$1 AND industry_id=$2 FOR UPDATE`, [b.lot_id, ind]);
    if (!lot.rows.length) throw httpError(404, 'Lot not found');
    const l = lot.rows[0];

    // ISSUE / SOLD reduce what is in hand, RETURN adds back, USED only records consumption of issued stones
    let dc = 0, dp = 0;
    if (type === 'ISSUE' || type === 'SOLD') { dc = -carat; dp = -pcs; }
    if (type === 'RETURN') { dc = carat; dp = pcs; }

    const newC = r3(num(l.available_carat) + dc);
    const newP = l.available_pcs + dp;
    if (newC < 0 || newP < 0) throw httpError(400, `Insufficient stock in lot. Available ${l.available_carat} ct / ${l.available_pcs} pcs`);
    if (newC > num(l.total_carat) + 0.0005 || newP > l.total_pcs) throw httpError(400, 'Return is more than what was issued');

    await db.query(`UPDATE jw_stone_lots SET available_carat=$1, available_pcs=$2 WHERE id=$3`, [newC, newP, l.id]);
    const t = await db.query(
      `INSERT INTO jw_stone_txns (industry_id, lot_id, txn_date, txn_type, carat, pcs, karigar_id, job_id, notes, created_by)
       VALUES ($1,$2,COALESCE($3::date,CURRENT_DATE),$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [ind, l.id, b.txn_date || null, type, carat, pcs, b.karigar_id || null, b.job_id || null, b.notes || null,
       userId ? String(userId) : null]
    );
    return { transaction: t.rows[0], available_carat: newC, available_pcs: newP };
  });
};

const listStoneTxns = async (ind, q = {}) => {
  const params = [ind];
  let extra = '';
  if (q.lot_id) { params.push(parseInt(q.lot_id, 10)); extra += ` AND t.lot_id = $${params.length}`; }
  if (q.job_id) { params.push(parseInt(q.job_id, 10)); extra += ` AND t.job_id = $${params.length}`; }
  if (q.karigar_id) { params.push(parseInt(q.karigar_id, 10)); extra += ` AND t.karigar_id = $${params.length}`; }
  const r = await pool.query(
    `SELECT t.*, l.lot_no, l.stone_type, k.name AS karigar_name, j.job_no
     FROM jw_stone_txns t
     JOIN jw_stone_lots l ON l.id = t.lot_id
     LEFT JOIN jw_karigars k ON k.id = t.karigar_id
     LEFT JOIN jw_jobs j ON j.id = t.job_id
     WHERE t.industry_id=$1 ${extra} ORDER BY t.txn_date DESC, t.id DESC LIMIT 500`,
    params
  );
  return { transactions: r.rows };
};

// ── JOBS ─────────────────────────────────────────────────────
const nextJobNo = async (db, ind) => {
  const r = await db.query(
    `SELECT COALESCE(MAX(NULLIF(regexp_replace(job_no, '\\D', '', 'g'), '')::int), 0) + 1 AS n
     FROM jw_jobs WHERE industry_id=$1`, [ind]);
  return `JW-${String(r.rows[0].n).padStart(4, '0')}`;
};

const listJobs = async (ind, q = {}) => {
  const params = [ind];
  let extra = '';
  if (q.status) { params.push(q.status); extra += ` AND j.status = $${params.length}`; }
  if (q.stage) { params.push(q.stage); extra += ` AND j.stage = $${params.length}`; }
  if (q.karigar_id) { params.push(parseInt(q.karigar_id, 10)); extra += ` AND j.karigar_id = $${params.length}`; }
  const r = await pool.query(
    `SELECT j.*, k.name AS karigar_name,
       COALESCE((SELECT SUM(weight) FROM jw_metal_txns t WHERE t.job_id=j.id AND t.txn_type='ISSUE_KARIGAR'),0) AS issued_weight,
       COALESCE((SELECT SUM(weight) FROM jw_metal_txns t WHERE t.job_id=j.id AND t.txn_type='RECEIVE_FINISHED'),0) AS received_weight
     FROM jw_jobs j LEFT JOIN jw_karigars k ON k.id = j.karigar_id
     WHERE j.industry_id=$1 ${extra} ORDER BY j.id DESC LIMIT 500`,
    params
  );
  return { jobs: r.rows, stages: STAGES };
};

const getJob = async (ind, id) => {
  const j = await pool.query(
    `SELECT j.*, k.name AS karigar_name, k.labour_type, k.labour_rate, k.wastage_pct
     FROM jw_jobs j LEFT JOIN jw_karigars k ON k.id = j.karigar_id
     WHERE j.id=$1 AND j.industry_id=$2`, [id, ind]);
  if (!j.rows.length) throw httpError(404, 'Job not found');
  const [metal, stones, log, bal] = await Promise.all([
    pool.query(`SELECT * FROM jw_metal_txns WHERE job_id=$1 AND industry_id=$2 ORDER BY id`, [id, ind]),
    pool.query(`SELECT t.*, l.lot_no, l.stone_type FROM jw_stone_txns t JOIN jw_stone_lots l ON l.id=t.lot_id
                WHERE t.job_id=$1 AND t.industry_id=$2 ORDER BY t.id`, [id, ind]),
    pool.query(`SELECT stage, changed_at FROM jw_job_stage_log WHERE job_id=$1 AND industry_id=$2 ORDER BY id`, [id, ind]),
    pool.query(
      `SELECT metal, purity_pct,
         SUM(CASE WHEN txn_type='ISSUE_KARIGAR' THEN weight ELSE 0 END) AS issued,
         SUM(CASE WHEN txn_type='RECEIVE_FINISHED' THEN weight ELSE 0 END) AS finished,
         SUM(CASE WHEN txn_type='RECEIVE_SCRAP' THEN weight ELSE 0 END) AS scrap,
         SUM(CASE WHEN txn_type='WASTAGE' THEN weight ELSE 0 END) AS wastage,
         SUM(CASE WHEN txn_type='ISSUE_KARIGAR' THEN weight
                  WHEN txn_type IN ('RECEIVE_FINISHED','RECEIVE_SCRAP','WASTAGE') THEN -weight ELSE 0 END) AS balance
       FROM jw_metal_txns WHERE job_id=$1 AND industry_id=$2 GROUP BY metal, purity_pct`, [id, ind]),
  ]);
  return { job: j.rows[0], metal_txns: metal.rows, stone_txns: stones.rows, stage_log: log.rows, balances: bal.rows, stages: STAGES };
};

const createJob = async (ind, userId, b) => {
  if (!b.design_name || !String(b.design_name).trim()) throw httpError(400, 'Design / item name is required');
  return withTx(async (db) => {
    if (b.karigar_id) {
      const k = await db.query(`SELECT id FROM jw_karigars WHERE id=$1 AND industry_id=$2 AND is_active=true`, [b.karigar_id, ind]);
      if (!k.rows.length) throw httpError(400, 'Selected karigar is invalid or inactive');
    }
    const jobNo = await nextJobNo(db, ind);
    const r = await db.query(
      `INSERT INTO jw_jobs (industry_id, job_no, design_name, karigar_id, issue_date, due_date, target_weight, pieces, notes, created_by)
       VALUES ($1,$2,$3,$4,COALESCE($5::date,CURRENT_DATE),$6,$7,$8,$9,$10) RETURNING *`,
      [ind, jobNo, String(b.design_name).trim(), b.karigar_id || null, b.issue_date || null, b.due_date || null,
       b.target_weight ? r3(num(b.target_weight)) : null, parseInt(b.pieces, 10) || 0, b.notes || null,
       userId ? String(userId) : null]
    );
    await db.query(`INSERT INTO jw_job_stage_log (industry_id, job_id, stage) VALUES ($1,$2,'Design')`, [ind, r.rows[0].id]);
    return { job: r.rows[0] };
  });
};

const updateJob = async (ind, id, b) => {
  const r = await pool.query(
    `UPDATE jw_jobs SET design_name=COALESCE($1,design_name), karigar_id=COALESCE($2,karigar_id),
            due_date=COALESCE($3,due_date), target_weight=COALESCE($4,target_weight),
            pieces=COALESCE($5,pieces), notes=COALESCE($6,notes)
     WHERE id=$7 AND industry_id=$8 AND status='open' RETURNING *`,
    [b.design_name || null, b.karigar_id || null, b.due_date || null,
     b.target_weight ? r3(num(b.target_weight)) : null, b.pieces !== undefined ? parseInt(b.pieces, 10) || 0 : null,
     b.notes || null, id, ind]
  );
  if (!r.rows.length) throw httpError(404, 'Open job not found');
  return { job: r.rows[0] };
};

const setJobStage = async (ind, id, stage) => {
  if (!STAGES.includes(stage)) throw httpError(400, `Stage must be one of ${STAGES.join(', ')}`);
  return withTx(async (db) => {
    const cur = await db.query(`SELECT * FROM jw_jobs WHERE id=$1 AND industry_id=$2 FOR UPDATE`, [id, ind]);
    if (!cur.rows.length) throw httpError(404, 'Job not found');
    if (cur.rows[0].status !== 'open') throw httpError(400, 'Job is already closed');
    const done = stage === 'Completed';
    const r = await db.query(
      `UPDATE jw_jobs SET stage=$1, status=$2, completed_at=CASE WHEN $3 THEN CURRENT_TIMESTAMP ELSE NULL END
       WHERE id=$4 RETURNING *`, [stage, done ? 'completed' : 'open', done, id]);
    await db.query(`INSERT INTO jw_job_stage_log (industry_id, job_id, stage) VALUES ($1,$2,$3)`, [ind, id, stage]);
    return { job: r.rows[0] };
  });
};

const issueMetalToJob = async (ind, userId, id, b) => {
  const metal = metalOf(b);
  const pct = purityOf(b);
  return withTx(async (db) => {
    const j = await db.query(`SELECT * FROM jw_jobs WHERE id=$1 AND industry_id=$2 FOR UPDATE`, [id, ind]);
    if (!j.rows.length) throw httpError(404, 'Job not found');
    if (j.rows[0].status !== 'open') throw httpError(400, 'Job is closed');
    if (!j.rows[0].karigar_id) throw httpError(400, 'Assign a karigar to the job first');
    const bal = await stockBalance(db, ind, metal, pct);
    if (bal < num(b.weight)) throw httpError(400, `Insufficient stock. Available ${r3(bal)} g of ${metal} ${pct}%`);
    const txn = await insertMetalTxn(db, ind, userId, {
      txn_date: b.txn_date, metal, purity_pct: pct, direction: 'out', txn_type: 'ISSUE_KARIGAR',
      weight: b.weight, karigar_id: j.rows[0].karigar_id, job_id: id, ref_no: j.rows[0].job_no, notes: b.notes,
    });
    return { transaction: txn };
  });
};

/**
 * Receive from karigar.
 * body: { items:[{kind:'FINISHED'|'SCRAP', metal, karat|purity_pct, weight}],
 *         wastage:[{metal, karat|purity_pct, weight}], pieces, close:boolean, notes }
 * FINISHED / SCRAP go back into stock (direction 'in'); WASTAGE is a loss (direction 'loss').
 */
const receiveFromKarigar = async (ind, userId, id, b) => {
  const items = Array.isArray(b.items) ? b.items : [];
  const wastage = Array.isArray(b.wastage) ? b.wastage : [];
  if (!items.length && !wastage.length) throw httpError(400, 'Nothing to receive');

  return withTx(async (db) => {
    const jr = await db.query(
      `SELECT j.*, k.labour_type, k.labour_rate FROM jw_jobs j LEFT JOIN jw_karigars k ON k.id=j.karigar_id
       WHERE j.id=$1 AND j.industry_id=$2 FOR UPDATE OF j`, [id, ind]);
    if (!jr.rows.length) throw httpError(404, 'Job not found');
    const job = jr.rows[0];
    if (job.status !== 'open') throw httpError(400, 'Job is closed');
    if (!job.karigar_id) throw httpError(400, 'Job has no karigar');

    let finishedWeight = 0;
    for (const it of items) {
      const kind = String(it.kind || 'FINISHED').toUpperCase();
      if (!['FINISHED', 'SCRAP'].includes(kind)) throw httpError(400, 'Item kind must be FINISHED or SCRAP');
      if (kind === 'FINISHED') finishedWeight += num(it.weight);
      await insertMetalTxn(db, ind, userId, {
        txn_date: b.txn_date, metal: metalOf(it), purity_pct: purityOf(it), direction: 'in',
        txn_type: kind === 'FINISHED' ? 'RECEIVE_FINISHED' : 'RECEIVE_SCRAP', weight: it.weight,
        karigar_id: job.karigar_id, job_id: id, ref_no: job.job_no, notes: b.notes,
      });
    }
    for (const w of wastage) {
      await insertMetalTxn(db, ind, userId, {
        txn_date: b.txn_date, metal: metalOf(w), purity_pct: purityOf(w), direction: 'loss',
        txn_type: 'WASTAGE', weight: w.weight, karigar_id: job.karigar_id, job_id: id, ref_no: job.job_no, notes: b.notes,
      });
    }

    // labour = per karigar rate (recomputed from everything received so far)
    const fin = await db.query(
      `SELECT COALESCE(SUM(weight),0) AS w FROM jw_metal_txns WHERE job_id=$1 AND txn_type='RECEIVE_FINISHED'`, [id]);
    const pieces = b.pieces !== undefined && b.pieces !== '' ? parseInt(b.pieces, 10) || 0 : job.pieces;
    let labour = 0;
    if (job.labour_type === 'per_gram') labour = num(fin.rows[0].w) * num(job.labour_rate);
    else if (job.labour_type === 'per_piece') labour = pieces * num(job.labour_rate);
    else if (job.labour_type === 'fixed') labour = num(job.labour_rate);

    const close = b.close === true;
    const upd = await db.query(
      `UPDATE jw_jobs SET pieces=$1, labour_amount=$2,
              stage=CASE WHEN $3 THEN 'Completed' ELSE stage END,
              status=CASE WHEN $3 THEN 'completed' ELSE status END,
              completed_at=CASE WHEN $3 THEN CURRENT_TIMESTAMP ELSE completed_at END
       WHERE id=$4 RETURNING *`, [pieces, r2(labour), close, id]);
    if (close) await db.query(`INSERT INTO jw_job_stage_log (industry_id, job_id, stage) VALUES ($1,$2,'Completed')`, [ind, id]);

    return { job: upd.rows[0], finished_weight_this_receipt: r3(finishedWeight), labour_amount: r2(labour) };
  });
};

const deleteJob = async (ind, id) => {
  const used = await pool.query(
    `SELECT (SELECT COUNT(*) FROM jw_metal_txns WHERE job_id=$1 AND industry_id=$2) +
            (SELECT COUNT(*) FROM jw_stone_txns WHERE job_id=$1 AND industry_id=$2) AS n`, [id, ind]);
  if (num(used.rows[0].n) > 0) throw httpError(400, 'Job has metal/stone entries. Cancel it instead of deleting.');
  await pool.query(`DELETE FROM jw_job_stage_log WHERE job_id=$1 AND industry_id=$2`, [id, ind]);
  const r = await pool.query(`DELETE FROM jw_jobs WHERE id=$1 AND industry_id=$2 RETURNING id`, [id, ind]);
  if (!r.rows.length) throw httpError(404, 'Job not found');
  return { deleted: true };
};

const cancelJob = async (ind, id) => {
  const r = await pool.query(
    `UPDATE jw_jobs SET status='cancelled' WHERE id=$1 AND industry_id=$2 AND status='open' RETURNING *`, [id, ind]);
  if (!r.rows.length) throw httpError(404, 'Open job not found');
  return { job: r.rows[0] };
};

// ── DAILY RATES + BILLING CALCULATOR ─────────────────────────
const listRates = async (ind, q = {}) => {
  const params = [ind];
  let extra = '';
  if (q.date) { params.push(q.date); extra = ` AND rate_date = $2`; }
  const r = await pool.query(
    `SELECT * FROM jw_rates WHERE industry_id=$1 ${extra} ORDER BY rate_date DESC, metal, purity_pct DESC LIMIT 200`, params);
  return { rates: r.rows };
};

const latestRates = async (ind) => {
  const r = await pool.query(
    `SELECT DISTINCT ON (metal, purity_pct) metal, purity_pct, rate_per_gram, rate_date
     FROM jw_rates WHERE industry_id=$1 AND rate_date <= CURRENT_DATE
     ORDER BY metal, purity_pct, rate_date DESC`, [ind]);
  return { rates: r.rows };
};

const saveRate = async (ind, b) => {
  const metal = metalOf(b);
  const pct = purityOf(b);
  if (!(num(b.rate_per_gram) > 0)) throw httpError(400, 'Rate per gram must be greater than 0');
  const r = await pool.query(
    `INSERT INTO jw_rates (industry_id, rate_date, metal, purity_pct, rate_per_gram)
     VALUES ($1, COALESCE($2::date, CURRENT_DATE), $3, $4, $5)
     ON CONFLICT (industry_id, rate_date, metal, purity_pct) DO UPDATE SET rate_per_gram = EXCLUDED.rate_per_gram
     RETURNING *`,
    [ind, b.rate_date || null, metal, pct, r2(num(b.rate_per_gram))]
  );
  return { rate: r.rows[0] };
};

/**
 * Jewellery bill calculator (used by the Sell screen in the next phase).
 * metal value = net_weight x (1 + wastage%) x rate
 * making      = percent of metal value | per gram | fixed
 * GST (default 3%) on metal + making + stone.
 */
const calcBill = async (ind, b) => {
  const metal = metalOf(b);
  const pct = purityOf(b);
  const net = num(b.net_weight);
  if (!(net > 0)) throw httpError(400, 'Net weight is required');
  let rate = num(b.rate_per_gram);
  if (!(rate > 0)) {
    const r = await pool.query(
      `SELECT rate_per_gram FROM jw_rates WHERE industry_id=$1 AND metal=$2 AND purity_pct=$3 AND rate_date <= CURRENT_DATE
       ORDER BY rate_date DESC LIMIT 1`, [ind, metal, pct]);
    if (!r.rows.length) throw httpError(400, `No rate set for ${metal} ${pct}%. Add today's rate first.`);
    rate = num(r.rows[0].rate_per_gram);
  }
  const wastagePct = num(b.wastage_pct);
  const metalValue = net * (1 + wastagePct / 100) * rate;
  const mv = num(b.making_value);
  const making = b.making_type === 'per_gram' ? net * mv : b.making_type === 'fixed' ? mv : (metalValue * mv) / 100;
  const stoneAmount = num(b.stone_amount);
  const taxable = metalValue + making + stoneAmount;
  const gstPct = b.gst_pct === undefined || b.gst_pct === '' ? 3 : num(b.gst_pct);
  const gst = (taxable * gstPct) / 100;
  return {
    calc: {
      metal, purity_pct: pct, net_weight: r3(net), rate_per_gram: r2(rate), wastage_pct: wastagePct,
      metal_value: r2(metalValue), making_charge: r2(making), stone_amount: r2(stoneAmount),
      taxable_amount: r2(taxable), gst_pct: gstPct, gst_amount: r2(gst), total: r2(taxable + gst),
    },
  };
};

// ── DASHBOARD ────────────────────────────────────────────────
const dashboard = async (ind) => {
  const [stock, kar, jobs, stones, rates] = await Promise.all([
    metalStock(ind),
    listKarigars(ind),
    pool.query(`SELECT stage, COUNT(*)::int AS n FROM jw_jobs WHERE industry_id=$1 AND status='open' GROUP BY stage`, [ind]),
    pool.query(`SELECT COALESCE(SUM(available_carat),0) AS carat, COALESCE(SUM(available_pcs),0)::int AS pcs, COUNT(*)::int AS lots
                FROM jw_stone_lots WHERE industry_id=$1`, [ind]),
    latestRates(ind),
  ]);
  return {
    metal_stock: stock.stock,
    karigar_balances: kar.karigars.map(k => ({ id: k.id, name: k.name, fine_balance: k.fine_balance })),
    open_jobs_by_stage: jobs.rows,
    stones: stones.rows[0],
    latest_rates: rates.rates,
  };
};

module.exports = {
  ensureSchema, STAGES,
  listKarigars, saveKarigar, deleteKarigar, karigarLedger,
  metalStock, listMetalTxns, addManualMetalTxn,
  listStoneLots, saveStoneLot, deleteStoneLot, addStoneTxn, listStoneTxns,
  listJobs, getJob, createJob, updateJob, setJobStage, issueMetalToJob, receiveFromKarigar, deleteJob, cancelJob,
  listRates, latestRates, saveRate, calcBill, dashboard,
};