// ═══════════════════════════════════════════════════════════════
// controllers/sellController.js
// ═══════════════════════════════════════════════════════════════
const sellService = require('../services/sellService');
const { logActivity } = require('../services/activityLogService');
const multer      = require("multer");
const csv         = require("csv-parse/sync");
const notificationEngine = require('../services/notificationEngine');

// multer — memory storage for CSV upload
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// ── Response helpers ──────────────────────────────────────────
const ok    = (res, data, meta = {}) => res.status(200).json({ success: true, ...meta, data });
const created = (res, data)          => res.status(201).json({ success: true, data });
const notFound= (res, msg = "Not found") => res.status(404).json({ success: false, message: msg });
const err   = (res, e, msg = "Server error") => {
  console.error("[SellController]", msg, e?.message || e);
  res.status(500).json({ success: false, message: e?.message || msg, error: e?.message });
};
// ═══════════════════════════════════════════════════════════════
// SALES INVOICES
// ═══════════════════════════════════════════════════════════════

const getAllInvoices = async (req, res) => {
  try {
    const filters = {
      status:   req.query.status,
      customer: req.query.customer,
      dateFrom: req.query.dateFrom,
      dateTo:   req.query.dateTo,
      search:   req.query.search,
      limit:    Number(req.query.limit)  || 100,
      offset:   Number(req.query.offset) || 0,
    };
const data = await sellService.getAllInvoices(req.industryId, filters);
    ok(res, data, { total: data.length });
  } catch (e) { err(res, e, "Failed to get invoices"); }
};

const getInvoiceById = async (req, res) => {
  try {
 const data = await sellService.getInvoiceById(req.industryId, req.params.id);
    if (!data) return notFound(res, "Invoice not found");
    ok(res, data);
  } catch (e) { err(res, e, "Failed to get invoice"); }
};

const createInvoice = async (req, res) => {
  try {
    const userId = req.user?.id || null;
    const userName = req.user?.name || req.user?.full_name || req.user?.username || req.user?.email || null;
    const data = await sellService.createInvoice(req.industryId, req.body, userId, userName);
    logActivity({ userId: req.user?.id || null, module: 'Sales', action: `Created Invoice ${data.invoiceNo || data.id}`, detail: `${data.customer || ''} – ₹${data.grandTotal || 0}`, req });

    (async () => {
      try {
        const customerId = data.customerId || req.body.customerId || req.body.customer_id;
        let customerEmail = data.email || req.body.email;
        console.log('[DEBUG] industryId:', req.industryId, 'customerId:', customerId, 'data keys:', Object.keys(data || {}));

        if (!customerEmail && customerId) {
          const contactService = require('../services/contactService');
          const contact = await contactService.fetchContactById(req.industryId, customerId);
          console.log('[DEBUG] contact:', contact);
          customerEmail = contact?.email;
        }
        if (!customerEmail) {
          console.log(`[Notify] SKIPPED customer_new_sale — no email on record for customer "${data.customer}"`);
          return;
        }
                const fmtDate = (d) => {
          const x = d ? new Date(d) : new Date();
          return isNaN(x) ? '' : x.toLocaleDateString('en-IN');
        };
        const money = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

        const items = Array.isArray(data.items) ? data.items : [];
        const total = Number(data.grandTotal || 0);
        const paid  = Number(data.paidAmount || 0);
        const cell  = 'padding:10px 8px;border-bottom:1px solid #e5e7eb;';

        const invoiceDetails = `
<table style="width:100%;border-collapse:collapse;margin:16px 0;background:#f9fafb">
  <tr><td style="padding:8px 12px;color:#6b7280">Invoice No</td><td style="padding:8px 12px;text-align:right"><b>${data.invoiceNo || ''}</b></td></tr>
  <tr><td style="padding:8px 12px;color:#6b7280">Invoice Date</td><td style="padding:8px 12px;text-align:right">${fmtDate(data.invoiceDate)}</td></tr>
  <tr><td style="padding:8px 12px;color:#6b7280">Due Date</td><td style="padding:8px 12px;text-align:right">${fmtDate(data.dueDate)}</td></tr>
</table>`;

        const itemsTable = items.length ? `
<table style="width:100%;border-collapse:collapse;font-size:13px;margin:16px 0">
  <tr style="background:#14532d;color:#ffffff">
    <th style="padding:10px 8px;text-align:left">Item</th>
    <th style="padding:10px 8px;text-align:right">Qty</th>
    <th style="padding:10px 8px;text-align:right">Price</th>
    <th style="padding:10px 8px;text-align:right">Total</th>
  </tr>
  ${items.map(i => `<tr>
    <td style="${cell}">${i.product || ''}</td>
    <td style="${cell}text-align:right">${i.qty}</td>
    <td style="${cell}text-align:right">${money(i.unitPrice)}</td>
    <td style="${cell}text-align:right">${money(i.lineTotal)}</td>
  </tr>`).join('')}
</table>` : '';

        const totalsTable = `
<table style="width:100%;border-collapse:collapse;margin:16px 0">
  <tr><td style="padding:6px 8px;color:#6b7280">Total Amount</td><td style="padding:6px 8px;text-align:right">Rs. ${money(total)}</td></tr>
  <tr><td style="padding:6px 8px;color:#6b7280">Paid</td><td style="padding:6px 8px;text-align:right">Rs. ${money(paid)}</td></tr>
  <tr style="background:#ecfdf5"><td style="padding:10px 8px"><b>Balance Due</b></td><td style="padding:10px 8px;text-align:right;color:#14532d"><b>Rs. ${money(total - paid)}</b></td></tr>
</table>`;

        await notificationEngine.sendNotification('customer_new_sale', {
          industry_id: req.industryId,
          contact_name: data.customer,
          email: customerEmail,
          invoice_number: data.invoiceNo,
          invoice_details: invoiceDetails,
          items_table: itemsTable,
          totals_table: totalsTable,
          wrapLayout: true,
          wrapTitle: 'Sales Invoice',
        });
      } catch (e) {
        console.error('[Notify] failed:', e.message);
      }
    })();

    created(res, data);
  } catch (e) {
    if (e.code === "23505") // unique violation
      return res.status(409).json({ success: false, message: "Invoice number already exists" });
    err(res, e, "Failed to create invoice");
  }
};
const updateInvoice = async (req, res) => {
  try {
    const userId = req.user?.id || null;
    const userName = req.user?.name || req.user?.full_name || req.user?.username || req.user?.email || null;
    const data = await sellService.updateInvoice(req.industryId, req.params.id, req.body, userId, userName);
    ok(res, data);
  } catch (e) { err(res, e, "Failed to update invoice"); }
};

// Manually (re)send an invoice to the customer from the invoice view popup.
const sendInvoiceEmail = async (req, res) => {
  try {
    const data = await sellService.getInvoiceById(req.industryId, req.params.id);
    if (!data) return res.status(404).json({ success: false, message: "Invoice not found" });

    let customerEmail = req.body?.email || data.email;
    const customerId = data.customerId;
    if (!customerEmail && customerId) {
      const contactService = require('../services/contactService');
      const contact = await contactService.fetchContactById(req.industryId, customerId);
      customerEmail = contact?.email;
    }
    if (!customerEmail) {
      return res.status(400).json({ success: false, message: `No email on record for "${data.customer || 'this customer'}". Add it in Contacts first.` });
    }

    const fmtD = (d) => { const x = d ? new Date(d) : new Date(); return isNaN(x) ? '' : x.toLocaleDateString('en-IN'); };
    const money = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const items = Array.isArray(data.items) ? data.items : [];
    const total = Number(data.grandTotal || 0);
    const paid  = Number(data.paidAmount || 0);
    const cell  = 'padding:10px 8px;border-bottom:1px solid #e5e7eb;';

    const invoiceDetails = `
<table style="width:100%;border-collapse:collapse;margin:16px 0;background:#f9fafb">
  <tr><td style="padding:8px 12px;color:#6b7280">Invoice No</td><td style="padding:8px 12px;text-align:right"><b>${data.invoiceNo || ''}</b></td></tr>
  <tr><td style="padding:8px 12px;color:#6b7280">Invoice Date</td><td style="padding:8px 12px;text-align:right">${fmtD(data.invoiceDate)}</td></tr>
  <tr><td style="padding:8px 12px;color:#6b7280">Due Date</td><td style="padding:8px 12px;text-align:right">${fmtD(data.dueDate)}</td></tr>
</table>`;
    const itemsTable = items.length ? `
<table style="width:100%;border-collapse:collapse;font-size:13px;margin:16px 0">
  <tr style="background:#14532d;color:#ffffff">
    <th style="padding:10px 8px;text-align:left">Item</th>
    <th style="padding:10px 8px;text-align:right">Qty</th>
    <th style="padding:10px 8px;text-align:right">Price</th>
    <th style="padding:10px 8px;text-align:right">Total</th>
  </tr>
  ${items.map(i => `<tr>
    <td style="${cell}">${i.product || ''}</td>
    <td style="${cell}text-align:right">${i.qty}</td>
    <td style="${cell}text-align:right">${money(i.unitPrice)}</td>
    <td style="${cell}text-align:right">${money(i.lineTotal)}</td>
  </tr>`).join('')}
</table>` : '';
    const totalsTable = `
<table style="width:100%;border-collapse:collapse;margin:16px 0">
  <tr><td style="padding:6px 8px;color:#6b7280">Total Amount</td><td style="padding:6px 8px;text-align:right">Rs. ${money(total)}</td></tr>
  <tr><td style="padding:6px 8px;color:#6b7280">Paid</td><td style="padding:6px 8px;text-align:right">Rs. ${money(paid)}</td></tr>
  <tr style="background:#ecfdf5"><td style="padding:10px 8px"><b>Balance Due</b></td><td style="padding:10px 8px;text-align:right;color:#14532d"><b>Rs. ${money(Math.max(total - paid, 0))}</b></td></tr>
</table>`;

    const result = await notificationEngine.sendNotification('customer_new_sale', {
      industry_id: req.industryId,
      contact_name: data.customer,
      email: customerEmail,
      invoice_number: data.invoiceNo,
      invoice_details: invoiceDetails,
      items_table: itemsTable,
      totals_table: totalsTable,
      wrapLayout: true,
      wrapTitle: 'Sales Invoice',
    });
    if (result?.skipped) {
      return res.status(400).json({ success: false, message: result.reason || "Email skipped (check the notification template is enabled)." });
    }
    res.json({ success: true, message: `Invoice emailed to ${customerEmail}` });
  } catch (e) { err(res, e, "Failed to send invoice email"); }
};

const deleteInvoice = async (req, res) => {
  try {
    const userId = req.user?.id || null;
    const userName = req.user?.name || req.user?.full_name || req.user?.username || req.user?.email || null;
    await sellService.deleteInvoice(req.industryId, req.params.id, userId, userName);
    ok(res, { deleted: true });
  } catch (e) { err(res, e, "Failed to delete invoice"); }
};
// ═══════════════════════════════════════════════════════════════
// POS SALES
// ═══════════════════════════════════════════════════════════════

const getAllPOSSales = async (req, res) => {
  try {
const data = await sellService.getAllPOSSales(req.industryId, {
      customer: req.query.customer,
      search:   req.query.search,
      limit:    Number(req.query.limit)  || 100,
      offset:   Number(req.query.offset) || 0,
    });
    ok(res, data, { total: data.length });
  } catch (e) { err(res, e, "Failed to get POS sales"); }
};

const getPOSSaleById = async (req, res) => {
  try {const data = await sellService.getPOSSaleById(req.industryId, req.params.id);

    if (!data) return notFound(res, "POS sale not found");
    ok(res, data);
  } catch (e) { err(res, e, "Failed to get POS sale"); }
};
const createPOSSale = async (req, res) => {
  try {
    const userId = req.user?.id || null;
    const userName = req.user?.name || req.user?.full_name || req.user?.username || req.user?.email || null;
  
   const data = await sellService.createPOSSale(req.industryId, req.body, userId, userName);
    logActivity({ userId: req.user?.id || null, module: 'POS', action: `Completed Sale ${data.refNo || data.id}`, detail: `${data.customer || 'Walk-In'} – ₹${data.grandTotal || 0}`, req });
    created(res, data);
  } catch (e) {
    if (e.code === "23505")
      return res.status(409).json({ success: false, message: "Reference number already exists" });
    err(res, e, "Failed to create POS sale");
  }
};

const updatePOSSale = async (req, res) => {
  try {
    const userId = req.user?.id || null;
    const userName = req.user?.name || req.user?.full_name || req.user?.username || req.user?.email || null;
 const data = await sellService.updatePOSSale(req.industryId, req.params.id, req.body, userId, userName);
    ok(res, data);
  } catch (e) { err(res, e, "Failed to update POS sale"); }
};

const deletePOSSale = async (req, res) => {
  try {
    const userId = req.user?.id || null;
    const userName = req.user?.name || req.user?.full_name || req.user?.username || req.user?.email || null;
await sellService.deletePOSSale(req.industryId, req.params.id, userId, userName);
    ok(res, { deleted: true });
  } catch (e) { err(res, e, "Failed to delete POS sale"); }
};

// ═══════════════════════════════════════════════════════════════
// QUOTATIONS
// ═══════════════════════════════════════════════════════════════

const getAllQuotations = async (req, res) => {
  try {
const data = await sellService.getAllQuotations(req.industryId, {
      status: req.query.status,
      search: req.query.search,
      limit:  Number(req.query.limit)  || 100,
      offset: Number(req.query.offset) || 0,
    });
    ok(res, data, { total: data.length });
  } catch (e) { err(res, e, "Failed to get quotations"); }
};

const getQuotationById = async (req, res) => {
  try {
const data = await sellService.getQuotationById(req.industryId, req.params.id);
    if (!data) return notFound(res, "Quotation not found");
    ok(res, data);
  } catch (e) { err(res, e, "Failed to get quotation"); }
};

const createQuotation = async (req, res) => {
  try {
   const data = await sellService.createQuotation(req.industryId, req.body);
    created(res, data);
  } catch (e) {
    if (e.code === "23505")
      return res.status(409).json({ success: false, message: "Quotation number already exists" });
    err(res, e, "Failed to create quotation");
  }
};

const updateQuotation = async (req, res) => {
  try {
const data = await sellService.updateQuotation(req.industryId, req.params.id, req.body);
    ok(res, data);
  } catch (e) { err(res, e, "Failed to update quotation"); }
};

const deleteQuotation = async (req, res) => {
  try {
  await sellService.deleteQuotation(req.industryId, req.params.id); 
    ok(res, { deleted: true });
  } catch (e) { err(res, e, "Failed to delete quotation"); }
};
const sendQuotationEmail = async (req, res) => {
  try {
    const data = await sellService.getQuotationById(req.industryId, req.params.id);
    if (!data) return notFound(res, "Quotation not found");

    const customerEmail = req.body?.email || data.email;
    if (!customerEmail) {
      return res.status(400).json({ success: false, message: `No email on this quotation for "${data.customer || 'this customer'}". Edit the quotation and add an email first.` });
    }

    const t = notificationEngine.getTransporter();
    if (!t) {
      return res.status(400).json({ success: false, message: "Email is not configured (check EMAIL_HOST / EMAIL_USER / EMAIL_PASS in .env)." });
    }

    const token = await sellService.ensureQuotationToken(req.industryId, req.params.id);
    const base  = (process.env.BACKEND_PUBLIC_URL || `http://localhost:${process.env.PORT || 5000}`).replace(/\/$/, '');
    const link  = (action) => `${base}/public/quotations/${token}?action=${action}`;

    const esc   = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const fmtD  = (d) => { const x = d ? new Date(d) : null; return x && !isNaN(x) ? x.toLocaleDateString('en-IN') : '-'; };
    const money = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const items = Array.isArray(data.items) ? data.items : [];
    const cell  = 'padding:10px 8px;border-bottom:1px solid #e5e7eb;';
    const btn   = (href, label, bg) => `<a href="${href}" style="display:inline-block;background:${bg};color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:6px;font-weight:bold;margin:4px 6px 4px 0">${label}</a>`;

    const html = `
<div style="background:#f3f4f6;padding:24px 0;font-family:Arial,sans-serif">
  <div style="max-width:620px;margin:auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden">
    <div style="background:#14532d;color:#ffffff;padding:22px 28px">
      <div style="font-size:20px;font-weight:bold">Manod Technologies</div>
      <div style="font-size:13px;margin-top:4px;opacity:0.85">Quotation ${esc(data.quotNo)}</div>
    </div>
    <div style="padding:28px;color:#111827;font-size:14px;line-height:1.6">
      <p>Dear ${esc(data.contactPerson || data.customer || 'Customer')},</p>
      <p>Please find your quotation below. It is valid until <b>${fmtD(data.validUntil)}</b>.</p>
      <table style="width:100%;border-collapse:collapse;font-size:13px;margin:16px 0">
        <tr style="background:#14532d;color:#ffffff">
          <th style="padding:10px 8px;text-align:left">Item</th>
          <th style="padding:10px 8px;text-align:right">Qty</th>
          <th style="padding:10px 8px;text-align:right">Price</th>
          <th style="padding:10px 8px;text-align:right">Total</th>
        </tr>
        ${items.map(i => `<tr>
          <td style="${cell}">${esc(i.product)}</td>
          <td style="${cell}text-align:right">${esc(i.qty)}</td>
          <td style="${cell}text-align:right">${money(i.unit_price ?? i.unitPrice)}</td>
          <td style="${cell}text-align:right">${money(i.line_total ?? i.lineTotal)}</td>
        </tr>`).join('')}
      </table>
      <table style="width:100%;border-collapse:collapse;margin:8px 0 20px">
        <tr style="background:#ecfdf5"><td style="padding:10px 8px"><b>Grand Total</b></td><td style="padding:10px 8px;text-align:right;color:#14532d"><b>Rs. ${money(data.grandTotal)}</b></td></tr>
      </table>
      ${data.terms ? `<p style="color:#6b7280;font-size:12px"><b>Terms:</b> ${esc(data.terms)}</p>` : ''}
      <p style="margin-top:24px"><b>Your response:</b></p>
      <div>
        ${btn(link('accept'),   'Accept',           '#16a34a')}
        ${btn(link('revision'), 'Request Revision', '#d97706')}
        ${btn(link('reject'),   'Reject',           '#dc2626')}
      </div>
    </div>
    <div style="background:#f9fafb;padding:14px 28px;font-size:12px;color:#6b7280;text-align:center">This is an automated email from Manod ERP.</div>
  </div>
</div>`;

    const fromName = process.env.EMAIL_FROM_NAME || 'Manod ERP';
    await t.sendMail({
      from: `"${fromName}" <${process.env.EMAIL_USER}>`,
      to: customerEmail,
      subject: `Quotation ${data.quotNo} from Manod Technologies`,
      html,
    });

    await sellService.markQuotationSent(req.industryId, req.params.id);
    res.json({ success: true, message: `Quotation emailed to ${customerEmail}` });
  } catch (e) { err(res, e, "Failed to send quotation email"); }
};
// ═══════════════════════════════════════════════════════════════
// SALES RETURNS
// ═══════════════════════════════════════════════════════════════

const getAllReturns = async (req, res) => {
  try {
  const data = await sellService.getAllReturns(req.industryId, {
      limit:  Number(req.query.limit)  || 100,
      offset: Number(req.query.offset) || 0,
    });
    ok(res, data, { total: data.length });
  } catch (e) { err(res, e, "Failed to get returns"); }
};

const getReturnById = async (req, res) => {
  try {
const data = await sellService.getReturnById(req.industryId, req.params.id);
    if (!data) return notFound(res, "Return not found");
    ok(res, data);
  } catch (e) { err(res, e, "Failed to get return"); }
};

const createReturn = async (req, res) => {
  try {
    const userId = req.user?.id || null;
    const userName = req.user?.name || req.user?.full_name || req.user?.username || req.user?.email || null;
 const data = await sellService.createReturn(req.industryId, req.body, userId, userName);
    logActivity({ userId: req.user?.id || null, module: 'Sales', action: `Created Sales Return ${data.returnNo || data.id}`, detail: `${data.customer || ''} – ₹${data.grandTotal || 0}`, req });
    created(res, data);
  } catch (e) {
    if (e.code === "23505")
      return res.status(409).json({ success: false, message: "Return number already exists" });
    err(res, e, "Failed to create return");
  }
};
const updateReturn = async (req, res) => {
  try {
    const userId = req.user?.id || null;
    const userName = req.user?.name || req.user?.full_name || req.user?.username || req.user?.email || null;
const data = await sellService.updateReturn(req.industryId, req.params.id, req.body, userId, userName);
    ok(res, data);
  } catch (e) { err(res, e, "Failed to update return"); }
};

const deleteReturn = async (req, res) => {
  try {
    const userId = req.user?.id || null;
    const userName = req.user?.name || req.user?.full_name || req.user?.username || req.user?.email || null;
   await sellService.deleteReturn(req.industryId, req.params.id, userId, userName);
    ok(res, { deleted: true });
  } catch (e) { err(res, e, "Failed to delete return"); }
};
// ═══════════════════════════════════════════════════════════════
// DRAFTS
// ═══════════════════════════════════════════════════════════════

const getAllDrafts = async (req, res) => {
  try {
  const data = await sellService.getAllDrafts(req.industryId, {
      search: req.query.search,
      limit:  Number(req.query.limit)  || 100,
      offset: Number(req.query.offset) || 0,
    });
    ok(res, data, { total: data.length });
  } catch (e) { err(res, e, "Failed to get drafts"); }
};

const getDraftById = async (req, res) => {
  try {
const data = await sellService.getDraftById(req.industryId, req.params.id);
    if (!data) return notFound(res, "Draft not found");
    ok(res, data);
  } catch (e) { err(res, e, "Failed to get draft"); }
};

const createDraft = async (req, res) => {
  try {
const data = await sellService.createDraft(req.industryId, req.body);
    created(res, data);
  } catch (e) { err(res, e, "Failed to create draft"); }
};

const updateDraft = async (req, res) => {
  try {
const data = await sellService.updateDraft(req.industryId, req.params.id, req.body);
    ok(res, data);
  } catch (e) { err(res, e, "Failed to update draft"); }
};

const deleteDraft = async (req, res) => {
  try {
await sellService.deleteDraft(req.industryId, req.params.id);
    ok(res, { deleted: true });
  } catch (e) { err(res, e, "Failed to delete draft"); }
};
// ═══════════════════════════════════════════════════════════════
// SHIPMENTS
// ═══════════════════════════════════════════════════════════════

const getAllShipments = async (req, res) => {
  try {
const data = await sellService.getAllShipments(req.industryId, {
      status: req.query.status,
      search: req.query.search,
      limit:  Number(req.query.limit)  || 100,
      offset: Number(req.query.offset) || 0,
    });
    ok(res, data, { total: data.length });
  } catch (e) { err(res, e, "Failed to get shipments"); }
};

const getShipmentById = async (req, res) => {
  try {
 const data = await sellService.getShipmentById(req.industryId, req.params.id);
    if (!data) return notFound(res, "Shipment not found");
    ok(res, data);
  } catch (e) { err(res, e, "Failed to get shipment"); }
};

const createShipment = async (req, res) => {
  try {
const data = await sellService.createShipment(req.industryId, req.body);
    created(res, data);
  } catch (e) {
    if (e.code === "23505")
      return res.status(409).json({ success: false, message: "Shipment number already exists" });
    err(res, e, "Failed to create shipment");
  }
};

const updateShipment = async (req, res) => {
  try {
 const data = await sellService.updateShipment(req.industryId, req.params.id, req.body);
    ok(res, data);
  } catch (e) { err(res, e, "Failed to update shipment"); }
};

const deleteShipment = async (req, res) => {
  try {

    await sellService.deleteShipment(req.industryId, req.params.id);
    ok(res, { deleted: true });
  } catch (e) { err(res, e, "Failed to delete shipment"); }
};

// ═══════════════════════════════════════════════════════════════
// DISCOUNTS
// ═══════════════════════════════════════════════════════════════

const getAllDiscounts = async (req, res) => {
  try {
const data = await sellService.getAllDiscounts(req.industryId, {
      status: req.query.status,
      limit:  Number(req.query.limit)  || 100,
      offset: Number(req.query.offset) || 0,
    });
    ok(res, data, { total: data.length });
  } catch (e) { err(res, e, "Failed to get discounts"); }
};

const getDiscountById = async (req, res) => {
  try {
const data = await sellService.getDiscountById(req.industryId, req.params.id);
    if (!data) return notFound(res, "Discount not found");
    ok(res, data);
  } catch (e) { err(res, e, "Failed to get discount"); }
};

const validateDiscountCode = async (req, res) => {
  try {
    const { code } = req.params;
const data = await sellService.getDiscountByCode(req.industryId, code); 
    if (!data) return notFound(res, "Discount code not found or inactive");
    ok(res, data);
  } catch (e) { err(res, e, "Failed to validate discount"); }
};

const createDiscount = async (req, res) => {
  try {
const data = await sellService.createDiscount(req.industryId, req.body);
    created(res, data);
  } catch (e) {
    if (e.code === "23505")
      return res.status(409).json({ success: false, message: "Discount code already exists" });
    err(res, e, "Failed to create discount");
  }
};

const updateDiscount = async (req, res) => {
  try {
  const data = await sellService.updateDiscount(req.industryId, req.params.id, req.body); 
    ok(res, data);
  } catch (e) { err(res, e, "Failed to update discount"); }
};

const deleteDiscount = async (req, res) => {
  try {
await sellService.deleteDiscount(req.industryId, req.params.id);
    ok(res, { deleted: true });
  } catch (e) { err(res, e, "Failed to delete discount"); }
};

// ═══════════════════════════════════════════════════════════════
// IMPORT SALES (CSV)
// ═══════════════════════════════════════════════════════════════

const importSales = [
  upload.single("file"),
  async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ success: false, message: "No file uploaded" });

      const text = req.file.buffer.toString("utf-8");
      let rows;
      try {
        rows = csv.parse(text, { columns: true, skip_empty_lines: true, trim: true });
      } catch (parseErr) {
        return res.status(400).json({ success: false, message: "Invalid CSV format", error: parseErr.message });
      }

      if (!rows || rows.length === 0)
        return res.status(400).json({ success: false, message: "CSV file is empty or has no data rows" });

  const result = await sellService.importSalesFromCSV(req.industryId, rows, req.file.originalname, req.user?.id || null);
      ok(res, result, {
        message: `Import complete: ${result.imported} records imported${result.errors.length ? `, ${result.errors.length} skipped` : ""}`,
        imported: result.imported,
      });
    } catch (e) { err(res, e, "Import failed"); }
  }
];

module.exports = {
  // Invoices
  getAllInvoices, getInvoiceById, createInvoice, updateInvoice, deleteInvoice, sendInvoiceEmail,
  // POS
  getAllPOSSales, getPOSSaleById, createPOSSale, updatePOSSale, deletePOSSale,
  // Quotations
    getAllQuotations, getQuotationById, createQuotation, updateQuotation, deleteQuotation, sendQuotationEmail,
  // Drafts
  getAllDrafts, getDraftById, createDraft, updateDraft, deleteDraft,
  // Returns
  // Returns
  getAllReturns, getReturnById, createReturn, updateReturn, deleteReturn,
  // Shipments
  getAllShipments, getShipmentById, createShipment, updateShipment, deleteShipment,
  // Discounts
  getAllDiscounts, getDiscountById, validateDiscountCode, createDiscount, updateDiscount, deleteDiscount,
  // Import
  importSales,
};