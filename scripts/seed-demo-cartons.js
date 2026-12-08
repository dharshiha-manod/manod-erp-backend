// Demo data: the client's own website products (Laxmi Printograph), across their packaging segments.
// Run (Node 18+):  node seed-demo-cartons.js <API_URL> <LOGIN_TOKEN> <INDUSTRY_ID>
//   e.g. node seed-demo-cartons.js http://localhost:5000 eyJhbGci... 3
// Token = localStorage "manod_token" in the browser, Industry = localStorage "manod_active_industry_id".
// Safe to run twice: the import matches existing products by name and does not duplicate them.
const [, , API = "http://localhost:5000", TOKEN, IND] = process.argv;
if (!TOKEN || !IND) { console.error("Usage: node seed-demo-cartons.js <API_URL> <TOKEN> <INDUSTRY_ID>"); process.exit(1); }
const H = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, "X-Industry-Id": IND };
const call = async (path, method = "GET", body) => {
  const r = await fetch(`${API}/api${path}`, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `${method} ${path} → ${r.status}`);
  return j;
};
const C = (name, segment, box_style, l, w, h, colours, finishing, ups, board_spec) =>
  ({ name, unit: "Pcs", openingStock: 0, purchasePrice: 0,
     customFields: { source: "demo", segment, box_style, box_l_cm: l, box_w_cm: w, box_h_cm: h, colours, finishing, ups, board_spec } });
// Products from the client's own website (laxmiprinto.in/products collections).
// Sizes / ups / finishes are typical values for a demo - edit in Products after seeding if needed.
const rows = [
  // Garment & Textile Carton Boxes
  C("Stylora Apparel Shirt Box", "Garment & Textile", "Rigid / setup box", 40, 30, 5, "4 colour + 1 special", "Matt lamination + gold foil", 1, "350 GSM Orchid Gold"),
  C("Vestron Men's Wear Shirt Box", "Garment & Textile", "Lock-bottom carton", 38, 28, 5, "4 colour", "Gloss lamination + spot UV", 1, "350 GSM Orchid Silver Duplex Grey Back"),
  C("Kavira Ethnic Wear Box", "Garment & Textile", "Window box", 36, 26, 4, "4 colour", "Matt lamination + window patch", 1, "350 GSM Cartelumina"),
  C("Elmont Premium Shirts Box", "Garment & Textile", "Rigid / setup box", 40, 30, 5, "4 colour + 1 special", "Matt lamination + hot foil", 1, "350 GSM Orchid Gold"),
  // QSR & Takeaway
  C("Prinpac Pizza Box 12 inch", "QSR & Takeaway", "Pizza box", 30.5, 30.5, 4, "2 colour", "Water-based coating", 1, "300 GSM Duplex Grey Back"),
  C("Prinpac Burger Box", "QSR & Takeaway", "Burger / meal box", 12, 12, 8, "2 colour", "Water-based coating", 2, "300 GSM Duplex Grey Back"),
  C("Prinpac Meal Box", "QSR & Takeaway", "Burger / meal box", 22, 16, 6, "2 colour", "Water-based coating", 2, "300 GSM Duplex Grey Back"),
  C("Prinpac Popcorn Box", "QSR & Takeaway", "Tuck-end carton", 12, 8, 18, "2 colour", "Water-based coating", 2, "300 GSM Duplex Grey Back"),
  // Dairy
  C("DairyGold Butter Carton 200g", "Dairy", "Tuck-end carton", 9, 5, 5, "4 colour", "Gloss lamination", 4, "300 GSM Cartelumina"),
  C("Natrel Cheese Block Carton", "Dairy", "Tuck-end carton", 10, 6, 5, "4 colour", "Gloss lamination", 4, "300 GSM Cartelumina"),
  C("Frozzo Ice Cream Carton 500ml", "Dairy", "Tuck-end carton", 11, 8, 10, "4 colour + 1 special", "Gloss lamination + spot UV", 3, "300 GSM Cartelumina"),
  C("Gowri Pure Ghee Carton 1L", "Dairy", "Tuck-end carton", 8, 8, 17, "4 colour + 1 special", "Gloss lamination + spot UV", 2, "350 GSM Orchid Silver"),
  // Food & Spices
  C("Aroma Red Chilli Powder Carton 100g", "Food & Spices", "Tuck-end carton", 8, 4, 11, "4 colour", "Matt lamination", 6, "300 GSM Orchid Silver Duplex Grey Back"),
  C("Ahaara Masala Food Mix Carton", "Food & Spices", "Tuck-end carton", 9, 5, 12, "4 colour", "Gloss lamination", 5, "300 GSM Orchid Silver Duplex Grey Back"),
  // Electronics
  C("BrightLED Bulb Box 9W", "Electronics", "Tuck-end carton", 6.5, 6.5, 12.5, "4 colour", "Gloss lamination", 4, "300 GSM Cartelumina"),
  C("SoundMax Wireless Headphones Box", "Electronics", "Rigid / setup box", 20, 18, 8, "4 colour + 1 special", "Matt lamination + spot UV", 1, "350 GSM Orchid Gold"),
  C("PowerX Fast Charger Box", "Electronics", "Tuck-end carton", 10, 7, 4, "4 colour", "Gloss lamination", 4, "300 GSM Cartelumina"),
  // Perfume & Cosmetics
  C("Elora Eau de Parfum 50ml Box", "Perfume & Cosmetics", "Tuck-end carton", 5.5, 5.5, 14, "4 colour + 1 special", "Matt lamination + hot foil + emboss", 4, "350 GSM Orchid Gold"),
  C("Velora Perfume Box", "Perfume & Cosmetics", "Rigid / setup box", 8, 8, 16, "4 colour + 1 special", "Matt lamination + hot foil", 2, "350 GSM Orchid Gold"),
];
(async () => {
  const have = new Set(((await call("/products/units?limit=500")).units || []).flatMap(u => [u.name, u.short_name].filter(Boolean).map(s => s.toLowerCase())));
  if (!have.has("pcs")) await call("/products/units", "POST", { name: "Pcs", short_name: "Pcs", allow_decimal: false });
  const res = await call("/products/import", "POST", { rows });
  console.log(`${res.created} created, ${res.failed} failed`, res.errors?.length ? res.errors : "");
})().catch(e => { console.error("FAILED:", e.message); process.exit(1); });