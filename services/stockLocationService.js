const getDefaultLocationId = async (client, industryId = null) => {
  const { rows } = industryId
    ? await client.query(
        `SELECT id FROM business_locations WHERE industry_id=$1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [industryId]
      )
    : await client.query(
        `SELECT id FROM business_locations ORDER BY is_default DESC, id ASC LIMIT 1`
      );
  if (!rows[0]) throw new Error('No business location exists. Create one in Settings before adjusting stock.');
  return rows[0].id;
};

const resolveLocationId = async (client, industryId, nameOrId) => {
  if (nameOrId !== undefined && nameOrId !== null && nameOrId !== '') {
       if (typeof nameOrId === 'number' || /^\d+$/.test(String(nameOrId))) {
      const locId = parseInt(nameOrId, 10);
      if (!industryId) return locId;
      const { rows: own } = await client.query(
        `SELECT id FROM business_locations WHERE id=$1 AND industry_id=$2`,
        [locId, industryId]
      );
      if (!own[0]) throw new Error('Selected location does not belong to the active industry.');
      return own[0].id;
    }
    // Name lookups are ALWAYS scoped to industry_id — a same-named
    // location belonging to a different industry must never match here,
    // even as a fallback. If nothing is found for this industry, fall
    // through to the industry's default location instead of leaking
    // across industries.
    const { rows } = industryId
      ? await client.query(
          `SELECT id FROM business_locations WHERE location_name=$1 AND industry_id=$2 LIMIT 1`,
          [nameOrId, industryId]
        )
      : { rows: [] };
    if (rows[0]) return rows[0].id;
  }
  return getDefaultLocationId(client, industryId);
};

const adjustStockAtLocation = async (client, productId, locationId, delta, { allowNegative = false } = {}) => {
  // If the product itself has been deleted, there's nothing to adjust —
  // inserting/updating product_stock_by_location for a non-existent
  // product_id would violate the FK constraint and abort the whole
  // transaction (this is what was breaking Stock Transfer / Purchase
  // Return deletes). Just skip the stock movement for that line.
  const productExists = await client.query(`SELECT industry_id FROM products WHERE id=$1`, [productId]);
  if (productExists.rows.length === 0) {
    console.warn(`[stockLocationService] Skipping stock adjustment — product ${productId} no longer exists`);
    return null;
  }

  const locId = locationId || await getDefaultLocationId(client, productExists.rows[0].industry_id);
  const existing = await client.query(
    `SELECT quantity FROM product_stock_by_location WHERE product_id=$1 AND location_id=$2 FOR UPDATE`,
    [productId, locId]
  );
  const current = existing.rows[0] ? parseFloat(existing.rows[0].quantity) : 0;
  const next = current + delta;
  if (!allowNegative && next < 0) {
    const { rows: locRow } = await client.query(`SELECT location_name FROM business_locations WHERE id=$1`, [locId]);
    throw new Error(`Insufficient stock at "${locRow[0]?.location_name || locId}": have ${current}, need ${-delta}`);
  }
  if (existing.rows[0]) {
    await client.query(
      `UPDATE product_stock_by_location SET quantity=$1, updated_at=NOW() WHERE product_id=$2 AND location_id=$3`,
      [next, productId, locId]
    );
  } else {
    await client.query(
      `INSERT INTO product_stock_by_location (product_id, location_id, quantity) VALUES ($1,$2,$3)`,
      [productId, locId, next]
    );
  }
  const totalRes = await client.query(
    `SELECT COALESCE(SUM(quantity),0) AS total FROM product_stock_by_location WHERE product_id=$1`,
    [productId]
  );
  await client.query(`UPDATE products SET current_stock=$1, updated_at=NOW() WHERE id=$2`, [totalRes.rows[0].total, productId]);
  return next;
};

const stockAtLocation = async (client, productId, locationId) => {
  const locId = locationId || await getDefaultLocationId(client);
  const r = await client.query(
    `SELECT COALESCE(quantity,0) AS quantity FROM product_stock_by_location WHERE product_id=$1 AND location_id=$2`,
    [productId, locId]
  );
  return r.rows[0] ? parseFloat(r.rows[0].quantity) : 0;
};

const stockByAllLocations = async (client, productId, industryId = null) => {
  // industryId is optional for backward compatibility with any other
  // caller, but every current caller passes it (see fetchStockByLocation)
  // to prevent the exact leak this comment is here to explain: without it,
  // a stock row that got attached to a location from a DIFFERENT industry
  // (legacy data, or a location that was later reassigned/renamed) would
  // silently show up here even though Settings → Business Locations and
  // every location dropdown correctly never lists it for this industry.
  const where = industryId
    ? 'WHERE psl.product_id=$1 AND bl.industry_id=$2'
    : 'WHERE psl.product_id=$1';
  const params = industryId ? [productId, industryId] : [productId];
  const r = await client.query(
    `SELECT bl.id AS location_id, bl.location_name, psl.quantity
     FROM product_stock_by_location psl
     JOIN business_locations bl ON bl.id = psl.location_id
     ${where} ORDER BY bl.location_name`,
    params
  );
  return r.rows;
};

module.exports = { adjustStockAtLocation, stockAtLocation, stockByAllLocations, resolveLocationId, getDefaultLocationId, getDefaultLocationName: getDefaultLocationId };