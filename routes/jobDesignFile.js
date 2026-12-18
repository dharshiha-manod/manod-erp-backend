/**
 * routes/jobDesignFile.js
 * Public (no login header) route that serves ONE artwork file through a signed, 10-minute link.
 * Mounted in server.js BEFORE /api/manufacturing, because that mount runs requireIndustry
 * (needs an Authorization header) and a browser tab opened from a link cannot send one.
 * The signature (HMAC of design id + expiry, keyed with JWT_SECRET) is the proof.
 */
const express = require("express");
const router  = express.Router();
const jobs    = require("../services/mfgJobService");

router.get("/:designId", async (req, res) => {
  try {
    const { file, name } = await jobs.resolveDesignFile(req.params.designId, req.query.exp, req.query.sig);
    res.setHeader("Content-Disposition", `inline; filename="${String(name).replace(/[^\w.\- ]/g, "_")}"`);
    res.setHeader("Cache-Control", "private, no-store");
    res.sendFile(file, (err) => { if (err && !res.headersSent) res.status(404).json({ message: "Artwork file not found" }); });
  } catch (e) { res.status(403).json({ message: e.message }); }
});

module.exports = router;