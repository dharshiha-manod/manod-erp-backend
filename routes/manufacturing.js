/**
 * routes/manufacturing.js
 * ─────────────────────────────────────────────────────────────────
 * All Manufacturing module API endpoints.
 * Business logic now lives in services/manufacturingService.js —
 * this file is just HTTP plumbing (auth, params, error responses).
 *
 * Mount in server.js with:
 *   const manufacturingRoutes = require("./routes/manufacturing");
 *   app.use("/api/manufacturing", manufacturingRoutes);
 * ─────────────────────────────────────────────────────────────────
 */

const express           = require("express");
const router            = express.Router();
const authenticateToken = require("../middleware/auth");
const svc               = require("../services/manufacturingService");

// ─── Generic error handler ────────────────────────────────────────
const send = (res, promise) =>
  promise
    .then(r  => res.json(r))
    .catch(e => {
      console.error(e);
      // a database / system failure is a 500; a normal validation message stays 400
      const sys = typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code);
      res.status(sys ? 500 : 400).json({ message: sys ? 'Server error: ' + e.message : e.message });
    });

// NOTE: the signed artwork-file route (/jobs/design-file/:id) lives in routes/jobDesignFile.js and is mounted
// in server.js BEFORE this router, because this router runs behind requireIndustry (needs a login header).

// ─── PERMISSION GUARD (every route below) ─────────────────────────
//   read  (GET)                      → View Recipe  OR  Access Production  OR  Add/Edit Recipe
//   write                            → Access Production  OR  Add/Edit Recipe
//   approve / release / cancel job,
//   convert estimate, post FG        → Access Production only
// Admin / Super Admin roles always pass (handled inside requireAnyPermission).
const { requireAnyPermission } = require("../middleware/permission");
const P_WRITE  = [["Manufacturing", "Access Production"], ["Manufacturing", "Add Recipe"], ["Manufacturing", "Edit Recipe"]];
const P_READ   = [["Manufacturing", "View Recipe"], ...P_WRITE];
const P_STRICT = [["Manufacturing", "Access Production"]];
const STRICT_PATH = /^\/(jobs\/\d+\/(decision|release|cancel)|estimates\/\d+\/convert|engine\/work-orders\/\d+\/post-fg)$/;
router.use(authenticateToken, (req, res, next) =>
  requireAnyPermission(req.method === "GET" ? P_READ : STRICT_PATH.test(req.path) ? P_STRICT : P_WRITE)(req, res, next));

// ─── PRINTING & PACKAGING ONLY ────────────────────────────────────
// Job Orders, Estimates, Rate card, Job work, Waste, Stage plan, WIP board.
// Vera entha industry workspace-um indha APIs-a use panna mudiyaadhu.
const pool = require("../config/database");
const PRINTING_ONLY = /^\/(jobs|estimates|rate-card|engine\/(job-work|waste|op-plan-defaults|wip-board)|engine\/work-orders\/\d+\/(job-work|waste|plan))(\/|$)/;
router.use(async (req, res, next) => {
  if (!PRINTING_ONLY.test(req.path)) return next();
  try {
    const r = await pool.query("SELECT industry_type FROM industries WHERE id=$1", [req.industryId]);
    if (r.rows[0]?.industry_type === "printing_packaging") return next();
    return res.status(403).json({ message: "This feature is available only in a Printing & Packaging workspace." });
  } catch (e) {
    return res.status(500).json({ message: "Server error: " + e.message });
  }
});

// ══════════════════════════════════════════════════════════════════
// PRODUCTION PLANS
// ══════════════════════════════════════════════════════════════════
router.get("/plans",        authenticateToken, (req, res) => send(res, svc.fetchPlans(req.industryId)));
router.post("/plans",       authenticateToken, (req, res) => send(res, svc.createPlan(req.industryId, req.body)));
router.put("/plans/:id",    authenticateToken, (req, res) => send(res, svc.updatePlan(req.industryId, req.params.id, req.body)));
router.delete("/plans/:id", authenticateToken, (req, res) => send(res, svc.deletePlan(req.industryId, req.params.id)));

// ══════════════════════════════════════════════════════════════════
// BILL OF MATERIALS
// ══════════════════════════════════════════════════════════════════
router.get("/bom",        authenticateToken, (req, res) => send(res, svc.fetchBOMs(req.industryId)));
router.post("/bom",       authenticateToken, (req, res) => send(res, svc.createBOM(req.industryId, req.body)));
router.put("/bom/:id",    authenticateToken, (req, res) => send(res, svc.updateBOM(req.industryId, req.params.id, req.body)));
router.delete("/bom/:id", authenticateToken, (req, res) => send(res, svc.deleteBOM(req.industryId, req.params.id)));

// Size-wise fabric consumption (per size: how much fabric to cut one unit)
// + cutting efficiency, and the "expected quantity" calculator:
//   Available Fabric ÷ Consumption per Size × Cutting Efficiency = Expected Qty
router.get("/bom/:id/sizes",  authenticateToken, (req, res) => send(res, svc.fetchBomSizes(req.params.id, req.industryId)));
router.put("/bom/:id/sizes",  authenticateToken, (req, res) => send(res, svc.saveBomSizes(req.industryId, req.params.id, req.body)));
router.post("/bom/:id/calculate", authenticateToken, (req, res) => send(res, svc.calculateExpectedQuantity(req.industryId, req.params.id, req.body)));

// ══════════════════════════════════════════════════════════════════
// WORK ORDERS
// ══════════════════════════════════════════════════════════════════
router.get("/work-orders",        authenticateToken, (req, res) => send(res, svc.fetchWorkOrders(req.industryId)));
router.post("/work-orders",       authenticateToken, (req, res) => send(res, svc.createWorkOrder(req.industryId, req.body)));
router.put("/work-orders/:id",    authenticateToken, (req, res) => send(res, svc.updateWorkOrder(req.industryId, req.params.id, req.body)));
router.delete("/work-orders/:id", authenticateToken, (req, res) => send(res, svc.deleteWorkOrder(req.industryId, req.params.id)));

// Start/finish a production run tied to a Work Order — flips machine/resource
// status Idle → Running on start, Running → Idle on finish (your required flow)
router.post("/work-orders/:id/start",  authenticateToken, (req, res) => send(res, svc.startProductionRun(req.industryId, req.params.id)));
router.post("/work-orders/:id/finish", authenticateToken, (req, res) => send(res, svc.finishProductionRun(req.industryId, req.params.id, req.body)));

// Purchases module integration: check this WO's BOM against real stock and
// auto-raise Purchase Order(s) (via purchaseService.createPurchase) for any
// shortfall, grouped by each component's default supplier.
router.post("/work-orders/:id/create-po", authenticateToken, (req, res) => {
  const userId = req.user?.id || req.user?.userId || null;
  send(res, svc.createPurchaseOrderFromShortfall(req.industryId, req.params.id, userId));
});

// ══════════════════════════════════════════════════════════════════
// PRODUCTION RUNS — saving/editing/deleting these moves stock
// ══════════════════════════════════════════════════════════════════
router.get("/production",        authenticateToken, (req, res) => send(res, svc.fetchProduction(req.industryId)));
router.post("/production",       authenticateToken, (req, res) => send(res, svc.createProduction(req.industryId, req.body)));
router.put("/production/:id",    authenticateToken, (req, res) => send(res, svc.updateProduction(req.industryId, req.params.id, req.body)));
router.delete("/production/:id", authenticateToken, (req, res) => send(res, svc.deleteProduction(req.industryId, req.params.id)));

// ══════════════════════════════════════════════════════════════════
// RESOURCES
// ══════════════════════════════════════════════════════════════════
router.get("/resources",        authenticateToken, (req, res) => send(res, svc.fetchResources(req.industryId)));
router.post("/resources",       authenticateToken, (req, res) => send(res, svc.createResource(req.industryId, req.body)));
router.put("/resources/:id",    authenticateToken, (req, res) => send(res, svc.updateResource(req.industryId, req.params.id, req.body)));
router.delete("/resources/:id", authenticateToken, (req, res) => send(res, svc.deleteResource(req.industryId, req.params.id)));

// ══════════════════════════════════════════════════════════════════
// MACHINES
// ══════════════════════════════════════════════════════════════════
router.get("/machines",        authenticateToken, (req, res) => send(res, svc.fetchMachines(req.industryId)));
router.post("/machines",       authenticateToken, (req, res) => send(res, svc.createMachine(req.industryId, req.body)));
router.put("/machines/:id",    authenticateToken, (req, res) => send(res, svc.updateMachine(req.industryId, req.params.id, req.body)));
router.delete("/machines/:id", authenticateToken, (req, res) => send(res, svc.deleteMachine(req.industryId, req.params.id)));

// Fleet-wide OEE (must be registered BEFORE /machines/:id/detail-style routes
// only matters if paths collide — these don't, but keep fleet route grouped here)
router.get("/machines/oee", authenticateToken, (req, res) =>
  send(res, svc.fetchFleetOEE(req.industryId, req.query.from, req.query.to)));

// Full machine profile (specs + logs + documents + maintenance + related QC)
router.get("/machines/:id/detail", authenticateToken, (req, res) =>
  send(res, svc.fetchMachineDetail(req.industryId, req.params.id)));

// Per-machine OEE for a date range
router.get("/machines/:id/oee", authenticateToken, (req, res) =>
  send(res, svc.fetchMachineOEE(req.industryId, req.params.id, req.query.from, req.query.to)));

// Machine logs (running/idle/downtime/maintenance events)
router.get("/machines/:id/logs",     authenticateToken, (req, res) => send(res, svc.fetchMachineLogs(req.industryId, req.params.id)));
router.post("/machines/:id/logs",    authenticateToken, (req, res) => send(res, svc.createMachineLog(req.industryId, req.params.id, req.body)));
router.put("/machines/logs/:id",     authenticateToken, (req, res) => send(res, svc.updateMachineLog(req.industryId, req.params.id, req.body)));
router.delete("/machines/logs/:id",  authenticateToken, (req, res) => send(res, svc.deleteMachineLog(req.industryId, req.params.id)));

// Machine documents
router.get("/machines/:id/documents",    authenticateToken, (req, res) => send(res, svc.fetchMachineDocuments(req.industryId, req.params.id)));
router.post("/machines/:id/documents",   authenticateToken, (req, res) => send(res, svc.createMachineDocument(req.industryId, req.params.id, req.body)));
router.delete("/machines/documents/:id", authenticateToken, (req, res) => send(res, svc.deleteMachineDocument(req.industryId, req.params.id)));


// ══════════════════════════════════════════════════════════════════
// QUALITY CHECKS
// ══════════════════════════════════════════════════════════════════
router.get("/quality-checks",        authenticateToken, (req, res) => send(res, svc.fetchQualityChecks(req.industryId)));
router.post("/quality-checks",       authenticateToken, (req, res) => send(res, svc.createQualityCheck(req.industryId, req.body)));
router.put("/quality-checks/:id",    authenticateToken, (req, res) => send(res, svc.updateQualityCheck(req.industryId, req.params.id, req.body)));
router.delete("/quality-checks/:id", authenticateToken, (req, res) => send(res, svc.deleteQualityCheck(req.industryId, req.params.id)));

// ══════════════════════════════════════════════════════════════════
// MAINTENANCE
// ══════════════════════════════════════════════════════════════════
router.get("/maintenance",        authenticateToken, (req, res) => send(res, svc.fetchMaintenance(req.industryId)));
router.post("/maintenance",       authenticateToken, (req, res) => send(res, svc.createMaintenance(req.industryId, req.body)));
router.put("/maintenance/:id",    authenticateToken, (req, res) => send(res, svc.updateMaintenance(req.industryId, req.params.id, req.body)));
router.delete("/maintenance/:id", authenticateToken, (req, res) => send(res, svc.deleteMaintenance(req.industryId, req.params.id)));

// ══════════════════════════════════════════════════════════════════
// SCHEDULE
// ══════════════════════════════════════════════════════════════════
router.get("/schedule",        authenticateToken, (req, res) => send(res, svc.fetchSchedule(req.industryId)));
router.post("/schedule",       authenticateToken, (req, res) => send(res, svc.createSchedule(req.industryId, req.body)));
router.put("/schedule/:id",    authenticateToken, (req, res) => send(res, svc.updateSchedule(req.industryId, req.params.id, req.body)));
router.delete("/schedule/:id", authenticateToken, (req, res) => send(res, svc.deleteSchedule(req.industryId, req.params.id)));

// ══════════════════════════════════════════════════════════════════
// REPORTS — Summary for Production Reports tab
// ══════════════════════════════════════════════════════════════════
router.get("/reports/summary", authenticateToken, (req, res) =>
  send(res, svc.fetchReportsSummary(req.industryId, req.query.from, req.query.to)));
router.get("/reports/cost-variance", authenticateToken, (req, res) =>
  send(res, svc.fetchCostVariance(req.industryId, req.query.from, req.query.to))
);

// ══════════════════════════════════════════════════════════════════
// MANUFACTURING ENGINE — masters (operations, routings, reasons, templates)
// Additive: nothing above this line was changed.
// ══════════════════════════════════════════════════════════════════
const engine = require("../services/mfgEngineService");

router.get("/engine/settings",          authenticateToken, (req, res) => send(res, engine.fetchSettings(req.industryId)));

router.get("/engine/templates",         authenticateToken, (req, res) => send(res, engine.fetchTemplates(req.industryId)));
router.post("/engine/templates/:code/apply", authenticateToken, (req, res) => send(res, engine.applyTemplate(req.industryId, req.params.code)));

router.get("/engine/operations",        authenticateToken, (req, res) => send(res, engine.fetchOperations(req.industryId)));
router.post("/engine/operations",       authenticateToken, (req, res) => send(res, engine.createOperation(req.industryId, req.body)));
router.put("/engine/operations/:id",    authenticateToken, (req, res) => send(res, engine.updateOperation(req.industryId, req.params.id, req.body)));
router.delete("/engine/operations/:id", authenticateToken, (req, res) => send(res, engine.deleteOperation(req.industryId, req.params.id)));

router.get("/engine/reject-reasons",        authenticateToken, (req, res) => send(res, engine.fetchRejectReasons(req.industryId)));
router.post("/engine/reject-reasons",       authenticateToken, (req, res) => send(res, engine.createRejectReason(req.industryId, req.body)));
router.delete("/engine/reject-reasons/:id", authenticateToken, (req, res) => send(res, engine.deleteRejectReason(req.industryId, req.params.id)));

router.get("/engine/routings",        authenticateToken, (req, res) => send(res, engine.fetchRoutings(req.industryId)));
router.get("/engine/routings/:id",    authenticateToken, (req, res) => send(res, engine.fetchRoutingById(req.industryId, req.params.id)));
router.post("/engine/routings",       authenticateToken, (req, res) => send(res, engine.createRouting(req.industryId, req.body)));
router.put("/engine/routings/:id",    authenticateToken, (req, res) => send(res, engine.updateRouting(req.industryId, req.params.id, req.body)));
router.delete("/engine/routings/:id", authenticateToken, (req, res) => send(res, engine.deleteRouting(req.industryId, req.params.id)));

// ── Routed Work Orders: stages, WIP, QC, FG posting, audit, reports ──
const stage = require("../services/mfgStageService");
const _u = (req) => ({ id: req.user?.id || req.user?.userId || null });

router.post("/engine/work-orders",                    authenticateToken, (req, res) => send(res, stage.createRoutedWorkOrder(req.industryId, req.body, _u(req))));
router.get("/engine/work-orders/:id",                 authenticateToken, (req, res) => send(res, stage.fetchWorkOrderDetail(req.industryId, req.params.id)));
router.post("/engine/work-orders/:id/attach-routing", authenticateToken, (req, res) => send(res, stage.attachRouting(req.industryId, req.params.id, req.body, _u(req))));

// Job work (outsourced process charges) — Printing & Packaging
const jobWork = require("../services/printing/jobWorkService");
router.post("/engine/work-orders/:id/job-work", authenticateToken, (req, res) =>
  send(res, jobWork.add(req.industryId, req.params.id, req.body, _u(req)).then(() => stage.fetchWorkOrderDetail(req.industryId, req.params.id))));
router.post("/engine/job-work/:jid/received", authenticateToken, (req, res) =>
  send(res, jobWork.markReceived(req.industryId, req.params.jid, req.body).then(woId => stage.fetchWorkOrderDetail(req.industryId, woId))));
router.delete("/engine/job-work/:jid", authenticateToken, (req, res) =>
  send(res, jobWork.remove(req.industryId, req.params.jid).then(woId => stage.fetchWorkOrderDetail(req.industryId, woId))));

// Waste paper / trim recovery — Printing & Packaging
const wasteSvc = require("../services/printing/wasteService");
router.post("/engine/work-orders/:id/waste", authenticateToken, (req, res) =>
  send(res, wasteSvc.add(req.industryId, req.params.id, req.body, _u(req)).then(() => stage.fetchWorkOrderDetail(req.industryId, req.params.id))));
router.delete("/engine/waste/:wid", authenticateToken, (req, res) =>
  send(res, wasteSvc.remove(req.industryId, req.params.wid).then(woId => stage.fetchWorkOrderDetail(req.industryId, woId))));
router.post("/engine/work-orders/:id/issue-materials",authenticateToken, (req, res) => send(res, stage.issueMaterials(req.industryId, req.params.id, req.body, _u(req))));
router.post("/engine/work-orders/:id/return-material",authenticateToken, (req, res) => send(res, stage.returnMaterial(req.industryId, req.params.id, req.body, _u(req))));
router.post("/engine/work-orders/:id/return-unused",  authenticateToken, (req, res) => send(res, stage.returnUnused(req.industryId, req.params.id, req.body, _u(req))));
router.post("/engine/work-orders/:id/post-fg",        authenticateToken, (req, res) => send(res, stage.postFinishedGoods(req.industryId, req.params.id, _u(req))));
router.get("/engine/work-orders/:id/audit",           authenticateToken, (req, res) => send(res, stage.fetchAudit(req.industryId, req.params.id)));
router.get("/engine/work-orders/:id/ledger",          authenticateToken, (req, res) => send(res, stage.fetchLedger(req.industryId, req.params.id)));

router.post("/engine/wo-operations/:opId/start",  authenticateToken, (req, res) => send(res, stage.startStage(req.industryId, req.params.opId, req.body, _u(req))));
router.post("/engine/wo-operations/:opId/update", authenticateToken, (req, res) => send(res, stage.updateStage(req.industryId, req.params.opId, req.body, _u(req))));
router.post("/engine/wo-operations/:opId/qc",     authenticateToken, (req, res) => send(res, stage.recordQC(req.industryId, req.params.opId, req.body, _u(req))));
router.get("/engine/wo-operations/:opId/logs",    authenticateToken, (req, res) => send(res, stage.fetchStageLogs(req.industryId, req.params.opId)));

router.get("/engine/wip-board", authenticateToken, (req, res) => send(res, stage.fetchWipBoard(req.industryId)));
router.get("/engine/reports",   authenticateToken, (req, res) => send(res, stage.fetchEngineReports(req.industryId, req.query.from, req.query.to)));

// ══════════════════════════════════════════════════════════════════
// JOB ORDERS + DESIGN APPROVAL (Printing & Packaging)
// ══════════════════════════════════════════════════════════════════
const jobs   = require("../services/mfgJobService");
const path   = require("path");
const fs     = require("fs");
const multer = require("multer");

const JOB_UPLOAD_DIR = path.join(__dirname, "..", "uploads", "job-designs");
fs.mkdirSync(JOB_UPLOAD_DIR, { recursive: true });
const jobUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, JOB_UPLOAD_DIR),
    filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, "_")}`),
  }),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) =>
    /\.(pdf|png|jpe?g|webp|ai|psd|cdr|eps)$/i.test(file.originalname)
      ? cb(null, true) : cb(new Error("Allowed files: PDF, PNG, JPG, WEBP, AI, PSD, CDR, EPS")),
});

router.get("/jobs",               authenticateToken, (req, res) => send(res, jobs.fetchJobs(req.industryId)));
router.post("/jobs/plan",         authenticateToken, (req, res) => send(res, jobs.plan(req.industryId, req.body)));
router.get("/jobs/:id",           authenticateToken, (req, res) => send(res, jobs.fetchJobDetail(req.industryId, req.params.id)));
router.post("/jobs",              authenticateToken, (req, res) => send(res, jobs.createJob(req.industryId, req.body, _u(req))));
router.put("/jobs/:id",           authenticateToken, (req, res) => send(res, jobs.updateJob(req.industryId, req.params.id, req.body, _u(req))));
router.post("/jobs/:id/cancel",   authenticateToken, (req, res) => send(res, jobs.cancelJob(req.industryId, req.params.id, req.body, _u(req))));
router.post("/jobs/:id/send",     authenticateToken, (req, res) => send(res, jobs.sendForApproval(req.industryId, req.params.id, _u(req))));
router.post("/jobs/:id/decision", authenticateToken, (req, res) => send(res, jobs.decideDesign(req.industryId, req.params.id, req.body, _u(req))));
router.post("/jobs/:id/release",  authenticateToken, (req, res) => send(res, jobs.release(req.industryId, req.params.id, req.body, _u(req))));

// Signed 10-minute link to open one artwork file (login + permission + same workspace)
router.get("/jobs/designs/:designId/link", (req, res) => send(res, jobs.designLink(req.industryId, req.params.designId)));

// ══════════════════════════════════════════════════════════════════
// COSTING / ESTIMATE  (per-carton rate)  +  RATE CARD
// ══════════════════════════════════════════════════════════════════
const est = require("../services/mfgEstimateService");
router.get("/estimates",             (req, res) => send(res, est.fetchEstimates(req.industryId)));
router.post("/estimates/calc",       (req, res) => send(res, est.preview(req.industryId, req.body)));
router.get("/estimates/:id",         (req, res) => send(res, est.fetchEstimate(req.industryId, req.params.id)));
router.post("/estimates",            (req, res) => send(res, est.createEstimate(req.industryId, req.body, _u(req))));
router.put("/estimates/:id",         (req, res) => send(res, est.updateEstimate(req.industryId, req.params.id, req.body, _u(req))));
router.delete("/estimates/:id",      (req, res) => send(res, est.deleteEstimate(req.industryId, req.params.id)));
router.post("/estimates/:id/status", (req, res) => send(res, est.setStatus(req.industryId, req.params.id, req.body?.status)));
router.post("/estimates/:id/convert",(req, res) => send(res, est.convertToJob(req.industryId, req.params.id, req.body, _u(req))));
router.get("/rate-card",             (req, res) => send(res, est.fetchRateCard(req.industryId)));
router.post("/rate-card",            (req, res) => send(res, est.saveRate(req.industryId, req.body)));
router.delete("/rate-card/:id",      (req, res) => send(res, est.deleteRate(req.industryId, req.params.id)));

// New design version (multipart: file + notes)
router.post("/jobs/:id/designs", authenticateToken, (req, res) => {
  jobUpload.single("file")(req, res, (err) => {
    if (err) return res.status(400).json({ message: err.message });
    send(res, jobs.addDesign(req.industryId, req.params.id, {
      file_name: req.file ? req.file.originalname : null,
      file_url:  req.file ? `/uploads/job-designs/${req.file.filename}` : null,
      notes:     req.body?.notes,
    }, _u(req)));
  });
});

// ═════════════════════════════════════════════════════════════════
// STAGE TIME + WASTAGE PLAN (Printing & Packaging)
// ═════════════════════════════════════════════════════════════════
const stagePlan = require("../services/mfgPlanService");
router.get("/engine/op-plan-defaults",           authenticateToken, (req, res) => send(res, stagePlan.fetchDefaults(req.industryId)));
router.put("/engine/op-plan-defaults",           authenticateToken, (req, res) => send(res, stagePlan.saveDefaults(req.industryId, req.body?.rows)));
router.get("/engine/work-orders/:id/plan",       authenticateToken, (req, res) => send(res, stagePlan.fetchPlanView(req.industryId, req.params.id)));
router.post("/engine/work-orders/:id/plan/rebuild", authenticateToken, (req, res) => send(res, stagePlan.buildPlan(req.industryId, req.params.id)));

module.exports = router;