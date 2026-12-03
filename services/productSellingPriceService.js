/**
 * ====================================================
 * PRODUCT SELLING PRICE SERVICE
 * Links a product to per-group prices (Retail, Wholesale, VIP, etc.)
 * Industry-isolated: every call is scoped to the active industry.
 * ====================================================
 */

const pool = require('../config/database');

// Throws if the product does not exist in the active industry
const assertProductInIndustry = async (db, productId, industryId) => {
  const r = await db.query(
    'SELECT id FROM products WHERE id = $1 AND industry_id = $2',
    [productId, industryId]
  );
  if (r.rows.length === 0) throw new Error('Product not found');
};

// Get all group prices set for a specific product, joined with group info
const fetchPricesByProduct = async (productId, industryId) => {
  const result = await pool.query(
    `SELECT
       psp.id, psp.product_id, psp.selling_price_group_id, psp.selling_price,
       psp.created_at, psp.updated_at,
       spg.name AS group_name, spg.type AS group_type, spg.percentage AS group_percentage
     FROM product_selling_prices psp
     JOIN products p ON p.id = psp.product_id AND p.industry_id = $2
     JOIN selling_price_groups spg ON spg.id = psp.selling_price_group_id AND spg.industry_id = $2
     WHERE psp.product_id = $1
     ORDER BY spg.is_default DESC, spg.name ASC`,
    [productId, industryId]
  );
  return result.rows;
};

// Replace/insert group prices for a product (upsert per group)
const upsertPrices = async (productId, industryId, prices = []) => {
  if (!productId) throw new Error('Product ID is required');
  if (!Array.isArray(prices)) throw new Error('Prices must be an array');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await assertProductInIndustry(client, productId, industryId);

    for (const p of prices) {
      const groupId = parseInt(p.selling_price_group_id);
      const price    = parseFloat(p.selling_price);
      if (!groupId || isNaN(price)) continue;

      // The group must belong to the same industry as the product
      const g = await client.query(
        'SELECT id FROM selling_price_groups WHERE id = $1 AND industry_id = $2',
        [groupId, industryId]
      );
      if (g.rows.length === 0) throw new Error('Selling price group not found');

      await client.query(
        `INSERT INTO product_selling_prices (product_id, selling_price_group_id, selling_price, industry_id, updated_at)
         VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
         ON CONFLICT (product_id, selling_price_group_id)
         DO UPDATE SET selling_price = EXCLUDED.selling_price,
                       industry_id   = EXCLUDED.industry_id,
                       updated_at    = CURRENT_TIMESTAMP`,
        [productId, groupId, price, industryId]
      );
    }

    await client.query('COMMIT');
    return await fetchPricesByProduct(productId, industryId);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

// Remove a single group price for a product (e.g. user clears the field)
const deletePrice = async (productId, groupId, industryId) => {
  const result = await pool.query(
    `DELETE FROM product_selling_prices psp
     USING products p
     WHERE psp.product_id = p.id
       AND p.industry_id = $3
       AND psp.product_id = $1
       AND psp.selling_price_group_id = $2
     RETURNING psp.id`,
    [productId, groupId, industryId]
  );
  return result.rows[0] || null;
};

module.exports = {
  fetchPricesByProduct,
  upsertPrices,
  deletePrice,
};