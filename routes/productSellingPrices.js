const express = require('express');
const router = express.Router();
const authenticateToken = require('../middleware/auth');
const requireIndustry = require('../middleware/industry');
const pool = require('../config/database');

// GET all selling-price-group prices for one product (industry-scoped)
router.get('/:productId', authenticateToken, requireIndustry, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT psp.product_id, psp.selling_price_group_id, psp.selling_price
       FROM product_selling_prices psp
       JOIN products p ON p.id = psp.product_id AND p.industry_id = $2
       WHERE psp.product_id = $1`,
      [req.params.productId, req.industryId]
    );
    res.status(200).json({ success: true, prices: result.rows });
  } catch (err) {
    console.error('❌ Get Product Selling Prices Error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch product selling prices' });
  }
});

module.exports = router;