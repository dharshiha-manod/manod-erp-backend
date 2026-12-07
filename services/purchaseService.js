/**
 * ====================================================
 * services/purchaseService.js
 * Business logic & all SQL queries for the Purchase module.
 * Controller stays thin — every DB call lives here.
 * ====================================================
 */
const pool = require('../config/database');
const bankIntegrationService = require('./bankIntegrationService');
const stockLocationService = require('./stockLocationService');
const { logAudit } = require('./auditLogService');

// ── SCHEMA MIGRATION (idempotent) ────────────────────────────────────────────
// purchase_items didn't have a product_id column, so purchases could never
// be linked back to products to adjust stock.
let schemaReady = false;
const ensureSchema = async () => {
  if (schemaReady) return;
  try {
    await pool.query(`ALTER TABLE purchase_items ADD COLUMN IF NOT EXISTS product_id INTEGER;`);
    // PO email revision tracking
    await pool.query(`ALTER TABLE purchases ADD COLUMN IF NOT EXISTS po_revision INTEGER DEFAULT 0;`);
    await pool.query(`ALTER TABLE purchases ADD COLUMN IF NOT EXISTS po_last_sent_at TIMESTAMPTZ;`);
    await pool.query(`ALTER TABLE purchases ADD COLUMN IF NOT EXISTS po_edited_since_sent BOOLEAN DEFAULT FALSE;`);
    schemaReady = true;
  } catch (err) {
    console.error('purchase schema migration warning:', err.message);
    schemaReady = true;
  }
};
// ── STOCK IMPACT ──────────────────────────────────────────────────────────────
// 'apply'   → purchase received, stock goes UP
// 'reverse' → purchase un-received / deleted, stock goes back DOWN


const applyPurchaseStockImpact = async (purchaseId, direction, client = pool) => {
const purchaseRes = await client.query(`SELECT location_id, industry_id FROM purchases WHERE id = $1`, [purchaseId]);
  const purchaseIndustryId = purchaseRes.rows[0]?.industry_id || null;
  const locationId = purchaseRes.rows[0]?.location_id || await stockLocationService.getDefaultLocationId(client, purchaseIndustryId);

  const items = await client.query(
    `SELECT product_id, quantity FROM purchase_items WHERE purchase_id = $1 AND product_id IS NOT NULL`,
    [purchaseId]
  );
  for (const item of items.rows) {
    // Skip products that were deleted after this purchase was created —
    // there's nothing to reverse stock against, and failing here would
    // block the user from ever deleting the purchase.
    const productExists = await client.query(
      `SELECT 1 FROM products WHERE id = $1 AND ($2::int IS NULL OR industry_id = $2::int)`,
      [item.product_id, purchaseIndustryId]
    );
    if (productExists.rows.length === 0) {
      console.warn(`[applyPurchaseStockImpact] product ${item.product_id} no longer exists — skipping stock ${direction}`);
      continue;
    }
    const delta = direction === 'apply'
      ? Math.abs(parseFloat(item.quantity))
      : -Math.abs(parseFloat(item.quantity));
    // allowNegative: true — a 'reverse' can legitimately pull stock below what
    // was received if some of it was already sold/consumed elsewhere since.
await stockLocationService.adjustStockAtLocation(client, item.product_id, locationId, delta, { allowNegative: true });
  }
};

// ── HELPERS ──────────────────────────────────────────────────────────────────

/**
 * Rejects a supplier or product IDs that belong to a different industry.
 * (A product ID that no longer exists is allowed — handled elsewhere.)
 */
const assertSameIndustryRefs = async (client, industryId, supplierId, items = []) => {
  if (supplierId) {
    const s = await client.query(
      `SELECT id FROM contacts WHERE id = $1 AND industry_id IS DISTINCT FROM $2`,
      [supplierId, industryId]
    );
    if (s.rows.length > 0) throw new Error('Supplier does not belong to the active industry');
  }
  const productIds = items
    .map(i => parseInt(i.product_id || i.id, 10))
    .filter(n => Number.isInteger(n));
  if (productIds.length > 0) {
    const p = await client.query(
      `SELECT id FROM products WHERE id = ANY($1::int[]) AND industry_id IS DISTINCT FROM $2`,
      [productIds, industryId]
    );
    if (p.rows.length > 0) throw new Error('One or more products do not belong to the active industry');
  }
};

/**
 * Auto-generate the next reference number: PO-0001, PO-0002, …
 */
const generateReferenceNo = async (industryId) => {
  const result = await pool.query(
    `SELECT reference_no FROM purchases
     WHERE reference_no LIKE 'PO-%' AND industry_id = $1
     ORDER BY id DESC LIMIT 1`,
    [industryId]
  );
  let next = 1;
  if (result.rows.length > 0) {
    const lastNum = parseInt(result.rows[0].reference_no.replace('PO-', ''), 10);
    if (!isNaN(lastNum)) next = lastNum + 1;
  }
  return `PO-${String(next).padStart(4, '0')}`;
};

/**
 * Recalculate and persist payment_status on the purchases row.
 * Called after every payment insert / delete.
 */
const recalcPaymentStatus = async (purchaseId, client = pool) => {
  const paid = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS total_paid FROM purchase_payments WHERE purchase_id = $1`,
    [purchaseId]
  );
  const totalPaid = parseFloat(paid.rows[0].total_paid) || 0;

  const purchase = await client.query(
    `SELECT grand_total FROM purchases WHERE id = $1`,
    [purchaseId]
  );
  if (purchase.rows.length === 0) return;
  const grandTotal = parseFloat(purchase.rows[0].grand_total) || 0;
  const due = Math.max(0, grandTotal - totalPaid);

  let paymentStatus = 'Due';
  if (totalPaid >= grandTotal && grandTotal > 0) paymentStatus = 'Paid';
  else if (totalPaid > 0)                         paymentStatus = 'Partial';

  await client.query(
    `UPDATE purchases SET amount_paid = $1, payment_due = $2, payment_status = $3 WHERE id = $4`,
    [totalPaid, due, paymentStatus, purchaseId]
  );
};

// ── CALCULATE FINANCIALS FROM BODY ───────────────────────────────────────────
const calcFinancials = (body, items) => {
  // Compute each line's total from qty/cost/discount rather than trusting a
  // possibly-missing item.line_total — callers like the bulk product import
  // (opening stock) only pass quantity/unit_cost/discount_pct, so relying on
  // line_total silently produced subtotal = 0 and, in turn, grand_total = 0.
  const subtotal = items.reduce((s, i) => {
    if (i.line_total !== undefined && i.line_total !== null && i.line_total !== '') {
      return s + (parseFloat(i.line_total) || 0);
    }
    const qty  = parseFloat(i.quantity)  || 0;
    const cost = parseFloat(i.unit_cost) || 0;
    const disc = parseFloat(i.discount_pct) || 0;
    return s + qty * cost * (1 - disc / 100);
  }, 0);
  const discountType  = body.discount_type  || 'None';  
  const discountAmt   = parseFloat(body.discount_amount) || 0;
  const discountValue = discountType === 'Percentage'
    ? subtotal * (discountAmt / 100)
    : discountType === 'Fixed' ? discountAmt : 0;

  const taxLabel = body.tax_label || 'None';
  // Prefer the exact rate the form sends (tax names come from Settings and can
  // be anything). Fall back to the % written in the label, e.g. "GST 18%".
  let taxRate = 0;
  if (body.tax_rate !== undefined && body.tax_rate !== null && body.tax_rate !== '') {
    taxRate = (parseFloat(body.tax_rate) || 0) / 100;
  } else {
    const m = /(\d+(?:\.\d+)?)\s*%/.exec(taxLabel);
    taxRate = m ? parseFloat(m[1]) / 100 : 0;
  }
  const taxAmt   = (subtotal - discountValue) * taxRate;

  const shipping   = parseFloat(body.shipping_charges) || 0;
  const grandTotal = subtotal - discountValue + taxAmt + shipping;
  const amountPaid = parseFloat(body.amount_paid) || parseFloat(body.payment_amount) || 0;
  if (amountPaid > grandTotal + 0.01) throw new Error('Amount paid cannot be more than the grand total');
  const paymentDue = Math.max(0, grandTotal - amountPaid);

  let paymentStatus = 'Due';
  if (amountPaid >= grandTotal && grandTotal > 0) paymentStatus = 'Paid';
  else if (amountPaid > 0)                        paymentStatus = 'Partial';

  return {
    subtotal: +subtotal.toFixed(2),
    discount_amount:  +discountValue.toFixed(2),
    tax_amount:       +taxAmt.toFixed(2),
    grand_total:      +grandTotal.toFixed(2),
    amount_paid:      +amountPaid.toFixed(2),
    payment_due:      +paymentDue.toFixed(2),
    payment_status:   paymentStatus,
  };
};

// ── FETCH ALL PURCHASES (paginated + filtered) ───────────────────────────────
const fetchAllPurchases = async (industryId, filters = {}) => {
  await ensureSchema();
  const {
    page = 1, limit = 25, search = '',
    supplier_id = '', purchase_status = '', payment_status = '',
    date_from = '', date_to = '', location = '',
  } = filters;

  const offset = (parseInt(page, 10) - 1) * parseInt(limit, 10);

  let q = `
    SELECT
      p.id, p.reference_no, p.invoice_no, p.purchase_date, p.location,
      p.supplier_id, COALESCE(p.supplier_name, c.name) AS supplier_name,
      p.purchase_status, p.payment_status,
      p.subtotal, p.discount_amount, p.tax_amount, p.shipping_charges,
        p.grand_total, p.amount_paid, p.payment_due,
      p.notes, p.pay_term, p.created_at,
      p.po_revision, p.po_last_sent_at, p.po_edited_since_sent,
      ${RETURN_SUBQ('total_amount')} AS return_total,
      ${RETURN_SUBQ('amount_paid')}  AS return_refunded,
      p.added_by,
      COALESCE(u.full_name, u.email, '') AS added_by_name
    FROM purchases p
    LEFT JOIN users u ON u.id::text = p.added_by::text
    LEFT JOIN contacts c ON c.id = p.supplier_id
    WHERE p.industry_id = $1
  `;
  const params = [industryId];

  if (search) { 
    params.push(`%${search}%`);
    const n = params.length;
    q += ` AND (
      LOWER(p.reference_no)   LIKE LOWER($${n}) OR
      LOWER(p.invoice_no)     LIKE LOWER($${n}) OR
      LOWER(p.supplier_name)  LIKE LOWER($${n}) OR
      LOWER(p.location)       LIKE LOWER($${n})
    )`;
  }
  if (supplier_id) {
    params.push(supplier_id);
    q += ` AND p.supplier_id = $${params.length}`;
  }
  if (purchase_status) {
    params.push(purchase_status);
    q += ` AND p.purchase_status = $${params.length}`;
  }
  if (payment_status) {
    params.push(payment_status);
    q += ` AND p.payment_status = $${params.length}`;
  }
  if (location) {
    params.push(`%${location}%`);
    q += ` AND LOWER(p.location) LIKE LOWER($${params.length})`;
  }
  if (date_from) {
    params.push(date_from);
    q += ` AND DATE(p.purchase_date AT TIME ZONE 'Asia/Kolkata') >= $${params.length}::date`;
  }
  if (date_to) {
    params.push(date_to);
    q += ` AND DATE(p.purchase_date AT TIME ZONE 'Asia/Kolkata') <= $${params.length}::date`;
  }

// Count before pagination
  const countQ = q.replace(
    /SELECT[\s\S]*?FROM purchases/,
    'SELECT COUNT(*) FROM purchases'
  );
  const countResult = await pool.query(countQ, params.slice());
  const total = parseInt(countResult.rows[0].count, 10);

  q += ` ORDER BY p.purchase_date DESC, p.id DESC`;
  params.push(parseInt(limit, 10));
  q += ` LIMIT $${params.length}`;
  params.push(offset);
  q += ` OFFSET $${params.length}`;

  const result = await pool.query(q, params);
  return { rows: result.rows.map(addNet), total };
};

// ── FETCH ONE PURCHASE (full detail with items + payments) ───────────────────
const fetchPurchaseById = async (industryId, id) => {
  const purchaseResult = await pool.query(
    `SELECT p.*, COALESCE(p.supplier_name, c.name) AS supplier_name,
            ${RETURN_SUBQ('total_amount')} AS return_total,
            ${RETURN_SUBQ('amount_paid')}  AS return_refunded
     FROM purchases p
     LEFT JOIN contacts c ON c.id = p.supplier_id
     WHERE p.id = $1 AND p.industry_id = $2`,
    [id, industryId]
  );
  if (purchaseResult.rows.length === 0) return null;

  const items = await pool.query(
    `SELECT * FROM purchase_items WHERE purchase_id = $1 ORDER BY id`,
    [id]
  );
  const payments = await pool.query(
    `SELECT * FROM purchase_payments pp
     WHERE pp.purchase_id = $1
     ORDER BY pp.paid_on DESC`,
    [id]
  );

  return {
    ...addNet(purchaseResult.rows[0]),
    items:    items.rows,
    payments: payments.rows,
  };
};

// ── CREATE PURCHASE ──────────────────────────────────────────────────────────
const createPurchase = async (industryId, body, userId, userName) => {
  await ensureSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const items = Array.isArray(body.items) ? body.items : [];
    if (items.length === 0) throw new Error('At least one product item is required');
    await assertSameIndustryRefs(client, industryId, body.supplier_id, items);

    const referenceNo = body.reference_no?.trim()
      ? body.reference_no.trim()
      : await generateReferenceNo(industryId);

    // Check reference uniqueness (per industry — same PO number can exist in different industries)
    const dupCheck = await client.query(
      `SELECT id FROM purchases WHERE reference_no = $1 AND industry_id = $2`, [referenceNo, industryId]
    );
    if (dupCheck.rows.length > 0) throw new Error(`Reference number "${referenceNo}" already exists`);

    const fin = calcFinancials(body, items);

    // Resolve supplier name
   let supplierName = body.supplier_name || null;
    if (!supplierName && body.supplier_id) {
      const sup = await client.query(
        `SELECT COALESCE(name, contact_name) AS name FROM contacts WHERE id = $1 AND industry_id = $2`,
        [body.supplier_id, industryId]
      );
      if (sup.rows.length > 0) supplierName = sup.rows[0].name;
    }

    // Resolve location_id. The frontend only sends `location` (the display
    // name from the dropdown, e.g. "Accenture") and never sends
    // `location_id` directly — so relying on body.location_id alone always
    // fell through to the default location, silently crediting stock-in to
    // the wrong warehouse. Look the id up by name (scoped to this industry)
    // before falling back to the default.
    let resolvedLocationId = body.location_id || null;
    if (!resolvedLocationId && body.location) {
      const locRow = await client.query(
        `SELECT id FROM business_locations WHERE location_name = $1 AND industry_id = $2 LIMIT 1`,
        [body.location, industryId]
      );
      if (locRow.rows.length > 0) resolvedLocationId = locRow.rows[0].id;
    }
    if (!resolvedLocationId) {
      resolvedLocationId = await stockLocationService.getDefaultLocationId(client, industryId);
    }

 const purchaseStatus = (() => {
      const s = body.purchase_status || 'Ordered';
      return ['Received', 'Ordered', 'Pending', 'Cancelled'].includes(s) ? s : 'Ordered';
    })();
const purchaseResult = await client.query(
      `INSERT INTO purchases (
        reference_no, invoice_no, purchase_date,
supplier_id, supplier_name, location, location_id,
        purchase_status, payment_status,
        subtotal, discount_type, discount_amount,
        tax_label, tax_amount, shipping_charges,
        grand_total, amount_paid, payment_due,
        notes, shipping_details, document_path,
        pay_term, added_by, industry_id
   ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,
        $12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24
      ) RETURNING *`, 
      [
        referenceNo,
        body.invoice_no        || null,
        body.purchase_date     || new Date(),
        body.supplier_id       || null,
        supplierName,
  body.location          || null,
        resolvedLocationId,
        purchaseStatus,
        fin.payment_status,
        fin.subtotal,
        body.discount_type     || 'None',
        fin.discount_amount,
        body.tax_label         || 'None',
        fin.tax_amount,
        parseFloat(body.shipping_charges) || 0,
        fin.grand_total,
        fin.amount_paid,
        fin.payment_due,
        body.notes             || null,
        body.shipping_details  || null,
        body.document_path     || null,
        body.pay_term          || null,
        userId                 || null,
        industryId,
      ]
    );

    const purchase = purchaseResult.rows[0];
// Insert line items
    const capitalItemsToRegister = [];
    for (const item of items) {
      const qty      = parseFloat(item.quantity)     || 1;
      const cost     = parseFloat(item.unit_cost)    || 0;
      const disc     = parseFloat(item.discount_pct) || 0;
      const lineTotal = qty * cost * (1 - disc / 100);
      const selling  = cost * (1 + (parseFloat(item.margin_pct) || 0) / 100);

     await client.query(
        `INSERT INTO purchase_items (
          purchase_id, product_id, product_name, product_sku,
          quantity, unit_cost, discount_pct, line_total,
          margin_pct, selling_price
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          purchase.id,
          parseInt(item.product_id || item.id, 10) || null,
          item.product_name || item.name || 'Unnamed Product',
          item.product_sku  || item.sku  || null,
          qty, cost, disc,
          +lineTotal.toFixed(2),
          parseFloat(item.margin_pct) || 0,
          +selling.toFixed(4),
        ]
      );

      // Flag capital items (machinery/equipment) for auto Fixed Asset creation
      if (item.is_capital_item) {
        capitalItemsToRegister.push({
          name: item.product_name || item.name || 'Unnamed Asset',
          sku: item.product_sku || item.sku || null,
          cost: +lineTotal.toFixed(2),
          category: item.asset_category || 'Plant & Machinery',
          useful_life_yrs: parseFloat(item.useful_life_yrs) || 5,
        });
      }
    }

   // Backfill each product's default_supplier_id if it doesn't have one yet —
    // keeps Product ↔ Purchase supplier linkage in sync both directions.
    if (body.supplier_id) {
      for (const item of items) {
        const pid = parseInt(item.product_id || item.id, 10);
        if (pid) {
          await client.query(
            `UPDATE products SET default_supplier_id = COALESCE(default_supplier_id, $1)
             WHERE id = $2 AND industry_id = $3`,
            [body.supplier_id, pid, industryId]
          );
        }
      }
    }

    // Purchase received → increase stock for every linked product
    if (purchaseStatus === 'Received') {
      await applyPurchaseStockImpact(purchase.id, 'apply', client);
    }
    // Insert initial payment if provided
    if (fin.amount_paid > 0) {
      await client.query(
        `INSERT INTO purchase_payments (
          purchase_id, amount, payment_method, paid_on, note, added_by
        ) VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          purchase.id,
          fin.amount_paid,
          body.payment_method || 'Cash',
          body.payment_date   || new Date(),
          body.payment_note   || null,
          userId              || null,
        ]
      );
    }
await client.query('COMMIT');
    console.log(`✅ Purchase created: ${purchase.reference_no} (id: ${purchase.id})`);

    logAudit({
      userId, userName,
      module: 'Purchases',
      action: 'CREATE',
      recordId: purchase.id,
      recordLabel: purchase.reference_no,
      oldData: null,
      newData: purchase,
    }).catch(() => {});

    // ── Auto-register capital items as Fixed Assets (best-effort, post-commit) ──
    if (capitalItemsToRegister.length > 0) {
      try {
        const accountingService = require('./accountingService');
        for (const [idx, ci] of capitalItemsToRegister.entries()) {
          await accountingService.createFixedAsset({
            asset_code: `FA-PUR${purchase.id}-${idx + 1}`,
            name: ci.name,
            category: ci.category,
            purchase_date: purchase.purchase_date,
            cost: ci.cost,
            method: 'SLM',
            useful_life_yrs: ci.useful_life_yrs,
            salvage_value: 0,
            payment_method: body.payment_method || 'Bank Transfer',
          });
        }
        console.log(`✅ Auto-created ${capitalItemsToRegister.length} fixed asset(s) from purchase ${purchase.reference_no}`);
      } catch (assetErr) {
        console.error('⚠️ Fixed asset auto-creation failed (purchase still saved):', assetErr.message);
      }
    }

    // ── Phase 1 GST split (additive, best-effort, post-commit) ──
    try {
      const taxCalcService = require('./taxCalcService');
      const settings = await taxCalcService.getSettings(industryId);
      let supplierState = null;
      if (body.supplier_id) {
        const sup = await pool.query(`SELECT state FROM contacts WHERE id = $1 AND industry_id = $2`, [body.supplier_id, industryId]);
        supplierState = sup.rows[0]?.state || null;
      }
      const overallRate = fin.subtotal > 0 ? (Number(fin.tax_amount) / Number(fin.subtotal)) * 100 : 0;
      const { rows: insertedItems } = await pool.query(
        `SELECT id, line_total FROM purchase_items WHERE purchase_id = $1`,
        [purchase.id]
      );
      for (const row of insertedItems) {
        const split = taxCalcService.calculateGST(Number(row.line_total) || 0, overallRate, supplierState, settings.business_state);
        await pool.query(
          `UPDATE purchase_items SET cgst_rate=$1, sgst_rate=$2, igst_rate=$3,
           cgst_amt=$4, sgst_amt=$5, igst_amt=$6 WHERE id=$7`,
          [split.isInterState ? 0 : overallRate / 2, split.isInterState ? 0 : overallRate / 2, split.isInterState ? overallRate : 0,
           split.cgst, split.sgst, split.igst, row.id]
        );
      }
    } catch (gstErr) {
      console.error('[createPurchase] GST split population warning:', gstErr.message);
    }

    // Auto-mirror this vendor payment into Cash & Bank — outside the
    // purchase transaction, best-effort, never affects the purchase itself.
    if (fin.amount_paid > 0) {
      bankIntegrationService.safeRecord({
        sourceModule: 'Purchase',
        sourceId: purchase.id,
        sourceEvent: 'payment',
        txnType: 'Debit',
        amount: fin.amount_paid,
        paymentMethod: body.payment_method || 'Cash',
        description: `Payment to supplier — ${purchase.reference_no}`,
        txnDate: body.payment_date || new Date(),
        userId,
      }).catch(() => {});
    }

    return purchase;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

// ── UPDATE PURCHASE ──────────────────────────────────────────────────────────
const updatePurchase = async (industryId, id, body, userId, userName) => {
  await ensureSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const existing = await client.query(`SELECT * FROM purchases WHERE id = $1 AND industry_id = $2`, [id, industryId]);
    if (existing.rows.length === 0) throw new Error('Purchase not found');
    await assertSameIndustryRefs(
      client, industryId,
      body.supplier_id,
      Array.isArray(body.items) ? body.items : []
    );
    const prevStatus = existing.rows[0].purchase_status;
    const oldData = existing.rows[0];

    // If it was already Received, reverse stock now — items may be replaced
    // and/or status may change below, so we reconcile from a clean slate.
    if (prevStatus === 'Received') {
      await applyPurchaseStockImpact(id, 'reverse', client);
    }

  const items = Array.isArray(body.items) ? body.items : null;

    // Recompute financials whenever items were sent, OR when the payment
    // amount was sent without items (edit form saving only the payment
    // section). Fall back to existing line items from DB so subtotal/tax
    // stay accurate even if items weren't resubmitted.
    let fin = null;
    if (items) {
      fin = calcFinancials(body, items);
    } else if (body.amount_paid !== undefined || body.payment_amount !== undefined) {
      const existingItems = await client.query(
        `SELECT quantity, unit_cost, discount_pct, line_total FROM purchase_items WHERE purchase_id = $1`,
        [id]
      );
      fin = calcFinancials(
        { ...body, discount_type: body.discount_type ?? existing.rows[0].discount_type, tax_label: body.tax_label ?? existing.rows[0].tax_label, shipping_charges: body.shipping_charges ?? existing.rows[0].shipping_charges },
        existingItems.rows
      );
    }

    // Build dynamic SET clause
    const sets   = [];
    const params = [];

    const setField = (col, val) => {
      if (val !== undefined) {
        params.push(val);
        sets.push(`${col} = $${params.length}`);
      }
    };

    setField('invoice_no',       body.invoice_no);
    setField('purchase_date',    body.purchase_date);
      setField('location',         body.location);
    // Keep location_id in sync with the chosen location name so stock is
    // reversed/applied against the correct warehouse
    if (body.location !== undefined && body.location !== oldData.location) {
      const locRow = await client.query(
        `SELECT id FROM business_locations WHERE location_name = $1 AND industry_id = $2 LIMIT 1`,
        [body.location, industryId]
      );
      if (locRow.rows.length > 0) setField('location_id', locRow.rows[0].id);
    }
    setField('purchase_status',  body.purchase_status);
    setField('notes',            body.notes);
    setField('shipping_details', body.shipping_details);
    setField('document_path',    body.document_path);
setField('pay_term',         body.pay_term);
    setField('supplier_id',      body.supplier_id !== undefined ? (body.supplier_id || null) : undefined);
    setField('supplier_name',    body.supplier_name);
    setField('discount_type',    body.discount_type);
    setField('tax_label',        body.tax_label);
    setField('shipping_charges', body.shipping_charges !== undefined ? parseFloat(body.shipping_charges) : undefined);

    if (fin) {
      setField('subtotal',        fin.subtotal);
      setField('discount_amount', fin.discount_amount);
      setField('tax_amount',      fin.tax_amount);
      setField('grand_total',     fin.grand_total);
      setField('amount_paid',     fin.amount_paid);
      setField('payment_due',     fin.payment_due);
      setField('payment_status',  fin.payment_status);
    }

    if (sets.length === 0 && !items) throw new Error('No fields to update');

    if (sets.length > 0) {
      params.push(id);
      params.push(industryId);
      await client.query(
        `UPDATE purchases SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${params.length - 1} AND industry_id = $${params.length}`,
        params
      );
    }

// Replace line items if provided
    if (items) {
      await client.query(`DELETE FROM purchase_items WHERE purchase_id = $1`, [id]);
      for (const item of items) {
        const qty      = parseFloat(item.quantity)     || 1;
        const cost     = parseFloat(item.unit_cost)    || 0;
        const disc     = parseFloat(item.discount_pct) || 0;
        const lineTotal = qty * cost * (1 - disc / 100);
        const selling  = cost * (1 + (parseFloat(item.margin_pct) || 0) / 100);

        await client.query(
          `INSERT INTO purchase_items (
            purchase_id, product_id, product_name, product_sku,
            quantity, unit_cost, discount_pct, line_total,
            margin_pct, selling_price
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            id,
            parseInt(item.product_id || item.id, 10) || null,
            item.product_name || item.name || 'Unnamed Product',
            item.product_sku  || item.sku  || null,
            qty, cost, disc,
            +lineTotal.toFixed(2),
            parseFloat(item.margin_pct) || 0,
            +selling.toFixed(4),
          ]
        );
      }

  // Backfill supplier onto products that don't have one yet
      if (body.supplier_id) {
        for (const item of items) {
          const pid = parseInt(item.product_id || item.id, 10);
          if (pid) {
            await client.query(
              `UPDATE products SET default_supplier_id = COALESCE(default_supplier_id, $1)
               WHERE id = $2`,
              [body.supplier_id, pid]
            );
          }
        }
      }

      // IMPORTANT: do NOT call recalcPaymentStatus here.
      // `fin` (above) already wrote the correct amount_paid / payment_due /
      // payment_status straight from the edit form's "Amount Paid" field —
      // that is the single source of truth on edit. recalcPaymentStatus
      // re-sums the purchase_payments table instead, which still holds the
      // stale payment row from creation time and would silently overwrite
      // whatever the user just typed (this was the "Partial edit reverts
      // to Paid" bug).
      //
      // Keep purchase_payments in sync with the new amount_paid so future
      // recalcPaymentStatus calls (from addPayment/deletePayment) don't
      // drift out of sync with what the edit form saved.
      if (fin) {
        await client.query(`DELETE FROM purchase_payments WHERE purchase_id = $1`, [id]);
        if (fin.amount_paid > 0) {
          await client.query(
            `INSERT INTO purchase_payments (
              purchase_id, amount, payment_method, paid_on, note, added_by
            ) VALUES ($1,$2,$3,$4,$5,$6)`,
            [
              id,
              fin.amount_paid,
              body.payment_method || 'Cash',
              body.payment_date   || new Date(),
              body.payment_note   || null,
              userId               || null,
            ]
          );
        }
      }
    }

    // Apply stock if the purchase ends up Received (whether it just changed
    // to Received, or was Received all along and items got replaced)
    const finalStatus = body.purchase_status || prevStatus;
    if (finalStatus === 'Received') {
      await applyPurchaseStockImpact(id, 'apply', client);
    }

    // If this PO was already emailed to the supplier, flag it so the next
    // send goes out as a REVISED order
    if (oldData.po_last_sent_at) {
      await client.query(`UPDATE purchases SET po_edited_since_sent = TRUE WHERE id = $1`, [id]);
    }

    await client.query('COMMIT');
    console.log(`✅ Purchase updated: id ${id}`);
    const updated = await fetchPurchaseById(industryId, id);

    logAudit({
      userId, userName,
      module: 'Purchases',
      action: 'UPDATE',
      recordId: id,
      recordLabel: updated?.reference_no || String(id),
      oldData,
      newData: updated,
    }).catch(() => {});

    return updated;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};
// Returns linked to a purchase via purchase_ref = reference_no
const RETURN_SUBQ = (col) => `COALESCE((
  SELECT SUM(pr.${col}) FROM purchase_returns pr
  WHERE pr.industry_id = p.industry_id
    AND LOWER(COALESCE(pr.purchase_ref,'')) = LOWER(p.reference_no)
), 0)`;

const addNet = (r) => {
  const grand = +r.grand_total || 0, paid = +r.amount_paid || 0;
  const rt = +r.return_total || 0,  rf = +r.return_refunded || 0;
  const bal = grand - rt - (paid - rf);
  const netStatus = rt > 0
    ? (bal <= 0 && grand - rt > 0 ? 'Paid' : paid > 0 ? 'Partial' : 'Due')
    : r.payment_status;
  return { ...r, payment_status: netStatus, return_total: rt, return_refunded: rf,
           net_total: grand - rt,
           net_due: Math.max(0, grand - rt - (paid - rf)),
           supplier_owes: Math.max(0, -(grand - rt - (paid - rf))) };
};
// ── SEND PURCHASE ORDER TO SUPPLIER (email, with revision + payment details) ─
const sendPurchaseToSupplier = async (industryId, id, userName) => {
  await ensureSchema();
  const purchase = await fetchPurchaseById(industryId, id);
  if (!purchase) throw new Error('Purchase not found');

  const supplierRes = await pool.query(
    `SELECT name, email FROM contacts WHERE id = $1 AND industry_id IS NOT DISTINCT FROM $2`,
    [purchase.supplier_id, industryId]
  );
  const supplier = supplierRes.rows[0];
  if (!supplier || !supplier.email) {
    throw new Error('This supplier has no email address. Add it in Contacts first.');
  }
  // Contact "name" can be empty — fall back to the name saved on the purchase
  const supplierName = (supplier.name && supplier.name.trim()) || purchase.supplier_name || 'Sir / Madam';

  const { getTransporter } = require('./notificationEngine');
  const transporter = getTransporter();
  if (!transporter) {
    throw new Error('Email is not configured on the server (.env needs EMAIL_HOST, EMAIL_USER, EMAIL_PASS)');
  }

  // ── Revision logic ──
  const wasSent = !!purchase.po_last_sent_at;
  let revision = Number(purchase.po_revision) || 0;
  if (wasSent && purchase.po_edited_since_sent) revision += 1;   // changed version → new revision
  const isRevision = revision > 0;
  const isResend = wasSent && !purchase.po_edited_since_sent;    // same version sent again

  // ── Formatting helpers ──
  const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const money = (v) => Number(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const qtyFmt = (v) => Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 4 });
  const dateFmt = (d) => (d ? new Date(d).toLocaleDateString('en-IN') : '');
  const dateStr = dateFmt(purchase.purchase_date);

  const titleText = isRevision
    ? `REVISED Purchase Order ${purchase.reference_no} (Rev ${revision})`
    : `Purchase Order ${purchase.reference_no}`;
  const subject = isRevision
    ? `REVISED – Purchase Order ${purchase.reference_no} (Rev ${revision})`
    : isResend
      ? `Purchase Order ${purchase.reference_no} (resent)`
      : `Purchase Order ${purchase.reference_no}`;

  const revisionBanner = isRevision
    ? `<div style="background:#fef3c7;border:1px solid #f59e0b;border-radius:6px;padding:12px 14px;margin:12px 0;color:#92400e">
         <b>This is Revision ${revision} of ${esc(purchase.reference_no)}.</b>
         It replaces all earlier versions of this order. Please disregard previous copies and confirm this revised order.
       </div>`
    : '';

  // ── Order details (small 2-column table) ──
  const detailRow = (label, value) => value
    ? `<tr><td style="padding:4px 12px 4px 0;color:#6b7280">${label}</td><td style="padding:4px 0"><b>${esc(value)}</b></td></tr>`
    : '';
  const detailsHtml = `
    <table style="border-collapse:collapse;margin:8px 0 16px 0;font-size:14px">
      ${detailRow('PO Number', purchase.reference_no)}
      ${detailRow('Date', dateStr)}
      ${detailRow('Deliver To', purchase.location)}
      ${detailRow('Payment Terms', purchase.pay_term)}
      ${detailRow('Supplier Invoice No', purchase.invoice_no)}
    </table>`;

  // ── Items table ──
  const cell = 'padding:8px;border:1px solid #e5e7eb';
  const rowsHtml = purchase.items.map((it, i) => `
    <tr>
      <td style="${cell}">${i + 1}</td>
      <td style="${cell}">${esc(it.product_name)}${it.product_sku ? `<br><small style="color:#6b7280">${esc(it.product_sku)}</small>` : ''}</td>
      <td style="${cell};text-align:right">${qtyFmt(it.quantity)}</td>
      <td style="${cell};text-align:right">₹${money(it.unit_cost)}</td>
      <td style="${cell};text-align:right">₹${money(it.line_total)}</td>
    </tr>`).join('');

  // ── Totals ──
  const line = (label, value, extra = '') =>
    `<p style="text-align:right;margin:4px 0;${extra}">${label}: ${value}</p>`;
  const totalsHtml = `
    ${line('Sub Total', '₹' + money(purchase.subtotal))}
    ${Number(purchase.discount_amount) > 0 ? line('Discount', '−₹' + money(purchase.discount_amount), 'color:#dc2626') : ''}
    ${Number(purchase.tax_amount) > 0 ? line(`Tax (${esc(purchase.tax_label)})`, '₹' + money(purchase.tax_amount)) : ''}
    ${Number(purchase.shipping_charges) > 0 ? line('Shipping', '₹' + money(purchase.shipping_charges)) : ''}
    ${line('<b>Grand Total</b>', '<b>₹' + money(purchase.grand_total) + '</b>', 'font-size:16px')}`;

  // ── Payment summary ──
  const grand = Number(purchase.grand_total) || 0;
  const paid = Number(purchase.amount_paid) || 0;
  const due      = Number(purchase.net_due) || 0;
  const owes     = Number(purchase.supplier_owes) || 0;
  const ret      = Number(purchase.return_total) || 0;
  const refunded = Number(purchase.return_refunded) || 0;
  const payStatus = owes > 0 ? 'Refund Due'
    : (purchase.payment_status || (due <= 0 && grand > 0 ? 'Paid' : paid > 0 ? 'Partial' : 'Due'));
  const statusColor = payStatus === 'Paid' ? '#15803d' : payStatus === 'Partial' ? '#b45309' : '#b91c1c';

  const paymentRows = (purchase.payments || []).slice().reverse().map((p) => `
    <tr>
      <td style="${cell}">${esc(dateFmt(p.paid_on))}</td>
      <td style="${cell}">${esc(p.payment_method || '')}</td>
      <td style="${cell};text-align:right">₹${money(p.amount)}</td>
    </tr>`).join('');

  const paymentHtml = `
    <div style="margin-top:20px;border:1px solid #e5e7eb;border-radius:8px;padding:14px 16px;background:#f9fafb">
      <div style="font-weight:bold;margin-bottom:8px">
        Payment Summary
        <span style="float:right;font-size:12px;padding:2px 10px;border-radius:12px;color:${statusColor};border:1px solid ${statusColor}">${esc(payStatus)}</span>
      </div>
      <table style="width:100%;border-collapse:collapse;font-size:14px">
        <tr><td style="padding:3px 0">Grand Total</td><td style="text-align:right">₹${money(grand)}</td></tr>
        ${ret > 0 ? `<tr><td style="padding:3px 0">Less: Returns</td><td style="text-align:right;color:#b45309">−₹${money(ret)}</td></tr>` : ''}
        <tr><td style="padding:3px 0">Amount Paid</td><td style="text-align:right;color:#15803d"><b>₹${money(paid)}</b></td></tr>
        ${refunded > 0 ? `<tr><td style="padding:3px 0">Less: Refund received</td><td style="text-align:right;color:#b45309">−₹${money(refunded)}</td></tr>` : ''}
        <tr><td style="padding:3px 0;border-top:1px solid #e5e7eb">${owes > 0 ? 'Refund due from you' : 'Balance Due'}</td>
            <td style="text-align:right;border-top:1px solid #e5e7eb;color:${owes > 0 ? '#b45309' : due > 0 ? '#b91c1c' : '#15803d'}"><b>₹${money(owes > 0 ? owes : due)}</b></td></tr>
      </table>
      ${paymentRows ? `
        <table style="border-collapse:collapse;width:100%;margin-top:12px;font-size:13px">
          <thead>
            <tr style="background:#f3f4f6">
              <th style="${cell};text-align:left">Paid On</th>
              <th style="${cell};text-align:left">Method</th>
              <th style="${cell};text-align:right">Amount</th>
            </tr>
          </thead>
          <tbody>${paymentRows}</tbody>
        </table>` : ''}
    </div>`;

  const html = `
  <div style="font-family:Arial,sans-serif;max-width:640px;margin:auto;color:#111827;font-size:14px;line-height:1.6">
    <h2 style="color:#14532d;margin-bottom:4px">${esc(titleText)}</h2>
    <p style="margin-top:0;color:#6b7280">Manod Technologies</p>
    ${revisionBanner}
    <p>Dear ${esc(supplierName)},</p>
    <p>${isRevision ? 'Please find our revised purchase order below.' : 'Please find our purchase order below.'} Kindly confirm and share the expected delivery date.</p>
    ${detailsHtml}
    <table style="border-collapse:collapse;width:100%;margin:16px 0">
      <thead>
        <tr style="background:#f3f4f6">
          <th style="${cell};text-align:left">#</th>
          <th style="${cell};text-align:left">Product</th>
          <th style="${cell};text-align:right">Qty</th>
          <th style="${cell};text-align:right">Unit Cost</th>
          <th style="${cell};text-align:right">Total</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    ${totalsHtml}
    ${paymentHtml}
    ${purchase.notes ? `<p style="margin-top:16px">Notes: ${esc(purchase.notes)}</p>` : ''}
    <p style="margin-top:20px">Thank you,<br>${esc(userName || 'Manod Technologies')}</p>
  </div>`;

  const fromName = process.env.EMAIL_FROM_NAME || 'Manod ERP';
  await transporter.sendMail({
    from: `"${fromName}" <${process.env.EMAIL_USER}>`,
    to: supplier.email,
    subject,
    html,
  });

  // Record what was sent, so the next edit + send becomes the next revision
  await pool.query(
    `UPDATE purchases
        SET po_revision = $1, po_last_sent_at = NOW(), po_edited_since_sent = FALSE
      WHERE id = $2 AND industry_id IS NOT DISTINCT FROM $3`,
    [revision, id, industryId]
  );

  return { sentTo: supplier.email, reference_no: purchase.reference_no, revision, isRevision };
};

// ── DELETE PURCHASE ──────────────────────────────────────────────────────────
const deletePurchase = async (industryId, id, userId, userName) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const existing = await client.query(`SELECT * FROM purchases WHERE id = $1 AND industry_id = $2`, [id, industryId]);
    if (existing.rows.length === 0) throw new Error('Purchase not found');
    const oldData = existing.rows[0];

    // Reverse stock before the items get cascade-deleted with the purchase
    if (existing.rows[0].purchase_status === 'Received') {
      await applyPurchaseStockImpact(id, 'reverse', client);
    }

    const result = await client.query(
      `DELETE FROM purchases WHERE id = $1 AND industry_id = $2 RETURNING id, reference_no`,
      [id, industryId]
    );

   await client.query('COMMIT');
    console.log(`🗑️  Purchase deleted: ${result.rows[0].reference_no}`);

    logAudit({
      userId, userName,
      module: 'Purchases',
      action: 'DELETE',
      recordId: id,
      recordLabel: result.rows[0].reference_no,
      oldData,
      newData: null,
    }).catch(() => {});

    return result.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};
// ── ADD PAYMENT ──────────────────────────────────────────────────────────────
const addPayment = async (industryId, purchaseId, body, userId) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const purchase = await client.query(`SELECT id, grand_total FROM purchases WHERE id = $1 AND industry_id = $2`, [purchaseId, industryId]);
    if (purchase.rows.length === 0) throw new Error('Purchase not found');

    const amount = parseFloat(body.amount);
    if (!amount || amount <= 0) throw new Error('Payment amount must be greater than 0');

    const result = await client.query(
      `INSERT INTO purchase_payments (
        purchase_id, amount, payment_method, paid_on, note, added_by
      ) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [
        purchaseId,
        amount,
        body.payment_method || 'Cash',
        body.paid_on        || new Date(),
        body.note           || null,
        userId              || null,
      ]
    );

   await recalcPaymentStatus(purchaseId, client);
    await client.query('COMMIT');
    console.log(`✅ Payment added to purchase ${purchaseId}: ₹${amount}`);

    // Auto-mirror this vendor payment into Cash & Bank.
    bankIntegrationService.safeRecord({
      sourceModule: 'Purchase',
      sourceId: result.rows[0].id,
      sourceEvent: `payment-${result.rows[0].id}`,
      txnType: 'Debit',
      amount,
      paymentMethod: body.payment_method || 'Cash',
      description: `Payment to supplier — Purchase #${purchaseId}`,
      txnDate: body.paid_on || new Date(),
      userId,
    }).catch(() => {});

    return result.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

// ── DELETE PAYMENT ───────────────────────────────────────────────────────────
const deletePayment = async (industryId, purchaseId, paymentId) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const ownerCheck = await client.query(`SELECT id FROM purchases WHERE id = $1 AND industry_id = $2`, [purchaseId, industryId]);
    if (ownerCheck.rows.length === 0) throw new Error('Purchase not found');

    const result = await client.query(
      `DELETE FROM purchase_payments WHERE id = $1 AND purchase_id = $2 RETURNING *`,
      [paymentId, purchaseId]
    );
    if (result.rows.length === 0) throw new Error('Payment not found');

    await recalcPaymentStatus(purchaseId, client);
    await client.query('COMMIT');
    return result.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

// ── DASHBOARD STATS ──────────────────────────────────────────────────────────
const getPurchaseStats = async (industryId) => {
  const result = await pool.query(`
    SELECT
      COUNT(*)                                              AS total_purchases,
      COALESCE(SUM(grand_total), 0)                        AS total_value,
      COALESCE(SUM(amount_paid), 0)                        AS total_paid,
      COALESCE(SUM(payment_due), 0)                        AS total_due,
      COUNT(*) FILTER (WHERE payment_status = 'Due')       AS due_count,
      COUNT(*) FILTER (WHERE payment_status = 'Partial')   AS partial_count,
      COUNT(*) FILTER (WHERE payment_status = 'Paid')      AS paid_count,
      COUNT(*) FILTER (WHERE purchase_status = 'Ordered')  AS ordered_count,
      COUNT(*) FILTER (WHERE purchase_status = 'Received') AS received_count,
      COUNT(*) FILTER (WHERE purchase_status = 'Pending')  AS pending_count,
      COUNT(*) FILTER (WHERE purchase_status = 'Cancelled') AS cancelled_count
    FROM purchases
    WHERE industry_id = $1
  `, [industryId]);
  return result.rows[0];
};

// ── SUPPLIER DROPDOWN (for Add/Edit form) ────────────────────────────────────
const getSuppliersList = async (industryId) => {
  const result = await pool.query(
    `SELECT id, name, contact_id, mobile, email
     FROM contacts
     WHERE contact_type IN ('Suppliers', 'Both') AND industry_id = $1
     ORDER BY name`,
    [industryId]
  );
  return result.rows;
};

// ── PRODUCT SEARCH (for Add Purchase product dropdown) ───────────────────────
const searchProducts = async (industryId, query = '', supplierId = null, purchaseRef = null) => {
  try {
    const params = [industryId];
    let q;
    const supId = parseInt(supplierId, 10);
    if (supId) {
      // Only products already purchased from this supplier
      params.push(supId);
      let refFilter = '';
      if (purchaseRef) { params.push(purchaseRef); refFilter = 'AND LOWER(pu.reference_no) = LOWER($3)'; }
      q = `
        SELECT p.*, sup.name AS default_supplier_name,
               lp.unit_cost AS last_unit_cost, lp.total_qty AS purchased_qty,
               lp.last_ref AS last_purchase_ref
        FROM products p
        LEFT JOIN contacts sup ON sup.id = p.default_supplier_id
        JOIN (
          SELECT DISTINCT ON (pi.product_id)
                 pi.product_id, pi.unit_cost, pu.reference_no AS last_ref,
                 SUM(pi.quantity) OVER (PARTITION BY pi.product_id) AS total_qty
          FROM purchase_items pi
          JOIN purchases pu ON pu.id = pi.purchase_id
          WHERE pu.supplier_id = $2 AND pu.industry_id = $1 AND pi.product_id IS NOT NULL ${refFilter}
          ORDER BY pi.product_id, pu.purchase_date DESC, pi.id DESC
        ) lp ON lp.product_id = p.id
        WHERE p.industry_id = $1
      `;
    } else {
      q = `
        SELECT p.*, sup.name AS default_supplier_name
        FROM products p
        LEFT JOIN contacts sup ON sup.id = p.default_supplier_id
        WHERE p.industry_id = $1
      `;
    }
    if (query.trim()) {
      params.push(`%${query.trim()}%`);
      q += ` AND (
        LOWER(p.name) LIKE LOWER($${params.length}) OR
        LOWER(COALESCE(p.sku, '')) LIKE LOWER($${params.length})
      )`;
    }
    q += ` ORDER BY p.name LIMIT 50`;
    const result = await pool.query(q, params);

// Normalise column names — handle different product table schemas
    return result.rows.map(p => ({
      id:                    p.id,
      name:                  p.name || p.product_name || '',
      sku:                   p.sku  || p.product_sku  || '',
      default_price:         p.last_unit_cost ?? (p.purchase_price_exc_tax || p.purchase_price_inc_tax || 0),
      purchased_qty:         p.purchased_qty ?? null,
      last_purchase_ref:     p.last_purchase_ref || null,
      selling_price:         p.selling_price_exc_tax || 0,
      unit_name:             p.unit || p.unit_name || '',
      default_supplier_id:   p.default_supplier_id || null,
      default_supplier_name: p.default_supplier_name || '',
      custom_fields:         p.custom_fields || null,
    }));
  } catch (err) {
    console.error('Product search error:', err.message);
    return []; // Return empty array — don't crash the server
  }
};
module.exports = {
  fetchAllPurchases,
  fetchPurchaseById,
  createPurchase,
  updatePurchase,
  deletePurchase,
  addPayment,
  deletePayment,
  getPurchaseStats,
  getSuppliersList,
  searchProducts,
  sendPurchaseToSupplier,
};