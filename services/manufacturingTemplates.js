/**
 * services/manufacturingTemplates.js
 * ─────────────────────────────────────────────────────────────────
 * GLOBAL, READ-ONLY industry templates (code constants, versioned in git).
 * "Apply template" COPIES these into the active company's own tables
 * (mfg_operations / mfg_routings / mfg_reject_reasons). There is no live
 * link afterwards — the company edits its own copy freely.
 *
 * Stages are data: nothing in the engine knows the word "Printing".
 * qty unit conversion: next_stage_input = completed_qty * uom_factor
 * (e.g. Die Cutting: 1 sheet -> 2 boxes  => uom_factor 2)
 * ─────────────────────────────────────────────────────────────────
 */
const TEMPLATES = {
  // ═════════════ CORRUGATED PACKAGING (reel-based flow) ═════════════
  corrugated_packaging: {
    code: 'corrugated_packaging',
    name: 'Corrugated Packaging',
    description: 'Paper reels → Reel Cutting → Printing → Film Lamination → Die Cutting',
    allowed_industry_types: ['corrugated_packaging', 'packaging_manufacturing', 'general_manufacturing'],
    settings: { track_sizes: false, rm_issue_mode: 'at_start' },
    operations: [
      { code: 'CUT', name: 'Reel Cutting (Sheeting)', description: 'Paper reel / board cut to sheet size',
        qc_required: false, rework_allowed: false, scrap_allowed: true, output_type: 'wip', input_uom: 'sheet', output_uom: 'sheet', uom_factor: 1 },
      { code: 'PRT', name: 'Printing', description: 'Flexo / offset printing on sheets',
        qc_required: true,  rework_allowed: false, scrap_allowed: true, output_type: 'wip', input_uom: 'sheet', output_uom: 'sheet', uom_factor: 1 },
      { code: 'LAM', name: 'Film Lamination', description: 'Gloss / matt film lamination over print (optional stage)',
        qc_required: true,  rework_allowed: true,  scrap_allowed: true, output_type: 'wip', input_uom: 'sheet', output_uom: 'sheet', uom_factor: 1 },
      { code: 'DIE', name: 'Die Cutting', description: 'Die cut + crease to box shape. Set uom_factor = boxes per sheet.',
        qc_required: true,  rework_allowed: true,  scrap_allowed: true, output_type: 'final', input_uom: 'sheet', output_uom: 'box', uom_factor: 1 },
      { code: 'PCK', name: 'Bundling & Packing', description: 'Count, bundle and pack (optional stage)',
        qc_required: false, rework_allowed: false, scrap_allowed: false, output_type: 'final', input_uom: 'box', output_uom: 'box', uom_factor: 1 },
    ],
    reject_reasons: [
      { code: 'INK',      name: 'Ink smudge / colour mismatch', kind: 'reject' },
      { code: 'REGMIS',   name: 'Print registration mismatch',  kind: 'reject' },
      { code: 'BUBBLE',   name: 'Lamination bubble',            kind: 'reject' },
      { code: 'PEEL',     name: 'Film peeling',                 kind: 'reject' },
      { code: 'CRUSH',    name: 'Board crushed / flute damage', kind: 'reject' },
      { code: 'SIZE',     name: 'Wrong size / dimension',       kind: 'reject' },
      { code: 'CREASE',   name: 'Crease crack / die misalignment', kind: 'reject' },
      { code: 'MOISTURE', name: 'Moisture / wet board',         kind: 'reject' },
      { code: 'SETUP',    name: 'Machine set-up (make-ready) waste', kind: 'wastage' },
      { code: 'TRIM',     name: 'Edge trim waste',              kind: 'wastage' },
      { code: 'RELAM',    name: 'Re-lamination needed',         kind: 'rework' },
      { code: 'REDIE',    name: 'Re-die-cut needed',            kind: 'rework' },
    ],
    // Different routings per product type
    routings: [
      { code: 'RT-PRINT-LAM', name: 'Printed + Laminated Box', is_default: true,  steps: ['CUT', 'PRT', 'LAM', 'DIE'] },
      { code: 'RT-PRINT',     name: 'Printed Box (no lamination)', is_default: false, steps: ['CUT', 'PRT', 'DIE'] },
      { code: 'RT-PLAIN',     name: 'Plain Box',                 is_default: false, steps: ['CUT', 'DIE'] },
    ],
  },

  // ═════════════ PRINTING & PACKAGING (sheet-fed: board sheets → cartons) ═════════════
  printing_packaging: {
    code: 'printing_packaging',
    name: 'Printing & Packaging (Sheet-fed)',
    description: 'Board sheets → Cutting → Printing → Coating/Lamination → Die Punching → Pasting → Packing',
    allowed_industry_types: ['printing_packaging'],
    settings: { track_sizes: false, rm_issue_mode: 'at_start' },
    operations: [
      { code: 'CUT', name: 'Sheet Cutting', description: 'Board cut to job size (optional stage)',
        qc_required: false, rework_allowed: false, scrap_allowed: true, output_type: 'wip', input_uom: 'sheet', output_uom: 'sheet', uom_factor: 1 },
      { code: 'PRT', name: 'Offset Printing', description: 'Plates (CTP) + ink on sheets. Add make-ready sheets in the BOM.',
        qc_required: true,  rework_allowed: false, scrap_allowed: true, output_type: 'wip', input_uom: 'sheet', output_uom: 'sheet', uom_factor: 1 },
      { code: 'COT', name: 'Coating / UV / Lamination', description: 'Varnish, UV or film lamination (optional stage)',
        qc_required: true,  rework_allowed: true,  scrap_allowed: true, output_type: 'wip', input_uom: 'sheet', output_uom: 'sheet', uom_factor: 1 },
      { code: 'DIE', name: 'Die Punching', description: 'Die cut + crease. Set uom_factor = cartons (ups) per sheet.',
        qc_required: true,  rework_allowed: true,  scrap_allowed: true, output_type: 'wip', input_uom: 'sheet', output_uom: 'carton', uom_factor: 1 },
      { code: 'PST', name: 'Pasting / Folding', description: 'Side pasting / folding (optional stage)',
        qc_required: true,  rework_allowed: true,  scrap_allowed: true, output_type: 'wip', input_uom: 'carton', output_uom: 'carton', uom_factor: 1 },
      { code: 'PCK', name: 'Counting & Packing', description: 'Count, bundle and pack',
        qc_required: false, rework_allowed: false, scrap_allowed: false, output_type: 'final', input_uom: 'carton', output_uom: 'carton', uom_factor: 1 },
    ],
    reject_reasons: [
      { code: 'INK',      name: 'Colour mismatch / ink smudge', kind: 'reject' },
      { code: 'REGMIS',   name: 'Print registration mismatch',  kind: 'reject' },
      { code: 'DIRT',     name: 'Hickeys / dust spots',         kind: 'reject' },
      { code: 'SCUFF',    name: 'Scuffing / marking',           kind: 'reject' },
      { code: 'UVBAD',    name: 'UV / varnish defect',          kind: 'reject' },
      { code: 'BUBBLE',   name: 'Lamination bubble',            kind: 'reject' },
      { code: 'CREASE',   name: 'Crease crack / die misalignment', kind: 'reject' },
      { code: 'SIZE',     name: 'Wrong size / dimension',       kind: 'reject' },
      { code: 'SETUP',    name: 'Machine set-up (make-ready) waste', kind: 'wastage' },
      { code: 'TRIM',     name: 'Trim / gripper waste',         kind: 'wastage' },
      { code: 'REPRINT',  name: 'Re-print needed',              kind: 'rework' },
      { code: 'REDIE',    name: 'Re-punch needed',              kind: 'rework' },
    ],
    routings: [
      // Cutting first (full sheet → half sheets, or trim to size), then print etc.
      { code: 'RT-CUT-PRT-COT-DIE-PST-PCK', name: 'Cut + Printed + Coated + Pasted Carton', is_default: true,  steps: ['CUT', 'PRT', 'COT', 'DIE', 'PST', 'PCK'] },
      { code: 'RT-CUT-PRT-COT-DIE-PCK',     name: 'Cut + Printed + Coated Flat Carton',     is_default: false, steps: ['CUT', 'PRT', 'COT', 'DIE', 'PCK'] },
      { code: 'RT-CUT-PRT-DIE-PST-PCK',     name: 'Cut + Printed + Pasted Carton (no coating)', is_default: false, steps: ['CUT', 'PRT', 'DIE', 'PST', 'PCK'] },
      { code: 'RT-CUT-PRT-ONLY',            name: 'Cut + Sheet Printing Only (leaflet / label)', is_default: false, steps: ['CUT', 'PRT', 'PCK'] },
      { code: 'RT-PRT-COT-DIE-PST-PCK', name: 'Printed + Coated + Pasted Carton', is_default: false, steps: ['PRT', 'COT', 'DIE', 'PST', 'PCK'] },
      { code: 'RT-PRT-DIE-PST-PCK',     name: 'Printed + Pasted Carton (no coating)', is_default: false, steps: ['PRT', 'DIE', 'PST', 'PCK'] },
      { code: 'RT-PRT-COT-DIE-PCK',     name: 'Printed + Coated Flat Carton', is_default: false, steps: ['PRT', 'COT', 'DIE', 'PCK'] },
      { code: 'RT-PRT-ONLY',            name: 'Sheet Printing Only (leaflet / label)', is_default: false, steps: ['PRT', 'PCK'] },
    ],
  },

  // ═════════════ GARMENTS (existing industry, now stage-tracked) ═════════════
  garments: {
    code: 'garments',
    name: 'Garments',
    description: 'Cutting → Stitching → Finishing → Packing (size-wise S/M/L/XL)',
    allowed_industry_types: ['garments_manufacturing', 'textile_manufacturing', 'general_manufacturing'],
    settings: { track_sizes: true, rm_issue_mode: 'at_start' },
    operations: [
      { code: 'CUT',  name: 'Cutting',   qc_required: false, rework_allowed: false, scrap_allowed: true,  output_type: 'wip',   track_sizes: true, input_uom: 'pcs', output_uom: 'pcs', uom_factor: 1 },
      { code: 'STI',  name: 'Stitching', qc_required: false, rework_allowed: true,  scrap_allowed: true,  output_type: 'wip',   track_sizes: true, input_uom: 'pcs', output_uom: 'pcs', uom_factor: 1 },
      { code: 'FIN',  name: 'Finishing', qc_required: true,  rework_allowed: true,  scrap_allowed: true,  output_type: 'wip',   track_sizes: true, input_uom: 'pcs', output_uom: 'pcs', uom_factor: 1 },
      { code: 'PAK',  name: 'Packing',   qc_required: true,  rework_allowed: false, scrap_allowed: false, output_type: 'final', track_sizes: true, input_uom: 'pcs', output_uom: 'pcs', uom_factor: 1 },
    ],
    reject_reasons: [
      { code: 'STITCH', name: 'Stitching defect', kind: 'reject' },
      { code: 'FABRIC', name: 'Fabric defect',    kind: 'reject' },
      { code: 'MEASURE',name: 'Measurement out of tolerance', kind: 'reject' },
      { code: 'STAIN',  name: 'Stain / dirt',     kind: 'reject' },
      { code: 'FABEND', name: 'Fabric end-bit waste', kind: 'wastage' },
      { code: 'RESTITCH', name: 'Re-stitch needed', kind: 'rework' },
    ],
    routings: [
      { code: 'RT-GARMENT', name: 'Standard Garment', is_default: true, steps: ['CUT', 'STI', 'FIN', 'PAK'] },
    ],
  },

  // ═════════════ ENGINEERING COMPONENTS (simple machined-parts flow) ═════════════
  engineering_components: {
    code: 'engineering_components',
    name: 'Engineering Components (Simple)',
    description: 'Material Cutting → Machining → Surface Finishing (optional) → Inspection → Packing',
    allowed_industry_types: ['engineering_components_manufacturing'],
    settings: { track_sizes: false, rm_issue_mode: 'at_start' },
    operations: [
      { code: 'CUT', name: 'Material Cutting', description: 'Bar / rod / sheet cut to blank size',
        qc_required: false, rework_allowed: false, scrap_allowed: true,  output_type: 'wip',   input_uom: 'pcs', output_uom: 'pcs', uom_factor: 1 },
      { code: 'MAC', name: 'Machining', description: 'CNC / turning / milling / drilling - pick the machine when you log work',
        qc_required: true,  rework_allowed: true,  scrap_allowed: true,  output_type: 'wip',   input_uom: 'pcs', output_uom: 'pcs', uom_factor: 1 },
      { code: 'FIN', name: 'Surface Finishing', description: 'Deburring, heat treatment, plating (optional stage)',
        qc_required: false, rework_allowed: true,  scrap_allowed: true,  output_type: 'wip',   input_uom: 'pcs', output_uom: 'pcs', uom_factor: 1 },
      { code: 'INS', name: 'Inspection', description: 'Check dimensions against the drawing',
        qc_required: true,  rework_allowed: true,  scrap_allowed: true,  output_type: 'wip',   input_uom: 'pcs', output_uom: 'pcs', uom_factor: 1 },
      { code: 'PCK', name: 'Packing', description: 'Count and pack',
        qc_required: false, rework_allowed: false, scrap_allowed: false, output_type: 'final', input_uom: 'pcs', output_uom: 'pcs', uom_factor: 1 },
    ],
    reject_reasons: [
      { code: 'TOL',    name: 'Out of tolerance (oversize / undersize)', kind: 'reject' },
      { code: 'SURF',   name: 'Surface defect / burr',                   kind: 'reject' },
      { code: 'MATL',   name: 'Material defect',                         kind: 'reject' },
      { code: 'SETUP',  name: 'Machine set-up waste',                    kind: 'wastage' },
      { code: 'REWORK', name: 'Re-machining needed',                     kind: 'rework' },
    ],
    routings: [
      { code: 'RT-ENG-BASIC',    name: 'Machined Part',                    is_default: true,  steps: ['CUT', 'MAC', 'INS', 'PCK'] },
      { code: 'RT-ENG-FINISHED', name: 'Machined + Finished Part',         is_default: false, steps: ['CUT', 'MAC', 'FIN', 'INS', 'PCK'] },
    ],
  },
};

const listTemplates = () =>
  Object.values(TEMPLATES).map(t => ({
    code: t.code, name: t.name, description: t.description,
    allowed_industry_types: t.allowed_industry_types,
    operations: t.operations.length, routings: t.routings.length,
  }));

const getTemplate = (code) => TEMPLATES[code] ? JSON.parse(JSON.stringify(TEMPLATES[code])) : null; // deep copy: callers can never mutate the global

module.exports = { listTemplates, getTemplate };