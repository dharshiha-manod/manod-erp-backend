/**
 * ====================================================
 * services/purchaseReturnService.js
 * Matches the real purchase_returns DB schema.
 * Existing cols: id, return_number, purchase_order_id, supplier_id,
 *                return_date, total_amount, reason
 * We ALTER TABLE to add extra columns on first use (idempotent).
 * ====================================================
 */
const pool = require('../config/database');
const bankIntegrationService = require('./bankIntegrationService');
const notificationEngine = require('./notificationEngine');
const { adjustStockAtLocation } = require('./stockLocationService');
const { logAudit } = require('./auditLogService');

// Resolve a free-text location name (as stored on purchase_returns.location)
// to a business_locations.id, so stock can be deducted from the correct
// location row in product_stock_by_location — not just the global total.
const resolveLocationId = async (client, locationName, industryId) => {
  if (!locationName) return null;
  const { rows } = await client.query(
    `SELECT id FROM business_locations
      WHERE location_name ILIKE $1 AND industry_id IS NOT DISTINCT FROM $2
      ORDER BY id LIMIT 1`,
    [locationName, industryId]
  );
  return rows[0]?.id || null;
};

// ── ENSURE EXTRA COLUMNS EXIST (run once) ────────────────────────────────────
let schemaReady = false;
const ensureSchema = async () => {
  if (schemaReady) return;
  try {
    await pool.query(`
      ALTER TABLE purchase_returns
        ADD COLUMN IF NOT EXISTS supplier_name  VARCHAR(255),
        ADD COLUMN IF NOT EXISTS location       VARCHAR(255),
        ADD COLUMN IF NOT EXISTS purchase_ref   VARCHAR(100),
        ADD COLUMN IF NOT EXISTS tax_label      VARCHAR(50)  DEFAULT 'None',
        ADD COLUMN IF NOT EXISTS tax_amount     NUMERIC(12,2) DEFAULT 0,
        ADD COLUMN IF NOT EXISTS subtotal       NUMERIC(12,2) DEFAULT 0,
        ADD COLUMN IF NOT EXISTS payment_status VARCHAR(50)  DEFAULT 'Due',
        ADD COLUMN IF NOT EXISTS payment_due    NUMERIC(12,2) DEFAULT 0,
        ADD COLUMN IF NOT EXISTS amount_paid    NUMERIC(12,2) DEFAULT 0,
        ADD COLUMN IF NOT EXISTS added_by       UUID,
        ADD COLUMN IF NOT EXISTS updated_at     TIMESTAMPTZ;
    `);
    await pool.query(`
      ALTER TABLE purchase_return_items
        ADD COLUMN IF NOT EXISTS product_name   VARCHAR(255),
        ADD COLUMN IF NOT EXISTS product_sku    VARCHAR(100);
    `);
    schemaReady = true;
    console.log('✅ purchase_returns schema ready');
  } catch (err) {
    console.error('Schema migration warning:', err.message);
    schemaReady = true; // don't retry endlessly
  }
};

// ── AUTO-GENERATE REFERENCE NUMBER ───────────────────────────────────────────
const generateReturnNumber = async (industryId) => {
  const result = await pool.query(
    `SELECT return_number FROM purchase_returns
     WHERE return_number LIKE 'PR-%' AND industry_id = $1
     ORDER BY id DESC LIMIT 1`,
    [industryId]
  );
  let next = 1;
  if (result.rows.length > 0) {
    const lastNum = parseInt(result.rows[0].return_number.replace('PR-', ''), 10);
    if (!isNaN(lastNum)) next = lastNum + 1;
  }
  return `PR-${String(next).padStart(4, '0')}`;
};

// ── FETCH ALL (paginated) ─────────────────────────────────────────────────────
const fetchAllReturns = async (industryId, filters = {}) => {
  await ensureSchema();
  const { page = 1, limit = 25, search = '', supplier_id = '', date_from = '', date_to = '', payment_status = '' } = filters;
  const offset = (parseInt(page, 10) - 1) * parseInt(limit, 10);
  const params = [industryId];
  const wheres = ['pr.industry_id = $1'];

  if (search) {
    params.push(`%${search}%`);
    wheres.push(`(pr.return_number ILIKE $${params.length} OR COALESCE(pr.supplier_name,'') ILIKE $${params.length} OR COALESCE(pr.purchase_ref,'') ILIKE $${params.length})`);
  }
  if (supplier_id) {
    params.push(supplier_id);
    wheres.push(`pr.supplier_id = $${params.length}`);
  }
  if (date_from) {
    params.push(date_from);
    wheres.push(`pr.return_date >= $${params.length}`);
  }
  if (date_to) {
    params.push(date_to);
    wheres.push(`pr.return_date <= $${params.length}`);
  }
  if (payment_status) {
    params.push(payment_status);
    wheres.push(`pr.payment_status = $${params.length}`);
  }

  const where = wheres.length > 0 ? `WHERE ${wheres.join(' AND ')}` : '';

  const countRes = await pool.query(`SELECT COUNT(*) FROM purchase_returns pr ${where}`, params);
  const total = parseInt(countRes.rows[0].count, 10);

  params.push(parseInt(limit, 10));
  params.push(offset);

  const result = await pool.query(
    `SELECT pr.* FROM purchase_returns pr ${where}
     ORDER BY pr.id DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  const returns = await Promise.all(result.rows.map(async (r) => {
    const items = await pool.query(
      `SELECT * FROM purchase_return_items WHERE purchase_return_id = $1 ORDER BY id`,
      [r.id]
    );
    return { ...r, items: items.rows };
  }));

  return { rows: returns, total };
};

// ── FETCH SINGLE ──────────────────────────────────────────────────────────────
const fetchReturnById = async (industryId, id) => {
  await ensureSchema();
  const result = industryId
    ? await pool.query(`SELECT * FROM purchase_returns WHERE id = $1 AND industry_id = $2`, [id, industryId])
    : await pool.query(`SELECT * FROM purchase_returns WHERE id = $1`, [id]);
  if (result.rows.length === 0) return null;
  const ret = result.rows[0];
  const items = await pool.query(
    `SELECT * FROM purchase_return_items WHERE purchase_return_id = $1 ORDER BY id`,
    [id]
  );
  return { ...ret, items: items.rows };
};

// ── CREATE ────────────────────────────────────────────────────────────────────
const createReturn = async (industryId, body, userId, userName) => {
  await ensureSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const returnNumber = body.return_number || await generateReturnNumber(industryId);
    const existing = await client.query(
      `SELECT id FROM purchase_returns WHERE return_number = $1 AND industry_id = $2`, [returnNumber, industryId]
    );
    if (existing.rows.length > 0) throw new Error(`Return number ${returnNumber} already exists`);

    const items      = Array.isArray(body.items) ? body.items : [];
    const subtotal   = parseFloat(body.subtotal)     || items.reduce((s, i) => s + parseFloat(i.subtotal || 0), 0);
    const taxAmount  = parseFloat(body.tax_amount)   || 0;
    const totalAmt   = parseFloat(body.total_amount) || subtotal + taxAmount;
    const amtPaid    = parseFloat(body.amount_paid)  || 0;
    const payDue     = Math.max(0, totalAmt - amtPaid);
    let   payStatus  = amtPaid >= totalAmt && totalAmt > 0 ? 'Paid' : amtPaid > 0 ? 'Partial' : 'Due';

    const ins = await client.query(
      `INSERT INTO purchase_returns (
        return_number, purchase_order_id, supplier_id, supplier_name,
        location, purchase_ref, tax_label, tax_amount, subtotal,
        total_amount, payment_status, payment_due, amount_paid,
        reason, return_date, added_by, industry_id
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW(),$15,$16)
      RETURNING *`,
      [
        returnNumber,
        body.purchase_order_id || null,
        body.supplier_id       || null,
        body.supplier_name     || null,
        body.location          || null,
        body.purchase_ref      || null,
        body.tax_label         || 'None',
        taxAmount,
        subtotal,
        totalAmt,
        payStatus,
        payDue,
        amtPaid,
        body.reason            || null,
        userId                 || null,
        industryId,
      ]
    );

    const pr = ins.rows[0];
for (const item of items) {
      const qty  = parseFloat(item.quantity)   || 1;
      const price= parseFloat(item.unit_price) || parseFloat(item.unit_cost) || 0;
      const tot  = parseFloat(item.subtotal)   || qty * price;
      await client.query(
        `INSERT INTO purchase_return_items
           (purchase_return_id, product_id, product_name, product_sku, quantity, unit_price, total_amount)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [pr.id, item.product_id || null, item.product_name || item.name || 'Unnamed',
         item.product_sku || item.sku || null, qty, price, +tot.toFixed(2)]
      );
// Goods going back to supplier — stock leaves the warehouse
      const pid = item.product_id; // UUID string — do NOT parseInt this
      const qtyInt = Math.round(qty); // stock is tracked as integer units
      if (pid && qtyInt > 0) {
        const locationId = await resolveLocationId(client, body.location, industryId);
        // adjustStockAtLocation updates product_stock_by_location for the
        // matched location AND recomputes products.current_stock as the
        // correct sum across all locations — so the two numbers never
        // drift apart, and the Location-wise Stock Report stays accurate.
    await adjustStockAtLocation(client, pid, locationId, -qtyInt, { allowNegative: false });
        notificationEngine.checkAndAlertLowStock(pid).catch(err =>
          console.error('[PurchaseReturn] low stock alert check failed:', err.message)
        );
      }
    }
await client.query('COMMIT');
    console.log(`✅ Purchase Return created: ${returnNumber}`);

logAudit({
      businessId: null,
      userId,
      userName: userName || null,
      module: 'PurchaseReturn',
      action: 'CREATE',
      recordId: pr.id,
      recordLabel: returnNumber,
      newData: pr,
    }).catch(() => {});
    // Auto-mirror the refund into Cash & Bank— money coming back in from
    // the supplier is a real cash inflow (Credit), same pattern as how
    // expenseService.js mirrors payments going out (Debit).
    if (amtPaid > 0) {
      bankIntegrationService.safeRecord({
        sourceModule: 'PurchaseReturn',
        sourceId: pr.id,
        sourceEvent: 'refund',
        txnType: 'Credit',
        amount: amtPaid,
        paymentMethod: body.payment_method || 'Bank Transfer',
        description: `Purchase return refund — ${returnNumber}`,
        txnDate: pr.return_date || new Date(),
        userId,
      }).catch(() => {});
    }

return fetchReturnById(industryId, pr.id);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

// ── UPDATE ────────────────────────────────────────────────────────────────────
const updateReturn = async (industryId, id, body, userId, userName) => {
  await ensureSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

const ex = await client.query(`SELECT id, amount_paid, return_date FROM purchase_returns WHERE id = $1 AND industry_id = $2`, [id, industryId]);
    if (ex.rows.length === 0) throw new Error('Purchase return not found');
    const existingReturn = ex.rows[0];

    const items     = Array.isArray(body.items) ? body.items : null;
    const subtotal  = parseFloat(body.subtotal)     || 0;
    const taxAmount = parseFloat(body.tax_amount)   || 0;
    const totalAmt  = parseFloat(body.total_amount) || subtotal + taxAmount;
    const amtPaid   = parseFloat(body.amount_paid)  || 0;
    const payDue    = Math.max(0, totalAmt - amtPaid);
    const payStatus = amtPaid >= totalAmt && totalAmt > 0 ? 'Paid' : amtPaid > 0 ? 'Partial' : 'Due';

   await client.query(
      `UPDATE purchase_returns SET
        supplier_id=$1, supplier_name=$2, location=$3, purchase_ref=$4,
        tax_label=$5, tax_amount=$6, subtotal=$7, total_amount=$8,
        payment_status=$9, payment_due=$10, amount_paid=$11,
        reason=$12, updated_at=NOW()
       WHERE id=$13 AND industry_id=$14`,
      [body.supplier_id||null, body.supplier_name||null, body.location||null,
       body.purchase_ref||null, body.tax_label||'None', taxAmount, subtotal,
       totalAmt, payStatus, payDue, amtPaid,
       body.reason||null, id, industryId]
    );

if (items) {
  // Reverse stock impact of the OLD items before replacing them
  const oldItems = await client.query(
    `SELECT product_id, quantity FROM purchase_return_items WHERE purchase_return_id = $1`,
    [id]
  );
for (const oi of oldItems.rows) {
    const pid = oi.product_id; // UUID string — do NOT parseInt this
    const qty = Math.round(parseFloat(oi.quantity) || 0);
    if (pid && qty > 0) {
      const oldLocationId = await resolveLocationId(client, existingReturn.location, industryId);
      await adjustStockAtLocation(client, pid, oldLocationId, qty, { allowNegative: true });
    }
  }

  await client.query(`DELETE FROM purchase_return_items WHERE purchase_return_id = $1`, [id]);

  for (const item of items) {
    const qty  = parseFloat(item.quantity)   || 1;
    const price= parseFloat(item.unit_price) || parseFloat(item.unit_cost) || 0;
    const tot  = parseFloat(item.subtotal)   || qty * price;
    await client.query(
      `INSERT INTO purchase_return_items
         (purchase_return_id, product_id, product_name, product_sku, quantity, unit_price, total_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, item.product_id||null, item.product_name||item.name||'Unnamed',
       item.product_sku||item.sku||null, qty, price, +tot.toFixed(2)]
    );

// Apply stock impact of the NEW items
 const pid = item.product_id; // UUID string — do NOT parseInt this
    const qtyInt = Math.round(qty); // current_stock is INTEGER
    if (pid && qtyInt > 0) {
      const newLocationId = await resolveLocationId(client, body.location, industryId);
      await adjustStockAtLocation(client, pid, newLocationId, -qtyInt, { allowNegative: false });
      notificationEngine.checkAndAlertLowStock(pid).catch(err =>
        console.error('[PurchaseReturn] low stock alert check failed:', err.message)
      );
    }
  }
}
 await client.query('COMMIT');
    console.log(`✅ Purchase Return updated: id ${id}`);

logAudit({
      userId,
      userName,
      module: 'PurchaseReturn',
      action: 'UPDATE',
      recordId: id,
      recordLabel: existingReturn.return_number || String(id),
      oldData: existingReturn,
      newData: body,
    }).catch(() => {});
  return fetchReturnById(industryId, id);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

// ── DELETE ────────────────────────────────────────────────────────────────────
const deleteReturn = async (industryId, id, userId, userName) => {
  const client = await pool.connect();
  try {
await client.query('BEGIN');

    const returnRow = await client.query(
      `SELECT location FROM purchase_returns WHERE id = $1 AND industry_id = $2`,
      [id, industryId]
    );
    if (returnRow.rows.length === 0) throw new Error('Purchase return not found');
    const locationId = await resolveLocationId(client, returnRow.rows[0].location, industryId);

    const items = await client.query(
      `SELECT product_id, quantity FROM purchase_return_items WHERE purchase_return_id = $1`,
      [id]
    );
    for (const item of items.rows) {
      const pid = item.product_id; // UUID string — do NOT parseInt this
      const qty = Math.round(parseFloat(item.quantity) || 0); // stock is tracked as integer units
      if (pid && qty > 0) {
        await adjustStockAtLocation(client, pid, locationId, qty, { allowNegative: true });
      }
    }

 const result = await client.query(
      `DELETE FROM purchase_returns WHERE id = $1 AND industry_id = $2 RETURNING id, return_number`,
      [id, industryId]
    );
    if (result.rows.length === 0) throw new Error('Purchase return not found');

  await client.query('COMMIT');
    console.log(`🗑️  Purchase Return deleted: ${result.rows[0].return_number}`);

    logAudit({
      userId,
      userName,
      module: 'PurchaseReturn',
      action: 'DELETE',
      recordId: id,
      recordLabel: result.rows[0].return_number,
      oldData: result.rows[0],
    }).catch(() => {});

    return result.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

// ── BULK DELETE RETURNS ───────────────────────────────────────────────────
const bulkDeleteReturns = async (industryId, ids, userId, userName) => {
  const results = { deleted: [], failed: [] };
  for (const id of ids) {
    try {
      const r = await deleteReturn(industryId, id, userId, userName);
      results.deleted.push(r.id || id);
    } catch (err) {
      results.failed.push({ id, error: err.message });
    }
  }
  return results;
};
// ── EMAIL RETURN NOTICE TO SUPPLIER ──────────────────────────────────────────
const sendReturnToSupplier = async (industryId, id, userName) => {
  const ret = await fetchReturnById(industryId, id);
  if (!ret) throw new Error('Purchase return not found');

  const sres = await pool.query(
    `SELECT name, email FROM contacts WHERE id = $1 AND industry_id IS NOT DISTINCT FROM $2`,
    [ret.supplier_id, industryId]
  );
  const supplier = sres.rows[0];
  if (!supplier || !supplier.email) {
    throw new Error('This supplier has no email address. Add it in Contacts first.');
  }
  const supplierName = (supplier.name && supplier.name.trim()) || ret.supplier_name || 'Sir / Madam';

  const transporter = require('./notificationEngine').getTransporter();
  if (!transporter) {
    throw new Error('Email is not configured on the server (.env needs EMAIL_HOST, EMAIL_USER, EMAIL_PASS)');
  }

  const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const money = (v) => Number(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const qtyFmt = (v) => Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 4 });
  const dateStr = new Date(ret.return_date || Date.now()).toLocaleDateString('en-IN');
  const cell = 'padding:8px;border:1px solid #e5e7eb';

  const total    = Number(ret.total_amount) || 0;
  const refunded = Number(ret.amount_paid)  || 0;
  const pending  = Number(ret.payment_due)  || 0;
  const parent   = ret.purchase_ref ? ` (against ${ret.purchase_ref})` : '';
  const subject  = `Purchase Return ${ret.return_number}${parent}`;

  const rowsHtml = (ret.items || []).map((it, i) => `
    <tr>
      <td style="${cell}">${i + 1}</td>
      <td style="${cell}">${esc(it.product_name)}${it.product_sku ? `<br><small style="color:#6b7280">${esc(it.product_sku)}</small>` : ''}</td>
      <td style="${cell};text-align:right">${qtyFmt(it.quantity)}</td>
      <td style="${cell};text-align:right">₹${money(it.unit_price)}</td>
      <td style="${cell};text-align:right">₹${money(it.total_amount)}</td>
    </tr>`).join('');

  const refundNote = pending > 0
    ? `Kindly refund <b>₹${money(pending)}</b> or adjust it against our account.`
    : `Refund of <b>₹${money(refunded)}</b> has been received. Thank you.`;

  const html = `
  <div style="font-family:Arial,sans-serif;max-width:640px;margin:auto;color:#111827;font-size:14px;line-height:1.6">
    <h2 style="color:#b45309;margin-bottom:4px">Purchase Return ${esc(ret.return_number)}</h2>
    <p style="margin-top:0;color:#6b7280">Manod Technologies &middot; ${esc(dateStr)}${ret.purchase_ref ? ` &middot; Against ${esc(ret.purchase_ref)}` : ''}</p>
    <p>Dear ${esc(supplierName)},</p>
    <p>We are returning the following goods to you.${ret.reason ? ` Reason: <b>${esc(ret.reason)}</b>.` : ''}</p>
    <table style="border-collapse:collapse;width:100%;margin:16px 0">
      <thead><tr style="background:#f3f4f6">
        <th style="${cell};text-align:left">#</th><th style="${cell};text-align:left">Product</th>
        <th style="${cell};text-align:right">Qty</th><th style="${cell};text-align:right">Unit Price</th>
        <th style="${cell};text-align:right">Total</th>
      </tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    <p style="text-align:right;font-size:16px;margin:4px 0"><b>Total Returned: ₹${money(total)}</b></p>
    <div style="margin-top:16px;border:1px solid #e5e7eb;border-radius:8px;padding:12px 16px;background:#f9fafb">${refundNote}</div>
    <p style="margin-top:20px">Thank you,<br>${esc(userName || 'Manod Technologies')}</p>
  </div>`;

  const fromName = process.env.EMAIL_FROM_NAME || 'Manod ERP';
  await transporter.sendMail({
    from: `"${fromName}" <${process.env.EMAIL_USER}>`,
    to: supplier.email,
    subject,
    html,
  });
  return { sentTo: supplier.email, return_number: ret.return_number };
};
module.exports = { fetchAllReturns, fetchReturnById, createReturn, updateReturn, deleteReturn, bulkDeleteReturns, sendReturnToSupplier };