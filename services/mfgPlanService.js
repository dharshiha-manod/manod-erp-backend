/**
 * services/mfgPlanService.js
 * ─────────────────────────────────────────────────────────────────
 * Printing & Packaging — STAGE TIME + WASTAGE PLAN (additive, own tables).
 *
 *   per stage defaults : make-ready minutes, speed (units/hour), expected wastage %
 *   at Release         : for every stage of the Work Order →
 *                        expected wastage qty, planned start, planned end
 *                        (stages run one after another, starting at release time)
 *   later              : planned vs ACTUAL (completed / rejected / wastage / ended_at)
 *                        → overdue, wastage-over flags, job ETA vs delivery date
 *
 * Nothing in mfgStageService is changed: stages still move forward only when the
 * operator enters quantities. This only plans, predicts and warns.
 * Tables self-heal on first use (no manual migration).
 * ─────────────────────────────────────────────────────────────────
 */
const pool = require('../config/database');
const { addWorkMinutes, ensurePlanSchema: ensureStepColumns } = require('./printing/productionPlan');   // shift calendar + routing-step plan columns

const n = (v, d = 0) => (v === undefined || v === null || v === '' || Number.isNaN(parseFloat(v)) ? d : parseFloat(v));
const r2 = (v) => Math.round(v * 100) / 100;

// Typical sheet-fed values — editable per workspace under "Stage settings"
const FACTORY = {
  CUT: { setup_min: 15, speed_per_hour: 6000, expected_wastage_pct: 0.5 },
  PRT: { setup_min: 45, speed_per_hour: 3000, expected_wastage_pct: 3 },
  COT: { setup_min: 20, speed_per_hour: 4000, expected_wastage_pct: 1.5 },
  DIE: { setup_min: 40, speed_per_hour: 2500, expected_wastage_pct: 2 },
  PST: { setup_min: 20, speed_per_hour: 8000, expected_wastage_pct: 1 },
  PCK: { setup_min: 10, speed_per_hour: 6000, expected_wastage_pct: 0.5 },
};
const FALLBACK = { setup_min: 10, speed_per_hour: 3000, expected_wastage_pct: 1 };

let ready = false;
const ensureSchema = async () => {
  if (ready) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mfg_op_plan_defaults (
      industry_id          INTEGER NOT NULL,
      op_code              VARCHAR(20) NOT NULL,
      setup_min            NUMERIC(10,2) NOT NULL DEFAULT 0,
      speed_per_hour       NUMERIC(14,2) NOT NULL DEFAULT 0,
      expected_wastage_pct NUMERIC(6,2)  NOT NULL DEFAULT 0,
      updated_at           TIMESTAMP DEFAULT NOW(),
      PRIMARY KEY (industry_id, op_code)
    );
    CREATE TABLE IF NOT EXISTS mfg_wo_stage_plan (
      id                    SERIAL PRIMARY KEY,
      industry_id           INTEGER NOT NULL,
      wo_id                 TEXT NOT NULL,
      wo_operation_id       TEXT NOT NULL,
      seq_no                INTEGER,
      op_code               VARCHAR(20),
      op_name               VARCHAR(120),
      plan_qty              NUMERIC(14,2) DEFAULT 0,
      setup_min             NUMERIC(10,2) DEFAULT 0,
      speed_per_hour        NUMERIC(14,2) DEFAULT 0,
      expected_wastage_pct  NUMERIC(6,2)  DEFAULT 0,
      expected_wastage_qty  NUMERIC(14,2) DEFAULT 0,
      planned_minutes       NUMERIC(12,2) DEFAULT 0,
      planned_start         TIMESTAMP,
      planned_end           TIMESTAMP,
      UNIQUE (wo_operation_id)
    );
    CREATE INDEX IF NOT EXISTS idx_mfg_stage_plan_wo ON mfg_wo_stage_plan(industry_id, wo_id);
  `);
  ready = true;
};

// ── defaults (per operation code) ───────────────────────────────
const fetchDefaults = async (industryId) => {
  await ensureSchema();
  const ops = (await pool.query(
    `SELECT code, name FROM mfg_operations WHERE industry_id=$1 AND COALESCE(is_active, true) ORDER BY id`, [industryId])).rows;
  const saved = (await pool.query('SELECT * FROM mfg_op_plan_defaults WHERE industry_id=$1', [industryId])).rows;
  const by = Object.fromEntries(saved.map(r => [r.op_code, r]));
  return ops.map(o => {
    const s = by[o.code], f = FACTORY[o.code] || FALLBACK;
    return {
      op_code: o.code, op_name: o.name,
      setup_min: n(s ? s.setup_min : f.setup_min),
      speed_per_hour: n(s ? s.speed_per_hour : f.speed_per_hour),
      expected_wastage_pct: n(s ? s.expected_wastage_pct : f.expected_wastage_pct),
      is_default: !s,
    };
  });
};

const saveDefaults = async (industryId, rows) => {
  await ensureSchema();
  if (!Array.isArray(rows)) throw new Error('Nothing to save');
  for (const r of rows) {
    const setup = n(r.setup_min), speed = n(r.speed_per_hour), pct = n(r.expected_wastage_pct);
    if (setup < 0 || speed < 0) throw new Error(`${r.op_code}: time and speed cannot be negative`);
    if (pct < 0 || pct > 50) throw new Error(`${r.op_code}: expected wastage must be between 0 and 50%`);
    await pool.query(
      `INSERT INTO mfg_op_plan_defaults (industry_id, op_code, setup_min, speed_per_hour, expected_wastage_pct, updated_at)
       VALUES ($1,$2,$3,$4,$5,NOW())
       ON CONFLICT (industry_id, op_code) DO UPDATE SET setup_min=$3, speed_per_hour=$4, expected_wastage_pct=$5, updated_at=NOW()`,
      [industryId, r.op_code, setup, speed, pct]);
  }
  return fetchDefaults(industryId);
};

// ── build the plan for one Work Order (idempotent: rebuilds) ─────
// Pure maths (exported for tests): stages run one after another.
// Routing-step value wins when it is set; otherwise the workspace "Stage settings" default is used.
const _isSet = (v) => v !== undefined && v !== null && v !== '';
const computeStages = (ops, defaults, startAt) => {
  let cursor = new Date(startAt);
  return ops.map((o) => {
    const d = defaults[o.op_code] || FACTORY[o.op_code] || FALLBACK;
    const setup = _isSet(o.r_setup) ? n(o.r_setup) : n(d.setup_min);
    const speed = n(o.r_speed) > 0 ? n(o.r_speed) : n(d.speed_per_hour);          // speed 0 = "not set"
    const pct = _isSet(o.r_wastage) ? n(o.r_wastage) : n(d.expected_wastage_pct);
    const qty = n(o.planned_qty);
    const wastageQty = r2(qty * pct / 100);
    const run = speed > 0 ? ((qty + wastageQty) / speed) * 60 : 0;
    const minutes = r2(setup + run);                                              // working minutes
    const start = addWorkMinutes(cursor, 0);                                      // snaps to next shift start (skips nights / Sunday)
    const end = addWorkMinutes(start, minutes);
    cursor = end;
    return {
      wo_operation_id: String(o.id), seq_no: o.seq_no, op_code: o.op_code, op_name: o.op_name,
      plan_qty: r2(qty), setup_min: setup, speed_per_hour: speed,
      expected_wastage_pct: pct, expected_wastage_qty: wastageQty,
      planned_minutes: minutes, planned_start: start, planned_end: end,
    };
  });
};

const buildPlan = async (industryId, woId, { startAt } = {}) => {
  await ensureSchema();
  await ensureStepColumns();   // make_ready_min / speed_per_hr / exp_wastage_pct columns on routing steps
  const ops = (await pool.query(
    `SELECT o.id, o.seq_no, o.op_code, o.op_name, o.planned_qty,
            s.make_ready_min AS r_setup, s.speed_per_hr AS r_speed, s.exp_wastage_pct AS r_wastage
       FROM mfg_wo_operations o
       JOIN mfg_work_orders w ON w.id = o.wo_id
       LEFT JOIN mfg_routing_steps s
              ON s.routing_id = w.routing_id AND s.operation_id = o.operation_id AND s.industry_id = o.industry_id
      WHERE o.industry_id=$1 AND o.wo_id::text=$2 ORDER BY o.seq_no`, [industryId, String(woId)])).rows;
  if (!ops.length) throw new Error('This Work Order has no stages to plan.');
  const defs = Object.fromEntries((await fetchDefaults(industryId)).map(d => [d.op_code, d]));
  const stages = computeStages(ops, defs, startAt || new Date());
  await pool.query('DELETE FROM mfg_wo_stage_plan WHERE industry_id=$1 AND wo_id=$2', [industryId, String(woId)]);
  for (const s of stages) {
    await pool.query(
      `INSERT INTO mfg_wo_stage_plan (industry_id, wo_id, wo_operation_id, seq_no, op_code, op_name, plan_qty, setup_min,
         speed_per_hour, expected_wastage_pct, expected_wastage_qty, planned_minutes, planned_start, planned_end)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [industryId, String(woId), s.wo_operation_id, s.seq_no, s.op_code, s.op_name, s.plan_qty, s.setup_min,
       s.speed_per_hour, s.expected_wastage_pct, s.expected_wastage_qty, s.planned_minutes, s.planned_start, s.planned_end]);
  }
  return fetchPlanView(industryId, woId);
};

// ── planned vs actual ───────────────────────────────────────────
const fetchPlanView = async (industryId, woId) => {
  await ensureSchema();
  const rows = (await pool.query(
    `SELECT p.*, o.status, o.started_at, o.ended_at, o.input_qty, o.completed_qty, o.rejected_qty, o.wastage_qty
       FROM mfg_wo_stage_plan p
       LEFT JOIN mfg_wo_operations o ON o.id::text = p.wo_operation_id
      WHERE p.industry_id=$1 AND p.wo_id=$2 ORDER BY p.seq_no`, [industryId, String(woId)])).rows;
  const now = Date.now();
  const stages = rows.map((r) => {
    const status = r.status || 'pending';
    const pend = new Date(r.planned_end).getTime();
    const loss = n(r.rejected_qty) + n(r.wastage_qty);
    let delay_min = 0;
    if (status === 'completed' && r.ended_at) delay_min = Math.round((new Date(r.ended_at).getTime() - pend) / 60000);
    else if (status !== 'completed' && now > pend) delay_min = Math.round((now - pend) / 60000);
    return {
      op_code: r.op_code, op_name: r.op_name, seq_no: r.seq_no, status,
      plan_qty: n(r.plan_qty), planned_minutes: n(r.planned_minutes),
      planned_start: r.planned_start, planned_end: r.planned_end,
      expected_wastage_pct: n(r.expected_wastage_pct), expected_wastage_qty: n(r.expected_wastage_qty),
      completed_qty: n(r.completed_qty), actual_loss_qty: r2(loss),
      actual_loss_pct: n(r.input_qty) > 0 ? r2((loss / n(r.input_qty)) * 100) : 0,
      ended_at: r.ended_at,
      overdue: status !== 'completed' && now > pend,
      delay_min,
      loss_over: loss > n(r.expected_wastage_qty) + 0.0001,
    };
  });
  const job = (await pool.query(
    'SELECT job_no, delivery_date FROM mfg_job_orders WHERE industry_id=$1 AND wo_id=$2 LIMIT 1', [industryId, String(woId)])
    .catch(() => ({ rows: [] }))).rows[0] || null;
  const eta = stages.length ? stages[stages.length - 1].planned_end : null;
  let late_hours = null;
  if (eta && job?.delivery_date) {
    const due = new Date(job.delivery_date); due.setHours(23, 59, 59, 999);          // delivery counts to end of that day
    late_hours = r2((new Date(eta).getTime() - due.getTime()) / 3600000);
  }
  return {
    has_plan: stages.length > 0, stages,
    planned_start: stages[0]?.planned_start || null, eta,
    total_minutes: r2(stages.reduce((a, s) => a + s.planned_minutes, 0)),
    expected_loss_qty: r2(stages.reduce((a, s) => a + s.expected_wastage_qty, 0)),
    actual_loss_qty: r2(stages.reduce((a, s) => a + s.actual_loss_qty, 0)),
    delivery_date: job?.delivery_date || null, late_hours,
  };
};

module.exports = { fetchDefaults, saveDefaults, buildPlan, fetchPlanView, computeStages, FACTORY };