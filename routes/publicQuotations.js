/**
 * routes/publicQuotations.js
 * Customer side of the quotation mail: Accept / Request Revision / Reject.
 * No login — the long random token in the link is the key.
 * GET only SHOWS the page (mail scanners auto-open links);
 * the status changes only on POST, when the customer presses Confirm.
 */
const express = require('express');
const router  = express.Router();
const db      = require('../config/database');

const ACTIONS = {
  accept:   { status: 'Accepted',           label: 'Accept Quotation',  color: '#16a34a' },
  revision: { status: 'Revision Requested', label: 'Request Revision',  color: '#d97706' },
  reject:   { status: 'Rejected',           label: 'Reject Quotation',  color: '#dc2626' },
};

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const page = (res, code, title, body) => res.status(code)
  .set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
  .send(`<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="margin:0;background:#f3f4f6;font-family:Arial,sans-serif;color:#111827">
<div style="max-width:480px;margin:40px auto;background:#fff;border-radius:10px;padding:28px;border:1px solid #e5e7eb">
<h2 style="margin-top:0;color:#14532d">${esc(title)}</h2>${body}</div></body></html>`);

const findByToken = async (token) => {
  if (!/^[a-f0-9]{48}$/.test(token)) return null;
  const { rows } = await db.query(
    `SELECT quot_no, customer, grand_total, doc_status,
            (valid_until IS NOT NULL AND valid_until::date < (NOW() AT TIME ZONE 'Asia/Kolkata')::date) AS expired
       FROM quotations WHERE public_token = $1`,
    [token]
  );
  return rows[0] || null;
};

// Returns true if it already answered (nothing more to do)
const blocked = (res, quot) => {
  if (!quot) { page(res, 404, 'Link not valid', '<p>This quotation link is not valid.</p>'); return true; }
  if (quot.doc_status !== 'Sent') {
    page(res, 200, 'Already updated',
      `<p>Quotation <b>${esc(quot.quot_no)}</b> is currently <b>${esc(quot.doc_status)}</b>. Please contact us for any change.</p>`);
    return true;
  }
  if (quot.expired) {
    page(res, 200, 'Quotation expired', '<p>The validity date has passed. Please contact us for a new quotation.</p>');
    return true;
  }
  return false;
};

router.get('/:token', async (req, res) => {
  try {
    const quot = await findByToken(req.params.token);
    if (blocked(res, quot)) return;
    const key = Object.hasOwn(ACTIONS, req.query.action) ? req.query.action : 'accept';
    const a = ACTIONS[key];
    const total = Number(quot.grand_total || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 });
    page(res, 200, a.label, `
      <p>Quotation <b>${esc(quot.quot_no)}</b><br>${esc(quot.customer)}<br>Total: <b>Rs. ${total}</b></p>
      <form method="POST">
        <input type="hidden" name="action" value="${key}">
        <label style="font-size:13px">${key === 'revision' ? 'What should we change?' : 'Comment (optional)'}</label>
        <textarea name="note" rows="4" maxlength="1000" ${key === 'revision' ? 'required' : ''}
          style="width:100%;box-sizing:border-box;margin:6px 0 16px;padding:8px"></textarea>
        <button type="submit" style="background:${a.color};color:#fff;border:0;border-radius:6px;padding:12px 22px;font-weight:bold">Confirm: ${a.label}</button>
      </form>`);
  } catch (e) {
    console.error('[PublicQuotation] GET', e.message);
    page(res, 500, 'Something went wrong', '<p>Please try again later.</p>');
  }
});

router.post('/:token', express.urlencoded({ extended: false, limit: '20kb' }), async (req, res) => {
  try {
    const key = req.body?.action;
    if (!Object.hasOwn(ACTIONS, key)) return page(res, 400, 'Invalid request', '<p>Please use the buttons in the email.</p>');
    const quot = await findByToken(req.params.token);
    if (blocked(res, quot)) return;
    const note = String(req.body.note || '').trim().slice(0, 1000) || null;
    // doc_status='Sent' in WHERE: a double click cannot record two replies
    const { rowCount } = await db.query(
      `UPDATE quotations
          SET doc_status = $1, response_note = $2, responded_at = NOW(), response_source = 'Email'
        WHERE public_token = $3 AND doc_status = 'Sent'`,
      [ACTIONS[key].status, note, req.params.token]
    );
    if (!rowCount) return page(res, 200, 'Already updated', '<p>A response was already recorded.</p>');
    page(res, 200, 'Thank you', `<p>Your response for <b>${esc(quot.quot_no)}</b> is recorded: <b>${ACTIONS[key].status}</b>.</p>`);
  } catch (e) {
    console.error('[PublicQuotation] POST', e.message);
    page(res, 500, 'Something went wrong', '<p>Please try again later.</p>');
  }
});

module.exports = router;
