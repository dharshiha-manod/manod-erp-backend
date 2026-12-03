/**
 * ====================================================
 * PRODUCT SELLING PRICE ROUTES
 * /api/product-selling-prices
 * Industry-scoped (requireIndustry sets req.industryId)
 * ====================================================
 */

const express = require('express');
const router  = express.Router();
const authenticateToken     = require('../middleware/auth');
const requireIndustry       = require('../middleware/industry');
const { requirePermission } = require('../middleware/permission');

const {
  getPricesForProduct, setPricesForProduct, removePrice,
} = require('../controllers/productSellingPriceController');

router.get   ('/:productId',          authenticateToken, requireIndustry, requirePermission('Product','View product'), getPricesForProduct);
router.put   ('/:productId',          authenticateToken, requireIndustry, requirePermission('Product','Edit product'), setPricesForProduct);
router.delete('/:productId/:groupId', authenticateToken, requireIndustry, requirePermission('Product','Edit product'), removePrice);

module.exports = router;