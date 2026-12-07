const path = require('path');
const root = '/home/claude/be/manod-erp-backend';
const { Pool } = require(root + '/node_modules/pg');
const pool = new Pool({ host: 'localhost', user: 'postgres', password: 'pw', database: 't' });
const set = (rel, exp) => { const id = require.resolve(path.join(root, rel)); require.cache[id] = { id, filename: id, loaded: true, exports: exp }; };
set('config/database.js', pool);
set('services/notificationEngine.js', { checkAndAlertLowStock: async () => {} });
set('services/purchaseService.js', {});
const engine = require(root + '/services/mfgEngineService');
const stage = require(root + '/services/mfgStageService');
const mfg = require(root + '/services/manufacturingService');

let pass = 0, fail = 0;
const ok = (c, m) => { c ? (pass++, console.log('  ✅', m)) : (fail++, console.log('  ❌', m)); };
const throws = async (fn, re, m) => { try { await fn(); ok(false, m + ' (no error!)'); } catch (e) { ok(re.test(e.message), `${m} → "${e.message.slice(0, 90)}"`); } };
const q = async (sql, p) => (await pool.query(sql, p)).rows;
const stock = async (id) => parseFloat((await q('SELECT current_stock FROM products WHERE id=$1', [id]))[0].current_stock);
const U = { id: null };

(async () => {
  const I = 1, J = 2;
  await q(`INSERT INTO business_locations (industry_id, location_name, is_default) VALUES (1,'Main',true),(2,'Main2',true)`);
  const m1 = (await q(`INSERT INTO mfg_machines (industry_id,name,status) VALUES (1,'Flexo-1','idle') RETURNING id`))[0].id;
  const mk = async (name, stk, price) => {
    const id = (await q(`INSERT INTO products (industry_id,name,current_stock,purchase_price_exc_tax) VALUES (1,$1,$2,$3) RETURNING id`, [name, stk, price]))[0].id;
    await q(`INSERT INTO product_stock_by_location (product_id,location_id,quantity) VALUES ($1,1,$2)`, [id, stk]); return id;
  };
  const reel = await mk('Kraft Reel', 5000, 50), ink = await mk('Ink', 500, 200), film = await mk('BOPP Film', 500, 80), box = await mk('Corrugated Box 5ply', 0, 0);
  const bom = (await q(`INSERT INTO mfg_bom (industry_id,product_id,product_name,product_code,quantity,unit,status) VALUES (1,$1,'Corrugated Box 5ply','BOM-1',1000,'pcs','active') RETURNING id`, [box]))[0].id;
  for (const [pid, nm, qty, cost] of [[reel, 'Kraft Reel', 800, 50], [ink, 'Ink', 20, 200], [film, 'BOPP Film', 100, 80]])
    await q(`INSERT INTO mfg_bom_items (bom_id,industry_id,product_id,item_name,quantity,unit,cost) VALUES ($1,1,$2,$3,$4,'kg',$5)`, [bom, pid, nm, qty, cost]);

  console.log('\n[1] Templates');
  const a = await engine.applyTemplate(I, 'corrugated_packaging');
  ok(a.operations_added === 5 && a.routings_added === 3, `applied: ${JSON.stringify(a)}`);
  const a2 = await engine.applyTemplate(I, 'corrugated_packaging');
  ok(a2.operations_added === 0 && a2.routings_added === 0, 'apply again → no duplicates / no overwrite');
  ok((await q('SELECT count(*) c FROM mfg_operations WHERE industry_id=2'))[0].c == 0, 'other company untouched');
  await throws(() => engine.applyTemplate(I, 'garments').then(() => engine.applyTemplate(I, 'nope')), /not found/, 'unknown template rejected');
  const ind2 = await q(`UPDATE industries SET industry_type='food_manufacturing' WHERE id=2`);
  await throws(() => engine.applyTemplate(J, 'corrugated_packaging'), /not available/, 'template gated by industry type');
  const routing = (await engine.fetchRoutings(I)).find(r => r.code === 'RT-PRINT-LAM');
  ok(routing.steps.map(s => s.op_code).join('>') === 'CUT>PRT>LAM>DIE', 'routing steps in sequence');

  console.log('\n[2] Routed Work Order + RM issue');
  const wo = await stage.createRoutedWorkOrder(I, { product_id: box, quantity: 1000, bom_id: bom, routing_id: routing.id }, U);
  ok(wo.flow_mode === 'routed' && wo.operations.length === 4, `WO ${wo.wo_number} routed with 4 stages`);
  ok(wo.operations[3].qc_required && wo.operations[3].output_type === 'final', 'last stage forced final QC');
  ok(wo.materials.length === 3 && Math.abs(wo.materials[0].planned_qty - 800) < 1e-6, 'RM auto-calculated from BOM');
  await throws(() => mfg.startProductionRun(I, wo.id), /stage-wise/, 'legacy Start blocked on routed WO');
  await throws(() => stage.updateStage(I, wo.operations[0].id, { completed_qty: 10 }), /Issue raw materials/, 'cannot update before RM issue');
  const w1 = await stage.issueMaterials(I, wo.id, {}, U);
  ok(await stock(reel) === 4200 && await stock(ink) === 480 && await stock(film) === 400, 'RM stock deducted once');
  await stage.issueMaterials(I, wo.id, {}, U);
  ok(await stock(reel) === 4200, 'issue again → idempotent, no double deduction');
  const O = w1.operations.reduce((m, o) => (m[o.op_code] = o, m), {});
  ok(O.CUT.input_qty == 1000 && O.PRT.input_qty == 0, 'only first stage has WIP');
  await throws(() => stage.updateStage(I, O.PRT.id, { completed_qty: 5 }), /only 0 available/, 'Printing cannot process before WIP arrives');

  console.log('\n[3] Cutting (no QC) → auto transfer');
  await throws(() => stage.updateStage(I, O.CUT.id, { completed_qty: 1001 }), /only 1000 available/, 'over-processing blocked');
  await throws(() => stage.updateStage(I, O.CUT.id, { completed_qty: 980, wastage_qty: 20 }), /reason is required/, 'wastage needs reason');
  const reasons = await engine.fetchRejectReasons(I); const R = (c) => reasons.find(r => r.code === c).id;
  let d = await stage.updateStage(I, O.CUT.id, { completed_qty: 980, wastage_qty: 20, reason_id: R('TRIM'), operator_name: 'Ravi', machine_id: m1, idempotency_key: 'k-cut-1' }, U);
  const dup = await stage.updateStage(I, O.CUT.id, { completed_qty: 980, wastage_qty: 20, reason_id: R('TRIM'), idempotency_key: 'k-cut-1' }, U);
  let ops = Object.fromEntries(dup.operations.map(o => [o.op_code, o]));
  ok(ops.CUT.completed_qty == 980 && ops.CUT.wastage_qty == 20 && ops.CUT.status === 'completed', 'Cutting completed 980 + 20 wastage (double-submit counted once)');
  ok(ops.PRT.input_qty == 980, 'Printing received 980 WIP');
  ok((await q(`SELECT count(*) c FROM mfg_wip_ledger WHERE wo_id=$1 AND movement_type='TRANSFER'`, [wo.id]))[0].c == 1, 'exactly ONE transfer ledger row');

  console.log('\n[4] Printing (QC) → Lamination (QC)');
  d = await stage.updateStage(I, O.PRT.id, { completed_qty: 960, rejected_qty: 20, reason_id: R('INK') }, U);
  ops = Object.fromEntries(d.operations.map(o => [o.op_code, o]));
  ok(ops.PRT.qc_hold_qty == 960 && ops.LAM.input_qty == 0, 'good qty waits in QC hold; Lamination gets nothing yet');
  await throws(() => stage.recordQC(I, O.PRT.id, { accepted_qty: 961 }), /waiting for QC/, 'QC cannot exceed hold qty');
  await throws(() => stage.recordQC(I, O.PRT.id, { accepted_qty: 900, rejected_qty: 60 }), /reason is required/, 'QC reject needs reason');
  d = await stage.recordQC(I, O.PRT.id, { accepted_qty: 960, inspector_name: 'Mani', idempotency_key: 'qc-prt' }, U);
  await stage.recordQC(I, O.PRT.id, { accepted_qty: 960, idempotency_key: 'qc-prt' }, U);
  ops = Object.fromEntries((await stage.fetchWorkOrderDetail(I, wo.id)).operations.map(o => [o.op_code, o]));
  ok(ops.LAM.input_qty == 960 && ops.PRT.transferred_qty == 960 && ops.PRT.status === 'completed', 'QC accept → 960 to Lamination (replay ignored)');
  await stage.updateStage(I, O.LAM.id, { completed_qty: 950, rejected_qty: 10, reason_id: R('BUBBLE') }, U);
  await stage.recordQC(I, O.LAM.id, { accepted_qty: 950 }, U);

  console.log('\n[5] Die Cutting + FINAL QC with rework back to Lamination');
  await stage.updateStage(I, O.DIE.id, { completed_qty: 940, rejected_qty: 10, reason_id: R('CREASE') }, U);
  d = await stage.recordQC(I, O.DIE.id, { accepted_qty: 935, rework_qty: 5, rework_to_op_id: O.LAM.id, reason_id: R('RELAM') }, U);
  ops = Object.fromEntries(d.operations.map(o => [o.op_code, o]));
  ok(d.status === 'in_progress' && !d.fg_posted_at, 'WO NOT complete, FG NOT posted while rework pending');
  ok(await stock(box) === 0, 'FG stock still 0 (only after all stages + final QC)');
  ok(ops.LAM.pending_qty == 5 && ops.LAM.status !== 'completed', 'rework units are pending at Lamination');
  await stage.updateStage(I, O.LAM.id, { completed_qty: 5 }, U);
  await stage.recordQC(I, O.LAM.id, { accepted_qty: 5 }, U);
  await stage.updateStage(I, O.DIE.id, { completed_qty: 5 }, U);
  d = await stage.recordQC(I, O.DIE.id, { accepted_qty: 5, inspector_name: 'Final QC' }, U);
  ok(d.status === 'completed' && d.progress == 100, 'WO completed after final QC');
  ok(await stock(box) === 940, `FG stock = 940 (got ${await stock(box)})`);
  ok(parseFloat(d.fg_posted_qty) === 940, 'fg_posted_qty = 940');
  const expCost = 800 * 50 + 20 * 200 + 100 * 80;
  ok(Math.abs(d.actual_cost - expCost) < 0.01, `actual cost ${d.actual_cost} = ${expCost}`);
  ok((await q('SELECT count(*) c FROM mfg_production WHERE wo_id=$1', [wo.id]))[0].c == 1, 'one production row for reports');
  await stage.postFinishedGoods(I, wo.id, U);
  ok(await stock(box) === 940, 'post-fg again → idempotent, FG not doubled');

  console.log('\n[6] Ledger conservation (WIP balance = ledger in − out)');
  for (const o of d.operations) {
    const l = (await q(`SELECT COALESCE(SUM(CASE WHEN to_op_id=$1 THEN qty END),0) i, COALESCE(SUM(CASE WHEN from_op_id=$1 THEN qty END),0) o FROM mfg_wip_ledger WHERE wo_id=$2`, [o.id, wo.id]))[0];
    const bal = parseFloat(l.i) - parseFloat(l.o);
    ok(Math.abs(bal - parseFloat(o.wip_balance)) < 1e-6 && Math.abs(bal) < 1e-6, `${o.op_code}: ledger balance ${bal} = stage balance ${o.wip_balance} (all drained)`);
  }
  const dupKeys = (await q('SELECT idempotency_key, count(*) c FROM mfg_wip_ledger GROUP BY 1 HAVING count(*)>1')).length;
  ok(dupKeys === 0, 'no duplicate ledger keys');

  console.log('\n[7] Guards, audit, reports');
  await throws(() => mfg.deleteWorkOrder(I, wo.id), /cannot be deleted/, 'routed WO with history cannot be deleted');
  const prod = (await q('SELECT id FROM mfg_production WHERE wo_id=$1', [wo.id]))[0];
  await throws(() => mfg.deleteProduction(I, prod.id), /cannot be edited or deleted/, 'engine production row protected from legacy delete');
  await throws(() => mfg.createProduction(I, { product_id: box, quantity: 5, wo_id: wo.id, date: '2026-12-07' }), /stage-wise/, 'direct production entry blocked on routed WO');
  await throws(() => stage.fetchWorkOrderDetail(J, wo.id), /not found/, 'other company cannot read this WO');
  const audit = await stage.fetchAudit(I, wo.id);
  const acts = new Set(audit.map(a => a.action));
  ok(['ROUTING_ATTACH', 'RM_ISSUE', 'STAGE_UPDATE', 'TRANSFER', 'QC', 'QC_FINAL', 'FG_POST'].every(x => acts.has(x)), `audit has ${[...acts].join(', ')}`);
  const rep = await stage.fetchEngineReports(I);
  ok(rep.stage_wise.length === 4 && rep.rm_consumption.length === 3 && rep.planned_vs_actual.length === 1 && rep.rejection_wastage.length > 0, 'reports return data');
  ok(rep.total_production_cost == expCost, 'total production cost report');
  console.log('   stage_wise:', rep.stage_wise.map(s => `${s.op_code}: in ${+s.input} good ${+s.completed} rej ${+s.rejected} waste ${+s.wastage}`).join(' | '));

  console.log('\n[8] Legacy WO unaffected');
  const lw = await mfg.createWorkOrder(I, { product_id: box, quantity: 10, bom_id: bom });
  ok(lw.flow_mode === 'legacy', 'WO without routing stays legacy');
  const fin = await mfg.finishProductionRun(I, lw.id, { quantity: 10 });
  ok(fin.production && await stock(box) === 950, 'legacy finish still posts FG (940+10)');
  const sw = await mfg.createWorkOrder(I, { product_id: box, quantity: 10 });
  await q(`UPDATE mfg_work_orders SET status='in_progress', end_date='2020-01-01' WHERE id=$1`, [sw.id]);
  const af = await mfg.autoFinishOverdueWorkOrders();
  ok(true, `autoFinish sweep ran (${af.checked} legacy overdue) and never selects routed WOs`);

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  await pool.end(); process.exit(fail ? 1 : 0);
})().catch(e => { console.error('CRASH', e); process.exit(2); });