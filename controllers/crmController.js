/**
 * ====================================================
 * controllers/crmController.js
 * Full CRUD for: Leads, Follow-ups, Campaigns,
 *               Proposals, Templates, Contact Logins
 * Pattern: mirrors stockAdjustmentController.js exactly
 * NOW INDUSTRY-SCOPED — every query filters/stamps industry_id
 * ====================================================
 */
'use strict';
const transporter = require("../services/emailService");


const pool = require('../config/database');
const contactService = require('../services/contactService');
const { logAudit } = require('../services/auditLogService');
const essentialsService = require('../services/essentialsService');

// ─────────────────────────────────────────────────────────────
// UTILITY
// ─────────────────────────────────────────────────────────────
function fail(res, status, message) {
  return res.status(status).json({ success: false, error: message });
}

// Stores which Contacts-module customer a lead became (TEXT so it works for UUID or integer ids).
let leadContactLinkReady = false;
async function ensureLeadContactLink() {
  if (leadContactLinkReady) return;
  try {
    await pool.query(`ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS converted_contact_id TEXT`);
    leadContactLinkReady = true;
  } catch (e) {
    console.error('ensureLeadContactLink:', e.message);
  }
}


// Self-migrating columns for Campaigns (safe to run many times)
let campaignColsReady = false;
async function ensureCampaignCols() {
  if (campaignColsReady) return;
  try {
    await pool.query(`ALTER TABLE crm_campaigns
      ADD COLUMN IF NOT EXISTS subject TEXT,
      ADD COLUMN IF NOT EXISTS body TEXT,
      ADD COLUMN IF NOT EXISTS cc TEXT,
      ADD COLUMN IF NOT EXISTS sent_count INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS failed_count INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`);
    campaignColsReady = true;
  } catch (e) { console.error('ensureCampaignCols:', e.message); }
}

// Self-migrating columns for Proposals (email body / cc / bcc / due date)
let proposalColsReady = false;
async function ensureProposalCols() {
  if (proposalColsReady) return;
  try {
    await pool.query(`ALTER TABLE crm_proposals
      ADD COLUMN IF NOT EXISTS body TEXT,
      ADD COLUMN IF NOT EXISTS cc TEXT,
      ADD COLUMN IF NOT EXISTS bcc TEXT,
      ADD COLUMN IF NOT EXISTS due_date DATE,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`);
    proposalColsReady = true;
  } catch (e) { console.error('ensureProposalCols:', e.message); }
}

// Format a Date as "YYYY-MM-DDTHH:mm" in LOCAL time (for <input type="datetime-local">).
// toISOString() would shift the time to UTC (5h30m off in India).
function toLocalInput(d) {
  if (!d) return '';
  const dt = new Date(d);
  if (isNaN(dt)) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())}T${p(dt.getHours())}:${p(dt.getMinutes())}`;
}


// Lead pipeline order. A lead is only ever moved FORWARD automatically.
const STAGE_ORDER = ['New', 'Contacted', 'Qualified', 'Proposal', 'Negotiation'];
async function advanceLeadStage(industryId, leadName, targetStage) {
  try {
    if (!leadName) return;
    const targetIdx = STAGE_ORDER.indexOf(targetStage);
    if (targetIdx < 0) return;
    const earlier = STAGE_ORDER.slice(0, targetIdx);
    await pool.query(
      `UPDATE crm_leads SET stage = $1
       WHERE industry_id = $2 AND name = $3 AND converted = false AND stage = ANY($4::text[])`,
      [targetStage, industryId, leadName, earlier]
    );
  } catch (e) { console.error('advanceLeadStage:', e.message); }
}

// ─────────────────────────────────────────────────────────────
// LEADS
// ─────────────────────────────────────────────────────────────

const getLeads = async (req, res) => {
  try {
    const { search = '', stage = '', source = '', assigned = '' } = req.query;
    let query = 'SELECT * FROM crm_leads WHERE industry_id = $1';
    const params = [req.industryId];

    if (search) {
      params.push(`%${search}%`);
      query += ` AND (name ILIKE $${params.length} OR mobile ILIKE $${params.length} OR email ILIKE $${params.length} OR company ILIKE $${params.length})`;
    }
    if (stage)    { params.push(stage);    query += ` AND stage = $${params.length}`; }
    if (source)   { params.push(source);   query += ` AND source = $${params.length}`; }
    if (assigned) { params.push(assigned); query += ` AND assigned = $${params.length}`; }

    query += ' ORDER BY created_at DESC';

    const { rows } = await pool.query(query, params);
    res.json({ success: true, leads: rows });
  } catch (err) {
    console.error('getLeads:', err.message);
    fail(res, 500, 'Failed to fetch leads');
  }
};

const getLeadById = async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM crm_leads WHERE id = $1 AND industry_id = $2', [req.params.id, req.industryId]);
    if (!rows.length) return fail(res, 404, 'Lead not found');

    const { rows: contactPersons } = await pool.query(
      'SELECT * FROM crm_lead_contact_persons WHERE lead_id = $1 ORDER BY created_at',
      [req.params.id]
    );

    res.json({ success: true, lead: { ...rows[0], contactPersons } });
  } catch (err) {
    console.error('getLeadById:', err.message);
    fail(res, 500, 'Failed to fetch lead');
  }
};

const createLead = async (req, res) => {
  const client = await pool.connect();
  try {
    const {
      name, company, mobile, email,
      location, industry, contact, value,
      source, stage = 'New', assigned, dob, notes,
      status = 'Active', contactType = 'Individual',
      taxNumber, address1, address2, city, state, country, zipCode,
      landmark, streetName, buildingNumber, additionalNumber,
      customFields, contactPersons,
    } = req.body;

    if (!name || !mobile) return fail(res, 400, 'Name and mobile are required');

    await client.query('BEGIN');

    const { rows } = await client.query(
      `INSERT INTO crm_leads
        (name, company, mobile, email, location, industry, contact, value,
         source, stage, assigned, dob, notes, status, contact_type,
         tax_number, address1, address2, city, state, country, zip_code,
         landmark, street_name, building_number, additional_number, custom_fields, industry_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
               $16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)
       RETURNING *`,
      [
        name, company, mobile, email, location, industry, contact,
        value || null, source, stage, assigned, dob || null, notes,
        status, contactType,
        taxNumber || null, address1 || null, address2 || null, city || null,
        state || null, country || null, zipCode || null, landmark || null,
        streetName || null, buildingNumber || null, additionalNumber || null,
        JSON.stringify(customFields || {}), req.industryId,
      ]
    );
    const lead = rows[0];

    if (Array.isArray(contactPersons)) {
      for (const cp of contactPersons) {
        if (!cp || (!cp.firstName && !cp.email && !cp.mobile)) continue;
        await client.query(
          `INSERT INTO crm_lead_contact_persons
            (lead_id, prefix, first_name, last_name, email, mobile,
             alt_phone, family_phone, department, designation, commission, allow_login)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [
            lead.id, cp.prefix || null, cp.firstName || null, cp.lastName || null,
            cp.email || null, cp.mobile || null, cp.altPhone || null,
            cp.familyPhone || null, cp.department || null, cp.designation || null,
            cp.commission || null, !!cp.allowLogin,
          ]
        );
      }
    }

    await client.query('COMMIT');

    const userId = req.user?.id || null;
    const userName = req.user?.name || req.user?.full_name || req.user?.username || req.user?.email || null;
    logAudit({
      userId, userName,
      module: 'CRM',
      action: 'CREATE',
      recordId: lead.id,
      recordLabel: lead.name,
      oldData: null,
      newData: lead,
    }).catch(() => {});

    res.status(201).json({ success: true, message: 'Lead created', lead });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('createLead:', err.message);
    fail(res, 500, 'Failed to create lead');
  } finally {
    client.release();
  }
};

const updateLead = async (req, res) => {
  const client = await pool.connect();
  try {
    const {
      name, company, mobile, email,
      location, industry, contact, value,
      source, stage = 'New', assigned, dob, notes,
      status = 'Active', contactType = 'Individual',
      taxNumber, address1, address2, city, state, country, zipCode,
      landmark, streetName, buildingNumber, additionalNumber,
      customFields, contactPersons,
    } = req.body;

    await client.query('BEGIN');

    const { rows: existingRows } = await client.query('SELECT * FROM crm_leads WHERE id = $1 AND industry_id = $2', [req.params.id, req.industryId]);
    const oldData = existingRows[0] || null;
    if (!oldData) {
      await client.query('ROLLBACK');
      return fail(res, 404, 'Lead not found');
    }

    const { rows } = await client.query(
      `UPDATE crm_leads SET
        name=$1, company=$2, mobile=$3, email=$4, location=$5, industry=$6,
        contact=$7, value=$8, source=$9, stage=$10, assigned=$11, dob=$12,
        notes=$13, status=$14, contact_type=$15,
        tax_number=$16, address1=$17, address2=$18, city=$19, state=$20,
        country=$21, zip_code=$22, landmark=$23, street_name=$24,
        building_number=$25, additional_number=$26, custom_fields=$27
       WHERE id=$28 AND industry_id=$29 RETURNING *`,
      [
        name, company, mobile, email, location, industry, contact,
        value || null, source, stage, assigned, dob || null, notes,
        status, contactType,
        taxNumber || null, address1 || null, address2 || null, city || null,
        state || null, country || null, zipCode || null, landmark || null,
        streetName || null, buildingNumber || null, additionalNumber || null,
        JSON.stringify(customFields || {}), req.params.id, req.industryId,
      ]
    );

    if (!rows.length) {
      await client.query('ROLLBACK');
      return fail(res, 404, 'Lead not found');
    }
    const lead = rows[0];

    if (Array.isArray(contactPersons)) {
      await client.query('DELETE FROM crm_lead_contact_persons WHERE lead_id = $1', [lead.id]);
      for (const cp of contactPersons) {
        if (!cp || (!cp.firstName && !cp.email && !cp.mobile)) continue;
        await client.query(
          `INSERT INTO crm_lead_contact_persons
            (lead_id, prefix, first_name, last_name, email, mobile,
             alt_phone, family_phone, department, designation, commission, allow_login)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [
            lead.id, cp.prefix || null, cp.firstName || null, cp.lastName || null,
            cp.email || null, cp.mobile || null, cp.altPhone || null,
            cp.familyPhone || null, cp.department || null, cp.designation || null,
            cp.commission || null, !!cp.allowLogin,
          ]
        );
      }
    }

    await client.query('COMMIT');

    const userId = req.user?.id || null;
    const userName = req.user?.name || req.user?.full_name || req.user?.username || req.user?.email || null;
    logAudit({
      userId, userName,
      module: 'CRM',
      action: 'UPDATE',
      recordId: lead.id,
      recordLabel: lead.name,
      oldData,
      newData: lead,
    }).catch(() => {});

    res.json({ success: true, message: 'Lead updated', lead });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('updateLead:', err.message);
    fail(res, 500, 'Failed to update lead');
  } finally {
    client.release();
  }
};

const deleteLead = async (req, res) => {
  try {
    const { rows: existingRows } = await pool.query('SELECT * FROM crm_leads WHERE id = $1 AND industry_id = $2', [req.params.id, req.industryId]);
    if (!existingRows.length) return fail(res, 404, 'Lead not found');
    const oldData = existingRows[0];

    const { rowCount } = await pool.query('DELETE FROM crm_leads WHERE id = $1 AND industry_id = $2', [req.params.id, req.industryId]);
    if (!rowCount) return fail(res, 404, 'Lead not found');

    const userId = req.user?.id || null;
    const userName = req.user?.name || req.user?.full_name || req.user?.username || req.user?.email || null;
    logAudit({
      userId, userName,
      module: 'CRM',
      action: 'DELETE',
      recordId: req.params.id,
      recordLabel: oldData.name,
      oldData,
      newData: null,
    }).catch(() => {});

    res.json({ success: true, message: 'Lead deleted' });
  } catch (err) {
    console.error('deleteLead:', err.message);
    fail(res, 500, 'Failed to delete lead');
  }
};

const updateLeadStage = async (req, res) => {
  try {
    const { stage } = req.body || {};
    const allowed = ['New', 'Contacted', 'Qualified', 'Proposal', 'Negotiation', 'Won', 'Lost'];
    if (!allowed.includes(stage)) return fail(res, 400, 'Invalid stage');
    const { rows } = await pool.query(
      'UPDATE crm_leads SET stage = $1 WHERE id = $2 AND industry_id = $3 RETURNING *',
      [stage, req.params.id, req.industryId]
    );
    if (!rows.length) return fail(res, 404, 'Lead not found');
    res.json({ success: true, message: 'Stage updated', lead: rows[0] });
  } catch (err) {
    console.error('updateLeadStage:', err.message);
    fail(res, 500, 'Failed to update stage');
  }
};

const convertLead = async (req, res) => {
  try {
    await ensureLeadContactLink();
    const { rows: found } = await pool.query(
      'SELECT * FROM crm_leads WHERE id=$1 AND industry_id=$2',
      [req.params.id, req.industryId]
    );
    if (!found.length) return fail(res, 404, 'Lead not found');
    const lead = found[0];
    if (lead.converted) return fail(res, 409, 'Lead already converted');
    if (!lead.mobile || !String(lead.mobile).trim()) {
      return fail(res, 400, 'Lead has no mobile number — add one before converting');
    }

    const mobile = String(lead.mobile).trim();
    const { rows: leadPersons } = await pool.query(
      'SELECT * FROM crm_lead_contact_persons WHERE lead_id = $1 ORDER BY created_at', [lead.id]
    );
    const persons = leadPersons.map(p => ({
      name: [p.prefix, p.first_name, p.last_name].filter(Boolean).join(' ').trim(),
      mobile: p.mobile || null,
      email: p.email || null,
    })).filter(p => p.name || p.mobile || p.email);
    let customer = null;
    let createdNew = false;

    const { rows: existing } = await pool.query(
      `SELECT id, contact_id, contact_type, contact_name FROM contacts
       WHERE industry_id = $1 AND phone = $2
       ORDER BY (contact_type IN ('Customers','Both')) DESC, created_at ASC
       LIMIT 1`,
      [req.industryId, mobile]
    );

    if (existing.length) {
      customer = existing[0];
      if (customer.contact_type === 'Suppliers') {
        await pool.query(`UPDATE contacts SET contact_type = 'Both', updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [customer.id]);
            customer.contact_type = 'Both';
      }
      for (const p of persons) {
        const dup = await pool.query(
          `SELECT 1 FROM contact_persons WHERE contact_id=$1 AND COALESCE(name,'')=$2 AND COALESCE(mobile,'')=$3 LIMIT 1`,
          [customer.id, p.name || '', p.mobile || '']
        );
        if (!dup.rows.length) {
          await pool.query(
            `INSERT INTO contact_persons (contact_id, name, mobile, email) VALUES ($1,$2,$3,$4)`,
            [customer.id, p.name || null, p.mobile || null, p.email || null]
          );
        }
      }
    } else {
      const isBusiness = String(lead.contact_type || '').toLowerCase() === 'business';
      const nameParts = String(lead.name || '').trim().split(/\s+/);
      const address = [lead.address1, lead.address2].filter(Boolean).join(', ') || lead.location || null;
      customer = await contactService.createContact(req.industryId, {
        contactType: 'Customers',
        individual: !isBusiness,
        firstName: nameParts[0] || lead.name,
        lastName: nameParts.slice(1).join(' ') || null,
        businessName: isBusiness ? (lead.company || lead.name) : (lead.company || null),
        mobile,
        email: lead.email || null,
        taxNumber: lead.tax_number || null,
        address,
        city: lead.city || null,
        state: lead.state || null,
        country: lead.country || null,
        zip: lead.zip_code || null,
        altPhone: lead.additional_number || null,
        persons,
      });
      createdNew = true;
    }

    const { rows } = await pool.query(
          `UPDATE crm_leads SET converted=true, converted_date=CURRENT_DATE, stage='Won', status='Customer',
              converted_contact_id=$3
       WHERE id=$1 AND industry_id=$2 AND converted=false RETURNING *`,
      [req.params.id, req.industryId, String(customer.id)]
    );
    if (!rows.length) return fail(res, 409, 'Lead already converted');

    res.json({
      success: true,
      message: createdNew
        ? `Lead converted — customer ${customer.contact_id} created`
        : `Lead converted — linked to existing contact ${customer.contact_id}`,
      lead: rows[0],
      customer: { id: customer.id, contact_id: customer.contact_id, name: customer.contact_name, created: createdNew },
    });
  } catch (err) {
    console.error('convertLead:', err.message);
    fail(res, 500, 'Failed to convert lead');
  }
};

// ─────────────────────────────────────────────────────────────
// FOLLOW UPS
// ─────────────────────────────────────────────────────────────

const getFollowups = async (req, res) => {
  try {
    const { search = '', status = '', type = '', assigned = '' } = req.query;
    let query = 'SELECT * FROM crm_followups WHERE industry_id = $1';
    const params = [req.industryId];

    if (search) {
      params.push(`%${search}%`);
    query += ` AND (lead_name ILIKE $${params.length} OR title ILIKE $${params.length} OR assigned ILIKE $${params.length})`;
    }
    if (status)   { params.push(status);   query += ` AND status = $${params.length}`; }
    if (type)     { params.push(type);     query += ` AND type = $${params.length}`; }
    if (assigned) { params.push(assigned); query += ` AND assigned = $${params.length}`; }

    query += ' ORDER BY start_time DESC';

    const { rows } = await pool.query(query, params);
  const normalized = rows.map(r => ({
      id:       r.id,
      lead:     r.lead_name,
      title:    r.title,
      status:   r.status,
      type:     r.type,
      category: r.category,
      assigned: r.assigned,
      start:    toLocalInput(r.start_time),
      end:      toLocalInput(r.end_time),
      desc:     r.description,
    }));
    res.json({ success: true, followups: normalized });
  } catch (err) {
    console.error('getFollowups:', err.message);
    fail(res, 500, 'Failed to fetch follow ups');
  }
};

const createFollowup = async (req, res) => {
  try {
    const { lead, title, status = 'Scheduled', type = 'Call', category, assigned, start, end, desc } = req.body;
    if (!lead || !title) return fail(res, 400, 'Lead and title are required');
    const { rows } = await pool.query(
      `INSERT INTO crm_followups (lead_name, title, status, type, category, assigned, start_time, end_time, description, industry_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [lead, title, status, type, category, assigned, start || null, end || null, desc, req.industryId]
    );
    const followup = rows[0];

    // Auto-create an Essentials Reminder for the assigned employee so the
    // follow-up also shows up as a real reminder, not just a CRM row.
    // Fire-and-forget — never blocks the CRM response.
    if (assigned && start) {
      pool.query(`SELECT id FROM users WHERE full_name = $1 LIMIT 1`, [assigned])
        .then(userResult => {
          const userId = userResult.rows[0]?.id;
          if (!userId) return; // no matching user account — skip silently
        return essentialsService.createReminder(
            {
              name: `Follow-up: ${lead} — ${title}`,
              event_date: String(start).slice(0, 10),
              start_time: String(start).slice(11, 16) || null,
            },
            userId,
            req.industryId
          );
        })
        .catch(err => console.error('[CRM] auto-reminder for follow-up failed:', err.message));
    }

    res.status(201).json({ success: true, message: 'Follow up created', followup });
  } catch (err) {
    console.error('createFollowup:', err.message);
    fail(res, 500, 'Failed to create follow up');
  }
};

const updateFollowup = async (req, res) => {
  try {
    const { lead, title, status, type, category, assigned, start, end, desc } = req.body;
    const { rows } = await pool.query(
      `UPDATE crm_followups SET lead_name=$1, title=$2, status=$3, type=$4, category=$5,
       assigned=$6, start_time=$7, end_time=$8, description=$9
       WHERE id=$10 AND industry_id=$11 RETURNING *`,
      [lead, title, status, type, category, assigned, start || null, end || null, desc, req.params.id, req.industryId]
      
    );
    if (!rows.length) return fail(res, 404, 'Follow up not found');
    res.json({ success: true, message: 'Follow up updated', followup: rows[0] });
  } catch (err) {
    console.error('updateFollowup:', err.message);
    fail(res, 500, 'Failed to update follow up');
  }
};

const deleteFollowup = async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM crm_followups WHERE id = $1 AND industry_id = $2', [req.params.id, req.industryId]);
    if (!rowCount) return fail(res, 404, 'Follow up not found');
    res.json({ success: true, message: 'Follow up deleted' });
  } catch (err) {
    console.error('deleteFollowup:', err.message);
    fail(res, 500, 'Failed to delete follow up');
  }
};

// ─────────────────────────────────────────────────────────────
// CAMPAIGNS
// ─────────────────────────────────────────────────────────────

const getCampaigns = async (req, res) => {
  try {
    await ensureCampaignCols();
    const { search = '', type = '', status = '' } = req.query;
    let query = 'SELECT * FROM crm_campaigns WHERE industry_id = $1';
    const params = [req.industryId];
    if (search) { params.push(`%${search}%`); query += ` AND (name ILIKE $${params.length} OR created_by ILIKE $${params.length})`; }
    if (type)   { params.push(type);   query += ` AND type = $${params.length}`; }
    if (status) { params.push(status); query += ` AND status = $${params.length}`; }
    query += ' ORDER BY created_at DESC';
    const { rows } = await pool.query(query, params);
    const normalized = rows.map(r => ({ ...r, by: r.created_by }));
    res.json({ success: true, campaigns: normalized });
  } catch (err) {
    console.error('getCampaigns:', err.message);
    fail(res, 500, 'Failed to fetch campaigns');
  }
};

const createCampaign = async (req, res) => {
  try {
       await ensureCampaignCols();
    const { name, type = 'Email', status = 'Draft', by, createdBy, recipients = 0, subject, body, cc } = req.body;
    if (!name) return fail(res, 400, 'Campaign name is required');
    const creator = createdBy || by || req.user?.name || req.user?.full_name || req.user?.email || null;
    const { rows } = await pool.query(
      `INSERT INTO crm_campaigns (name, type, status, created_by, recipients, subject, body, cc, industry_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [name, type, status, creator, recipients, subject || null, body || null, cc || null, req.industryId]
    );
    res.status(201).json({ success: true, message: 'Campaign created', campaign: rows[0] });
  } catch (err) {
    console.error('createCampaign:', err.message);
    fail(res, 500, 'Failed to create campaign');
  }
};

const updateCampaign = async (req, res) => {
  try {
    await ensureCampaignCols();
    const { name, type, status, createdBy, created_by, recipients, subject, body, cc } = req.body;
    const createdByVal = createdBy || created_by || null;
    const { rows } = await pool.query(
      `UPDATE crm_campaigns SET name=$1, type=$2, status=$3, created_by=$4, recipients=$5, subject=$6, body=$7, cc=$8, updated_at=NOW()
       WHERE id=$9 AND industry_id=$10 RETURNING *`,
      [name, type || 'Email', status || 'Draft', createdByVal, recipients || 0, subject || null, body || null, cc || null, req.params.id, req.industryId]
    );
    if (!rows.length) return fail(res, 404, 'Campaign not found');
    res.json({ success: true, message: 'Campaign updated', campaign: rows[0] });
  } catch (err) {
    console.error('updateCampaign:', err.message);
    fail(res, 500, 'Failed to update campaign');
  }
};

const deleteCampaign = async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM crm_campaigns WHERE id = $1 AND industry_id = $2', [req.params.id, req.industryId]);
    if (!rowCount) return fail(res, 404, 'Campaign not found');
    res.json({ success: true, message: 'Campaign deleted' });
  } catch (err) {
    console.error('deleteCampaign:', err.message);
    fail(res, 500, 'Failed to delete campaign');
  }
};
const sendCampaign = async (req, res) => {
  try {
    await ensureCampaignCols();
    const { rows: found } = await pool.query(
      'SELECT * FROM crm_campaigns WHERE id = $1 AND industry_id = $2', [req.params.id, req.industryId]);
    if (!found.length) return fail(res, 404, 'Campaign not found');
    const camp = found[0];
    if (camp.type !== 'Email') return fail(res, 400, 'Only Email campaigns can be sent from here');
    if (!camp.subject || !camp.body) return fail(res, 400, 'Add a subject and email body to this campaign first');
    if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) return fail(res, 500, 'Email is not configured on the server');

    const { stage = '', source = '' } = req.body || {};
    let q = `SELECT id, name, email FROM crm_leads
             WHERE industry_id = $1 AND email IS NOT NULL AND TRIM(email) <> ''`;
    const params = [req.industryId];
    if (stage)  { params.push(stage);  q += ` AND stage = $${params.length}`; }
    if (source) { params.push(source); q += ` AND source = $${params.length}`; }
    q += ' LIMIT 200';   // Gmail daily limit safety
    const { rows: leads } = await pool.query(q, params);
    if (!leads.length) return fail(res, 400, 'No leads with an email address match this audience');

    const fromName = process.env.EMAIL_FROM_NAME || 'Manod ERP';
    let sent = 0, failed = 0;
    for (const l of leads) {
      const fill = (s) => String(s || '').replace(/\{\{\s*name\s*\}\}/gi, l.name || 'Sir / Madam');
      try {
        await transporter.sendMail({
          from: `"${fromName}" <${process.env.EMAIL_USER}>`,
          to: l.email.trim(),
          cc: camp.cc || undefined,
          subject: fill(camp.subject),
          html: fill(camp.body),
        });
        sent++;
      } catch (e) {
        failed++;
        console.error('Campaign mail failed:', l.email, e.message);
      }
    }

    const { rows } = await pool.query(
      `UPDATE crm_campaigns SET status = 'Completed', recipients = $1, sent_count = $1,
              failed_count = $2, sent_at = NOW(), updated_at = NOW()
       WHERE id = $3 AND industry_id = $4 RETURNING *`,
      [sent, failed, req.params.id, req.industryId]
    );
    res.json({ success: true, message: `Campaign sent to ${sent} lead(s)${failed ? `, ${failed} failed` : ''}`, campaign: rows[0] });
  } catch (err) {
    console.error('sendCampaign:', err.message);
    fail(res, 500, 'Failed to send campaign');
  }
};
// ─────────────────────────────────────────────────────────────
// PROPOSALS
// ─────────────────────────────────────────────────────────────

const getProposals = async (req, res) => {
  try {
    await ensureProposalCols();
    const { search = '', status = '', sent_by = '' } = req.query;
    let query = 'SELECT * FROM crm_proposals WHERE industry_id = $1';
    const params = [req.industryId];
    if (search)  { params.push(`%${search}%`); query += ` AND (lead ILIKE $${params.length} OR subject ILIKE $${params.length} OR sent_by ILIKE $${params.length})`; }
    if (status)  { params.push(status);  query += ` AND status = $${params.length}`; }
    if (sent_by) { params.push(sent_by); query += ` AND sent_by = $${params.length}`; }
    query += ' ORDER BY created_at DESC';
    const { rows } = await pool.query(query, params);
    const normalized = rows.map(r => ({ ...r, sentBy: r.sent_by, dueDate: r.due_date }));
    res.json({ success: true, proposals: normalized });
  } catch (err) {
    console.error('getProposals:', err.message);
    fail(res, 500, 'Failed to fetch proposals');
  }
};

const createProposal = async (req, res) => {
  try {
    await ensureProposalCols();
    const { lead, subject, sentBy, value = 0, status = 'Draft', body, cc, bcc, dueDate } = req.body;
    if (!lead || !subject) return fail(res, 400, 'Lead and subject are required');
    const { rows } = await pool.query(
      `INSERT INTO crm_proposals (lead, subject, sent_by, value, status, body, cc, bcc, due_date, industry_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [lead, subject, sentBy, value, status, body || null, cc || null, bcc || null, dueDate || null, req.industryId]
    );
    await advanceLeadStage(req.industryId, lead, 'Proposal');
    res.status(201).json({ success: true, message: 'Proposal created', proposal: rows[0] });
  } catch (err) {
    console.error('createProposal:', err.message);
    fail(res, 500, 'Failed to create proposal');
  }
};

const updateProposal = async (req, res) => {
  try {
    await ensureProposalCols();
    const { lead, subject, sentBy, value, status, body, cc, bcc, dueDate } = req.body;
    const { rows } = await pool.query(
      `UPDATE crm_proposals SET lead=$1, subject=$2, sent_by=$3, value=$4, status=$5,
              body=$6, cc=$7, bcc=$8, due_date=$9, updated_at=NOW()
       WHERE id=$10 AND industry_id=$11 RETURNING *`,
      [lead, subject, sentBy, value || 0, status, body || null, cc || null, bcc || null, dueDate || null, req.params.id, req.industryId]
    );
    if (!rows.length) return fail(res, 404, 'Proposal not found');
    if (status === 'Accepted') await advanceLeadStage(req.industryId, rows[0].lead, 'Negotiation');
    else if (status === 'Sent') await advanceLeadStage(req.industryId, rows[0].lead, 'Proposal');
    res.json({ success: true, message: 'Proposal updated', proposal: rows[0] });
  } catch (err) {
    console.error('updateProposal:', err.message);
    fail(res, 500, 'Failed to update proposal');
  }
};

const deleteProposal = async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM crm_proposals WHERE id = $1 AND industry_id = $2', [req.params.id, req.industryId]);
    if (!rowCount) return fail(res, 404, 'Proposal not found');
    res.json({ success: true, message: 'Proposal deleted' });
  } catch (err) {
    console.error('deleteProposal:', err.message);
    fail(res, 500, 'Failed to delete proposal');
  }
};

// SEND PROPOSAL — emails the proposal to the lead's saved email and marks it Sent
const sendProposal = async (req, res) => {
  try {
    await ensureProposalCols();
    if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) return fail(res, 500, 'Email is not configured on the server');
    const { rows } = await pool.query('SELECT * FROM crm_proposals WHERE id=$1 AND industry_id=$2', [req.params.id, req.industryId]);
    const proposal = rows[0];
    if (!proposal) return fail(res, 404, 'Proposal not found');

    const leadResult = await pool.query(
      'SELECT email FROM crm_leads WHERE name=$1 AND industry_id=$2 LIMIT 1',
      [proposal.lead_name || proposal.lead, req.industryId]
    );
    const toEmail = leadResult.rows[0]?.email;
    if (!toEmail) {
      return fail(res, 400, "This lead has no email address saved. Add one before sending.");
    }

    await transporter.sendMail({
      from: `"Manod Technologies" <${process.env.EMAIL_USER}>`,
      to: toEmail,
      cc: proposal.cc || undefined,
      bcc: proposal.bcc || undefined,
      subject: proposal.subject,
      html: proposal.body || `<p>${String(proposal.subject || '')}</p>`,
    });

    const { rows: updated } = await pool.query(
      `UPDATE crm_proposals SET status='Sent', updated_at=NOW() WHERE id=$1 AND industry_id=$2 RETURNING *`,
      [req.params.id, req.industryId]
    );

    await advanceLeadStage(req.industryId, proposal.lead_name || proposal.lead, 'Proposal');
    res.json({ success: true, message: 'Proposal sent', proposal: updated[0] });
  } catch (err) {
    console.error('sendProposal error:', err.message);
    fail(res, 500, 'Failed to send proposal');
  }
};

// ─────────────────────────────────────────────────────────────
// TEMPLATES
// ─────────────────────────────────────────────────────────────

const getTemplates = async (req, res) => {
  try {
    const { search = '' } = req.query;
    let query = 'SELECT * FROM crm_templates WHERE industry_id = $1';
    const params = [req.industryId];
    if (search) { params.push(`%${search}%`); query += ` AND (name ILIKE $${params.length} OR subject ILIKE $${params.length})`; }
    query += ' ORDER BY created_at DESC';
    const { rows } = await pool.query(query, params);
    const normalized = rows.map(r => ({ ...r, lastUpdated: r.last_updated }));
    res.json({ success: true, templates: normalized });
  } catch (err) {
    console.error('getTemplates:', err.message);
    fail(res, 500, 'Failed to fetch templates');
  }
};

const createTemplate = async (req, res) => {
  try {
    const { name, subject, description, status = 'Active' } = req.body;
    if (!name || !subject) return fail(res, 400, 'Name and subject are required');
    const { rows } = await pool.query(
      `INSERT INTO crm_templates (name, subject, description, status, industry_id)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [name, subject, description, status, req.industryId]
    );
    res.status(201).json({ success: true, message: 'Template created', template: rows[0] });
  } catch (err) {
    console.error('createTemplate:', err.message);
    fail(res, 500, 'Failed to create template');
  }
};

const updateTemplate = async (req, res) => {
  try {
    const { name, subject, description, status } = req.body;
    const { rows } = await pool.query(
      `UPDATE crm_templates SET name=$1, subject=$2, description=$3, status=$4, last_updated=CURRENT_DATE
       WHERE id=$5 AND industry_id=$6 RETURNING *`,
      [name, subject, description, status, req.params.id, req.industryId]
    );
    if (!rows.length) return fail(res, 404, 'Template not found');
    res.json({ success: true, message: 'Template updated', template: rows[0] });
  } catch (err) {
    console.error('updateTemplate:', err.message);
    fail(res, 500, 'Failed to update template');
  }
};

const deleteTemplate = async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM crm_templates WHERE id = $1 AND industry_id = $2', [req.params.id, req.industryId]);
    if (!rowCount) return fail(res, 404, 'Template not found');
    res.json({ success: true, message: 'Template deleted' });
  } catch (err) {
    console.error('deleteTemplate:', err.message);
    fail(res, 500, 'Failed to delete template');
  }
};

// ─────────────────────────────────────────────────────────────
// CONTACT LOGINS
// ─────────────────────────────────────────────────────────────

const getContacts = async (req, res) => {
  try {
    const { search = '' } = req.query;
    let query = 'SELECT * FROM crm_contacts WHERE industry_id = $1';
    const params = [req.industryId];
    if (search) { params.push(`%${search}%`); query += ` AND (first_name ILIKE $${params.length} OR last_name ILIKE $${params.length} OR email ILIKE $${params.length})`; }
    query += ' ORDER BY created_at DESC';
    const { rows } = await pool.query(query, params);
    const normalized = rows.map(r => ({
      id: r.id, firstName: r.first_name, lastName: r.last_name,
      email: r.email, mobile: r.mobile, department: r.dept, active: r.is_active,
    }));
    res.json({ success: true, contacts: normalized });
  } catch (err) {
    console.error('getContacts:', err.message);
    fail(res, 500, 'Failed to fetch contacts');
  }
};

const createContact = async (req, res) => {
  try {
    const { firstName, lastName, email, mobile, department, active = true } = req.body;
    if (!firstName || !email) return fail(res, 400, 'First name and email are required');
    const { rows } = await pool.query(
      `INSERT INTO crm_contacts (first_name, last_name, email, mobile, dept, is_active, industry_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [firstName, lastName, email, mobile, department, active, req.industryId]
    );
    res.status(201).json({ success: true, message: 'Contact created', contact: rows[0] });
  } catch (err) {
    console.error('createContact error:', err);
    fail(res, 500, 'Failed to create contact');
  }
};

const updateContact = async (req, res) => {
  try {
    const { firstName, lastName, email, mobile, department, active } = req.body;
    const { rows } = await pool.query(
      `UPDATE crm_contacts SET first_name=$1, last_name=$2, email=$3, mobile=$4, dept=$5, is_active=$6
       WHERE id=$7 AND industry_id=$8 RETURNING *`,
      [firstName, lastName, email, mobile, department, active, req.params.id, req.industryId]
    );
    if (!rows.length) return fail(res, 404, 'Contact not found');
    res.json({ success: true, message: 'Contact updated', contact: rows[0] });
  } catch (err) {
    console.error('updateContact error:', err);
    fail(res, 500, 'Failed to update contact');
  }
};

const deleteContact = async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM crm_contacts WHERE id = $1 AND industry_id = $2', [req.params.id, req.industryId]);
    if (!rowCount) return fail(res, 404, 'Contact not found');
    res.json({ success: true, message: 'Contact deleted' });
  } catch (err) {
    console.error('deleteContact:', err.message);
    fail(res, 500, 'Failed to delete contact');
  }
};

// ─────────────────────────────────────────────────────────────
// DASHBOARD STATS
// ─────────────────────────────────────────────────────────────

const getDashboardStats = async (req, res) => {
  try {
    const [leads, followups, proposals] = await Promise.all([
      pool.query('SELECT stage, converted FROM crm_leads WHERE industry_id = $1', [req.industryId]),
      pool.query(`SELECT status, (start_time::date = CURRENT_DATE) AS is_today FROM crm_followups WHERE industry_id = $1`, [req.industryId]),
      pool.query('SELECT status, value FROM crm_proposals WHERE industry_id = $1', [req.industryId]),
    ]);

    const totalLeads     = leads.rows.length;
    const newLeads       = leads.rows.filter(r => r.stage === 'New').length;
    const conversions    = leads.rows.filter(r => r.converted).length;
    const pipelineValue  = proposals.rows.reduce((s, r) => s + Number(r.value || 0), 0);
    const todayFollowups = followups.rows.filter(r => r.is_today).length;
    const pendingProposals = proposals.rows.filter(r => r.status === 'Sent').length;

    res.json({
      success: true,
      stats: { totalLeads, newLeads, conversions, pipelineValue, todayFollowups, pendingProposals },
    });
  } catch (err) {
    console.error('getDashboardStats:', err.message);
    fail(res, 500, 'Failed to fetch CRM stats');
  }
};

module.exports = {
  // leads
  getLeads, getLeadById, createLead, updateLead, deleteLead, convertLead, updateLeadStage,
  // followups
  getFollowups, createFollowup, updateFollowup, deleteFollowup,
  // campaigns
  getCampaigns, createCampaign, updateCampaign, deleteCampaign, sendCampaign,
  // proposals
  getProposals, createProposal, updateProposal, deleteProposal, sendProposal,
  // templates
  getTemplates, createTemplate, updateTemplate, deleteTemplate,
  // contacts
  getContacts, createContact, updateContact, deleteContact,
  // dashboard
  getDashboardStats,
};