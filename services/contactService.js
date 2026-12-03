/**
 * ====================================================
 * CONTACT SERVICE  (FIXED)
 * Fixes:
 *  1. contact_name NOT NULL violation — INSERT now uses `contact_name` column
 *     and buildName never returns '—' (returns first_name or mobile as last resort)
 *  2. contactType filter — handles both 'Suppliers'/'Customers' AND 'supplier'/'customer'
 *  3. updateContact — also writes contact_name on UPDATE
 * UPDATED: Industry Workspace Isolation — contacts & customer_groups now
 * scoped by industry_id (same pattern as Products/Purchases/Sales/CRM).
 * ====================================================
 */

const pool = require('../config/database');

// ── SCHEMA MIGRATION (idempotent) — Industry Workspace Isolation ─────────────
// contacts / customer_groups didn't have industry_id. This adds the column +
// index (safe if already present via industryService's ISOLATED_TABLES boot
// migration) and then backfills any legacy rows that are still NULL.
// Backfill rule: assign to the earliest-created active industry (MIN(id))
// for that row's business — NEVER overwrites a row that already has an
// industry_id. Safe to run on every boot (idempotent).
let contactSchemaReady = false;
const ensureContactSchema = async () => {
  if (contactSchemaReady) return;
  try {
    await pool.query(`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS industry_id INTEGER;`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_contacts_industry_id ON contacts(industry_id);`);
    await pool.query(`ALTER TABLE customer_groups ADD COLUMN IF NOT EXISTS industry_id INTEGER;`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_customer_groups_industry_id ON customer_groups(industry_id);`);

    await backfillLegacyIndustryId();

    contactSchemaReady = true;
  } catch (err) {
    console.error('contacts schema migration warning:', err.message);
    contactSchemaReady = true; // don't loop-crash the server
  }
};

// ── One-time (idempotent) backfill: legacy rows with industry_id IS NULL ─────
// only, assigned to MIN(id) active industry per business. Never touches rows
// that already carry an industry_id. Safe to call on every boot / repeatedly.
const backfillLegacyIndustryId = async () => {
  try {
    await pool.query(`
      UPDATE contacts c
      SET industry_id = sub.default_industry_id
      FROM (
        SELECT MIN(id) AS default_industry_id FROM industries WHERE is_active = true
      ) sub
      WHERE c.industry_id IS NULL
        AND sub.default_industry_id IS NOT NULL
    `);

    await pool.query(`
      UPDATE customer_groups cg
      SET industry_id = sub.default_industry_id
      FROM (
        SELECT MIN(id) AS default_industry_id FROM industries WHERE is_active = true
      ) sub
      WHERE cg.industry_id IS NULL
        AND sub.default_industry_id IS NOT NULL
    `);
  } catch (err) {
    console.error('contacts industry_id backfill warning:', err.message);
  }
};

// ── Helper: build full display name ──────────────────────────────────────────
// FIXED: never returns '—'; always returns a non-empty string so NOT NULL is satisfied
const buildName = (data) => {
  const isIndividual = data.is_individual !== false && data.is_individual !== 'false';

  if (!isIndividual) {
    const biz = (data.businessName || data.business_name || '').trim();
    if (biz) return biz;
  }

  const parts = [
    data.prefix,
    data.firstName || data.first_name,
    data.middleName || data.middle_name,
    data.lastName || data.last_name,
  ].map((s) => (s || '').trim()).filter(Boolean);

  if (parts.length) return parts.join(' ');

  return (
    (data.businessName || data.business_name || '').trim() ||
    (data.mobile || '').trim() ||
    'Unknown'
  );
};

// ── Helper: normalize contactType param ──────────────────────────────────────
const normalizeType = (raw = '') => {
  const t = raw.trim().toLowerCase();
  if (t === 'customers' || t === 'customer') return 'Customers';
  if (t === 'suppliers' || t === 'supplier') return 'Suppliers';
  if (t === 'both') return 'Both';
  return raw.trim();
};

// ── Adjust advance balance ────────────────────────────────────────────────────
const adjustAdvanceBalance = async (contactId, delta) => {
  if (!contactId || !delta) return null;
  const result = await pool.query(
    `UPDATE contacts
     SET advance_balance = GREATEST(0, COALESCE(advance_balance,0) + $1),
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $2
     RETURNING id, advance_balance`,
    [delta, contactId]
  );
  return result.rows[0] || null;
};

// ── Helper: auto-generate contact_id (now scoped per industry) ───────────────
const generateContactId = async (industryId, contactType) => {
  const prefix = normalizeType(contactType) === 'Customers' ? 'CO' : 'SUP';
  const scopeClause = industryId ? ` AND industry_id = $2` : '';
  const scopeParams = industryId ? [`${prefix}%`, industryId] : [`${prefix}%`];
  const result = await pool.query(
    `SELECT contact_id FROM contacts
     WHERE contact_id LIKE $1 ${scopeClause}`,
    scopeParams
  );

  let next = 1;
  for (const row of result.rows) {
    const numPart = String(row.contact_id).replace(/^\D+/g, '');
    const n = parseInt(numPart, 10);
    if (!isNaN(n) && n >= next) next = n + 1;
  }

  let candidate = `${prefix}${String(next).padStart(4, '0')}`;
  while (true) {
    const exists = await pool.query(
      `SELECT 1 FROM contacts WHERE contact_id = $1 LIMIT 1`,
      [candidate]
    );
    if (exists.rows.length === 0) break;
    next += 1;
    candidate = `${prefix}${String(next).padStart(4, '0')}`;
  }
  return candidate;
};

// ── Helper: validate a customer-group id against THIS industry ───────────────
const resolveGroupId = async (industryId, groupId, contactType, client = pool) => {
  if (!groupId) return null;
  if (normalizeType(contactType) === 'Suppliers') return null;
  const r = await client.query(
    `SELECT id FROM customer_groups WHERE id = $1 AND industry_id = $2`,
    [groupId, industryId]
  );
  if (r.rows.length === 0) throw new Error('Selected Customer Group does not exist in this industry');
  return r.rows[0].id;
};

// Live dues (stored contacts.total_purchase_due is never updated)
const LIVE_DUE_SQL = `
  COALESCE((SELECT SUM(p.payment_due) FROM purchases p
            WHERE p.supplier_id = c.id AND p.industry_id = c.industry_id), 0) AS total_purchase_due,
  COALESCE((SELECT SUM(pr.payment_due) FROM purchase_returns pr
            WHERE pr.supplier_id = c.id AND pr.industry_id = c.industry_id), 0) AS total_purchase_return_due`;

// ── Fetch all contacts (filterable) ──────────────────────────────────────────
const fetchAllContacts = async (industryId, filters = {}) => {
  await ensureContactSchema();
  const {
    contactType = '', search = '', mobile = '', city = '', payTerm = '',
    customerGroupId = '', dateFrom = '', dateTo = '',
    limit = 25, offset = 0,
  } = filters;

  const normalizedType = normalizeType(contactType);

  const params = [industryId];
  let where = `WHERE c.industry_id = $1`;

  if (normalizedType) {
    params.push(normalizedType);
    where += ` AND (c.contact_type = $${params.length} OR c.contact_type = 'Both')`;
  }
  if (search) {
    params.push(`%${search}%`);
    const n = params.length;
    where += ` AND (
      LOWER(c.contact_name) LIKE LOWER($${n}) OR
      LOWER(c.business_name) LIKE LOWER($${n}) OR
      LOWER(c.email) LIKE LOWER($${n}) OR
      c.phone LIKE $${n} OR
      LOWER(c.contact_id) LIKE LOWER($${n})
    )`;
  }
  if (mobile) {
    params.push(`%${mobile}%`);
    where += ` AND c.phone LIKE $${params.length}`;
  }
  if (city) {
    params.push(`%${city}%`);
    where += ` AND (LOWER(c.city) LIKE LOWER($${params.length}) OR LOWER(c.address) LIKE LOWER($${params.length}))`;
  }
  if (payTerm) {
    params.push(payTerm);
    where += ` AND c.pay_term = $${params.length}`;
  }
  if (customerGroupId) {
    params.push(customerGroupId);
    where += ` AND c.customer_group_id = $${params.length}`;
  }
  if (dateFrom) {
    params.push(dateFrom);
    where += ` AND c.created_at >= $${params.length}`;
  }
  if (dateTo) {
    params.push(dateTo + ' 23:59:59');
    where += ` AND c.created_at <= $${params.length}`;
  }

  const countResult = await pool.query(`SELECT COUNT(*) FROM contacts c ${where}`, params);
  const total = parseInt(countResult.rows[0].count, 10);

  const dataParams = [...params, limit, offset];
  const result = await pool.query(
    `SELECT c.*, cg.name AS customer_group_name, ${LIVE_DUE_SQL}
     FROM contacts c
     LEFT JOIN customer_groups cg ON cg.id = c.customer_group_id
     ${where}
     ORDER BY c.created_at DESC, c.id DESC
     LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
    dataParams
  );
  return { rows: result.rows, total };
};

// ── Fetch one contact + its persons ──────────────────────────────────────────
const fetchContactById = async (industryId, id) => {
  await ensureContactSchema();
  const result = await pool.query(
    `SELECT c.*, cg.name AS customer_group_name
     FROM contacts c
     LEFT JOIN customer_groups cg ON cg.id = c.customer_group_id
     WHERE c.id = $1 AND c.industry_id = $2`,
    [id, industryId]
  );
  if (result.rows.length === 0) return null;

  const personsResult = await pool.query(
    `SELECT id, name, mobile, email FROM contact_persons WHERE contact_id = $1`,
    [id]
  );

  const contact = { ...result.rows[0], persons: personsResult.rows };

  // total_purchase_due / total_purchase_return_due are stored columns on
  // `contacts` that nothing in the app ever updates (no purchase/payment/
  // return flow writes to them), so they silently stay at 0. Compute them
  // live from the purchases / purchase_returns tables instead, which do
  // keep their own payment_due accurate per-record.
  if (contact.contact_type === 'Suppliers' || contact.contact_type === 'Supplier') {
    const [purchaseDue, returnDue] = await Promise.all([
      pool.query(
        `SELECT COALESCE(SUM(payment_due), 0) AS total FROM purchases WHERE supplier_id = $1 AND industry_id = $2`,
        [id, industryId]
      ),
      pool.query(
        `SELECT COALESCE(SUM(payment_due), 0) AS total FROM purchase_returns WHERE supplier_id = $1 AND industry_id = $2`,
        [id, industryId]
      ),
    ]);
    contact.total_purchase_due = parseFloat(purchaseDue.rows[0].total) || 0;
    contact.total_purchase_return_due = parseFloat(returnDue.rows[0].total) || 0;
  }

  return contact;
};

// ── Create contact ────────────────────────────────────────────────────────────
const createContact = async (industryId, data) => {
  await ensureContactSchema();
  if (!data.mobile || !String(data.mobile).trim()) {
    throw new Error('Mobile number is required');
  }

  const contactType = normalizeType(data.contactType || 'Suppliers');

  const contactId = data.contactId && String(data.contactId).trim()
    ? String(data.contactId).trim()
    : await generateContactId(industryId, contactType);

  const contactName = buildName(data);

  if (data.contactId && String(data.contactId).trim()) {
    const dup = await pool.query(`SELECT 1 FROM contacts WHERE contact_id = $1 LIMIT 1`, [contactId]);
    if (dup.rows.length) throw new Error(`Contact ID "${contactId}" already exists`);
  }
  const groupId = await resolveGroupId(industryId, data.customerGroupId, contactType);

  const result = await pool.query(
    `INSERT INTO contacts (
      contact_type, contact_id, is_individual, prefix,
      first_name, middle_name, last_name,
      business_name, contact_name,
      phone, alt_phone, landline, email, assigned_to,
      tax_number, pay_term, credit_limit, opening_balance, advance_balance,
      address, city, state, country, zip, customer_group_id, industry_id
    ) VALUES (
      $1,$2,$3,$4,
      $5,$6,$7,
      $8,$9,
      $10,$11,$12,$13,$14,
      $15,$16,$17,$18,$19,
      $20,$21,$22,$23,$24,$25,$26
    )
    RETURNING *`,
    [
      contactType,
      contactId,
      data.individual !== false,
      data.prefix || null,
      data.firstName || null,
      data.middleName || null,
      data.lastName || null,
      data.businessName || null,
      contactName,
      String(data.mobile).trim(),
      data.altPhone || null,
      data.landline || null,
      data.email || null,
      data.assignedTo || null,
      data.taxNumber || null,
      data.payTerm || null,
      parseFloat(data.creditLimit) || 0,
      parseFloat(data.openingBalance) || 0,
      0,
      data.address || null,
      data.city || null,
      data.state || null,
      data.country || null,
      data.zip || null,
      groupId,
      industryId,
    ]
  );

  const contact = result.rows[0];

  if (Array.isArray(data.persons)) {
    for (const p of data.persons) {
      if (p.name || p.mobile || p.email) {
        await pool.query(
          `INSERT INTO contact_persons (contact_id, name, mobile, email) VALUES ($1,$2,$3,$4)`,
          [contact.id, p.name || null, p.mobile || null, p.email || null]
        );
      }
    }
  }

  return contact;
};

// ── Update contact ────────────────────────────────────────────────────────────
// FIXED: a field that is SENT (even empty) is written; a field NOT sent keeps its value.
const updateContact = async (industryId, id, data) => {
  await ensureContactSchema();
  const existing = await fetchContactById(industryId, id);
  if (!existing) throw new Error('Contact not found');

  const has = (k) => data[k] !== undefined;
  const text = (k, cur) => (has(k) ? (String(data[k] ?? '').trim() || null) : cur);
  const num = (k, cur) => (has(k) ? (parseFloat(data[k]) || 0) : cur);

  const mobile = has('mobile') || has('phone')
    ? String(data.mobile ?? data.phone ?? '').trim()
    : existing.phone;
  if (!mobile) throw new Error('Mobile number is required');

  const contactType = data.contactType ? normalizeType(data.contactType) : existing.contact_type;
  const isIndividual = has('individual') ? data.individual !== false && data.individual !== 'false' : existing.is_individual;

  const next = {
    prefix:        text('prefix', existing.prefix),
    first_name:    text('firstName', existing.first_name),
    middle_name:   text('middleName', existing.middle_name),
    last_name:     text('lastName', existing.last_name),
    business_name: text('businessName', existing.business_name),
  };

  const contactName = buildName({
    is_individual: isIndividual,
    prefix: next.prefix, first_name: next.first_name, middle_name: next.middle_name,
    last_name: next.last_name, business_name: next.business_name, mobile,
  });

  const groupId = has('customerGroupId')
    ? await resolveGroupId(industryId, data.customerGroupId, contactType)
    : (normalizeType(contactType) === 'Suppliers' ? null : existing.customer_group_id);

  const result = await pool.query(
    `UPDATE contacts SET
      contact_type = $1, is_individual = $2, prefix = $3, first_name = $4,
      middle_name = $5, last_name = $6, business_name = $7, contact_name = $8,
      phone = $9, alt_phone = $10, landline = $11, email = $12, assigned_to = $13,
      tax_number = $14, pay_term = $15, credit_limit = $16, opening_balance = $17,
      address = $18, city = $19, state = $20, country = $21, zip = $22,
      customer_group_id = $23, updated_at = CURRENT_TIMESTAMP
     WHERE id = $24 AND industry_id = $25
     RETURNING *`,
    [
      contactType, isIndividual, next.prefix, next.first_name, next.middle_name,
      next.last_name, next.business_name, contactName, mobile,
      text('altPhone', existing.alt_phone), text('landline', existing.landline),
      text('email', existing.email), text('assignedTo', existing.assigned_to),
      text('taxNumber', existing.tax_number), text('payTerm', existing.pay_term),
      num('creditLimit', existing.credit_limit), num('openingBalance', existing.opening_balance),
      text('address', existing.address), text('city', existing.city), text('state', existing.state),
      text('country', existing.country), text('zip', existing.zip),
      groupId, id, industryId,
    ]
  );

  if (Array.isArray(data.persons)) {
    await pool.query(`DELETE FROM contact_persons WHERE contact_id = $1`, [id]);
    for (const p of data.persons) {
      if (p.name || p.mobile || p.email) {
        await pool.query(
          `INSERT INTO contact_persons (contact_id, name, mobile, email) VALUES ($1,$2,$3,$4)`,
          [id, p.name || null, p.mobile || null, p.email || null]
        );
      }
    }
  }
  return result.rows[0];
};

// ── Delete contact ────────────────────────────────────────────────────────────
const deleteContact = async (industryId, id) => {
  const result = await pool.query(
    `DELETE FROM contacts WHERE id = $1 AND industry_id = $2 RETURNING id, contact_name, contact_id`,
    [id, industryId]
  );
  if (result.rows.length === 0) throw new Error('Contact not found');
  return result.rows[0];
};

// ── Dashboard stats ───────────────────────────────────────────────────────────
const getContactStats = async (industryId) => {
  const [counts, purchaseDue, returnDue, groups] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE contact_type IN ('Suppliers','Both'))  AS suppliers,
         COUNT(*) FILTER (WHERE contact_type IN ('Customers','Both'))  AS customers,
         COUNT(*) FILTER (WHERE contact_type IN ('Customers','Both') AND customer_group_id IS NULL) AS ungrouped,
         COALESCE(SUM(advance_balance) FILTER (WHERE contact_type IN ('Customers','Both')), 0) AS customer_advance
       FROM contacts WHERE industry_id = $1`, [industryId]),
    pool.query(`SELECT COALESCE(SUM(payment_due),0) AS total FROM purchases WHERE industry_id = $1`, [industryId]),
    pool.query(`SELECT COALESCE(SUM(payment_due),0) AS total FROM purchase_returns WHERE industry_id = $1`, [industryId]),
    pool.query(`SELECT COUNT(*) FROM customer_groups WHERE industry_id = $1`, [industryId]),
  ]);
  const c = counts.rows[0];
  return {
    totalSuppliers:         parseInt(c.suppliers, 10),
    totalCustomers:         parseInt(c.customers, 10),
    customersWithoutGroup:  parseInt(c.ungrouped, 10),
    totalCustomerAdvance:   parseFloat(c.customer_advance) || 0,
    totalPurchaseDue:       parseFloat(purchaseDue.rows[0].total) || 0,
    totalPurchaseReturnDue: parseFloat(returnDue.rows[0].total) || 0,
    totalCustomerGroups:    parseInt(groups.rows[0].count, 10),
  };
};

// ── Bulk import contacts ──────────────────────────────────────────────────────
const IMPORT_MAX_ROWS = 2000;
const bulkImportContacts = async (industryId, rows) => {
  await ensureContactSchema();
  if (rows.length > IMPORT_MAX_ROWS) {
    throw new Error(`Too many rows (${rows.length}). Maximum ${IMPORT_MAX_ROWS} per import — split the file.`);
  }

  const typeMap = { '1': 'Customers', '2': 'Suppliers', '3': 'Both' };
  const clean = (v) => String(v ?? '').trim();

  const groupRows = await pool.query(`SELECT id, name FROM customer_groups WHERE industry_id = $1`, [industryId]);
  const groupByName = new Map(groupRows.rows.map((g) => [g.name.trim().toLowerCase(), g.id]));

  const existing = await pool.query(`SELECT phone, contact_type FROM contacts WHERE industry_id = $1`, [industryId]);
  const seen = new Set();
  const sig = (type, mobile) => `${type === 'Both' ? 'Customers' : type}|${mobile}`;
  for (const r of existing.rows) {
    if (!r.phone) continue;
    seen.add(sig(r.contact_type, r.phone));
    if (r.contact_type === 'Both') seen.add(sig('Suppliers', r.phone));
  }

  const created = [], skipped = [], errors = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] || {};
    const rowNo = i + 2; // matches the row number in Excel (row 1 = header)
    try {
      const mobile = clean(r.mobile);
      if (!mobile) throw new Error('Mobile is required');

      const rawType = clean(r.contactType);
      const contactType = typeMap[rawType] || (['customer','customers','supplier','suppliers','both'].includes(rawType.toLowerCase()) ? normalizeType(rawType) : null);
      if (!contactType) throw new Error(`Invalid Contact type "${rawType}" — use 1 (Customer), 2 (Supplier) or 3 (Both)`);

      const firstName = clean(r.firstName);
      const businessName = clean(r.businessName);
      if (!firstName && !businessName) throw new Error('First Name (or Business name) is required');

      const key = sig(contactType, mobile);
      const keys = contactType === 'Both' ? [sig('Customers', mobile), sig('Suppliers', mobile)] : [key];
      if (keys.some((k) => seen.has(k))) {
        skipped.push({ row: rowNo, reason: `Duplicate — mobile ${mobile} already exists as ${contactType === 'Both' ? 'a contact' : contactType.slice(0, -1).toLowerCase()}` });
        continue;
      }

      let customerGroupId = null;
      const groupName = clean(r.customerGroupName);
      if (groupName && contactType !== 'Suppliers') {
        customerGroupId = groupByName.get(groupName.toLowerCase());
        if (!customerGroupId) throw new Error(`Customer group "${groupName}" not found in this industry — create it first`);
      }

      let payTerm = '';
      const ptNum = clean(r.payTermNumber);
      if (ptNum) {
        if (!/^\d+$/.test(ptNum)) throw new Error(`Pay term number "${ptNum}" must be a whole number`);
        const unit = clean(r.payTermType).toLowerCase().startsWith('month') ? 'months' : 'days';
        payTerm = `${ptNum} ${unit}`;
      }

      const ob = clean(r.openingBalance);
      if (ob && isNaN(Number(ob))) throw new Error(`Opening balance "${ob}" is not a number`);

      const address = [clean(r.addressLine1), clean(r.addressLine2)].filter(Boolean).join(', ');

      const contact = await createContact(industryId, {
        contactType, individual: !businessName,
        prefix: clean(r.prefix), firstName, middleName: clean(r.middleName), lastName: clean(r.lastName),
        businessName, taxNumber: clean(r.taxNumber), email: clean(r.email), mobile,
        altPhone: clean(r.altPhone), city: clean(r.city), state: clean(r.state), country: clean(r.country),
        address, zip: clean(r.zip), contactId: clean(r.contactId), payTerm, openingBalance: ob, customerGroupId,
      });
      keys.forEach((k) => seen.add(k));
      created.push(contact);
    } catch (err) {
      errors.push({ row: rowNo, error: err.message });
    }
  }

  return { total: rows.length, created: created.length, skipped: skipped.length, failed: errors.length, skippedRows: skipped, errors };
};

// ── Customer Groups CRUD ──────────────────────────────────────────────────────
const fetchAllGroups = async (industryId) => {
  await ensureContactSchema();
  const result = await pool.query(
    `SELECT cg.*, spg.name AS selling_price_group_name,
            spg.type AS selling_price_group_type, spg.percentage AS selling_price_group_percentage,
            (SELECT COUNT(*) FROM contacts c
              WHERE c.customer_group_id = cg.id AND c.industry_id = cg.industry_id)::int AS customer_count
     FROM customer_groups cg
     LEFT JOIN selling_price_groups spg
            ON spg.id = cg.selling_price_group_id AND spg.industry_id = cg.industry_id
     WHERE cg.industry_id = $1
     ORDER BY cg.name`,
    [industryId]
  );
  return result.rows;
};

const fetchPriceGroupOptions = async (industryId) => {
  const result = await pool.query(
    `SELECT id, name, type, percentage, is_default
     FROM selling_price_groups WHERE industry_id = $1
     ORDER BY is_default DESC, name ASC`,
    [industryId]
  );
  return result.rows;
};

const assertGroupInput = async (industryId, data, excludeId = null) => {
  const name = String(data.name || '').trim();
  if (!name) throw new Error('Customer Group Name is required');

  const params = [industryId, name];
  let q = `SELECT 1 FROM customer_groups WHERE industry_id = $1 AND LOWER(TRIM(name)) = LOWER($2)`;
  if (excludeId) { params.push(excludeId); q += ` AND id <> $3`; }
  if ((await pool.query(q, params)).rows.length) {
    throw new Error('A Customer Group with this name already exists');
  }

  const spgId = data.sellingPriceGroupId || null;
  if (spgId) {
    const ok = await pool.query(
      `SELECT 1 FROM selling_price_groups WHERE id = $1 AND industry_id = $2`, [spgId, industryId]
    );
    if (!ok.rows.length) throw new Error('Selected Selling Price Group does not exist in this industry');
  }
  return { name, spgId, description: String(data.description || '').trim() || null };
};

// If the form sent a brand-new price rule (type + percentage), create a Selling
// Price Group for it on the fly and return its id. Otherwise return the id given.
const resolveSpgId = async (industryId, groupName, data, spgId) => {
  const rule = data.newPriceRule;
  if (!rule) return spgId;
  const pct = Number(rule.percentage);
  if (rule.percentage === '' || rule.percentage === undefined || Number.isNaN(pct) || pct < 0 || pct > 100) {
    throw new Error('Percentage must be a number between 0 and 100');
  }
  const spgService = require('./sellingPriceGroupService');
  const created = await spgService.createGroup(industryId, {
    name: groupName,
    description: `Auto-created for Customer Group "${groupName}"`,
    percentage: pct,
    type: rule.type === 'Markup' ? 'Markup' : 'Discount',
    is_default: false,
  });
  return created.id;
};

const createGroup = async (industryId, data) => {
  await ensureContactSchema();
  const { name, spgId: pickedSpgId, description } = await assertGroupInput(industryId, data);
  const spgId = await resolveSpgId(industryId, name, data, pickedSpgId);
  try {
    const result = await pool.query(
      `INSERT INTO customer_groups (name, selling_price_group_id, description, industry_id)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      [name, spgId, description, industryId]
    );
    return result.rows[0];
  } catch (err) {
    if (err.code === '23505') throw new Error('A Customer Group with this name already exists');
    throw err;
  }
};

const updateGroup = async (industryId, id, data) => {
  await ensureContactSchema();
  const { name, spgId: pickedSpgId, description } = await assertGroupInput(industryId, data, id);
  const spgId = await resolveSpgId(industryId, name, data, pickedSpgId);
  try {
    const result = await pool.query(
      `UPDATE customer_groups SET name = $1, selling_price_group_id = $2, description = $3
       WHERE id = $4 AND industry_id = $5 RETURNING *`,
      [name, spgId, description, id, industryId]
    );
    if (result.rows.length === 0) throw new Error('Group not found');
    return result.rows[0];
  } catch (err) {
    if (err.code === '23505') throw new Error('A Customer Group with this name already exists');
    throw err;
  }
};

// ── Resolve a customer's linked Selling Price Group ──────────────────────────
const fetchCustomerPricingInfo = async (industryId, contactId) => {
  const result = await pool.query(
    `SELECT
       c.id                       AS contact_id,
       c.customer_group_id,
       cg.name                    AS customer_group_name,
       cg.selling_price_group_id,
       spg.name                   AS selling_price_group_name
     FROM contacts c
     LEFT JOIN customer_groups cg   ON cg.id  = c.customer_group_id
     LEFT JOIN selling_price_groups spg ON spg.id = cg.selling_price_group_id
     WHERE c.id = $1 AND c.industry_id = $2`,
    [contactId, industryId]
  );
  return result.rows[0] || null;
};

const deleteGroup = async (industryId, id) => {
  const inUse = await pool.query(
    `SELECT COUNT(*)::int AS n FROM contacts WHERE customer_group_id = $1 AND industry_id = $2`,
    [id, industryId]
  );
  if (inUse.rows[0].n > 0) {
    throw new Error(`Cannot delete — ${inUse.rows[0].n} customer(s) still use this group. Move them to another group first.`);
  }
  const result = await pool.query(
    `DELETE FROM customer_groups WHERE id = $1 AND industry_id = $2 RETURNING id, name`,
    [id, industryId]
  );
  if (result.rows.length === 0) throw new Error('Group not found');
  return result.rows[0];
};

// ── Find or create a supplier by name/code — used by Product Import ─────────
// industryId is OPTIONAL and appended last to stay backward-compatible with
// existing callers (e.g. Product Import) that don't pass one — in that case
// behavior is unchanged from before Contacts was industry-isolated.
const findOrCreateSupplierByName = async (nameOrCode, client = pool, industryId = null) => {
  const ref = String(nameOrCode || '').trim();
  if (!ref) { console.log('⚠️ findOrCreateSupplierByName: empty ref'); return null; }
  console.log('🔎 findOrCreateSupplierByName called with:', ref);

  const scopeClause = industryId ? ` AND industry_id = $2` : '';
  const scopeParams = industryId ? [ref, industryId] : [ref];
  const existing = await client.query(
    `SELECT id FROM contacts
     WHERE contact_type IN ('Suppliers','Both')
       AND (LOWER(contact_name) = LOWER($1) OR LOWER(contact_id) = LOWER($1))
       ${scopeClause}
     LIMIT 1`,
    scopeParams
  );
  if (existing.rows[0]) return existing.rows[0].id;
  try {
    const contactId = await generateContactId(industryId, 'Suppliers');
    const created = await client.query(
      `INSERT INTO contacts (
        contact_type, contact_id, is_individual, business_name, contact_name, phone, industry_id
      ) VALUES ('Suppliers', $1, false, $2, $2, '', $3)
      RETURNING id`,
      [contactId, ref, industryId]
    );
    console.log('✅ Supplier created:', ref, '→ id', created.rows[0].id);
    return created.rows[0].id;
  } catch (err) {
    console.error('❌ findOrCreateSupplierByName failed for', ref, ':', err.message);
    throw err;
  }
};

module.exports = {
  ensureContactSchema,
  fetchAllContacts,
  fetchContactById,
  createContact,
  updateContact,
  deleteContact,
  fetchCustomerPricingInfo,
  getContactStats,
  bulkImportContacts,
  fetchAllGroups,
  fetchPriceGroupOptions,
  createGroup,
  updateGroup,
  deleteGroup,
  adjustAdvanceBalance,
  findOrCreateSupplierByName,
};