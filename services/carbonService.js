/**
 * services/carbonService.js
 * ─────────────────────────────────────────────────────────────────
 * Carbon Footprint module — industry-based framework.
 * Garment/Textile is the first fully implemented industry template;
 * add a new key to INDUSTRY_TEMPLATES below to onboard another
 * industry (FMCG, Pharma, etc.) — nothing else in this file changes.
 * Mirrors the lazy ensureSchema() pattern used elsewhere in the repo
 * (see accountingService.js ensureContactPaymentsSchema).
 *
 * ── NEW IN THIS VERSION ────────────────────────────────────────────
 * Size-wise Fabric Consumption / BOM engine:
 *   Available Fabric ÷ Consumption per Size × Cutting Efficiency
 *     = Expected Garment Quantity (per size, and totalled)
 * This lives alongside (not instead of) the CO2e tracking — a single
 * batch can have both a fabric-consumption plan AND emission logs,
 * so the batch summary shows cost/yield AND carbon cost together.
 * ─────────────────────────────────────────────────────────────────
 */
'use strict';

const pool = require('../config/database');
const crypto = require('crypto');

// ═══════════════════════════════════════════════════════════════
// STATIC INDUSTRY TEMPLATES — presentational defaults used to
// auto-seed carbon_process_config / carbon_emission_factors the
// first time an industry opens Carbon Footprint.
// ═══════════════════════════════════════════════════════════════
const INDUSTRY_TEMPLATES = {
  garments_manufacturing: {
    label: 'Garment / Textile',
    processes: [
      { process_key: 'raw_material',      process_label: 'Raw Material (Cotton)', sort_order: 0 },
      { process_key: 'spinning',          process_label: 'Spinning (Yarn)',       sort_order: 1 },
      { process_key: 'weaving',           process_label: 'Weaving',               sort_order: 2 },
      { process_key: 'knitting',          process_label: 'Knitting',              sort_order: 3 },
      { process_key: 'dyeing',            process_label: 'Dyeing',                sort_order: 4 },
      { process_key: 'fabric_processing', process_label: 'Fabric Processing',     sort_order: 5 },
      { process_key: 'cutting',           process_label: 'Cutting',               sort_order: 6 },
      { process_key: 'stitching',         process_label: 'Stitching (Garment)',   sort_order: 7 },
      { process_key: 'finishing',         process_label: 'Finishing',             sort_order: 8 },
      { process_key: 'packing',           process_label: 'Packing',               sort_order: 9 },
      { process_key: 'transportation',    process_label: 'Transportation',        sort_order: 10 },
    ],
    machines: {
      spinning:  ['Spinning Machine'],
      weaving:   ['Loom', 'Weaving Machine'],
      dyeing:    ['Dyeing Machine', 'Boiler'],
      cutting:   ['Fabric Cutting Machine', 'Automatic Cutting Machine'],
      stitching: ['Sewing Machine', 'Overlock Machine', 'Flatlock Machine'],
      finishing: ['Ironing Machine', 'Steam Press', 'Finishing Machine'],
      utilities: ['Compressor', 'Generator', 'HVAC'],
    },
  },
  // fmcg: { ... }, pharma: { ... }, etc. — same shape, added later.
};

const RESOURCE_TYPES = ['electricity', 'diesel', 'natural_gas', 'steam', 'water', 'wastewater', 'transportation', 'raw_material'];

// Standard garment size run — used only as a convenience default when
// creating a new fabric plan; the user can add/remove/rename sizes freely.
const DEFAULT_SIZE_RUN = ['XS', 'S', 'M', 'L', 'XL', 'XXL'];

// Generic starting factors (kg CO2e per unit) — admins should verify
// against their actual grid/supplier data via the Emission Factors screen.
const DEFAULT_FACTORS = [
  { resource_type: 'electricity',    unit: 'kWh',    factor: 0.82 },
  { resource_type: 'diesel',         unit: 'litres', factor: 2.68 },
  { resource_type: 'natural_gas',    unit: 'kg',      factor: 2.75 },
  { resource_type: 'steam',          unit: 'kg',      factor: 0.20 },
  { resource_type: 'water',          unit: 'litres', factor: 0.0003 },
  { resource_type: 'wastewater',     unit: 'litres', factor: 0.0006 },
  { resource_type: 'transportation', unit: 'km',      factor: 0.12 },
  { resource_type: 'raw_material',   unit: 'kg',      factor: 5.50 },
];

// ── Lazy schema init ──────────────────────────────────────────────
let carbonSchemaReady = false;
const ensureSchema = async () => {
  if (carbonSchemaReady) return;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS carbon_process_config (
      id            SERIAL PRIMARY KEY,
      industry_id   INTEGER NOT NULL,
      process_key   VARCHAR(50) NOT NULL,
      process_label VARCHAR(100) NOT NULL,
      enabled       BOOLEAN DEFAULT true,
      sort_order    INTEGER DEFAULT 0,
      created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(industry_id, process_key)
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS carbon_machines (
      id            SERIAL PRIMARY KEY,
      industry_id   INTEGER NOT NULL,
      process_key   VARCHAR(50) NOT NULL,
      name          VARCHAR(150) NOT NULL,
      machine_type  VARCHAR(100),
      status        VARCHAR(20) DEFAULT 'active',
      has_iot       BOOLEAN DEFAULT false,
      device_token  VARCHAR(64) UNIQUE,
      created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS carbon_emission_factors (
      id            SERIAL PRIMARY KEY,
      industry_id   INTEGER NOT NULL,
      resource_type VARCHAR(30) NOT NULL,
      unit          VARCHAR(20) NOT NULL,
      factor        NUMERIC(14,6) NOT NULL DEFAULT 0,
      notes         TEXT,
      created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(industry_id, resource_type, unit)
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS carbon_batches (
      id             SERIAL PRIMARY KEY,
      industry_id    INTEGER NOT NULL,
      batch_code     VARCHAR(50) NOT NULL,
      product_id     INTEGER,
      work_order_id  INTEGER,
      quantity       NUMERIC(14,2),
      unit           VARCHAR(20) DEFAULT 'pcs',
      status         VARCHAR(20) DEFAULT 'in_progress',
      started_at     TIMESTAMP,
      completed_at   TIMESTAMP,
      created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(industry_id, batch_code)
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS carbon_consumption_logs (
      id            SERIAL PRIMARY KEY,
      industry_id   INTEGER NOT NULL,
      batch_id      INTEGER,
      process_key   VARCHAR(50) NOT NULL,
      machine_id    INTEGER,
      resource_type VARCHAR(30) NOT NULL,
      quantity      NUMERIC(14,4) NOT NULL,
      unit          VARCHAR(20),
      co2e_kg       NUMERIC(14,4) NOT NULL DEFAULT 0,
      source        VARCHAR(10) DEFAULT 'manual',
      department    VARCHAR(100),
      recorded_by   INTEGER,
      recorded_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // ── NEW: Fabric Consumption Plans (header) ─────────────────────
  // One plan per batch (or standalone, batch_id nullable) describing
  // how much fabric is available, cutting efficiency, and the size
  // breakdown used to compute expected garment output.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS carbon_fabric_plans (
      id                  SERIAL PRIMARY KEY,
      industry_id         INTEGER NOT NULL,
      batch_id            INTEGER,
      product_id          INTEGER,
      plan_name           VARCHAR(150),
      fabric_type         VARCHAR(100),
      available_fabric_qty NUMERIC(14,3) NOT NULL DEFAULT 0,
      fabric_unit         VARCHAR(20) NOT NULL DEFAULT 'kg',
      cutting_efficiency_pct NUMERIC(6,3) NOT NULL DEFAULT 85,
      notes               TEXT,
      created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // ── NEW: Fabric Consumption Plan Lines (size-wise BOM) ──────────
  // consumption_per_unit is in the SAME unit as available_fabric_qty
  // on the parent plan (e.g. kg of fabric per garment of that size,
  // or metres per garment — whatever the mill's BOM convention is).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS carbon_fabric_plan_sizes (
      id                SERIAL PRIMARY KEY,
      plan_id           INTEGER NOT NULL REFERENCES carbon_fabric_plans(id) ON DELETE CASCADE,
      size_label        VARCHAR(30) NOT NULL,
      consumption_per_unit NUMERIC(14,4) NOT NULL,
      fabric_allocated  NUMERIC(14,3),
      sort_order        INTEGER DEFAULT 0,
      created_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(plan_id, size_label)
    );
  `);

  await pool.query(`CREATE INDEX IF NOT EXISTS idx_carbon_process_config_industry ON carbon_process_config(industry_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_carbon_machines_industry       ON carbon_machines(industry_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_carbon_factors_industry        ON carbon_emission_factors(industry_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_carbon_batches_industry        ON carbon_batches(industry_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_carbon_logs_industry           ON carbon_consumption_logs(industry_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_carbon_logs_batch              ON carbon_consumption_logs(batch_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_carbon_logs_machine            ON carbon_consumption_logs(machine_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_carbon_fabric_plans_industry   ON carbon_fabric_plans(industry_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_carbon_fabric_plans_batch      ON carbon_fabric_plans(batch_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_carbon_fabric_sizes_plan       ON carbon_fabric_plan_sizes(plan_id);`);

  carbonSchemaReady = true;
};

// ═══════════════════════════════════════════════════════════════
// TEMPLATE
// ═══════════════════════════════════════════════════════════════
const getIndustryType = async (industryId) => {
  const r = await pool.query(`SELECT industry_type FROM industries WHERE id = $1`, [industryId]);
  return r.rows[0]?.industry_type || null;
};

const fetchTemplate = async (industryId) => {
  await ensureSchema();
  const industryType = await getIndustryType(industryId);
  const template = INDUSTRY_TEMPLATES[industryType] || null;

  if (template) {
    const existing = await pool.query(`SELECT 1 FROM carbon_process_config WHERE industry_id = $1 LIMIT 1`, [industryId]);
    if (existing.rows.length === 0) {
      for (const p of template.processes) {
        await pool.query(
          `INSERT INTO carbon_process_config (industry_id, process_key, process_label, enabled, sort_order)
           VALUES ($1,$2,$3,true,$4) ON CONFLICT (industry_id, process_key) DO NOTHING`,
          [industryId, p.process_key, p.process_label, p.sort_order]
        );
      }
    }
    const factorsExisting = await pool.query(`SELECT 1 FROM carbon_emission_factors WHERE industry_id = $1 LIMIT 1`, [industryId]);
    if (factorsExisting.rows.length === 0) {
      for (const f of DEFAULT_FACTORS) {
        await pool.query(
          `INSERT INTO carbon_emission_factors (industry_id, resource_type, unit, factor)
           VALUES ($1,$2,$3,$4) ON CONFLICT (industry_id, resource_type, unit) DO NOTHING`,
          [industryId, f.resource_type, f.unit, f.factor]
        );
      }
    }
  }

  return {
    industry_type: industryType,
    supported: !!template,
    label: template?.label || industryType || 'Unconfigured',
    processes: template?.processes || [],
    machine_suggestions: template?.machines || {},
    resource_types: RESOURCE_TYPES,
    default_size_run: DEFAULT_SIZE_RUN,
  };
};

// ═══════════════════════════════════════════════════════════════
// PROCESS CONFIG
// ═══════════════════════════════════════════════════════════════
const fetchProcessConfig = async (industryId) => {
  await ensureSchema();
  const r = await pool.query(
    `SELECT * FROM carbon_process_config WHERE industry_id = $1 ORDER BY sort_order ASC, process_label ASC`,
    [industryId]
  );
  return r.rows;
};

const saveProcessConfig = async (industryId, processes = []) => {
  await ensureSchema();
  const out = [];
  for (const p of processes) {
    const r = await pool.query(
      `INSERT INTO carbon_process_config (industry_id, process_key, process_label, enabled, sort_order)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (industry_id, process_key)
       DO UPDATE SET process_label = $3, enabled = $4, sort_order = $5, updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [industryId, p.process_key, p.process_label || p.process_key, p.enabled !== false, p.sort_order || 0]
    );
    out.push(r.rows[0]);
  }
  return out;
};

// ═══════════════════════════════════════════════════════════════
// MACHINES
// ═══════════════════════════════════════════════════════════════
const fetchMachines = async (industryId, processKey) => {
  await ensureSchema();
  const params = [industryId];
  let where = `industry_id = $1`;
  if (processKey) { params.push(processKey); where += ` AND process_key = $2`; }
  const r = await pool.query(`SELECT * FROM carbon_machines WHERE ${where} ORDER BY name ASC`, params);
  return r.rows;
};

const createMachine = async (industryId, data) => {
  await ensureSchema();
  if (!data.name)        throw new Error('Machine name is required');
  if (!data.process_key) throw new Error('Process is required');
  const deviceToken = data.has_iot ? crypto.randomBytes(16).toString('hex') : null;
  const r = await pool.query(
    `INSERT INTO carbon_machines (industry_id, process_key, name, machine_type, status, has_iot, device_token)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [industryId, data.process_key, data.name, data.machine_type || null, data.status || 'active', !!data.has_iot, deviceToken]
  );
  return r.rows[0];
};

const updateMachine = async (industryId, id, data) => {
  await ensureSchema();
  const r = await pool.query(
    `UPDATE carbon_machines
     SET name = COALESCE($1,name), machine_type = COALESCE($2,machine_type),
         status = COALESCE($3,status), process_key = COALESCE($4,process_key),
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $5 AND industry_id = $6 RETURNING *`,
    [data.name, data.machine_type, data.status, data.process_key, id, industryId]
  );
  if (!r.rows[0]) throw new Error('Machine not found');
  return r.rows[0];
};

const deleteMachine = async (industryId, id) => {
  await ensureSchema();
  const r = await pool.query(`DELETE FROM carbon_machines WHERE id = $1 AND industry_id = $2 RETURNING id`, [id, industryId]);
  if (!r.rows[0]) throw new Error('Machine not found');
  return r.rows[0];
};

const regenerateDeviceToken = async (industryId, id) => {
  await ensureSchema();
  const token = crypto.randomBytes(16).toString('hex');
  const r = await pool.query(
    `UPDATE carbon_machines SET has_iot = true, device_token = $1, updated_at = CURRENT_TIMESTAMP
     WHERE id = $2 AND industry_id = $3 RETURNING *`,
    [token, id, industryId]
  );
  if (!r.rows[0]) throw new Error('Machine not found');
  return r.rows[0];
};

// ═══════════════════════════════════════════════════════════════
// EMISSION FACTORS
// ═══════════════════════════════════════════════════════════════
const fetchEmissionFactors = async (industryId) => {
  await ensureSchema();
  const r = await pool.query(`SELECT * FROM carbon_emission_factors WHERE industry_id = $1 ORDER BY resource_type ASC`, [industryId]);
  return r.rows;
};

const saveEmissionFactor = async (industryId, data) => {
  await ensureSchema();
  if (!data.resource_type || !data.unit) throw new Error('resource_type and unit are required');
  const r = await pool.query(
    `INSERT INTO carbon_emission_factors (industry_id, resource_type, unit, factor, notes)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (industry_id, resource_type, unit)
     DO UPDATE SET factor = $4, notes = $5, updated_at = CURRENT_TIMESTAMP
     RETURNING *`,
    [industryId, data.resource_type, data.unit, data.factor || 0, data.notes || null]
  );
  return r.rows[0];
};

const getFactor = async (industryId, resourceType, unit) => {
  const r = await pool.query(
    `SELECT factor FROM carbon_emission_factors
     WHERE industry_id = $1 AND resource_type = $2 AND ($3::text IS NULL OR unit = $3)
     ORDER BY (unit = $3) DESC LIMIT 1`,
    [industryId, resourceType, unit || null]
  );
  if (r.rows[0]?.factor == null) {
    throw new Error(`No emission factor configured for "${resourceType}"${unit ? ` (${unit})` : ""}. Add one under Carbon Footprint → Emission Factors before logging this consumption.`);
  }
  return parseFloat(r.rows[0].factor);
};

// ═══════════════════════════════════════════════════════════════
// BATCHES
// ═══════════════════════════════════════════════════════════════
const nextBatchCode = async (industryId) => {
  const year = new Date().getFullYear();
  const r = await pool.query(
    `SELECT batch_code FROM carbon_batches WHERE industry_id = $1 AND batch_code LIKE $2 ORDER BY id DESC LIMIT 1`,
    [industryId, `CB-${year}-%`]
  );
  let next = 1;
  if (r.rows[0]) {
    const n = parseInt(r.rows[0].batch_code.split('-').pop(), 10);
    if (!isNaN(n)) next = n + 1;
  }
  return `CB-${year}-${String(next).padStart(4, '0')}`;
};

const fetchBatches = async (industryId) => {
  await ensureSchema();
  const r = await pool.query(
    `SELECT b.*, p.name AS product_name, COALESCE(SUM(l.co2e_kg), 0) AS total_co2e_kg
     FROM carbon_batches b
     LEFT JOIN products p ON p.id = b.product_id
     LEFT JOIN carbon_consumption_logs l ON l.batch_id = b.id AND l.industry_id = b.industry_id
     WHERE b.industry_id = $1
     GROUP BY b.id, p.name
     ORDER BY b.created_at DESC`,
    [industryId]
  );
  return r.rows;
};

const createBatch = async (industryId, data) => {
  await ensureSchema();
  const code = data.batch_code || await nextBatchCode(industryId);
  const r = await pool.query(
    `INSERT INTO carbon_batches (industry_id, batch_code, product_id, work_order_id, quantity, unit, status, started_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7, COALESCE($8, CURRENT_TIMESTAMP)) RETURNING *`,
    [industryId, code, data.product_id || null, data.work_order_id || null, data.quantity || null, data.unit || 'pcs', data.status || 'in_progress', data.started_at || null]
  );
  return r.rows[0];
};

const updateBatch = async (industryId, id, data) => {
  await ensureSchema();
  const r = await pool.query(
    `UPDATE carbon_batches
     SET quantity = COALESCE($1, quantity), status = COALESCE($2, status),
         completed_at = COALESCE($3, completed_at), updated_at = CURRENT_TIMESTAMP
     WHERE id = $4 AND industry_id = $5 RETURNING *`,
    [data.quantity, data.status, data.completed_at, id, industryId]
  );
  if (!r.rows[0]) throw new Error('Batch not found');
  return r.rows[0];
};

const deleteBatch = async (industryId, id) => {
  await ensureSchema();
  const r = await pool.query(`DELETE FROM carbon_batches WHERE id = $1 AND industry_id = $2 RETURNING id`, [id, industryId]);
  if (!r.rows[0]) throw new Error('Batch not found');
  return r.rows[0];
};

const fetchBatchSummary = async (industryId, id) => {
  await ensureSchema();
  const batchRes = await pool.query(
    `SELECT b.*, p.name AS product_name FROM carbon_batches b LEFT JOIN products p ON p.id = b.product_id WHERE b.id = $1 AND b.industry_id = $2`,
    [id, industryId]
  );
  const batch = batchRes.rows[0];
  if (!batch) throw new Error('Batch not found');

  const byProcess = await pool.query(
    `SELECT process_key, SUM(co2e_kg) AS co2e_kg FROM carbon_consumption_logs
     WHERE batch_id = $1 AND industry_id = $2 GROUP BY process_key ORDER BY co2e_kg DESC`,
    [id, industryId]
  );
  const byResource = await pool.query(
    `SELECT resource_type, SUM(quantity) AS quantity, SUM(co2e_kg) AS co2e_kg FROM carbon_consumption_logs
     WHERE batch_id = $1 AND industry_id = $2 GROUP BY resource_type`,
    [id, industryId]
  );
  const totalRes = await pool.query(
    `SELECT COALESCE(SUM(co2e_kg),0) AS total FROM carbon_consumption_logs WHERE batch_id = $1 AND industry_id = $2`,
    [id, industryId]
  );
  const total = parseFloat(totalRes.rows[0].total) || 0;
  const perUnit = batch.quantity > 0 ? total / parseFloat(batch.quantity) : null;

  // Attach fabric plan(s) for this batch, if any, so the summary view
  // shows carbon cost AND expected yield side by side.
  const fabricPlans = await pool.query(
    `SELECT * FROM carbon_fabric_plans WHERE batch_id = $1 AND industry_id = $2 ORDER BY created_at DESC`,
    [id, industryId]
  );

  return {
    batch, total_co2e_kg: total, co2e_per_unit_kg: perUnit,
    by_process: byProcess.rows, by_resource: byResource.rows,
    fabric_plans: fabricPlans.rows,
  };
};

// ═══════════════════════════════════════════════════════════════
// CONSUMPTION LOGS (manual + IoT)
// ═══════════════════════════════════════════════════════════════
const fetchConsumption = async (industryId, filters = {}) => {
  await ensureSchema();
  const { batch_id, process_key, machine_id, date_from, date_to } = filters;
  const clauses = [`industry_id = $1`];
  const params = [industryId];
  if (batch_id)    { params.push(batch_id);    clauses.push(`batch_id = $${params.length}`); }
  if (process_key) { params.push(process_key); clauses.push(`process_key = $${params.length}`); }
  if (machine_id)  { params.push(machine_id);  clauses.push(`machine_id = $${params.length}`); }
  if (date_from)   { params.push(date_from);   clauses.push(`recorded_at >= $${params.length}`); }
  if (date_to)     { params.push(date_to);     clauses.push(`recorded_at <= $${params.length}`); }
  const r = await pool.query(`SELECT * FROM carbon_consumption_logs WHERE ${clauses.join(' AND ')} ORDER BY recorded_at DESC LIMIT 500`, params);
  return r.rows;
};

// Shared by manual entry and IoT ingest (industryId resolved differently
// upstream in each case — see controller).
const logConsumption = async (industryId, data, userId = null) => {
  await ensureSchema();
  if (!data.process_key)   throw new Error('Process is required');
  if (!data.resource_type) throw new Error('Resource type is required');
  if (data.quantity == null || isNaN(parseFloat(data.quantity))) throw new Error('Quantity is required');

  const unit = data.unit || null;
  const factor = await getFactor(industryId, data.resource_type, unit);
  const co2e = parseFloat(data.quantity) * factor;

  const r = await pool.query(
    `INSERT INTO carbon_consumption_logs
       (industry_id, batch_id, process_key, machine_id, resource_type, quantity, unit, co2e_kg, source, department, recorded_by, recorded_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, COALESCE($12, CURRENT_TIMESTAMP))
     RETURNING *`,
    [industryId, data.batch_id || null, data.process_key, data.machine_id || null, data.resource_type,
     parseFloat(data.quantity), unit, co2e, data.source || 'manual', data.department || null, userId, data.recorded_at || null]
  );
  return r.rows[0];
};

const fetchMachineByToken = async (deviceToken) => {
  await ensureSchema();
  const r = await pool.query(`SELECT * FROM carbon_machines WHERE device_token = $1`, [deviceToken]);
  return r.rows[0] || null;
};

// ═══════════════════════════════════════════════════════════════
// NEW: FABRIC CONSUMPTION PLANS (size-wise BOM + yield calculator)
// ═══════════════════════════════════════════════════════════════
// Formula per size:
//   expected_qty  = floor( (available_fabric_qty * cutting_efficiency_pct/100)
//                          / consumption_per_unit )
//   fabric_used   = expected_qty * consumption_per_unit
//   fabric_wasted = available_fabric_qty - fabric_used  (informational)
//
// available_fabric_qty is the TOTAL pool for the whole plan (i.e. shared
// across sizes) unless the row's own fabric_allocated is set, in which
// case that size is computed against its own allocation instead of the
// shared pool. This supports both common real-world cases:
//   1) One fabric lot cut across a size ratio (shared pool, default)
//   2) Fabric pre-allocated per size (allocated column set per row)
const computeSizePlan = (plan, sizes) => {
  const effPct = parseFloat(plan.cutting_efficiency_pct) || 0;
  const totalAvailable = parseFloat(plan.available_fabric_qty) || 0;
  const usableFabricPool = totalAvailable * (effPct / 100);

  // Determine whether rows use per-size allocation or share the pool.
  const anyAllocated = sizes.some(s => s.fabric_allocated != null && parseFloat(s.fabric_allocated) > 0);

  let remainingPool = usableFabricPool;
  const rows = sizes.map(s => {
    const perUnit = parseFloat(s.consumption_per_unit) || 0;
    let usableForSize;
    if (anyAllocated && s.fabric_allocated != null) {
      usableForSize = parseFloat(s.fabric_allocated) * (effPct / 100);
    } else if (anyAllocated) {
      usableForSize = 0; // this size has no allocation set — nothing computed for it
    } else {
      usableForSize = null; // shared-pool mode, computed after sorting below
    }
    return { ...s, perUnit, usableForSize };
  });

  let result;
  if (anyAllocated) {
    result = rows.map(r => {
      const expectedQty = r.perUnit > 0 ? Math.floor(r.usableForSize / r.perUnit) : 0;
      const fabricUsed = expectedQty * r.perUnit;
      return {
        size_label: r.size_label,
        consumption_per_unit: r.perUnit,
        fabric_allocated: r.fabric_allocated != null ? parseFloat(r.fabric_allocated) : null,
        usable_fabric: round3(r.usableForSize),
        expected_qty: expectedQty,
        fabric_used: round3(fabricUsed),
        fabric_wasted: round3((r.fabric_allocated != null ? parseFloat(r.fabric_allocated) : 0) - fabricUsed),
      };
    });
  } else {
    // Shared pool: allocate greedily in the given (sort_order) sequence.
    result = rows.map(r => {
      const expectedQty = r.perUnit > 0 ? Math.floor(remainingPool / r.perUnit) : 0;
      const fabricUsed = expectedQty * r.perUnit;
      remainingPool = Math.max(0, remainingPool - fabricUsed);
      return {
        size_label: r.size_label,
        consumption_per_unit: r.perUnit,
        fabric_allocated: null,
        usable_fabric: null,
        expected_qty: expectedQty,
        fabric_used: round3(fabricUsed),
        fabric_wasted: null,
      };
    });
  }

  const totalExpectedQty = result.reduce((sum, r) => sum + r.expected_qty, 0);
  const totalFabricUsed = result.reduce((sum, r) => sum + r.fabric_used, 0);
  const totalFabricWasted = round3(totalAvailable - totalFabricUsed - (totalAvailable - usableFabricPool));
  // ^ waste = (available - used) MINUS the portion already lost to inefficiency,
  //   i.e. this isolates *leftover usable fabric that wasn't cut*, separate
  //   from the known cutting-efficiency loss reported alongside it.

  return {
    plan_id: plan.id,
    available_fabric_qty: totalAvailable,
    fabric_unit: plan.fabric_unit,
    cutting_efficiency_pct: effPct,
    usable_fabric_after_efficiency: round3(usableFabricPool),
    efficiency_loss_qty: round3(totalAvailable - usableFabricPool),
    sizes: result,
    total_expected_qty: totalExpectedQty,
    total_fabric_used: round3(totalFabricUsed),
    total_fabric_unused_after_cutting: round3(Math.max(0, usableFabricPool - totalFabricUsed)),
  };
};

const round3 = (n) => Math.round((parseFloat(n) || 0) * 1000) / 1000;

const fetchFabricPlans = async (industryId, batchId) => {
  await ensureSchema();
  const params = [industryId];
  let where = `fp.industry_id = $1`;
  if (batchId) { params.push(batchId); where += ` AND fp.batch_id = $2`; }
  const r = await pool.query(
    `SELECT fp.*, p.name AS product_name
     FROM carbon_fabric_plans fp
     LEFT JOIN products p ON p.id = fp.product_id
     WHERE ${where} ORDER BY fp.created_at DESC`,
    params
  );
  return r.rows;
};

const fetchFabricPlanDetail = async (industryId, planId) => {
  await ensureSchema();
  const planRes = await pool.query(
    `SELECT fp.*, p.name AS product_name, b.batch_code
     FROM carbon_fabric_plans fp
     LEFT JOIN products p ON p.id = fp.product_id
     LEFT JOIN carbon_batches b ON b.id = fp.batch_id
     WHERE fp.id = $1 AND fp.industry_id = $2`,
    [planId, industryId]
  );
  const plan = planRes.rows[0];
  if (!plan) throw new Error('Fabric plan not found');

  const sizesRes = await pool.query(
    `SELECT * FROM carbon_fabric_plan_sizes WHERE plan_id = $1 ORDER BY sort_order ASC, id ASC`,
    [planId]
  );

  const computed = computeSizePlan(plan, sizesRes.rows);
  return { plan, sizes: sizesRes.rows, computed };
};

// data = { batch_id?, product_id?, plan_name, fabric_type, available_fabric_qty,
//          fabric_unit, cutting_efficiency_pct, notes,
//          sizes: [{ size_label, consumption_per_unit, fabric_allocated? }, ...] }
const createFabricPlan = async (industryId, data) => {
  await ensureSchema();
  if (!data.available_fabric_qty || parseFloat(data.available_fabric_qty) <= 0)
    throw new Error('Available fabric quantity is required');
  if (!Array.isArray(data.sizes) || data.sizes.length === 0)
    throw new Error('At least one size with consumption per unit is required');
  for (const s of data.sizes) {
    if (!s.size_label) throw new Error('Each size row needs a size label');
    if (s.consumption_per_unit == null || parseFloat(s.consumption_per_unit) <= 0)
      throw new Error(`Consumption per unit is required for size "${s.size_label}"`);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const planRes = await client.query(
      `INSERT INTO carbon_fabric_plans
         (industry_id, batch_id, product_id, plan_name, fabric_type, available_fabric_qty, fabric_unit, cutting_efficiency_pct, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [industryId, data.batch_id || null, data.product_id || null, data.plan_name || null,
       data.fabric_type || null, parseFloat(data.available_fabric_qty), data.fabric_unit || 'kg',
       data.cutting_efficiency_pct != null ? parseFloat(data.cutting_efficiency_pct) : 85, data.notes || null]
    );
    const plan = planRes.rows[0];

    let order = 0;
    for (const s of data.sizes) {
      await client.query(
        `INSERT INTO carbon_fabric_plan_sizes (plan_id, size_label, consumption_per_unit, fabric_allocated, sort_order)
         VALUES ($1,$2,$3,$4,$5)`,
        [plan.id, s.size_label, parseFloat(s.consumption_per_unit), s.fabric_allocated != null ? parseFloat(s.fabric_allocated) : null, order++]
      );
    }
    await client.query('COMMIT');
    return await fetchFabricPlanDetail(industryId, plan.id);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

const updateFabricPlan = async (industryId, planId, data) => {
  await ensureSchema();
  const existing = await pool.query(`SELECT id FROM carbon_fabric_plans WHERE id = $1 AND industry_id = $2`, [planId, industryId]);
  if (!existing.rows[0]) throw new Error('Fabric plan not found');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE carbon_fabric_plans
       SET plan_name = COALESCE($1, plan_name), fabric_type = COALESCE($2, fabric_type),
           available_fabric_qty = COALESCE($3, available_fabric_qty),
           fabric_unit = COALESCE($4, fabric_unit),
           cutting_efficiency_pct = COALESCE($5, cutting_efficiency_pct),
           notes = COALESCE($6, notes), updated_at = CURRENT_TIMESTAMP
       WHERE id = $7 AND industry_id = $8`,
      [data.plan_name, data.fabric_type,
       data.available_fabric_qty != null ? parseFloat(data.available_fabric_qty) : null,
       data.fabric_unit,
       data.cutting_efficiency_pct != null ? parseFloat(data.cutting_efficiency_pct) : null,
       data.notes, planId, industryId]
    );

    if (Array.isArray(data.sizes)) {
      await client.query(`DELETE FROM carbon_fabric_plan_sizes WHERE plan_id = $1`, [planId]);
      let order = 0;
      for (const s of data.sizes) {
        if (!s.size_label || s.consumption_per_unit == null) continue;
        await client.query(
          `INSERT INTO carbon_fabric_plan_sizes (plan_id, size_label, consumption_per_unit, fabric_allocated, sort_order)
           VALUES ($1,$2,$3,$4,$5)`,
          [planId, s.size_label, parseFloat(s.consumption_per_unit), s.fabric_allocated != null ? parseFloat(s.fabric_allocated) : null, order++]
        );
      }
    }
    await client.query('COMMIT');
    return await fetchFabricPlanDetail(industryId, planId);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

const deleteFabricPlan = async (industryId, planId) => {
  await ensureSchema();
  const r = await pool.query(`DELETE FROM carbon_fabric_plans WHERE id = $1 AND industry_id = $2 RETURNING id`, [planId, industryId]);
  if (!r.rows[0]) throw new Error('Fabric plan not found');
  return r.rows[0];
};

// ═══════════════════════════════════════════════════════════════
// DASHBOARD
// ═══════════════════════════════════════════════════════════════
const fetchDashboard = async (industryId, filters = {}) => {
  await ensureSchema();
  const { date_from, date_to } = filters;
  const clauses = [`l.industry_id = $1`];
  const params = [industryId];
  if (date_from) { params.push(date_from); clauses.push(`l.recorded_at >= $${params.length}`); }
  if (date_to)   { params.push(date_to);   clauses.push(`l.recorded_at <= $${params.length}`); }
  const where = clauses.join(' AND ');

  const total = await pool.query(`SELECT COALESCE(SUM(co2e_kg),0) AS total FROM carbon_consumption_logs l WHERE ${where}`, params);

  const byProcess = await pool.query(
    `SELECT l.process_key, SUM(l.co2e_kg) AS co2e_kg FROM carbon_consumption_logs l WHERE ${where} GROUP BY l.process_key ORDER BY co2e_kg DESC`,
    params
  );
  const byMachine = await pool.query(
    `SELECT m.id AS machine_id, m.name, SUM(l.co2e_kg) AS co2e_kg
     FROM carbon_consumption_logs l JOIN carbon_machines m ON m.id = l.machine_id
     WHERE ${where} GROUP BY m.id, m.name ORDER BY co2e_kg DESC`,
    params
  );
  const byBatch = await pool.query(
    `SELECT b.id AS batch_id, b.batch_code, p.name AS product_name, SUM(l.co2e_kg) AS co2e_kg
     FROM carbon_consumption_logs l
     JOIN carbon_batches b ON b.id = l.batch_id
     LEFT JOIN products p ON p.id = b.product_id
     WHERE ${where} GROUP BY b.id, b.batch_code, p.name ORDER BY co2e_kg DESC`,
    params
  );
  const byProduct = await pool.query(
    `SELECT p.id AS product_id, p.name AS product_name, SUM(l.co2e_kg) AS co2e_kg, SUM(b.quantity) AS total_qty
     FROM carbon_consumption_logs l
     JOIN carbon_batches b ON b.id = l.batch_id
     JOIN products p ON p.id = b.product_id
     WHERE ${where} GROUP BY p.id, p.name`,
    params
  );
  const byResource = await pool.query(
    `SELECT resource_type, SUM(quantity) AS quantity, SUM(co2e_kg) AS co2e_kg
     FROM carbon_consumption_logs l WHERE ${where} GROUP BY resource_type`,
    params
  );
  const monthlyTrend = await pool.query(
    `SELECT to_char(date_trunc('month', l.recorded_at), 'YYYY-MM') AS month, SUM(l.co2e_kg) AS co2e_kg
     FROM carbon_consumption_logs l WHERE ${where} GROUP BY 1 ORDER BY 1 ASC`,
    params
  );

  const findResource = (type) => byResource.rows.find(r => r.resource_type === type);

  // Fabric-plan yield summary (industry-wide, not date filtered — these
  // are planning artifacts, not time-series consumption).
  const fabricSummary = await pool.query(
    `SELECT COUNT(*) AS plan_count, COALESCE(SUM(available_fabric_qty),0) AS total_fabric_qty
     FROM carbon_fabric_plans WHERE industry_id = $1`,
    [industryId]
  );

  return {
    total_co2e_kg: parseFloat(total.rows[0].total) || 0,
    by_process:    byProcess.rows,
    by_machine:    byMachine.rows,
    by_batch:      byBatch.rows,
    by_product:    byProduct.rows.map(r => ({ ...r, co2e_per_unit_kg: r.total_qty > 0 ? parseFloat(r.co2e_kg) / parseFloat(r.total_qty) : null })),
    by_resource:   byResource.rows,
    monthly_trend: monthlyTrend.rows,
    highest_emission_process: byProcess.rows[0] || null,
    highest_emission_machine: byMachine.rows[0] || null,
    electricity_kwh:         findResource('electricity')?.quantity || 0,
    fuel_litres:             findResource('diesel')?.quantity || 0,
    gas_kg:                  findResource('natural_gas')?.quantity || 0,
    water_litres:            findResource('water')?.quantity || 0,
    transportation_co2e_kg:  findResource('transportation')?.co2e_kg || 0,
    fabric_plan_count:       parseInt(fabricSummary.rows[0].plan_count, 10) || 0,
    fabric_total_qty:        parseFloat(fabricSummary.rows[0].total_fabric_qty) || 0,
  };
};

module.exports = {
  fetchTemplate,
  fetchProcessConfig, saveProcessConfig,
  fetchMachines, createMachine, updateMachine, deleteMachine, regenerateDeviceToken,
  fetchEmissionFactors, saveEmissionFactor,
  fetchBatches, createBatch, updateBatch, deleteBatch, fetchBatchSummary,
  fetchConsumption, logConsumption, fetchMachineByToken,
  fetchFabricPlans, fetchFabricPlanDetail, createFabricPlan, updateFabricPlan, deleteFabricPlan,
  fetchDashboard,
};