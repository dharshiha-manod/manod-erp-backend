/**
 * services/mfgStageService.js
 * ─────────────────────────────────────────────────────────────────
 * Manufacturing Engine — routed Work Orders:
 *   attach routing → issue RM → stage updates → WIP transfers → QC →
 *   Finished Goods posting → audit → reports.
 *
 * UNIT RULE   op.completed_qty etc. are in the op's INPUT unit.
 *             next.input += completed * op.uom_factor
 *             FG qty     = accepted(last op) * last.uom_factor
 * WIP RULE    pending(op)     = input - completed - rejected - wastage
 *             wip_balance(op) = input - rejected - wastage - transferred
 * LOCKING     every mutation locks the Work Order row first, so all
 *             stages of one WO are serialised (no double transfer).
 * IDEMPOTENCY client idempotency_key on stage logs / QC; every ledger
 *             row has a unique key derived from its source row.
 * Legacy (flow_mode='legacy') Work Orders are never touched here.
 * ─────────────────────────────────────────────────────────────────
 */
const pool = require('../config/database');
const { logActivity } = require('./activityLogService');
const stockLocationService = require('./stockLocationService');
const notificationEngine = require('./notificationEngine');
const mfg = require('./manufacturingService');

const EPS = 0.0001;
const n = (v, d = 0) => (v === undefined || v === null || v === '' ? d : parseFloat(v));
const r4 = (v) => Math.round(v * 10000) / 10000;
const pendingOf = (o) => n(o.input_qty) - n(o.completed_qty) - n(o.rejected_qty) - n(o.wastage_qty);

// ── helpers ───────────────────────────────────────────────────────
const _userName = async (client, userId) => {
  if (!userId) return null;
  try {
    const r = await client.query('SELECT full_name FROM users WHERE id=$1', [userId]);
    return r.rows[0]?.full_name || null;
  } catch { return null; }
};

const _audit = async (client, { industryId, woId, opId = null, action, qty = null, before = null, after = null, detail = null, user }) => {
  await client.query(
    `INSERT INTO mfg_audit_log (industry_id, wo_id, wo_operation_id, action, qty, before_data, after_data, detail, user_id, user_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [industryId, woId, opId, action, qty, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null,
     detail, user?.id || null, user?.name || null]);
};

const _ledger = async (client, { industryId, woId, fromOp = null, toOp = null, type, qty, size = null, logId = null, qcId = null, key, note = null, user }) => {
  if (!(qty > EPS)) return null;
  const r = await client.query(
    `INSERT INTO mfg_wip_ledger (industry_id, wo_id, from_op_id, to_op_id, movement_type, qty, size, source_log_id, source_qc_id, idempotency_key, note, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (industry_id, idempotency_key) DO NOTHING RETURNING id`,
    [industryId, woId, fromOp, toOp, type, r4(qty), size, logId, qcId, key, note, user?.id || null]);
  return r.rows[0]?.id || null;   // null => this exact movement already exists (duplicate ignored)
};

const _bumpSize = (client, industryId, opId, size, d = {}) =>
  client.query(
    `INSERT INTO mfg_wo_op_sizes (industry_id, wo_operation_id, size, planned_qty, input_qty, completed_qty, rejected_qty, wastage_qty, transferred_qty)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (wo_operation_id, size) DO UPDATE SET
       planned_qty = mfg_wo_op_sizes.planned_qty + EXCLUDED.planned_qty,
       input_qty = mfg_wo_op_sizes.input_qty + EXCLUDED.input_qty,
       completed_qty = mfg_wo_op_sizes.completed_qty + EXCLUDED.completed_qty,
       rejected_qty = mfg_wo_op_sizes.rejected_qty + EXCLUDED.rejected_qty,
       wastage_qty = mfg_wo_op_sizes.wastage_qty + EXCLUDED.wastage_qty,
       transferred_qty = mfg_wo_op_sizes.transferred_qty + EXCLUDED.transferred_qty`,
    [industryId, opId, size, d.planned || 0, d.input || 0, d.completed || 0, d.rejected || 0, d.wastage || 0, d.transferred || 0]);

const _lockWo = async (client, industryId, woId) => {
  const r = await client.query('SELECT * FROM mfg_work_orders WHERE id=$1 AND industry_id=$2 FOR UPDATE', [woId, industryId]);
  if (!r.rows[0]) throw new Error('Work order not found');
  return r.rows[0];
};
const _ops = async (client, woId) =>
  (await client.query('SELECT * FROM mfg_wo_operations WHERE wo_id=$1 ORDER BY seq_no', [woId])).rows;

const _requireRouted = (wo) => {
  if (wo.flow_mode !== 'routed') throw new Error(`${wo.wo_number} is a standard Work Order (no routing). Use the normal Start/Finish flow.`);
};
const _requireRunning = (wo) => {
  _requireRouted(wo);
  if (!wo.rm_issued_at) throw new Error('Issue raw materials (start the Work Order) before updating stages.');
  if (wo.status === 'completed') throw new Error('This Work Order is already completed.');
  if (wo.status === 'cancelled') throw new Error('This Work Order is cancelled.');
};

const _sizeRows = async (client, opId) =>
  (await client.query('SELECT * FROM mfg_wo_op_sizes WHERE wo_operation_id=$1 ORDER BY id', [opId])).rows;

// ═════════════ STATUS RECOMPUTE (+ WO progress) ═════════════
const _recompute = async (client, wo) => {
  const ops = await _ops(client, wo.id);
  let prevDone = !!wo.rm_issued_at;
  let doneCount = 0;
  for (const o of ops) {
    const pend = pendingOf(o);
    const hold = n(o.qc_hold_qty);
    let status;
    if (prevDone && pend <= EPS && hold <= EPS) status = 'completed';
    else if (hold > EPS && pend <= EPS) status = 'qc_hold';
    else if (o.started_at || n(o.completed_qty) + n(o.rejected_qty) + n(o.wastage_qty) > EPS || hold > EPS) status = 'in_progress';
    else status = 'pending';
    if (status === 'completed') doneCount++;
    const ended = status === 'completed' ? (o.ended_at || new Date()) : null;
    if (status !== o.status || (status !== 'completed' && o.ended_at)) {
      await client.query('UPDATE mfg_wo_operations SET status=$1, ended_at=$2, updated_at=NOW() WHERE id=$3', [status, ended, o.id]);
    }
    o.status = status;
    prevDone = status === 'completed';
  }
  const progress = ops.length ? Math.round((doneCount / ops.length) * 100) : 0;
  if (wo.status !== 'completed') {
    await client.query('UPDATE mfg_work_orders SET progress=$1, updated_at=NOW() WHERE id=$2', [progress, wo.id]);
  }
  return { ops, allDone: ops.length > 0 && doneCount === ops.length };
};

// ═════════════ ATTACH ROUTING (WO → stages) ═════════════
const _attachRouting = async (client, industryId, wo, routingId, sizes, user, uomOverrides = null) => {
  if (wo.flow_mode === 'routed') throw new Error('Work order already has a routing.');
  if (wo.status !== 'planned') throw new Error('A routing can only be attached to a planned Work Order.');
  const prod = await client.query('SELECT 1 FROM mfg_production WHERE wo_id=$1 LIMIT 1', [wo.id]);
  if (prod.rows[0]) throw new Error('This Work Order already has production entries — cannot attach a routing.');

  const rt = await client.query(`SELECT * FROM mfg_routings WHERE id=$1 AND industry_id=$2 AND status='active'`, [routingId, industryId]);
  if (!rt.rows[0]) throw new Error('Routing not found in this workspace');
  const steps = (await client.query(
    `SELECT s.*, o.code AS op_code, o.name AS op_name, o.qc_required AS o_qc, o.rework_allowed, o.scrap_allowed,
            o.uom_factor, o.track_sizes, o.default_machine_id, o.is_active
     FROM mfg_routing_steps s JOIN mfg_operations o ON o.id=s.operation_id
     WHERE s.routing_id=$1 AND s.industry_id=$2 ORDER BY s.seq_no`, [routingId, industryId])).rows;
  if (!steps.length) throw new Error('This routing has no operations.');
    if (steps.some(s => !s.is_active)) throw new Error('This routing uses an inactive operation. Fix the routing first.');
  // Per-job unit factors (e.g. DIE = boxes per sheet for THIS job)
  if (uomOverrides) steps.forEach(s => { const f = n(uomOverrides[s.op_code]); if (f > 0) s.uom_factor = f; });

  // planned qty (in each op's input unit), computed backwards from the WO's finished qty
  const planned = new Array(steps.length);
  planned[steps.length - 1] = n(wo.quantity) / n(steps[steps.length - 1].uom_factor, 1);
  for (let i = steps.length - 2; i >= 0; i--) planned[i] = planned[i + 1] / n(steps[i].uom_factor, 1);

  const sizeList = Array.isArray(sizes) ? sizes.filter(s => s && s.size && n(s.qty) > 0) : [];
  if (sizeList.length) {
    const tot = sizeList.reduce((a, s) => a + n(s.qty), 0);
    if (Math.abs(tot - n(wo.quantity)) > 0.001) throw new Error(`Size-wise quantities (${tot}) must add up to the Work Order quantity (${wo.quantity}).`);
  }

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const isLast = i === steps.length - 1;
    const machineId = s.machine_id || s.default_machine_id || null;
    const ins = await client.query(
      `INSERT INTO mfg_wo_operations
       (industry_id, wo_id, operation_id, seq_no, op_code, op_name, qc_required, rework_allowed, scrap_allowed,
        output_type, uom_factor, track_sizes, machine_id, resource_id, planned_qty)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
      [industryId, wo.id, s.operation_id, s.seq_no, s.op_code, s.op_name,
       isLast ? true : (s.qc_required !== null ? s.qc_required : s.o_qc),   // last stage ALWAYS has final QC
       s.rework_allowed, s.scrap_allowed, isLast ? 'final' : 'wip', s.uom_factor, !!s.track_sizes,
       machineId, s.resource_id || null, r4(planned[i])]);
    if (sizeList.length && s.track_sizes) {
      // planned per size flows through the same unit factors
      let f = 1;
      for (let k = i; k < steps.length; k++) f *= n(steps[k].uom_factor, 1);
      for (const sz of sizeList) await _bumpSize(client, industryId, ins.rows[0].id, String(sz.size).trim(), { planned: r4(n(sz.qty) / f) });
    }
  }

  // raw-material lines = BOM scaled to the WO quantity
  if (wo.bom_id) {
    const bom = (await client.query('SELECT * FROM mfg_bom WHERE id=$1 AND industry_id=$2', [wo.bom_id, industryId])).rows[0];
    if (bom) {
      const scale = n(wo.quantity) / (n(bom.quantity) || 1);
      const items = (await client.query('SELECT * FROM mfg_bom_items WHERE bom_id=$1 ORDER BY id', [wo.bom_id])).rows;
      for (const it of items) {
        await client.query(
          `INSERT INTO mfg_wo_materials (industry_id, wo_id, product_id, item_name, unit, planned_qty, unit_cost)
           VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (wo_id, product_id) DO NOTHING`,
          [industryId, wo.id, it.product_id || null, it.item_name || null, it.unit || null, r4(n(it.quantity) * scale), n(it.cost)]);
      }
    }
  }

  await client.query(`UPDATE mfg_work_orders SET routing_id=$1, flow_mode='routed', updated_at=NOW() WHERE id=$2`, [routingId, wo.id]);
  await _audit(client, { industryId, woId: wo.id, action: 'ROUTING_ATTACH', qty: n(wo.quantity), detail: `Routing ${rt.rows[0].code} (${steps.length} stages)`, user });
};

const attachRouting = async (industryId, woId, { routing_id, sizes, uom_overrides } = {}, user) => {
  if (!routing_id) throw new Error('Routing is required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const wo = await _lockWo(client, industryId, woId);
    user = { ...user, name: await _userName(client, user?.id) };
    await _attachRouting(client, industryId, wo, routing_id, sizes, user, uom_overrides);
    await client.query('COMMIT');
    return fetchWorkOrderDetail(industryId, woId);
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
};

// Create a WO through the existing service, then attach routing atomically-ish
// (if attaching fails the freshly-created WO is removed — nothing is left half-built).
const createRoutedWorkOrder = async (industryId, data, user) => {
  if (!data.routing_id) throw new Error('Routing is required');
  const wo = await mfg.createWorkOrder(industryId, data);
  try {
       return await attachRouting(industryId, wo.id, { routing_id: data.routing_id, sizes: data.sizes, uom_overrides: data.uom_overrides }, user);
  } catch (e) {
    await pool.query('DELETE FROM mfg_work_orders WHERE id=$1 AND industry_id=$2 AND flow_mode=$3', [wo.id, industryId, 'legacy']);
    throw e;
  }
};

// ═════════════ RM ISSUE (start routed WO) ═════════════
const issueMaterials = async (industryId, woId, payload = {}, user) => {
  const client = await pool.connect();
  let lowStock = [];
  try {
    await client.query('BEGIN');
    const wo = await _lockWo(client, industryId, woId);
    _requireRouted(wo);
    if (wo.rm_issued_at) { await client.query('ROLLBACK'); return fetchWorkOrderDetail(industryId, woId); } // idempotent
    if (wo.status === 'cancelled') throw new Error('This Work Order is cancelled.');
    user = { ...user, name: await _userName(client, user?.id) };

    const locationId = await stockLocationService.resolveLocationId(client, industryId, payload.location_id ?? null);
    const mats = (await client.query('SELECT * FROM mfg_wo_materials WHERE wo_id=$1 ORDER BY id', [woId])).rows;
    for (const m of mats) {
      const qty = n(m.planned_qty);
      if (m.product_id && qty > 0) {
        const p = await client.query('SELECT id, purchase_price_exc_tax FROM products WHERE id=$1 AND industry_id=$2 FOR UPDATE', [m.product_id, industryId]);
        if (!p.rows[0]) throw new Error(`Material product not found: ${m.item_name || m.product_id}`);
        await stockLocationService.adjustStockAtLocation(client, m.product_id, locationId, -qty);   // throws if insufficient → full rollback
        lowStock.push(m.product_id);
        const cost = n(m.unit_cost) > 0 ? n(m.unit_cost) : n(p.rows[0].purchase_price_exc_tax);
        await client.query('UPDATE mfg_wo_materials SET issued_qty=$1, location_id=$2, unit_cost=$3, issued_at=NOW() WHERE id=$4', [qty, locationId, cost, m.id]);
      } else {
        await client.query('UPDATE mfg_wo_materials SET issued_qty=$1, issued_at=NOW() WHERE id=$2', [qty, m.id]);
      }
    }

    const ops = await _ops(client, woId);
    if (!ops.length) throw new Error('Work order has no stages.');
    const first = ops[0];
    // Job-linked WO: issued board INCLUDES the wastage allowance, so the first stage must receive all of it
    const boardIn = await _jobBoardQty(client, industryId, wo, mats);
    const firstIn = boardIn > n(first.planned_qty) ? boardIn : n(first.planned_qty);
    await client.query('UPDATE mfg_wo_operations SET input_qty=$1, updated_at=NOW() WHERE id=$2', [r4(firstIn), first.id]);
    for (const s of await _sizeRows(client, first.id)) {
      await client.query('UPDATE mfg_wo_op_sizes SET input_qty=planned_qty WHERE id=$1', [s.id]);
    }
    await _ledger(client, { industryId, woId, toOp: first.id, type: 'RM_START', qty: firstIn, key: `wo:${woId}:rm_start`,
      note: firstIn > n(first.planned_qty) ? `Raw material issued (incl. ${r4(firstIn - n(first.planned_qty))} wastage allowance)` : 'Raw material issued', user });

    await client.query(`UPDATE mfg_work_orders SET rm_issued_at=NOW(), status='in_progress', updated_at=NOW() WHERE id=$1`, [woId]);
    await _audit(client, { industryId, woId, action: 'RM_ISSUE', detail: `${mats.length} material line(s) issued`, after: mats.map(m => ({ item: m.item_name, qty: n(m.planned_qty) })), user });
    await client.query('COMMIT');
    logActivity({ module: 'Manufacturing', action: `Started routed Work Order ${wo.wo_number}`, detail: 'Raw material issued' });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  lowStock.forEach(id => notificationEngine.checkAndAlertLowStock(id).catch(() => {}));
  return fetchWorkOrderDetail(industryId, woId);
};

const returnMaterial = async (industryId, woId, { product_id, qty } = {}, user) => {
  const q = n(qty);
  if (!product_id || !(q > 0)) throw new Error('Product and a quantity greater than 0 are required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const wo = await _lockWo(client, industryId, woId);
    _requireRouted(wo);
    if (wo.fg_posted_at) throw new Error('Finished goods already posted — materials can no longer be returned.');
    const m = (await client.query('SELECT * FROM mfg_wo_materials WHERE wo_id=$1 AND product_id=$2 FOR UPDATE', [woId, product_id])).rows[0];
    if (!m) throw new Error('Material is not part of this Work Order');
    if (q > n(m.issued_qty) - n(m.returned_qty) + EPS) throw new Error(`Only ${r4(n(m.issued_qty) - n(m.returned_qty))} can be returned.`);
    user = { ...user, name: await _userName(client, user?.id) };
    await stockLocationService.adjustStockAtLocation(client, product_id, m.location_id, q);
    await client.query('UPDATE mfg_wo_materials SET returned_qty=returned_qty+$1 WHERE id=$2', [q, m.id]);
    await _audit(client, { industryId, woId, action: 'RM_RETURN', qty: q, detail: m.item_name, user });
    await client.query('COMMIT');
    return fetchWorkOrderDetail(industryId, woId);
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
};
// Board line of the Job that created this WO (null when the WO has no Job)
const _jobBoardMaterial = async (client, industryId, wo, mats) => {
  if (!wo.job_id) return null;
  const j = (await client.query('SELECT board_product_id FROM mfg_job_orders WHERE id::text=$1 AND industry_id=$2', [String(wo.job_id), industryId])).rows[0];
  if (!j?.board_product_id) return null;
  return (mats || (await client.query('SELECT * FROM mfg_wo_materials WHERE wo_id=$1', [wo.id])).rows)
    .find(m => String(m.product_id) === String(j.board_product_id)) || null;
};
const _jobBoardQty = async (client, industryId, wo, mats) => {
  const m = await _jobBoardMaterial(client, industryId, wo, mats);
  return m ? n(m.planned_qty) : 0;
};

// Ledger may have a fixed list of movement types. RM_RETURN is new -> lift that list once (outside any transaction).
let ledgerTypesReady = false;
const _ensureLedgerTypes = async () => {
  if (ledgerTypesReady) return;
  try {
    const cs = await pool.query(
      `SELECT conname FROM pg_constraint WHERE conrelid='mfg_wip_ledger'::regclass AND contype='c'
         AND pg_get_constraintdef(oid) ILIKE '%movement_type%'`);
    for (const c of cs.rows) await pool.query(`ALTER TABLE mfg_wip_ledger DROP CONSTRAINT "${c.conname}"`);
    ledgerTypesReady = true;
  } catch (e) { console.error('ledger type check not updated:', e.message); }
};

// Sheets issued (incl. wastage allowance) but never used at the FIRST stage go back to store.
// What was really spoiled must be entered as rejected / wastage with a reason (that is the wastage report).
const returnUnused = async (industryId, woId, p = {}, user) => {
  await _ensureLedgerTypes();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const wo = await _lockWo(client, industryId, woId);
    _requireRunning(wo);
    user = { ...user, name: await _userName(client, user?.id) };
    const ops = await _ops(client, woId);
    const first = ops[0];
    const mat = await _jobBoardMaterial(client, industryId, wo);
    if (!mat || !mat.product_id) throw new Error('Only the board of a Job Order can be returned this way.');
    const pend = pendingOf(first);
    if (first.qc_required && n(first.qc_hold_qty) > EPS) throw new Error(`Finish QC at ${first.op_name} first.`);
    if (pend <= EPS) throw new Error(`No unused sheets are left at ${first.op_name}.`);
    const qty = p.qty === undefined || p.qty === null || p.qty === '' ? pend : n(p.qty);
    if (!(qty > 0)) throw new Error('Quantity must be greater than 0');
    if (qty > pend + EPS) throw new Error(`Only ${r4(pend)} unused sheets are left at ${first.op_name}.`);
    const left = n(mat.issued_qty) - n(mat.returned_qty);
    if (qty > left + EPS) throw new Error(`Only ${r4(left)} can be returned to store.`);

    const lid = await _ledger(client, { industryId, woId, fromOp: first.id, type: 'RM_RETURN', qty,
      key: `wo:${woId}:rm_return:${p.idempotency_key || Date.now()}`, note: 'Unused sheets returned to store', user });
    if (lid === null) { await client.query('ROLLBACK'); return fetchWorkOrderDetail(industryId, woId); }   // double click

    await stockLocationService.adjustStockAtLocation(client, mat.product_id, mat.location_id, qty);
    await client.query('UPDATE mfg_wo_materials SET returned_qty=returned_qty+$1 WHERE id=$2', [qty, mat.id]);
    await client.query('UPDATE mfg_wo_operations SET input_qty=input_qty-$1, updated_at=NOW() WHERE id=$2', [qty, first.id]);
    await _audit(client, { industryId, woId, opId: first.id, action: 'RM_RETURN', qty, detail: `${r4(qty)} unused ${mat.item_name || 'sheets'} returned to store`, user });
    const { allDone } = await _recompute(client, wo);
    if (allDone) await _postFinishedGoods(client, industryId, wo, user);
    await client.query('COMMIT');
    return fetchWorkOrderDetail(industryId, woId);
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
};
// ═════════════ TRANSFER (one movement = one ledger row) ═════════════
const _transferForward = async (client, { industryId, wo, op, ops, qty, size, logId, qcId, user }) => {
  const next = ops.find(o => o.seq_no === op.seq_no + 1);
  const outQty = qty * n(op.uom_factor, 1);
  const keyBase = logId ? `log:${logId}` : `qc:${qcId}`;
  const lid = await _ledger(client, {
    industryId, woId: wo.id, fromOp: op.id, toOp: next ? next.id : null,
    type: next ? 'TRANSFER' : 'FG_RECEIPT', qty: next ? outQty : outQty, size,
    logId, qcId, key: `${keyBase}:${next ? 'TRANSFER' : 'FG'}${size ? ':' + size : ''}`, user,
    note: next ? `${op.op_name} → ${next.op_name}` : `${op.op_name} → Finished goods (ready to post)`,
  });
  if (lid === null) return false; // duplicate movement ignored — counters must not move twice
  await client.query('UPDATE mfg_wo_operations SET transferred_qty=transferred_qty+$1, updated_at=NOW() WHERE id=$2', [qty, op.id]);
  if (next) {
    await client.query('UPDATE mfg_wo_operations SET input_qty=input_qty+$1, updated_at=NOW() WHERE id=$2', [r4(outQty), next.id]);
    next.input_qty = n(next.input_qty) + outQty;
  }
  if (size && op.track_sizes) {
    await _bumpSize(client, industryId, op.id, size, { transferred: qty });
    if (next && next.track_sizes) await _bumpSize(client, industryId, next.id, size, { input: outQty });
  }
  op.transferred_qty = n(op.transferred_qty) + qty;
  await _audit(client, { industryId, woId: wo.id, opId: op.id, action: next ? 'TRANSFER' : 'FG_READY', qty: r4(outQty),
    detail: next ? `${op.op_name} → ${next.op_name}${size ? ' (' + size + ')' : ''}` : `Final output ready${size ? ' (' + size + ')' : ''}`, user });
  return true;
};

// ═════════════ STAGE: start / update ═════════════
const _validateMachine = async (client, industryId, machineId) => {
  if (!machineId) return null;
  const m = await client.query('SELECT id FROM mfg_machines WHERE id=$1 AND industry_id=$2', [machineId, industryId]);
  if (!m.rows[0]) throw new Error('Selected machine does not belong to the active workspace');
  return machineId;
};

const startStage = async (industryId, opId, p = {}, user) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const meta = await client.query('SELECT wo_id FROM mfg_wo_operations WHERE id=$1 AND industry_id=$2', [opId, industryId]);
    if (!meta.rows[0]) throw new Error('Stage not found');
    const wo = await _lockWo(client, industryId, meta.rows[0].wo_id);
    _requireRunning(wo);
    const op = (await client.query('SELECT * FROM mfg_wo_operations WHERE id=$1 FOR UPDATE', [opId])).rows[0];
    if (n(op.input_qty) <= EPS) throw new Error('No WIP has reached this stage yet.');
    user = { ...user, name: await _userName(client, user?.id) };
    const machineId = await _validateMachine(client, industryId, p.machine_id || op.machine_id);
    const startedAt = p.started_at ? new Date(p.started_at) : new Date();
    const key = p.idempotency_key ? `start:${p.idempotency_key}` : null;
    const log = await client.query(
      `INSERT INTO mfg_wo_op_logs (industry_id, wo_id, wo_operation_id, event_type, machine_id, operator_name, started_at, notes, idempotency_key, created_by)
       VALUES ($1,$2,$3,'start',$4,$5,$6,$7,$8,$9) ON CONFLICT (industry_id, idempotency_key) DO NOTHING RETURNING id`,
      [industryId, wo.id, opId, machineId, p.operator_name || null, startedAt, p.notes || null, key, user?.id || null]);
    if (log.rows[0]) {
      await client.query(
        `UPDATE mfg_wo_operations SET started_at=COALESCE(started_at,$1), machine_id=COALESCE($2,machine_id),
           operator_name=COALESCE($3,operator_name), status='in_progress', updated_at=NOW() WHERE id=$4`,
        [startedAt, machineId, p.operator_name || null, opId]);
      await _audit(client, { industryId, woId: wo.id, opId, action: 'STAGE_START', detail: `${op.op_name} started${p.operator_name ? ' by ' + p.operator_name : ''}`, user });
    }
    await _recompute(client, wo);
    await client.query('COMMIT');
    return fetchWorkOrderDetail(industryId, wo.id);
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
};

const updateStage = async (industryId, opId, p = {}, user) => {
  const c = n(p.completed_qty), rj = n(p.rejected_qty), w = n(p.wastage_qty);
  if (c < 0 || rj < 0 || w < 0) throw new Error('Quantities cannot be negative');
  if (c + rj + w <= EPS) throw new Error('Enter completed, rejected or wastage quantity');
  if ((rj > EPS || w > EPS) && !p.reason_id && !String(p.reason_text || '').trim()) {
    throw new Error('A reason is required for rejected / wastage quantity');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const meta = await client.query('SELECT wo_id FROM mfg_wo_operations WHERE id=$1 AND industry_id=$2', [opId, industryId]);
    if (!meta.rows[0]) throw new Error('Stage not found');
    const wo = await _lockWo(client, industryId, meta.rows[0].wo_id);
    _requireRunning(wo);
    const ops = await _ops(client, wo.id);
    const op = ops.find(o => o.id === parseInt(opId));
    user = { ...user, name: await _userName(client, user?.id) };

    // duplicate submit (same idempotency key) → return current state, change nothing
    if (p.idempotency_key) {
      const dup = await client.query('SELECT id FROM mfg_wo_op_logs WHERE industry_id=$1 AND idempotency_key=$2', [industryId, `upd:${p.idempotency_key}`]);
      if (dup.rows[0]) { await client.query('ROLLBACK'); return fetchWorkOrderDetail(industryId, wo.id); }
    }

    const pend = pendingOf(op);
    if (c + rj + w > pend + EPS) {
      throw new Error(`${op.op_name}: only ${r4(pend)} available to process (WIP received ${r4(n(op.input_qty))}, already processed ${r4(n(op.completed_qty) + n(op.rejected_qty) + n(op.wastage_qty))}).`);
    }

    let size = null;
    if (op.track_sizes) {
      size = String(p.size || '').trim();
      if (!size) throw new Error('Select the size for this update.');
      const sr = (await client.query('SELECT * FROM mfg_wo_op_sizes WHERE wo_operation_id=$1 AND size=$2', [op.id, size])).rows[0];
      const sp = sr ? n(sr.input_qty) - n(sr.completed_qty) - n(sr.rejected_qty) - n(sr.wastage_qty) : 0;
      if (c + rj + w > sp + EPS) throw new Error(`Size ${size}: only ${r4(sp)} available to process.`);
    }

    const machineId = await _validateMachine(client, industryId, p.machine_id || op.machine_id);
    const startedAt = p.started_at ? new Date(p.started_at) : null;
    const endedAt = p.ended_at ? new Date(p.ended_at) : null;
    if (startedAt && endedAt && endedAt < startedAt) throw new Error('End time cannot be before start time');

    const log = await client.query(
      `INSERT INTO mfg_wo_op_logs
       (industry_id, wo_id, wo_operation_id, event_type, completed_qty, rejected_qty, wastage_qty, size, reason_id, reason_text,
        machine_id, operator_name, started_at, ended_at, notes, idempotency_key, created_by)
       VALUES ($1,$2,$3,'progress',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [industryId, wo.id, op.id, c, rj, w, size, p.reason_id || null, p.reason_text || null, machineId, p.operator_name || null,
       startedAt, endedAt, p.notes || null, p.idempotency_key ? `upd:${p.idempotency_key}` : null, user?.id || null]);
    const logId = log.rows[0].id;

    const before = { completed: n(op.completed_qty), rejected: n(op.rejected_qty), wastage: n(op.wastage_qty), pending: r4(pend) };
    await client.query(
      `UPDATE mfg_wo_operations SET completed_qty=completed_qty+$1, rejected_qty=rejected_qty+$2, wastage_qty=wastage_qty+$3,
         qc_hold_qty=qc_hold_qty+$4, started_at=COALESCE(started_at,$5,NOW()), machine_id=COALESCE($6,machine_id),
         operator_name=COALESCE($7,operator_name), updated_at=NOW() WHERE id=$8`,
      [c, rj, w, op.qc_required ? c : 0, startedAt, machineId, p.operator_name || null, op.id]);
    op.completed_qty = n(op.completed_qty) + c; op.rejected_qty = n(op.rejected_qty) + rj; op.wastage_qty = n(op.wastage_qty) + w;
    op.qc_hold_qty = n(op.qc_hold_qty) + (op.qc_required ? c : 0);
    if (size) await _bumpSize(client, industryId, op.id, size, { completed: c, rejected: rj, wastage: w });

    // rejects & wastage leave WIP immediately — each is its own ledger row
    await _ledger(client, { industryId, woId: wo.id, fromOp: op.id, type: 'REJECT', qty: rj, size, logId, key: `log:${logId}:REJECT`, note: p.reason_text, user });
    await _ledger(client, { industryId, woId: wo.id, fromOp: op.id, type: 'WASTAGE', qty: w, size, logId, key: `log:${logId}:WASTAGE`, note: p.reason_text, user });

    // good qty: straight to next stage, unless this stage needs QC first
    if (!op.qc_required && c > EPS) await _transferForward(client, { industryId, wo, op, ops, qty: c, size, logId, user });

    await _audit(client, { industryId, woId: wo.id, opId: op.id, action: 'STAGE_UPDATE', qty: c + rj + w, before,
      after: { completed: c, rejected: rj, wastage: w, size, machine_id: machineId, operator: p.operator_name || null },
      detail: `${op.op_name}: +${c} good, ${rj} rejected, ${w} wastage${p.reason_text ? ' — ' + p.reason_text : ''}`, user });

    const { allDone } = await _recompute(client, wo);
    if (allDone) await _postFinishedGoods(client, industryId, wo, user);
    await client.query('COMMIT');
    return fetchWorkOrderDetail(industryId, wo.id);
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
};

// ═════════════ QC (stage QC + final QC) ═════════════
const recordQC = async (industryId, opId, p = {}, user) => {
  const acc = n(p.accepted_qty), rej = n(p.rejected_qty), rwk = n(p.rework_qty), scr = n(p.scrap_qty);
  const insp = r4(acc + rej + rwk + scr);
  if ([acc, rej, rwk, scr].some(v => v < 0)) throw new Error('Quantities cannot be negative');
  if (insp <= EPS) throw new Error('Enter the inspected quantities');
  if ((rej > EPS || rwk > EPS || scr > EPS) && !p.reason_id && !String(p.reason_text || '').trim()) {
    throw new Error('A reason is required for rejected / rework / scrap quantity');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const meta = await client.query('SELECT wo_id FROM mfg_wo_operations WHERE id=$1 AND industry_id=$2', [opId, industryId]);
    if (!meta.rows[0]) throw new Error('Stage not found');
    const wo = await _lockWo(client, industryId, meta.rows[0].wo_id);
    _requireRunning(wo);
    const ops = await _ops(client, wo.id);
    const op = ops.find(o => o.id === parseInt(opId));
    user = { ...user, name: await _userName(client, user?.id) };

    if (!op.qc_required) throw new Error(`${op.op_name} does not require QC.`);
    if (p.idempotency_key) {
      const dup = await client.query('SELECT id FROM mfg_wo_qc WHERE industry_id=$1 AND idempotency_key=$2', [industryId, p.idempotency_key]);
      if (dup.rows[0]) { await client.query('ROLLBACK'); return fetchWorkOrderDetail(industryId, wo.id); }
    }
    if (insp > n(op.qc_hold_qty) + EPS) throw new Error(`Only ${r4(n(op.qc_hold_qty))} is waiting for QC at ${op.op_name}.`);
    if (scr > EPS && !op.scrap_allowed) throw new Error(`Scrap is not allowed at ${op.op_name}.`);

    let target = null;
    if (rwk > EPS) {
      if (!op.rework_allowed) throw new Error(`Rework is not allowed at ${op.op_name}.`);
      const tid = parseInt(p.rework_to_op_id || op.id);
      target = ops.find(o => o.id === tid);
      if (!target) throw new Error('Rework stage not found in this Work Order');
      if (target.seq_no > op.seq_no) throw new Error('Rework can only go back to this stage or an earlier one.');
    }

    let size = null;
    if (op.track_sizes) {
      size = String(p.size || '').trim();
      if (!size) throw new Error('Select the size for this QC.');
    }

    const isFinal = op.seq_no === ops[ops.length - 1].seq_no;
    const status = acc <= EPS ? 'rejected' : (acc + EPS >= insp ? 'approved' : 'partial');
    const refNo = await mfg._nextRef(client, 'mfg_wo_qc', 'WQC', industryId);
    const qc = (await client.query(
      `INSERT INTO mfg_wo_qc (industry_id, wo_id, wo_operation_id, ref_no, is_final, inspected_qty, accepted_qty, rejected_qty, rework_qty, scrap_qty,
         rework_to_op_id, reason_id, reason_text, size, inspector_name, status, notes, idempotency_key, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *`,
      [industryId, wo.id, op.id, refNo, isFinal, insp, acc, rej, rwk, scr, target ? target.id : null, p.reason_id || null,
       p.reason_text || null, size, p.inspector_name || null, status, p.notes || null, p.idempotency_key || null, user?.id || null])).rows[0];

    // 1. the units leave QC hold
    await client.query('UPDATE mfg_wo_operations SET qc_hold_qty=qc_hold_qty-$1, updated_at=NOW() WHERE id=$2', [insp, op.id]);
    op.qc_hold_qty = n(op.qc_hold_qty) - insp;

    // 2. rejected + scrap: they were counted "completed" → move to rejected
    const dead = rej + scr;
    if (dead > EPS) {
      await client.query('UPDATE mfg_wo_operations SET completed_qty=completed_qty-$1, rejected_qty=rejected_qty+$1 WHERE id=$2', [dead, op.id]);
      op.completed_qty = n(op.completed_qty) - dead; op.rejected_qty = n(op.rejected_qty) + dead;
      if (size) await _bumpSize(client, industryId, op.id, size, { completed: -dead, rejected: dead });
      await _ledger(client, { industryId, woId: wo.id, fromOp: op.id, type: 'REJECT', qty: rej, size, qcId: qc.id, key: `qc:${qc.id}:REJECT`, note: p.reason_text, user });
      await _ledger(client, { industryId, woId: wo.id, fromOp: op.id, type: 'SCRAP', qty: scr, size, qcId: qc.id, key: `qc:${qc.id}:SCRAP`, note: p.reason_text, user });
    }

    // 3. rework: units go back to the chosen stage
    if (rwk > EPS) {
      if (target.id === op.id) {
        await client.query('UPDATE mfg_wo_operations SET completed_qty=completed_qty-$1, rework_in_qty=rework_in_qty+$1 WHERE id=$2', [rwk, op.id]);
        op.completed_qty = n(op.completed_qty) - rwk;
        if (size) await _bumpSize(client, industryId, op.id, size, { completed: -rwk });
        await _ledger(client, { industryId, woId: wo.id, fromOp: op.id, toOp: op.id, type: 'REWORK', qty: rwk, size, qcId: qc.id, key: `qc:${qc.id}:REWORK`, note: 'Rework (same stage)', user });
      } else {
        let f = 1;                                              // unit factor between target input and this stage's input
        for (const o of ops) if (o.seq_no >= target.seq_no && o.seq_no < op.seq_no) f *= n(o.uom_factor, 1);
        const back = rwk / f;
        await client.query('UPDATE mfg_wo_operations SET completed_qty=completed_qty-$1, input_qty=input_qty-$1 WHERE id=$2', [rwk, op.id]);
        await client.query('UPDATE mfg_wo_operations SET input_qty=input_qty+$1, rework_in_qty=rework_in_qty+$1, ended_at=NULL WHERE id=$2', [r4(back), target.id]);
        op.completed_qty = n(op.completed_qty) - rwk; op.input_qty = n(op.input_qty) - rwk;
        if (size) {
          await _bumpSize(client, industryId, op.id, size, { completed: -rwk, input: -rwk });
          if (target.track_sizes) await _bumpSize(client, industryId, target.id, size, { input: back });
        }
        await _ledger(client, { industryId, woId: wo.id, fromOp: op.id, toOp: target.id, type: 'REWORK', qty: back, size, qcId: qc.id, key: `qc:${qc.id}:REWORK`, note: `Rework back to ${target.op_name}`, user });
      }
    }

    // 4. accepted → forward (or final output ready for FG posting)
    if (acc > EPS) await _transferForward(client, { industryId, wo, op, ops, qty: acc, size, qcId: qc.id, user });

    await _audit(client, { industryId, woId: wo.id, opId: op.id, action: isFinal ? 'QC_FINAL' : 'QC', qty: insp,
      after: { ref: refNo, accepted: acc, rejected: rej, rework: rwk, scrap: scr, rework_to: target?.op_name || null, status },
      detail: `${op.op_name} QC ${refNo}: ${acc} accepted, ${rej} rejected, ${rwk} rework, ${scr} scrap${p.reason_text ? ' — ' + p.reason_text : ''}`, user });

    const { allDone } = await _recompute(client, wo);
    if (allDone) await _postFinishedGoods(client, industryId, wo, user);
    await client.query('COMMIT');
    return fetchWorkOrderDetail(industryId, wo.id);
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
};

// ═════════════ FINISHED GOODS POSTING ═════════════
// Runs only when EVERY stage is completed (incl. final QC). Idempotent: fg_posted_at guard + WO row lock.
const _postFinishedGoods = async (client, industryId, wo, user) => {
  const fresh = (await client.query('SELECT * FROM mfg_work_orders WHERE id=$1 FOR UPDATE', [wo.id])).rows[0];
  if (fresh.fg_posted_at) return null;
  const ops = await _ops(client, wo.id);
  if (!ops.length || ops.some(o => o.status !== 'completed')) throw new Error('All stages must be completed before posting finished goods.');
  const seqOf = Object.fromEntries(ops.map(o => [o.id, o]));
  const cumFrom = (seq) => ops.filter(o => o.seq_no >= seq).reduce((a, o) => a * n(o.uom_factor, 1), 1);

  const led = (await client.query('SELECT * FROM mfg_wip_ledger WHERE wo_id=$1 AND industry_id=$2', [wo.id, industryId])).rows;
  const fgQty = r4(led.filter(l => l.movement_type === 'FG_RECEIPT').reduce((a, l) => a + n(l.qty), 0));
  const lostQty = r4(led.filter(l => ['REJECT', 'WASTAGE', 'SCRAP'].includes(l.movement_type))
    .reduce((a, l) => a + n(l.qty) * cumFrom(seqOf[l.from_op_id]?.seq_no || 1), 0));

  const mats = (await client.query('SELECT * FROM mfg_wo_materials WHERE wo_id=$1', [wo.id])).rows;
  const jwCost = await require('./printing/jobWorkService').total(client, industryId, wo.id);   // outsourced job-work charges
  const wasteCredit = await require('./printing/wasteService').total(client, industryId, wo.id);   // scrap / trim recovery value
  const matCost = mats.reduce((a, m) => a + (n(m.issued_qty) - n(m.returned_qty)) * n(m.unit_cost), 0);
  // printing / die / pasting charges + overhead, at the rates frozen on the estimate (job-linked WOs only)
  const pc = await require('./mfgJobService').processCharges(client, industryId, wo.id, fgQty, matCost + jwCost);
  const totalCost = r4(Math.max(0, matCost + jwCost + pc.process + pc.overhead - wasteCredit));
  let productionId = null;
  if (fgQty > EPS) {
    const prod = (await client.query('SELECT id, name, current_stock, purchase_price_exc_tax FROM products WHERE id=$1 AND industry_id=$2 FOR UPDATE', [wo.product_id, industryId])).rows[0];
    if (!prod) throw new Error('Finished product not found.');
    const oldStock = n(prod.current_stock), oldCost = n(prod.purchase_price_exc_tax);
    const unitCost = totalCost / fgQty;
    const newStock = oldStock + fgQty;
    const newAvg = unitCost > 0 ? (newStock > 0 ? (oldStock * oldCost + fgQty * unitCost) / newStock : unitCost) : oldCost;
    const locationId = mats.find(m => m.location_id)?.location_id || null;
    await stockLocationService.adjustStockAtLocation(client, wo.product_id, locationId, fgQty);
    await client.query('UPDATE products SET purchase_price_exc_tax=$1, updated_at=NOW() WHERE id=$2', [newAvg, wo.product_id]);

    const refNo = await mfg._nextRef(client, 'mfg_production', 'PRD', industryId);
    const bomRow = wo.bom_id ? (await client.query('SELECT product_code FROM mfg_bom WHERE id=$1', [wo.bom_id])).rows[0] : null;
    const ins = await client.query(
      `INSERT INTO mfg_production (industry_id, ref_no, location, product, product_id, quantity, scrap_qty, scrap_reason, total_cost, date,
         recipe_used, bom_id, notes, wo_id, run_status, finished_at, created_at)
       VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,$8,CURRENT_DATE,$9,$10,$11,$12,'completed',NOW(),NOW()) RETURNING id`,
      [industryId, refNo, prod.name, wo.product_id, fgQty, lostQty, lostQty > 0 ? 'Rejected / wastage across stages' : null, totalCost,
       bomRow?.product_code || null, wo.bom_id || null, `Stage-wise production — ${wo.wo_number}`, wo.id]);
    productionId = ins.rows[0].id;
  }

  await client.query(
    `UPDATE mfg_work_orders SET status='completed', progress=100, fg_posted_at=NOW(), fg_posted_qty=$1, actual_cost=$2, fg_production_id=$3, updated_at=NOW() WHERE id=$4`,
    [fgQty, totalCost, productionId, wo.id]);
  wo.status = 'completed'; wo.fg_posted_at = new Date();
  await _audit(client, { industryId, woId: wo.id, action: 'FG_POST', qty: fgQty,
    after: { fg_qty: fgQty, actual_cost: totalCost, lost_qty: lostQty, production_id: productionId },
    detail: `${fgQty} finished goods posted to stock; actual cost ${totalCost}`, user });
  logActivity({ module: 'Manufacturing', action: `Completed routed Work Order ${wo.wo_number}`, detail: `${fgQty} finished goods posted` });
  return { fgQty, totalCost };
};

const postFinishedGoods = async (industryId, woId, user) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const wo = await _lockWo(client, industryId, woId);
    _requireRouted(wo);
    user = { ...user, name: await _userName(client, user?.id) };
    if (!wo.fg_posted_at) {
      const { allDone } = await _recompute(client, wo);
      if (!allDone) throw new Error('Not all stages are completed (including final QC) — finished goods cannot be posted yet.');
      await _postFinishedGoods(client, industryId, wo, user);
    }
    await client.query('COMMIT');
    return fetchWorkOrderDetail(industryId, woId);
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
};

// ═════════════ READ MODELS ═════════════
const _decorateOp = (o) => ({
  ...o,
  pending_qty: r4(pendingOf(o)),
  wip_balance: r4(n(o.input_qty) - n(o.rejected_qty) - n(o.wastage_qty) - n(o.transferred_qty)),
});

const fetchWorkOrderDetail = async (industryId, woId) => {
  const wo = (await pool.query(
    `SELECT w.*, r.name AS routing_name FROM mfg_work_orders w LEFT JOIN mfg_routings r ON r.id=w.routing_id
     WHERE w.id=$1 AND w.industry_id=$2`, [woId, industryId])).rows[0];
  if (!wo) throw new Error('Work order not found');
  const ops = (await pool.query(
    `SELECT o.*, m.name AS machine_name FROM mfg_wo_operations o LEFT JOIN mfg_machines m ON m.id=o.machine_id
     WHERE o.wo_id=$1 AND o.industry_id=$2 ORDER BY o.seq_no`, [woId, industryId])).rows;
  const sizes = ops.length ? (await pool.query('SELECT * FROM mfg_wo_op_sizes WHERE wo_operation_id = ANY($1::int[]) ORDER BY id', [ops.map(o => o.id)])).rows : [];
  const materials = (await pool.query(
    `SELECT mm.*, (mm.issued_qty-mm.returned_qty) AS consumed_qty, (mm.issued_qty-mm.returned_qty)*mm.unit_cost AS consumed_cost,
            p.custom_fields->>'pack_sheets' AS pack_sheets, p.custom_fields->>'pack_label' AS pack_label, p.custom_fields->>'pack_kg' AS pack_kg
     FROM mfg_wo_materials mm LEFT JOIN products p ON p.id::text = mm.product_id::text
     WHERE mm.wo_id=$1 AND mm.industry_id=$2 ORDER BY mm.id`, [woId, industryId])).rows;
  const qc = (await pool.query('SELECT * FROM mfg_wo_qc WHERE wo_id=$1 AND industry_id=$2 ORDER BY id DESC', [woId, industryId])).rows;
  const wipCount = (await pool.query('SELECT COUNT(*) FROM mfg_wip_ledger WHERE wo_id=$1 AND industry_id=$2', [woId, industryId])).rows[0].count;
  let jobwork = [];
  try { jobwork = await require('./printing/jobWorkService').list(industryId, woId); } catch (e) { jobwork = []; }
  let waste = [];
  try { waste = await require('./printing/wasteService').list(industryId, woId); } catch (e) { waste = []; }
  return {
    ...wo,
    operations: ops.map(o => ({ ..._decorateOp(o), sizes: sizes.filter(s => s.wo_operation_id === o.id).map(s => ({ ...s, pending_qty: r4(n(s.input_qty) - n(s.completed_qty) - n(s.rejected_qty) - n(s.wastage_qty)) })) })),
    materials, qc_records: qc, ledger_entries: parseInt(wipCount),
    jobwork, jobwork_total: r4(jobwork.reduce((a, j) => a + n(j.amount), 0)),
    waste, waste_total: r4(waste.reduce((a, w) => a + n(w.amount), 0)), waste_kg: r4(waste.reduce((a, w) => a + n(w.kg), 0)),
    planned_cost: r4(materials.reduce((a, m) => a + n(m.planned_qty) * n(m.unit_cost), 0)),
  };
};

const fetchStageLogs = async (industryId, opId) =>
  (await pool.query(
    `SELECT l.*, m.name AS machine_name, rr.name AS reason_name FROM mfg_wo_op_logs l
     LEFT JOIN mfg_machines m ON m.id=l.machine_id LEFT JOIN mfg_reject_reasons rr ON rr.id=l.reason_id
     WHERE l.wo_operation_id=$1 AND l.industry_id=$2 ORDER BY l.id DESC`, [opId, industryId])).rows;

const fetchAudit = async (industryId, woId) =>
  (await pool.query(
    `SELECT a.*, o.op_name FROM mfg_audit_log a LEFT JOIN mfg_wo_operations o ON o.id=a.wo_operation_id
     WHERE a.industry_id=$1 AND a.wo_id=$2 ORDER BY a.id DESC`, [industryId, woId])).rows;

const fetchLedger = async (industryId, woId) =>
  (await pool.query(
    `SELECT l.*, f.op_name AS from_name, t.op_name AS to_name FROM mfg_wip_ledger l
     LEFT JOIN mfg_wo_operations f ON f.id=l.from_op_id LEFT JOIN mfg_wo_operations t ON t.id=l.to_op_id
     WHERE l.industry_id=$1 AND l.wo_id=$2 ORDER BY l.id`, [industryId, woId])).rows;

// Live WIP board: quantity sitting at each stage of every open routed WO
const fetchWipBoard = async (industryId) => {
  const rows = (await pool.query(
    `SELECT o.id AS wo_operation_id, o.wo_id, w.wo_number, w.product_name, o.seq_no, o.op_code, o.op_name, o.status,
            o.input_qty, o.completed_qty, o.rejected_qty, o.wastage_qty, o.qc_hold_qty, o.transferred_qty
     FROM mfg_wo_operations o JOIN mfg_work_orders w ON w.id=o.wo_id
     WHERE o.industry_id=$1 AND w.flow_mode='routed' AND w.status NOT IN ('completed','cancelled') AND w.rm_issued_at IS NOT NULL
     ORDER BY w.created_at DESC, o.seq_no`, [industryId])).rows;
  return rows.map(_decorateOp);
};

// ═════════════ REPORTS ═════════════
const fetchEngineReports = async (industryId, from, to) => {
  const f = from || '2000-01-01', t = to || '2099-12-31';
  const scope = `w.industry_id=$1 AND w.flow_mode='routed' AND w.created_at::date BETWEEN $2 AND $3`;
  const P = [industryId, f, t];
  const [stage, pending, rm, wip, machine, operator, rejection, pva] = await Promise.all([
    pool.query(`SELECT o.op_code, o.op_name, MIN(o.seq_no) AS seq, SUM(o.planned_qty) AS planned, SUM(o.input_qty) AS input,
                SUM(o.completed_qty) AS completed, SUM(o.rejected_qty) AS rejected, SUM(o.wastage_qty) AS wastage,
                SUM(o.input_qty-o.completed_qty-o.rejected_qty-o.wastage_qty) AS pending
                FROM mfg_wo_operations o JOIN mfg_work_orders w ON w.id=o.wo_id WHERE ${scope}
                GROUP BY o.op_code, o.op_name ORDER BY MIN(o.seq_no)`, P),
    pool.query(`SELECT w.wo_number, w.product_name, o.op_name, o.status, o.qc_hold_qty,
                (o.input_qty-o.completed_qty-o.rejected_qty-o.wastage_qty) AS pending_qty, o.operator_name, m.name AS machine_name
                FROM mfg_wo_operations o JOIN mfg_work_orders w ON w.id=o.wo_id LEFT JOIN mfg_machines m ON m.id=o.machine_id
                WHERE ${scope} AND w.status NOT IN ('completed','cancelled') AND o.status <> 'completed'
                ORDER BY w.wo_number, o.seq_no`, P),
    pool.query(`SELECT COALESCE(mm.item_name,p.name) AS item, mm.unit, SUM(mm.planned_qty) AS planned, SUM(mm.issued_qty) AS issued,
                SUM(mm.returned_qty) AS returned, SUM(mm.issued_qty-mm.returned_qty) AS consumed,
                SUM((mm.issued_qty-mm.returned_qty)*mm.unit_cost) AS cost
                FROM mfg_wo_materials mm JOIN mfg_work_orders w ON w.id=mm.wo_id LEFT JOIN products p ON p.id=mm.product_id
                WHERE ${scope} GROUP BY COALESCE(mm.item_name,p.name), mm.unit ORDER BY 1`, P),
    pool.query(`SELECT o.op_name, MIN(o.seq_no) AS seq,
                SUM(o.input_qty-o.rejected_qty-o.wastage_qty-o.transferred_qty) AS wip_qty,
                SUM(o.qc_hold_qty) AS qc_hold_qty
                FROM mfg_wo_operations o JOIN mfg_work_orders w ON w.id=o.wo_id
                WHERE w.industry_id=$1 AND w.flow_mode='routed' AND w.status NOT IN ('completed','cancelled') AND w.rm_issued_at IS NOT NULL
                GROUP BY o.op_name ORDER BY MIN(o.seq_no)`, [industryId]),
    pool.query(`SELECT COALESCE(m.name,'Unassigned') AS machine, COUNT(DISTINCT l.wo_operation_id) AS stages, SUM(l.completed_qty) AS completed,
                SUM(l.rejected_qty) AS rejected, SUM(l.wastage_qty) AS wastage,
                ROUND(SUM(EXTRACT(EPOCH FROM (l.ended_at-l.started_at)))/3600.0,2) AS hours
                FROM mfg_wo_op_logs l JOIN mfg_work_orders w ON w.id=l.wo_id LEFT JOIN mfg_machines m ON m.id=l.machine_id
                WHERE ${scope} AND l.event_type='progress' GROUP BY COALESCE(m.name,'Unassigned') ORDER BY 1`, P),
    pool.query(`SELECT COALESCE(NULLIF(l.operator_name,''),'Unassigned') AS operator, COUNT(*) AS entries, SUM(l.completed_qty) AS completed,
                SUM(l.rejected_qty) AS rejected, SUM(l.wastage_qty) AS wastage
                FROM mfg_wo_op_logs l JOIN mfg_work_orders w ON w.id=l.wo_id
                WHERE ${scope} AND l.event_type='progress' GROUP BY 1 ORDER BY 1`, P),
    pool.query(`SELECT o.op_name, COALESCE(rr.name, l.reason_text, 'Unspecified') AS reason,
                SUM(l.rejected_qty) AS rejected, SUM(l.wastage_qty) AS wastage
                FROM mfg_wo_op_logs l JOIN mfg_wo_operations o ON o.id=l.wo_operation_id JOIN mfg_work_orders w ON w.id=l.wo_id
                LEFT JOIN mfg_reject_reasons rr ON rr.id=l.reason_id
                WHERE ${scope} AND (l.rejected_qty>0 OR l.wastage_qty>0) GROUP BY o.op_name, 2, o.seq_no ORDER BY o.seq_no, 2`, P),
    pool.query(`SELECT w.wo_number, w.product_name, w.quantity AS planned_qty, w.fg_posted_qty AS actual_qty, w.status,
                (SELECT COALESCE(SUM(mm.planned_qty*mm.unit_cost),0) FROM mfg_wo_materials mm WHERE mm.wo_id=w.id) AS planned_cost,
                w.actual_cost
                FROM mfg_work_orders w WHERE ${scope} ORDER BY w.created_at DESC`, P),
  ]);
  const totalCost = pva.rows.reduce((a, r) => a + n(r.actual_cost), 0);
  return {
    from: f, to: t,
    stage_wise: stage.rows, pending_operations: pending.rows, rm_consumption: rm.rows, wip_inventory: wip.rows,
    machine_wise: machine.rows, operator_wise: operator.rows, rejection_wastage: rejection.rows,
    planned_vs_actual: pva.rows, total_production_cost: r4(totalCost),
  };
};

module.exports = {
  createRoutedWorkOrder, attachRouting, issueMaterials, returnMaterial, returnUnused,
  startStage, updateStage, recordQC, postFinishedGoods,
  fetchWorkOrderDetail, fetchStageLogs, fetchAudit, fetchLedger, fetchWipBoard, fetchEngineReports,
};