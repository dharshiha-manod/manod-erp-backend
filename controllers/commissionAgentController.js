/**
 * ====================================================
 * SALES COMMISSION AGENT CONTROLLER
 * Full CRUD operations + Dashboard stats
 * ====================================================
 */

const pool = require('../config/database');

// ── GET ALL AGENTS (with pagination & search) ──
const getAllAgents = async (req, res) => {
  try {
    const { page = 1, limit = 25, search = '', status = '', region = '' } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const industryId = req.industryId;

    let query = `
      SELECT 
        id, name, email, phone, commission_type, commission_rate,
        status, customers_assigned AS customers, region, join_date, notes,
        created_at, updated_at
      FROM sales_commission_agents
      WHERE industry_id = $1
    `;
    const params = [industryId];

    // Search by name, email, or region
    if (search) {
      params.push(`%${search}%`);
      query += ` AND (
        LOWER(name) LIKE LOWER($${params.length})
        OR LOWER(email) LIKE LOWER($${params.length})
        OR LOWER(region) LIKE LOWER($${params.length})
      )`;
    }

    // Filter by status
    if (status) {
      params.push(status);
      query += ` AND status = $${params.length}`;
    }

    // Filter by region
    if (region) {
      params.push(region);
      query += ` AND LOWER(region) = LOWER($${params.length})`;
    }

// Count total records — reuse the exact WHERE clause already built above
// (search/status/region), just swap the SELECT list for COUNT(*).
    const whereClause = query.split('WHERE industry_id = $1')[1].split('ORDER BY')[0];
    const countQuery = `SELECT COUNT(*) as count FROM sales_commission_agents WHERE industry_id = $1${whereClause}`;
    const countResult = await pool.query(countQuery, params);
    const total = parseInt(countResult.rows[0].count);  

    // Get paginated data
    params.push(limit);
    params.push(offset);
    query += ` ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`;

    const result = await pool.query(query, params);

    // Calculate commission for each agent
    // lite=1 → plain agent list (used by Sale dropdowns): skips the per-agent commission calculation
    const agentsWithCommission = req.query.lite === '1' ? result.rows : await Promise.all(
      result.rows.map(async (agent) => {
        const commission = await calculateAgentCommission(agent.id, agent.commission_type, agent.commission_rate, industryId);
        return { ...agent, ...commission, commissionCalculated: true };
      })
    );
    res.status(200).json({
      success: true,
      total,
      page: parseInt(page),
      limit: parseInt(limit),
      pages: Math.ceil(total / parseInt(limit)),
      agents: agentsWithCommission
    });
  } catch (err) {
    console.error('❌ Get All Agents Error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch agents' });
  }
};

// ── GET SINGLE AGENT ──
const getAgentById = async (req, res) => {
  try {
    const { id } = req.params;
    const industryId = req.industryId;

    const result = await pool.query(
      `SELECT id, name, email, phone, commission_type, commission_rate,
              status, customers_assigned AS customers, region, join_date, notes,
              created_at, updated_at
       FROM sales_commission_agents WHERE id = $1 AND industry_id = $2`,
      [id, industryId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Agent not found' });
    }

    // Calculate commission
    const agent = result.rows[0];
    const commission = await calculateAgentCommission(agent.id, agent.commission_type, agent.commission_rate, industryId);

    res.status(200).json({
      success: true,
      agent: {
        ...agent,
        salesThisMonth: commission.salesThisMonth,
        totalEarned: commission.totalEarned,
        commissionCalculated: true
      }
    });
  } catch (err) {
    console.error('❌ Get Agent By ID Error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch agent' });
  }
};

// ── CREATE AGENT ──
const createAgent = async (req, res) => {
  try {
    const industryId = req.industryId;
    const {
      name, email, phone, commission_type, commission_rate,
      status, customers, region, join_date, notes
    } = req.body;

    // Validation
    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Agent name is required' });
    }
    if (!email || !email.trim()) {
      return res.status(400).json({ success: false, error: 'Email is required' });
    }
    if (!commission_type || !['Percentage', 'Fixed', 'Tiered'].includes(commission_type)) {
      return res.status(400).json({ success: false, error: 'Invalid commission type' });
    }
    if (commission_rate === undefined || commission_rate === null || commission_rate < 0) {
      return res.status(400).json({ success: false, error: 'Commission rate must be >= 0' });
    }
    if (commission_type === 'Percentage' && parseFloat(commission_rate) > 100) {
      return res.status(400).json({ success: false, error: 'Percentage commission cannot exceed 100%' });
    }

    // Check if email already exists within this industry
    const existing = await pool.query(
      'SELECT id FROM sales_commission_agents WHERE LOWER(email) = LOWER($1) AND industry_id = $2',
      [email, industryId]
    );
    if (existing.rows.length > 0) {
      return res.status(400).json({ success: false, error: 'Email already exists' });
    }

    const result = await pool.query(
      `INSERT INTO sales_commission_agents 
       (name, email, phone, commission_type, commission_rate, status, customers_assigned, region, join_date, notes, industry_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id, name, email, phone, commission_type, commission_rate, status, 
                 customers_assigned AS customers, region, join_date, notes, created_at`,
      [
        name.trim(),
        email.toLowerCase().trim(),
        phone || null,
        commission_type,
        parseFloat(commission_rate),
        status || 'Active',
        parseInt(customers) || 0,
        region || null,
        join_date || null,
        notes || null,
        industryId
      ]
    );

    console.log('✅ Agent created:', result.rows[0].email);
    res.status(201).json({
      success: true,
      message: 'Agent created successfully',
      agent: { ...result.rows[0], salesThisMonth: 0, totalEarned: 0 }
    });
  } catch (err) {
    console.error('❌ Create Agent Error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to create agent' });
  }
};

// ── UPDATE AGENT ──
const updateAgent = async (req, res) => {
  try {
    const { id } = req.params;
    const industryId = req.industryId;
    const {
      name, email, phone, commission_type, commission_rate,
      status, customers, region, join_date, notes
    } = req.body;

    // Check if agent exists
    const existing = await pool.query(
      'SELECT id FROM sales_commission_agents WHERE id = $1 AND industry_id = $2',
      [id, industryId]
    );
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Agent not found' });
    }

    // If email is being updated, check for duplicates within this industry
    if (email) {
      const emailCheck = await pool.query(
        'SELECT id FROM sales_commission_agents WHERE LOWER(email) = LOWER($1) AND id != $2 AND industry_id = $3',
        [email, id, industryId]
      );
      if (emailCheck.rows.length > 0) {
        return res.status(400).json({ success: false, error: 'Email already in use' });
      }
    }

    const result = await pool.query(
      `UPDATE sales_commission_agents
       SET name = COALESCE($1, name),
           email = COALESCE($2, email),
           phone = COALESCE($3, phone),
           commission_type = COALESCE($4, commission_type),
           commission_rate = COALESCE($5, commission_rate),
           status = COALESCE($6, status),
           customers_assigned = COALESCE($7, customers_assigned),
           region = COALESCE($8, region),
           join_date = COALESCE($9, join_date),
           notes = COALESCE($10, notes),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $11 AND industry_id = $12
       RETURNING id, name, email, phone, commission_type, commission_rate, status,
                 customers_assigned AS customers, region, join_date, notes, updated_at`,
      [
        name ? name.trim() : null,
        email ? email.toLowerCase().trim() : null,
        phone || null,
        commission_type || null,
        commission_rate !== undefined && commission_rate !== null ? parseFloat(commission_rate) : null,
        status || null,
        customers !== undefined && customers !== null ? parseInt(customers) : null,
        region || null,
        join_date || null,
        notes || null,
        id, industryId
      ]
    );

    console.log('✅ Agent updated:', result.rows[0].email);
    
    // Calculate commission for updated agent
    const agent = result.rows[0];
    const commission = await calculateAgentCommission(agent.id, agent.commission_type, agent.commission_rate, industryId);

    res.status(200).json({
      success: true,
      message: 'Agent updated successfully',
      agent: {
        ...agent,
        salesThisMonth: commission.salesThisMonth,
        totalEarned: commission.totalEarned
      }
    });
  } catch (err) {
    console.error('❌ Update Agent Error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to update agent' });
  }
};

// ── DELETE AGENT ──
// An agent that already has invoices or commission payments is NEVER hard-deleted
// (that would orphan invoices / lose payment history) — it is set to Inactive instead.
const deleteAgent = async (req, res) => {
  try {
    await ensureAgentSchema();
    const { id } = req.params;
    const industryId = req.industryId;

    const used = await pool.query(
      `SELECT
         (SELECT COUNT(*) FROM sales_invoices WHERE agent_id = $1 AND industry_id = $2) AS inv,
         (SELECT COUNT(*) FROM agent_commission_payments WHERE agent_id = $1 AND industry_id = $2) AS pay`,
      [id, industryId]
    );

    if (parseInt(used.rows[0].inv, 10) > 0 || parseInt(used.rows[0].pay, 10) > 0) {
      const soft = await pool.query(
        `UPDATE sales_commission_agents SET status = 'Inactive', updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND industry_id = $2 RETURNING id, name, email, status`,
        [id, industryId]
      );
      if (soft.rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Agent not found' });
      }
      return res.status(200).json({
        success: true,
        softDeleted: true,
        message: 'This agent has invoices / commission records, so the agent was set to Inactive instead of deleted (history is preserved).',
        agent: soft.rows[0]
      });
    }

    const result = await pool.query(
      'DELETE FROM sales_commission_agents WHERE id = $1 AND industry_id = $2 RETURNING id, name, email',
      [id, industryId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Agent not found' });
    }

    console.log('✅ Agent deleted:', result.rows[0].email);
    res.status(200).json({
      success: true,
      message: 'Agent deleted successfully',
      agent: result.rows[0]
    });
  } catch (err) {
    console.error('❌ Delete Agent Error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to delete agent' });
  }
};

// ── GET DASHBOARD STATISTICS ──
const getDashboardStats = async (req, res) => {
  try {
    const industryId = req.industryId;

    const totalResult = await pool.query(
      'SELECT COUNT(*) as count FROM sales_commission_agents WHERE industry_id = $1',
      [industryId]
    );
    const totalAgents = parseInt(totalResult.rows[0].count);

    const activeResult = await pool.query(
      "SELECT COUNT(*) as count FROM sales_commission_agents WHERE status = 'Active' AND industry_id = $1",
      [industryId]
    );
    const activeAgents = parseInt(activeResult.rows[0].count);

    // Average rate — Percentage-type agents only (Fixed stores ₹, Tiered has no single rate)
    const avgResult = await pool.query(
      `SELECT AVG(commission_rate) as avg
       FROM sales_commission_agents
       WHERE industry_id = $1 AND commission_type = 'Percentage'`,
      [industryId]
    );
    const avgCommissionRate = parseFloat(avgResult.rows[0].avg || 0).toFixed(1);

    const agentsResult = await pool.query(
      `SELECT id, commission_type, commission_rate
       FROM sales_commission_agents WHERE industry_id = $1`,
      [industryId]
    );

    let salesThisMonth = 0, totalEarned = 0, totalPaid = 0;
    for (const agent of agentsResult.rows) {
      const c = await calculateAgentCommission(agent.id, agent.commission_type, agent.commission_rate, industryId);
      salesThisMonth += c.salesThisMonth;
      totalEarned += c.totalEarned;
      totalPaid += c.paid;
    }

    res.status(200).json({
      success: true,
      stats: {
        totalAgents,
        activeAgents,
        totalSalesThisMonth: Math.round(salesThisMonth),
        averageCommissionRate: parseFloat(avgCommissionRate),
        totalEarnedByAllAgents: round2(totalEarned),
        totalPaid: round2(totalPaid),
        totalBalance: round2(totalEarned - totalPaid)
      }
    });
  } catch (err) {
    console.error('❌ Get Dashboard Stats Error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch statistics' });
  }
};
// ══════════════════════════════════════════════════════════════════
// COMMISSION ENGINE
// Rules (single source of truth — list, stats and statement all use it):
//  • Only SUBMITTED invoices linked to the agent count (Draft / Cancelled ignored)
//  • Each invoice's value is reduced by its COMPLETED sales returns
//  • Percentage → rate % of the invoice's net value
//    Fixed      → rate (₹) per invoice that still has net value
//    Tiered     → per calendar month: up to ₹1,00,000 = 2%, up to ₹5,00,000 = 4%, above = 6%
//  • Balance payable = total earned − commission payments recorded
// ══════════════════════════════════════════════════════════════════
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const tierPct = (monthNet) => (monthNet <= 100000 ? 2 : monthNet <= 500000 ? 4 : 6);
const monthKeyOf = (d) => {
  const x = new Date(d);
  if (isNaN(x)) return '0000-00';
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}`;
};

let _agentSchemaReady = false;
async function ensureAgentSchema() {
  if (_agentSchemaReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS agent_commission_payments (
      id          SERIAL PRIMARY KEY,
      industry_id INTEGER NOT NULL,
      agent_id    INTEGER NOT NULL,
      amount      NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      paid_date   DATE NOT NULL DEFAULT CURRENT_DATE,
      method      VARCHAR(30),
      note        TEXT,
      created_by  VARCHAR(255),
      created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_agent_comm_pay_agent ON agent_commission_payments(agent_id)`);
  _agentSchemaReady = true;
}

async function buildAgentLedger(agent, industryId) {
  await ensureAgentSchema();
  const rate = Number(agent.commission_rate) || 0;
  const type = agent.commission_type;

  const invRes = await pool.query(
    `SELECT si.id, si.invoice_no, si.invoice_date, si.customer, si.grand_total,
            si.paid_amount, si.payment_status,
            COALESCE(ret.returned, 0) AS returned
       FROM sales_invoices si
       LEFT JOIN (
         SELECT invoice_ref, industry_id, SUM(grand_total) AS returned
           FROM sales_returns
          WHERE doc_status = 'Completed'
          GROUP BY invoice_ref, industry_id
       ) ret ON ret.invoice_ref = si.invoice_no AND ret.industry_id = si.industry_id
      WHERE si.agent_id = $1 AND si.industry_id = $2
        AND COALESCE(si.doc_status, '') NOT IN ('Draft', 'Cancelled')
      ORDER BY si.invoice_date DESC, si.id DESC`,
    [agent.id, industryId]
  );

  const invoices = invRes.rows.map((r) => {
    const gross = Number(r.grand_total) || 0;
    const returned = Number(r.returned) || 0;
      const netVal = Math.max(gross - returned, 0);
    const paidAmt = Number(r.paid_amount) || 0;
    const customerPaid = netVal > 0 && (r.payment_status === 'Paid' || paidAmt >= netVal - 0.009);
    return {
      id: r.id,
      invoice_no: r.invoice_no,
      invoice_date: r.invoice_date,
      customer: r.customer,
      gross: round2(gross),
      returned: round2(returned),
      net: round2(netVal),
      customer_paid_amount: round2(paidAmt),
      customer_paid: customerPaid,
      month: monthKeyOf(r.invoice_date),
      commission: 0,
      payable: 0,
      pending: 0
    };
  });

  const monthNet = {};
  invoices.forEach((r) => { monthNet[r.month] = (monthNet[r.month] || 0) + r.net; });

  invoices.forEach((r) => {
    let comm = 0;
    if (type === 'Percentage') comm = (r.net * rate) / 100;
    else if (type === 'Fixed') comm = r.net > 0 ? rate : 0;
    else if (type === 'Tiered') comm = (r.net * tierPct(monthNet[r.month])) / 100;
       r.commission = round2(comm);
    r.payable = r.customer_paid ? r.commission : 0;
    r.pending = round2(r.commission - r.payable);
  });
  const payRes = await pool.query(
    `SELECT id, amount, paid_date, method, note, created_by, created_at
       FROM agent_commission_payments
      WHERE agent_id = $1 AND industry_id = $2
      ORDER BY paid_date DESC, id DESC`,
    [agent.id, industryId]
  );
  const payments = payRes.rows.map((p) => ({ ...p, amount: Number(p.amount) }));

  const nowKey = monthKeyOf(new Date());
  const thisMonth = invoices.filter((r) => r.month === nowKey);
  const totalEarned = round2(invoices.reduce((s, r) => s + r.payable, 0));
  const pendingCommission = round2(invoices.reduce((s, r) => s + r.pending, 0));
  const paid = round2(payments.reduce((s, p) => s + p.amount, 0));

  return {
    invoices,
    payments,
    summary: {
      invoiceCount: invoices.length,
      totalSales: round2(invoices.reduce((s, r) => s + r.net, 0)),
      salesThisMonth: round2(thisMonth.reduce((s, r) => s + r.net, 0)),
      earnedThisMonth: round2(thisMonth.reduce((s, r) => s + r.payable, 0)),
      totalEarned,
      pendingCommission,
      paid,
      balance: round2(totalEarned - paid)
    }
  };
}

// Keeps the original signature so getAllAgents / getAgentById / updateAgent keep working.
async function calculateAgentCommission(agentId, commissionType, commissionRate, industryId) {
  try {
    const { summary } = await buildAgentLedger(
      { id: agentId, commission_type: commissionType, commission_rate: commissionRate },
      industryId
    );
    return {
      salesThisMonth: summary.salesThisMonth,
      earnedThisMonth: summary.earnedThisMonth,
      totalSales: summary.totalSales,
      totalEarned: summary.totalEarned,
      paid: summary.paid,
      balance: summary.balance
    };
  } catch (err) {
    console.error('Error calculating commission:', err.message);
    return { salesThisMonth: 0, earnedThisMonth: 0, totalSales: 0, totalEarned: 0, paid: 0, balance: 0 };
  }
}

const AGENT_COLS = `id, name, email, phone, commission_type, commission_rate, status, region, notes, join_date, customers_assigned AS customers`;

// ── GET AGENT STATEMENT (invoices + commission + payments) ──
const getAgentStatement = async (req, res) => {
  try {
    const { id } = req.params;
    if (!/^\d+$/.test(String(id))) return res.status(400).json({ success: false, error: 'Invalid agent id' });
    const industryId = req.industryId;

    const a = await pool.query(
      `SELECT ${AGENT_COLS} FROM sales_commission_agents WHERE id = $1 AND industry_id = $2`,
      [id, industryId]
    );
    if (a.rows.length === 0) return res.status(404).json({ success: false, error: 'Agent not found' });

    const ledger = await buildAgentLedger(a.rows[0], industryId);
    res.status(200).json({ success: true, agent: a.rows[0], ...ledger });
  } catch (err) {
    console.error('❌ Agent Statement Error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to load agent statement' });
  }
};

// ── RECORD A COMMISSION PAYMENT TO THE AGENT ──
const addAgentPayment = async (req, res) => {
  try {
    const { id } = req.params;
    if (!/^\d+$/.test(String(id))) return res.status(400).json({ success: false, error: 'Invalid agent id' });
    const industryId = req.industryId;
    const { paid_date, method, note } = req.body;
    const amount = Number(req.body.amount);

    if (!isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, error: 'Enter a payment amount greater than 0' });
    }

    const a = await pool.query(
      `SELECT ${AGENT_COLS} FROM sales_commission_agents WHERE id = $1 AND industry_id = $2`,
      [id, industryId]
    );
    if (a.rows.length === 0) return res.status(404).json({ success: false, error: 'Agent not found' });

    const before = await buildAgentLedger(a.rows[0], industryId);
    if (amount > before.summary.balance + 0.009) {
      return res.status(400).json({
        success: false,
        error: `Amount exceeds the balance payable (₹${before.summary.balance.toLocaleString('en-IN')})`
      });
    }

    await pool.query(
      `INSERT INTO agent_commission_payments (industry_id, agent_id, amount, paid_date, method, note, created_by)
       VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE), $5, $6, $7)`,
      [industryId, id, round2(amount), paid_date || null, method || null, note || null, req.user?.email || null]
    );

    const after = await buildAgentLedger(a.rows[0], industryId);
    res.status(201).json({ success: true, message: 'Payment recorded', summary: after.summary, payments: after.payments });
  } catch (err) {
    console.error('❌ Add Agent Payment Error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to record payment' });
  }
};

// ── DELETE A COMMISSION PAYMENT RECORD ──
const deleteAgentPayment = async (req, res) => {
  try {
    await ensureAgentSchema();
    const { id, paymentId } = req.params;
    if (!/^\d+$/.test(String(id)) || !/^\d+$/.test(String(paymentId))) {
      return res.status(400).json({ success: false, error: 'Invalid id' });
    }
    const result = await pool.query(
      'DELETE FROM agent_commission_payments WHERE id = $1 AND agent_id = $2 AND industry_id = $3 RETURNING id',
      [paymentId, id, req.industryId]
    );
    if (result.rows.length === 0) return res.status(404).json({ success: false, error: 'Payment not found' });
    res.status(200).json({ success: true, message: 'Payment deleted' });
  } catch (err) {
    console.error('❌ Delete Agent Payment Error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to delete payment' });
  }
};

// ── RECALCULATE COMMISSION FOR ALL AGENTS ──
const recalculateCommissions = async (req, res) => {
  try {
    const industryId = req.industryId;
    const result = await pool.query(
      'SELECT id, commission_type, commission_rate FROM sales_commission_agents WHERE industry_id = $1',
      [industryId]
    );

    const updated = [];
    for (const agent of result.rows) {
      const commission = await calculateAgentCommission(agent.id, agent.commission_type, agent.commission_rate, industryId);
      updated.push({
        id: agent.id,
        ...commission
      });
    }

    console.log('✅ Commissions recalculated for all agents');
    res.status(200).json({
      success: true,
      message: 'Commissions recalculated successfully',
      data: updated
    });
  } catch (err) {
    console.error('❌ Recalculate Commissions Error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to recalculate commissions' });
  }
};

module.exports = {
  getAllAgents,
  getAgentById,
  createAgent,
  updateAgent,
  deleteAgent,
  getDashboardStats,
  recalculateCommissions,
  getAgentStatement,
  addAgentPayment,
  deleteAgentPayment
};