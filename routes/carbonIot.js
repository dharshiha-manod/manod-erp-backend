/**
 * routes/carbonIot.js
 * IoT gateways authenticate via a machine's device_token, NOT a user
 * JWT — so this must be mounted WITHOUT requireIndustry/authenticateToken,
 * and registered in server.js BEFORE the '/api/carbon' mount so these
 * requests never reach that middleware. Mount point: /api/carbon/iot
 */
const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/carboncontroller');

// POST /api/carbon/iot/ingest
// Headers: X-Device-Token: <token>   (or body.device_token)
// Body: { quantity, resource_type, unit?, recorded_at? }
router.post('/ingest', ctrl.ingestIot);

module.exports = router;
