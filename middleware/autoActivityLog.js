/**
 * ====================================================
 * middleware/autoActivityLog.js
 *
 * Safety net for the Activity Log. For every request that CHANGES data
 * (POST / PUT / PATCH / DELETE) and succeeds (2xx), if no module wrote its
 * own Activity Log entry during that request, this writes a generic one:
 *   "Created <name>", "Updated <name>", "Deleted #<id>" ...
 *
 * Modules that already log (Sales, Purchases, HRM ...) are NOT logged twice.
 * The request body is never logged (it may contain passwords).
 * ====================================================
 */
'use strict';

const { runWithContext } = require('../services/requestContext');
const { logActivity } = require('../services/activityLogService');
const pool = require('../config/database');

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// First path segment (after /api/) we never auto-log
const SKIP_MODULES = new Set(['auth', 'reports']);

// POST endpoints that only READ data (search, calculate ...) - not real changes
const READ_LIKE = new Set([
  'search', 'filter', 'filters', 'calculate', 'calc', 'preview', 'validate',
  'check', 'verify', 'export', 'list', 'query', 'lookup', 'suggest',
  'autocomplete', 'print', 'pdf', 'download', 'track', 'ping', 'heartbeat',
]);

// POST/PUT endpoints that are an "action" on something, with a readable verb
const ACTION_VERBS = {
  'approve': 'Approved', 'reject': 'Rejected', 'import': 'Imported',
  'upload': 'Uploaded', 'activate': 'Activated', 'deactivate': 'Deactivated',
  'toggle': 'Toggled', 'assign': 'Assigned', 'reset-password': 'Reset password for',
  'set-active': 'Switched to', 'clone': 'Cloned', 'duplicate': 'Duplicated',
  'close': 'Closed', 'open': 'Opened', 'cancel': 'Cancelled', 'send': 'Sent',
  'reorder': 'Reordered', 'restore': 'Restored', 'void': 'Voided',
  'finalize': 'Finalized', 'complete': 'Completed', 'start': 'Started',
  'stop': 'Stopped', 'clock-in': 'Clock-in', 'clock-out': 'Clock-out',
  'allocate': 'Allocated', 'pay': 'Paid', 'refund': 'Refunded',
  'receive': 'Received', 'ship': 'Shipped', 'deliver': 'Delivered',
  'convert': 'Converted', 'bulk-delete': 'Bulk deleted', 'bulk-update': 'Bulk updated',
};

const LABEL_KEYS = [
  'reference_no', 'ref_no', 'invoice_no', 'name', 'title', 'full_name',
  'role_name', 'group_name', 'template_type', 'subject', 'email', 'doc_name',
];

// ── Name of a record BEFORE it is deleted ────────────────────────────────────
// After a delete the row is gone, so we read its name first. Known routes map
// straight to their table; anything else is guessed from the URL and only used
// if a table with that exact name really exists (checked in the database).
const TABLE_BY_PATH = [
  [/^contacts$/, 'contacts'],
  [/^contacts\/groups$/, 'customer_groups'],
  [/^roles$/, 'roles'],
  [/^sales-commission-agents$/, 'sales_commission_agents'],
  [/^selling-price-groups$/, 'selling_price_groups'],
  [/^notification-templates$/, 'notification_templates'],
  [/^industries$/, 'industries'],
  [/^essentials\/todos$/, 'essentials_todos'],
  [/^essentials\/reminders$/, 'essentials_reminders'],
  [/^essentials\/memos$/, 'essentials_memos'],
  [/^essentials\/documents$/, 'essentials_documents'],
  [/^settings\/locations$/, 'business_locations'],
  [/^settings\/tax-rates$/, 'tax_rates'],
  [/^settings\/printers$/, 'receipt_printers'],
  [/^products\/warranties$/, 'product_warranties'],
  [/^products\/brands$/, 'product_brands'],
  [/^products\/categories$/, 'product_categories'],
  [/^products\/units$/, 'product_units'],
  [/^products\/variations$/, 'product_variations'],
];

const NAME_COLUMNS = [
  'name', 'contact_name', 'title', 'role_name', 'group_name', 'template_type',
  'full_name', 'reference_no', 'invoice_no', 'doc_name', 'subject', 'email',
];

const labelExprCache = new Map(); // table -> SQL expression (or null if unusable)

const getLabelExpr = async (table) => {
  if (labelExprCache.has(table)) return labelExprCache.get(table);
  let expr = null;
  try {
    const { rows } = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1`,
      [table]
    );
    const have = new Set(rows.map((r) => r.column_name));
    const use = NAME_COLUMNS.filter((c) => have.has(c)).slice(0, 3);
    if (have.has('id') && use.length) {
      expr = 'COALESCE(' + use.map((c) => `NULLIF("${c}"::text, '')`).join(', ') + ')';
    }
  } catch (err) { /* leave expr null */ }
  labelExprCache.set(table, expr);
  return expr;
};

const lookupNameBeforeDelete = async (words, id) => {
  if (!id || !words.length) return null;
  const key = words.join('/');
  const mapped = TABLE_BY_PATH.find(([re]) => re.test(key));
  const last = words[words.length - 1];
  const candidates = (mapped
    ? [mapped[1]]
    : [words.join('_'), last, `${words[0]}_${last}`]
  ).map((t) => t.replace(/-/g, '_'));

  for (const t of candidates) {
    if (!/^[a-z0-9_]+$/.test(t)) continue;
    const expr = await getLabelExpr(t);
    if (!expr) continue;
    const { rows } = await pool.query(
      `SELECT ${expr} AS label FROM "${t}" WHERE id::text = $1 LIMIT 1`, [String(id)]
    );
    return rows[0] && rows[0].label ? String(rows[0].label).slice(0, 80) : null;
  }
  return null;
};

const isId = (s) =>
  /^\d+$/.test(s) ||
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

const titleCase = (s) =>
  String(s).replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

// "Karigars" -> "Karigar", "Categories" -> "Category"
const noun = (s) => {
  const t = titleCase(s);
  if (/ies$/i.test(t)) return t.slice(0, -3) + 'y';
  if (/sses$/i.test(t)) return t.slice(0, -2);
  if (/s$/i.test(t) && !/ss$/i.test(t)) return t.slice(0, -1);
  return t;
};

// Looks for a human name (name / title / reference no ...) in the JSON response
const findLabel = (obj, depth = 0) => {
  if (!obj || typeof obj !== 'object' || depth > 2) return null;
  if (Array.isArray(obj)) return obj.length === 1 ? findLabel(obj[0], depth + 1) : null;
  for (const k of LABEL_KEYS) {
    if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim().slice(0, 80);
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const found = findLabel(v, depth + 1);
      if (found) return found;
    }
  }
  return null;
};

const autoActivityLog = async (req, res, next) => {
  if (!WRITE_METHODS.has(req.method)) return next();

  // For deletes: remember the record's name now (it will be gone afterwards).
  let nameBeforeDelete = null;
  if (req.method === 'DELETE' && req.headers.authorization) {
    try {
      const p = req.originalUrl.split('?')[0].match(/^\/api\/(.+)$/);
      if (p) {
        const s = p[1].split('/').filter(Boolean);
        const w = s.filter((x) => !isId(x));
        const lastId = [...s].reverse().find(isId);
        nameBeforeDelete = await lookupNameBeforeDelete(w, lastId);
      }
    } catch (err) { /* never block the real request */ }
  }

  // One store per request. requireIndustry fills in industryId, and
  // logActivity / logAudit flip `logged` to true when a module logs by itself.
  const store = { industryId: null, logged: false };

  let captured;
  const origJson = res.json.bind(res);
  res.json = (body) => { captured = body; return origJson(body); };

  res.once('finish', () => {
    try {
      if (res.statusCode < 200 || res.statusCode >= 300) return; // failed -> not logged
      if (store.logged) return;                                  // module already logged it
      if (!req.user || !req.user.id) return;                     // nobody to attribute it to

      const path = req.originalUrl.split('?')[0];
      const m = path.match(/^\/api\/(.+)$/);
      if (!m) return;
      const segs = m[1].split('/').filter(Boolean);
      if (!segs.length || SKIP_MODULES.has(segs[0])) return;

      const words = segs.filter((s) => !isId(s));
      const idSeg = [...segs].reverse().find(isId);
      const last = words[words.length - 1];

      if (req.method === 'POST' && READ_LIKE.has(last)) return;

      let verb = req.method === 'DELETE' ? 'Deleted'
               : req.method === 'POST'   ? 'Added'
               : 'Updated';
      if (words.length >= 2 && ACTION_VERBS[last]) verb = ACTION_VERBS[last];

      const sub = words.length >= 2 && !ACTION_VERBS[last] ? noun(words[1]) : (words.length === 1 ? noun(words[0]) : '');
      const label = nameBeforeDelete || findLabel(captured) || (idSeg ? `#${idSeg}` : '');
      const action = [verb, sub, label].filter(Boolean).join(' ');

      logActivity({
        userId: req.user.id,
        module: titleCase(segs[0]),
        action,
              detail: null,
        req,
        industryId: store.industryId ?? req.industryId ?? req.user.industry_id ?? null,
      });
    } catch (err) {
      console.error('[autoActivityLog]', err.message);
    }
  });

  runWithContext(store, () => next());
};

module.exports = autoActivityLog;