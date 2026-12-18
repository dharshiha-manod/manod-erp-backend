/**
 * services/mfgEngineService.js
 * Manufacturing Engine — masters: operations, routings, reject reasons,
 * settings and "apply template". Every query is scoped by industry_id.
 * (Stage tracking / WIP / QC / FG posting live in the next step.)
 */
const pool = require('../config/database');
const { logActivity } = require('./activityLogService');
const templates = require('./manufacturingTemplates');

const num = (v, d = 0) => (v === undefined || v === null || v === '' ? d : parseFloat(v));
const bool = (v, d = false) => (v === undefined || v === null ? d : !!v);

// ── guards ────────────────────────────────────────────────────────
const _assertMachine = async (client, id, industryId) => {
  if (!id) return null;
  const r = await client.query('SELECT id FROM mfg_machines WHERE id=$1 AND industry_id=$2', [id, industryId]);
  if (!r.rows[0]) throw new Error('Selected machine does not belong to the active workspace');
  return id;
};
const _assertResource = async (client, id, industryId) => {
  if (!id) return null;
  const r = await client.query('SELECT id FROM mfg_resources WHERE id=$1 AND industry_id=$2', [id, industryId]);
  if (!r.rows[0]) throw new Error('Selected resource does not belong to the active workspace');
  return id;
};

// ═════════════ SETTINGS ═════════════
const fetchSettings = async (industryId) => {
  const r = await pool.query('SELECT * FROM mfg_settings WHERE industry_id=$1', [industryId]);
  return r.rows[0] || { industry_id: industryId, rm_issue_mode: 'at_start', routing_enabled: true, track_sizes: false, template_code: null, extra: {} };
};

// ═════════════ OPERATIONS MASTER ═════════════
const fetchOperations = (industryId) =>
  pool.query('SELECT * FROM mfg_operations WHERE industry_id=$1 ORDER BY sort_order, id', [industryId]).then(r => r.rows);

const _opValues = (d) => ({
  code: String(d.code || '').trim().toUpperCase(),
  name: String(d.name || '').trim(),
});

const createOperation = async (industryId, d) => {
  const { code, name } = _opValues(d);
  if (!code) throw new Error('Operation code is required');
  if (!name) throw new Error('Operation name is required');
  const factor = num(d.uom_factor, 1);
  if (factor <= 0) throw new Error('Unit conversion factor must be greater than 0');
  if (!['wip', 'final'].includes(d.output_type || 'wip')) throw new Error("Output type must be 'wip' or 'final'");
  const client = await pool.connect();
  try {
    await _assertMachine(client, d.default_machine_id, industryId);
    const r = await client.query(
      `INSERT INTO mfg_operations
       (industry_id, code, name, description, default_machine_id, qc_required, rework_allowed, scrap_allowed,
        output_type, input_uom, output_uom, uom_factor, track_sizes, custom_fields, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [industryId, code, name, d.description || null, d.default_machine_id || null,
       bool(d.qc_required), bool(d.rework_allowed), bool(d.scrap_allowed, true),
       d.output_type || 'wip', d.input_uom || null, d.output_uom || null, factor,
       bool(d.track_sizes), JSON.stringify(d.custom_fields || []), parseInt(d.sort_order) || 0]
    );
    logActivity({ module: 'Manufacturing', action: `Created Operation ${code}`, detail: name });
    return r.rows[0];
  } catch (e) {
    if (e.code === '23505') throw new Error(`Operation code "${code}" already exists`);
    throw e;
  } finally { client.release(); }
};

const updateOperation = async (industryId, id, d) => {
  const { code, name } = _opValues(d);
  if (!code || !name) throw new Error('Operation code and name are required');
  const factor = num(d.uom_factor, 1);
  if (factor <= 0) throw new Error('Unit conversion factor must be greater than 0');
  const client = await pool.connect();
  try {
    await _assertMachine(client, d.default_machine_id, industryId);
    // Editing the master never alters in-flight Work Orders (they hold a snapshot).
    const r = await client.query(
      `UPDATE mfg_operations SET code=$1, name=$2, description=$3, default_machine_id=$4, qc_required=$5,
         rework_allowed=$6, scrap_allowed=$7, output_type=$8, input_uom=$9, output_uom=$10, uom_factor=$11,
         track_sizes=$12, custom_fields=$13, sort_order=$14, is_active=$15, updated_at=NOW()
       WHERE id=$16 AND industry_id=$17 RETURNING *`,
      [code, name, d.description || null, d.default_machine_id || null, bool(d.qc_required),
       bool(d.rework_allowed), bool(d.scrap_allowed, true), d.output_type || 'wip', d.input_uom || null,
       d.output_uom || null, factor, bool(d.track_sizes), JSON.stringify(d.custom_fields || []),
       parseInt(d.sort_order) || 0, bool(d.is_active, true), id, industryId]
    );
    if (!r.rows[0]) throw new Error('Operation not found');
    logActivity({ module: 'Manufacturing', action: `Updated Operation ${code}`, detail: name });
    return r.rows[0];
  } catch (e) {
    if (e.code === '23505') throw new Error(`Operation code "${code}" already exists`);
    throw e;
  } finally { client.release(); }
};

const deleteOperation = async (industryId, id) => {
  const used = await pool.query(
    `SELECT (SELECT COUNT(*) FROM mfg_routing_steps WHERE operation_id=$1 AND industry_id=$2) AS steps,
            (SELECT COUNT(*) FROM mfg_wo_operations WHERE operation_id=$1 AND industry_id=$2) AS wo_ops`, [id, industryId]);
  if (parseInt(used.rows[0].steps) > 0 || parseInt(used.rows[0].wo_ops) > 0) {
    // Used somewhere -> keep history intact, just retire it.
    const r = await pool.query('UPDATE mfg_operations SET is_active=false, updated_at=NOW() WHERE id=$1 AND industry_id=$2 RETURNING code', [id, industryId]);
    if (!r.rows[0]) throw new Error('Operation not found');
    return { success: true, deactivated: true, message: 'Operation is used in routings/work orders, so it was deactivated instead of deleted.' };
  }
  const r = await pool.query('DELETE FROM mfg_operations WHERE id=$1 AND industry_id=$2 RETURNING code', [id, industryId]);
  if (!r.rows[0]) throw new Error('Operation not found');
  logActivity({ module: 'Manufacturing', action: `Deleted Operation ${r.rows[0].code}` });
  return { success: true };
};

// ═════════════ REJECT REASONS ═════════════
const fetchRejectReasons = (industryId) =>
  pool.query('SELECT * FROM mfg_reject_reasons WHERE industry_id=$1 AND is_active ORDER BY kind, name', [industryId]).then(r => r.rows);

const createRejectReason = async (industryId, d) => {
  const code = String(d.code || '').trim().toUpperCase();
  const name = String(d.name || '').trim();
  if (!code || !name) throw new Error('Reason code and name are required');
  if (!['reject', 'wastage', 'rework'].includes(d.kind || 'reject')) throw new Error('Invalid reason kind');
  try {
    const r = await pool.query(
      'INSERT INTO mfg_reject_reasons (industry_id, code, name, kind) VALUES ($1,$2,$3,$4) RETURNING *',
      [industryId, code, name, d.kind || 'reject']);
    return r.rows[0];
  } catch (e) {
    if (e.code === '23505') throw new Error(`Reason code "${code}" already exists`);
    throw e;
  }
};
const deleteRejectReason = async (industryId, id) => {
  const r = await pool.query('UPDATE mfg_reject_reasons SET is_active=false WHERE id=$1 AND industry_id=$2 RETURNING id', [id, industryId]);
  if (!r.rows[0]) throw new Error('Reason not found');
  return { success: true };
};

// ═════════════ ROUTINGS ═════════════
const _fetchSteps = (client, routingIds, industryId) =>
  client.query(
    `SELECT s.*, o.code AS op_code, o.name AS op_name, o.qc_required AS op_qc_required, o.output_type, o.uom_factor,
            m.name AS machine_name
     FROM mfg_routing_steps s
     JOIN mfg_operations o ON o.id = s.operation_id
     LEFT JOIN mfg_machines m ON m.id = s.machine_id
     WHERE s.routing_id = ANY($1::int[]) AND s.industry_id=$2 ORDER BY s.routing_id, s.seq_no`,
    [routingIds, industryId]).then(r => r.rows);

const fetchRoutings = async (industryId) => {
  const rs = await pool.query(
    `SELECT r.*, p.name AS product_name FROM mfg_routings r LEFT JOIN products p ON p.id=r.product_id
     WHERE r.industry_id=$1 ORDER BY r.created_at DESC`, [industryId]);
  const steps = rs.rows.length ? await _fetchSteps(pool, rs.rows.map(r => r.id), industryId) : [];
  return rs.rows.map(r => ({ ...r, steps: steps.filter(s => s.routing_id === r.id) }));
};

const fetchRoutingById = async (industryId, id) => {
  const rs = await pool.query('SELECT * FROM mfg_routings WHERE id=$1 AND industry_id=$2', [id, industryId]);
  if (!rs.rows[0]) return null;
  const steps = await _fetchSteps(pool, [id], industryId);
  return { ...rs.rows[0], steps };
};

const _saveSteps = async (client, routingId, steps = [], industryId) => {
  if (!Array.isArray(steps) || steps.length === 0) throw new Error('A routing needs at least one operation');
  const { ensurePlanSchema } = require('./printing/productionPlan');   // plan columns (make-ready / speed / wastage %)
  const _ind = await client.query('SELECT industry_type FROM industries WHERE id=$1', [industryId]);
  if (_ind.rows[0]?.industry_type === 'printing_packaging') await ensurePlanSchema();   // printing-ku mattum
  const optNum = (v) => (v === undefined || v === null || v === '' ? null : num(v));
  await client.query('DELETE FROM mfg_routing_steps WHERE routing_id=$1 AND industry_id=$2', [routingId, industryId]);
  const seen = new Set();
  let seq = 0;
  for (const s of steps) {
    seq += 1; // sequence is always 1..n in the order given — no gaps, no duplicates
    const opId = s.operation_id;
    const op = await client.query('SELECT id, is_active FROM mfg_operations WHERE id=$1 AND industry_id=$2', [opId, industryId]);
    if (!op.rows[0]) throw new Error('A selected operation does not belong to the active workspace');
    if (!op.rows[0].is_active) throw new Error('A selected operation is inactive');
    if (seen.has(opId)) throw new Error('The same operation cannot appear twice in one routing');
    seen.add(opId);
    await _assertMachine(client, s.machine_id, industryId);
    await _assertResource(client, s.resource_id, industryId);
    const wPct = optNum(s.exp_wastage_pct);
    if (wPct !== null && (wPct < 0 || wPct > 100)) throw new Error('Expected wastage % must be between 0 and 100');
    const speed = optNum(s.speed_per_hr);
    if (speed !== null && speed < 0) throw new Error('Speed cannot be negative');
    const mr = optNum(s.make_ready_min);
    if (mr !== null && mr < 0) throw new Error('Make-ready time cannot be negative');
    await client.query(
      `INSERT INTO mfg_routing_steps (routing_id, industry_id, operation_id, seq_no, machine_id, resource_id, std_minutes, qc_required, notes,
                                      make_ready_min, speed_per_hr, exp_wastage_pct)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [routingId, industryId, opId, seq, s.machine_id || null, s.resource_id || null,
       optNum(s.std_minutes),
       s.qc_required === undefined ? null : !!s.qc_required, s.notes || null,
       mr, speed, wPct]);
  }
};

const _clearOtherDefaults = (client, industryId, productId, keepId) =>
  client.query(
    `UPDATE mfg_routings SET is_default=false
     WHERE industry_id=$1 AND id<>$2 AND is_default AND product_id IS NOT DISTINCT FROM $3`,
    [industryId, keepId, productId || null]);

const createRouting = async (industryId, d) => {
  const code = String(d.code || '').trim().toUpperCase();
  const name = String(d.name || '').trim();
  if (!code || !name) throw new Error('Routing code and name are required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (d.product_id) {
      const p = await client.query('SELECT id FROM products WHERE id=$1 AND industry_id=$2', [d.product_id, industryId]);
      if (!p.rows[0]) throw new Error('Product does not belong to the active workspace');
    }
    if (d.bom_id) {
      const b = await client.query('SELECT id FROM mfg_bom WHERE id=$1 AND industry_id=$2', [d.bom_id, industryId]);
      if (!b.rows[0]) throw new Error('BOM does not belong to the active workspace');
    }
    const r = await client.query(
      `INSERT INTO mfg_routings (industry_id, code, name, product_id, bom_id, version, is_default, status, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [industryId, code, name, d.product_id || null, d.bom_id || null, d.version || '1.0',
       bool(d.is_default), d.status || 'active', d.notes || null]);
    await _saveSteps(client, r.rows[0].id, d.steps, industryId);
    if (r.rows[0].is_default) await _clearOtherDefaults(client, industryId, r.rows[0].product_id, r.rows[0].id);
    await client.query('COMMIT');
    logActivity({ module: 'Manufacturing', action: `Created Routing ${code}`, detail: name });
    return fetchRoutingById(industryId, r.rows[0].id);
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.code === '23505') throw new Error(`Routing code "${code}" already exists`);
    throw e;
  } finally { client.release(); }
};

const updateRouting = async (industryId, id, d) => {
  const code = String(d.code || '').trim().toUpperCase();
  const name = String(d.name || '').trim();
  if (!code || !name) throw new Error('Routing code and name are required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ex = await client.query('SELECT id FROM mfg_routings WHERE id=$1 AND industry_id=$2 FOR UPDATE', [id, industryId]);
    if (!ex.rows[0]) throw new Error('Routing not found');
    if (d.product_id) {
      const p = await client.query('SELECT id FROM products WHERE id=$1 AND industry_id=$2', [d.product_id, industryId]);
      if (!p.rows[0]) throw new Error('Product does not belong to the active workspace');
    }
    if (d.bom_id) {
      const b = await client.query('SELECT id FROM mfg_bom WHERE id=$1 AND industry_id=$2', [d.bom_id, industryId]);
      if (!b.rows[0]) throw new Error('BOM does not belong to the active workspace');
    }
    // Existing Work Orders keep their own snapshot, so editing steps is always safe.
    const r = await client.query(
      `UPDATE mfg_routings SET code=$1, name=$2, product_id=$3, bom_id=$4, version=$5, is_default=$6, status=$7, notes=$8, updated_at=NOW()
       WHERE id=$9 AND industry_id=$10 RETURNING *`,
      [code, name, d.product_id || null, d.bom_id || null, d.version || '1.0', bool(d.is_default),
       d.status || 'active', d.notes || null, id, industryId]);
    if (d.steps !== undefined) await _saveSteps(client, id, d.steps, industryId);
    if (r.rows[0].is_default) await _clearOtherDefaults(client, industryId, r.rows[0].product_id, id);
    await client.query('COMMIT');
    logActivity({ module: 'Manufacturing', action: `Updated Routing ${code}`, detail: name });
    return fetchRoutingById(industryId, id);
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.code === '23505') throw new Error(`Routing code "${code}" already exists`);
    throw e;
  } finally { client.release(); }
};

const deleteRouting = async (industryId, id) => {
  const r = await pool.query('DELETE FROM mfg_routings WHERE id=$1 AND industry_id=$2 RETURNING code', [id, industryId]);
  if (!r.rows[0]) throw new Error('Routing not found');
  logActivity({ module: 'Manufacturing', action: `Deleted Routing ${r.rows[0].code}` });
  return { success: true };
};

// Pick the routing for a product: product-specific default → any product routing → generic default.
const resolveRoutingForProduct = async (client, industryId, productId) => {
  const r = await client.query(
    `SELECT id FROM mfg_routings
     WHERE industry_id=$1 AND status='active' AND (product_id=$2 OR product_id IS NULL)
     ORDER BY (product_id IS NOT NULL) DESC, is_default DESC, id ASC LIMIT 1`,
    [industryId, productId || null]);
  return r.rows[0]?.id || null;
};

// ═════════════ TEMPLATES ═════════════
const fetchTemplates = async (industryId) => {
  const ind = await pool.query('SELECT industry_type FROM industries WHERE id=$1', [industryId]);
  const type = ind.rows[0]?.industry_type || 'general_manufacturing';
  const applied = (await fetchSettings(industryId)).template_code;
  return templates.listTemplates().map(t => ({
    ...t,
    available: t.allowed_industry_types.includes(type),   // backend mirror of the frontend gate
    applied: applied === t.code,
  }));
};

/**
 * Apply = COPY. Idempotent and non-destructive:
 *  - existing rows (same code) in THIS company are never overwritten
 *  - every INSERT carries industryId, so no other company is ever touched
 */
const applyTemplate = async (industryId, templateCode) => {
  const t = templates.getTemplate(templateCode);
  if (!t) throw new Error('Template not found');

  const ind = await pool.query('SELECT industry_type FROM industries WHERE id=$1', [industryId]);
  const type = ind.rows[0]?.industry_type || 'general_manufacturing';
  if (!t.allowed_industry_types.includes(type)) {
    throw new Error(`The "${t.name}" template is not available for a ${type.replace(/_/g, ' ')} workspace.`);
  }

  const client = await pool.connect();
  const result = { template: t.code, operations_added: 0, operations_skipped: 0, reasons_added: 0, routings_added: 0, routings_skipped: 0, default_routing: null };
  try {
    await client.query('BEGIN');

    let order = 0;
    for (const op of t.operations) {
      order += 10;
      const r = await client.query(
        `INSERT INTO mfg_operations
         (industry_id, code, name, description, qc_required, rework_allowed, scrap_allowed, output_type,
          input_uom, output_uom, uom_factor, track_sizes, sort_order, source_template)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (industry_id, code) DO NOTHING RETURNING id`,
        [industryId, op.code, op.name, op.description || null, !!op.qc_required, !!op.rework_allowed,
         op.scrap_allowed !== false, op.output_type || 'wip', op.input_uom || null, op.output_uom || null,
         op.uom_factor || 1, !!op.track_sizes, order, t.code]);
      if (r.rows[0]) result.operations_added++; else result.operations_skipped++;
    }

    for (const rr of t.reject_reasons) {
      const r = await client.query(
        `INSERT INTO mfg_reject_reasons (industry_id, code, name, kind) VALUES ($1,$2,$3,$4)
         ON CONFLICT (industry_id, code) DO NOTHING RETURNING id`, [industryId, rr.code, rr.name, rr.kind]);
      if (r.rows[0]) result.reasons_added++;
    }

    for (const rt of t.routings) {
      const ins = await client.query(
        `INSERT INTO mfg_routings (industry_id, code, name, is_default) VALUES ($1,$2,$3,$4)
         ON CONFLICT (industry_id, code) DO NOTHING RETURNING id`, [industryId, rt.code, rt.name, rt.is_default]);
      if (!ins.rows[0]) { result.routings_skipped++; continue; }
      let seq = 0;
      for (const opCode of rt.steps) {
        const op = await client.query('SELECT id FROM mfg_operations WHERE industry_id=$1 AND code=$2', [industryId, opCode]);
        if (!op.rows[0]) throw new Error(`Template routing ${rt.code} refers to missing operation ${opCode}`);
        seq += 1;
        await client.query(
          'INSERT INTO mfg_routing_steps (routing_id, industry_id, operation_id, seq_no) VALUES ($1,$2,$3,$4)',
          [ins.rows[0].id, industryId, op.rows[0].id, seq]);
      }
      result.routings_added++;
    }

    // Printing & Packaging only: the client's flow starts with Cutting, so the
    // template's default (Cutting-first) routing must be THE default, even when an
    // older template version had already made a Printing-first routing the default.
    if (t.code === 'printing_packaging') {
      const def = t.routings.find(r => r.is_default);
      if (def) {
        await client.query(
          `UPDATE mfg_routings SET is_default=false
           WHERE industry_id=$1 AND product_id IS NULL AND is_default AND code<>$2`, [industryId, def.code]);
        const set = await client.query(
          `UPDATE mfg_routings SET is_default=true WHERE industry_id=$1 AND code=$2 RETURNING code`, [industryId, def.code]);
        if (set.rows[0]) result.default_routing = set.rows[0].code;
      }
    }

    await client.query(
      `INSERT INTO mfg_settings (industry_id, rm_issue_mode, track_sizes, template_code)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (industry_id) DO UPDATE SET template_code=EXCLUDED.template_code,
         track_sizes = mfg_settings.track_sizes OR EXCLUDED.track_sizes, updated_at=NOW()`,
      [industryId, t.settings.rm_issue_mode, !!t.settings.track_sizes, t.code]);

    await client.query('COMMIT');
    logActivity({ module: 'Manufacturing', action: `Applied template ${t.name}`,
      detail: `${result.operations_added} operations, ${result.routings_added} routings added` });
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally { client.release(); }
};

 

module.exports = {
  fetchSettings,
  fetchOperations, createOperation, updateOperation, deleteOperation,
  fetchRejectReasons, createRejectReason, deleteRejectReason,
  fetchRoutings, fetchRoutingById, createRouting, updateRouting, deleteRouting, resolveRoutingForProduct,
  fetchTemplates, applyTemplate,
};