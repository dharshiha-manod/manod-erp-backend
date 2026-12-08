/**
 * services/printing/productionPlan.js
 * ─────────────────────────────────────────────────────────────────
 * Printing & Packaging — PRODUCTION PLANNING (Printing only).
 *
 * Per routing stage:  make-ready minutes, speed (units/hour), expected wastage %
 * On job release the system works out, for every stage:
 *   expected wastage qty = planned qty × wastage% / 100
 *   run minutes          = make-ready + planned qty ÷ speed × 60
 *   planned start / end  = stages back-to-back inside the working shift
 * Job finish = last stage end. Finish after delivery date → late.
 *
 * Nothing here moves quantity. Stages still move only when a person
 * enters completed qty (mfgStageService). This only plans and compares.
 * Columns self-heal on first use (no manual migration).
 * ─────────────────────────────────────────────────────────────────
 */
const pool = require('../../config/database');

const n = (v, d = 0) => (v === undefined || v === null || v === '' ? d : parseFloat(v));
const r2 = (v) => Math.round(v * 100) / 100;

// Working shift (factory local time, IST). Sunday off.
const TZ_OFFSET_MIN = 330;      // IST = UTC + 5:30
const SHIFT_START_H = 9;
const SHIFT_END_H = 18;
const SUNDAY = 0;

// ── schema (self-healing) ─────────────────────────────────────────
let planSchemaReady = false;
const ensurePlanSchema = async () => {
  if (planSchemaReady) return;
  await pool.query(`
    ALTER TABLE mfg_routing_steps ADD COLUMN IF NOT EXISTS make_ready_min  NUMERIC(10,2);
    ALTER TABLE mfg_routing_steps ADD COLUMN IF NOT EXISTS speed_per_hr    NUMERIC(14,2);
    ALTER TABLE mfg_routing_steps ADD COLUMN IF NOT EXISTS exp_wastage_pct NUMERIC(6,2);
    ALTER TABLE mfg_wo_operations ADD COLUMN IF NOT EXISTS plan_wastage_qty NUMERIC(14,4);
    ALTER TABLE mfg_wo_operations ADD COLUMN IF NOT EXISTS plan_minutes     NUMERIC(10,2);
    ALTER TABLE mfg_wo_operations ADD COLUMN IF NOT EXISTS plan_start       TIMESTAMPTZ;
    ALTER TABLE mfg_wo_operations ADD COLUMN IF NOT EXISTS plan_end         TIMESTAMPTZ;
    ALTER TABLE mfg_work_orders   ADD COLUMN IF NOT EXISTS plan_finish_at   TIMESTAMPTZ;
    ALTER TABLE mfg_work_orders   ADD COLUMN IF NOT EXISTS plan_late        BOOLEAN DEFAULT false;
    ALTER TABLE IF EXISTS mfg_job_orders ADD COLUMN IF NOT EXISTS plan_finish_at   TIMESTAMPTZ;
    ALTER TABLE IF EXISTS mfg_job_orders ADD COLUMN IF NOT EXISTS plan_late        BOOLEAN DEFAULT false;
  `);
  planSchemaReady = true;
};

// ── shift calendar ────────────────────────────────────────────────
// Work in "local clock" ms (UTC ms + offset) so getUTC* reads factory time.
const toLocal = (d) => new Date(d.getTime() + TZ_OFFSET_MIN * 60000);
const fromLocal = (d) => new Date(d.getTime() - TZ_OFFSET_MIN * 60000);

const _atHour = (local, h) => {
  const x = new Date(local.getTime());
  x.setUTCHours(h, 0, 0, 0);
  return x;
};

// Move a local time to the next moment the shift is running
const _nextWorking = (local) => {
  let x = new Date(local.getTime());
  for (let guard = 0; guard < 14; guard++) {
    if (x.getUTCDay() === SUNDAY) { x = _atHour(new Date(x.getTime() + 86400000), SHIFT_START_H); continue; }
    if (x < _atHour(x, SHIFT_START_H)) return _atHour(x, SHIFT_START_H);
    if (x >= _atHour(x, SHIFT_END_H)) { x = _atHour(new Date(x.getTime() + 86400000), SHIFT_START_H); continue; }
    return x;
  }
  return x;
};

// Add working minutes to a real Date, skipping nights and Sundays
const addWorkMinutes = (start, minutes) => {
  let local = _nextWorking(toLocal(start));
  let left = Math.max(0, n(minutes));
  while (left > 0.0001) {
    const room = (_atHour(local, SHIFT_END_H) - local) / 60000;
    if (left <= room) { local = new Date(local.getTime() + left * 60000); left = 0; break; }
    left -= room;
    local = _nextWorking(_atHour(new Date(local.getTime() + 86400000), SHIFT_START_H));
  }
  return fromLocal(local);
};

// ── the plan (pure) ───────────────────────────────────────────────
// stages: [{ op_name, planned_qty, make_ready_min, speed_per_hr, exp_wastage_pct }] in order
const buildPlan = (stages, startAt = new Date(), deliveryDate = null) => {
  let cursor = new Date(startAt);
  const missing_speed = [];
  const out = stages.map((s) => {
    const qty = n(s.planned_qty);
    const speed = n(s.speed_per_hr);
    const mr = n(s.make_ready_min);
    if (!(speed > 0)) missing_speed.push(s.op_name);
    const minutes = r2(mr + (speed > 0 ? (qty / speed) * 60 : 0));
    const plan_start = addWorkMinutes(cursor, 0);
    const plan_end = addWorkMinutes(plan_start, minutes);
    cursor = plan_end;
    return {
      ...s,
      plan_wastage_qty: r2(qty * n(s.exp_wastage_pct) / 100),
      plan_minutes: minutes,
      plan_start,
      plan_end,
      has_speed: speed > 0,
    };
  });
  const finish_at = out.length ? out[out.length - 1].plan_end : null;
  let late = false;
  if (finish_at && deliveryDate) {
    const due = new Date(deliveryDate);
    due.setHours(23, 59, 59, 999);
    late = finish_at > due;
  }
  return {
    stages: out,
    finish_at,
    late,
    total_minutes: r2(out.reduce((a, s) => a + s.plan_minutes, 0)),
    total_plan_wastage: r2(out.reduce((a, s) => a + s.plan_wastage_qty, 0)),
    missing_speed,
  };
};

// ── preview before release (job screen) ───────────────────────────
// Planned qty per stage worked backwards from boxes, same as the engine.
const previewPlan = async (industryId, { routing_id, qty_boxes, ups, delivery_date } = {}) => {
  if (!routing_id || !(n(qty_boxes) > 0)) return null;
  await ensurePlanSchema();
  const steps = (await pool.query(
    `SELECT s.seq_no, s.make_ready_min, s.speed_per_hr, s.exp_wastage_pct,
            o.code AS op_code, o.name AS op_name, o.uom_factor
       FROM mfg_routing_steps s JOIN mfg_operations o ON o.id = s.operation_id
      WHERE s.routing_id = $1 AND s.industry_id = $2 ORDER BY s.seq_no`,
    [routing_id, industryId])).rows;
  if (!steps.length) return null;
  const u = Math.max(1, Math.floor(n(ups, 1)));
  steps.forEach((s) => { if (s.op_code === 'DIE') s.uom_factor = u; });
  const planned = new Array(steps.length);
  planned[steps.length - 1] = n(qty_boxes) / n(steps[steps.length - 1].uom_factor, 1);
  for (let i = steps.length - 2; i >= 0; i--) planned[i] = planned[i + 1] / n(steps[i].uom_factor, 1);
  const stages = steps.map((s, i) => ({ ...s, planned_qty: r2(planned[i]) }));
  return buildPlan(stages, new Date(), delivery_date);
};

// ── apply on release: write planned values onto the Work Order ─────
const applyPlanToWo = async (industryId, woId, { jobId = null, deliveryDate = null, startAt = new Date() } = {}) => {
  await ensurePlanSchema();
  const wo = (await pool.query('SELECT id, routing_id FROM mfg_work_orders WHERE id=$1 AND industry_id=$2', [woId, industryId])).rows[0];
  if (!wo || !wo.routing_id) return null;
  const ops = (await pool.query(
    `SELECT o.id, o.op_name, o.planned_qty, s.make_ready_min, s.speed_per_hr, s.exp_wastage_pct
       FROM mfg_wo_operations o
       LEFT JOIN mfg_routing_steps s ON s.routing_id = $3 AND s.operation_id = o.operation_id AND s.industry_id = $2
      WHERE o.wo_id = $1 AND o.industry_id = $2 ORDER BY o.seq_no`,
    [woId, industryId, wo.routing_id])).rows;
  if (!ops.length) return null;
  const p = buildPlan(ops, startAt, deliveryDate);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const s of p.stages) {
      await client.query(
        `UPDATE mfg_wo_operations SET plan_wastage_qty=$1, plan_minutes=$2, plan_start=$3, plan_end=$4, updated_at=NOW() WHERE id=$5`,
        [s.plan_wastage_qty, s.plan_minutes, s.plan_start, s.plan_end, s.id]);
    }
    await client.query('UPDATE mfg_work_orders SET plan_finish_at=$1, plan_late=$2, updated_at=NOW() WHERE id=$3',
      [p.finish_at, p.late, woId]);
    if (jobId) {
      await client.query('UPDATE mfg_job_orders SET plan_finish_at=$1, plan_late=$2, updated_at=NOW() WHERE id=$3 AND industry_id=$4',
        [p.finish_at, p.late, jobId, industryId]);
    }
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  return p;
};

module.exports = { ensurePlanSchema, addWorkMinutes, buildPlan, previewPlan, applyPlanToWo };