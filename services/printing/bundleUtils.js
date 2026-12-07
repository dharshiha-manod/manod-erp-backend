// Printing & Packaging only. Pure helpers: no DB, no industry logic.
// Bundle <-> Sheets <-> Kg conversion for board/paper stock.

const PACK_TYPES = {
  PKT: 100,        // Pkt
  GRS_100: 100,    // Grs of 100
  GRS_144: 144,    // Grs of 144
};

// Weight of ONE sheet in kg. Size in cm, GSM in g/m2.
// Example: 58.5 x 91 cm, 350 GSM => 0.1863 kg
function sheetWeightKg(lengthCm, widthCm, gsm) {
  const l = Number(lengthCm);
  const w = Number(widthCm);
  const g = Number(gsm);
  if (!(l > 0) || !(w > 0) || !(g > 0)) return 0;
  return ((l * w) / 10000) * g / 1000;
}

// Sheets per bundle from pack type, or from a name like "(72 Sheets Pkg)" / "(250 Sheet Pkg)".
// An explicit sheets-per-bundle in the name wins over the pack type.
function sheetsPerBundle(packType, productName) {
  const m = String(productName || '').match(/\((\d+)\s*sheets?\s*pkg\)/i);
  if (m) return Number(m[1]);
  return PACK_TYPES[packType] || 0;
}

// 10 bundles + 94 loose => total sheets
function bundlesToSheets(bundles, looseSheets, perBundle) {
  return Math.round(Number(bundles || 0) * perBundle + Number(looseSheets || 0));
}

// Total sheets => { bundles, loose, label }  e.g. "10 bundle + 94 loose sheets"
function sheetsToBundles(totalSheets, perBundle) {
  const total = Math.max(0, Math.round(Number(totalSheets) || 0));
  if (!(perBundle > 0)) return { bundles: 0, loose: total, label: `${total} loose sheets` };
  const bundles = Math.floor(total / perBundle);
  const loose = total % perBundle;
  const parts = [];
  if (bundles) parts.push(`${bundles} bundle`);
  if (loose) parts.push(`${loose} loose sheets`);
  return { bundles, loose, label: parts.join(' + ') || '0 sheets' };
}

function sheetsToKg(totalSheets, lengthCm, widthCm, gsm) {
  return Number((totalSheets * sheetWeightKg(lengthCm, widthCm, gsm)).toFixed(3));
}

function kgToSheets(kg, lengthCm, widthCm, gsm) {
  const w = sheetWeightKg(lengthCm, widthCm, gsm);
  return w > 0 ? Math.round(Number(kg) / w) : 0;
}

// Checks Tally's declared kg per bundle against the computed one.
// Use this to catch wrong size in a master (e.g. Sripathi Nano Deluxe).
function checkBundleKg({ declaredKg, perBundle, lengthCm, widthCm, gsm, tolerancePct = 3 }) {
  const expectedKg = perBundle * sheetWeightKg(lengthCm, widthCm, gsm);
  const diffPct = expectedKg > 0 ? (Math.abs(declaredKg - expectedKg) / expectedKg) * 100 : 100;
  return {
    expectedKg: Number(expectedKg.toFixed(3)),
    diffPct: Number(diffPct.toFixed(2)),
    ok: diffPct <= tolerancePct,
  };
}

// One call for the UI/API: give any one unit, get all three back.
// input: { unit: 'bundle' | 'sheet' | 'kg', bundles, loose, sheets, kg }
function convertStock(input, spec) {
  const { lengthCm, widthCm, gsm, perBundle } = spec;
  let totalSheets = 0;
  if (input.unit === 'bundle') totalSheets = bundlesToSheets(input.bundles, input.loose, perBundle);
  else if (input.unit === 'sheet') totalSheets = Math.round(Number(input.sheets) || 0);
  else if (input.unit === 'kg') totalSheets = kgToSheets(input.kg, lengthCm, widthCm, gsm);

  const split = sheetsToBundles(totalSheets, perBundle);
  return {
    sheets: totalSheets,
    bundles: split.bundles,
    loose: split.loose,
    label: split.label,
    kg: sheetsToKg(totalSheets, lengthCm, widthCm, gsm),
  };
}

module.exports = {
  PACK_TYPES,
  sheetWeightKg,
  sheetsPerBundle,
  bundlesToSheets,
  sheetsToBundles,
  sheetsToKg,
  kgToSheets,
  checkBundleKg,
  convertStock,
};