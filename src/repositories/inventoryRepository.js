const pool = require("../config/database");

async function getInventory() {
  const { rows } = await pool.query(
    `SELECT
       p.id AS product_id,
       p.name,
       p.slug,
       p.sku,
       p.active,
       p.stock AS product_stock,
       p.updated_at AS product_updated_at,
       COALESCE(
         json_agg(
           json_build_object(
             'id', v.id,
             'variant_name', v.variant_name,
             'size', v.size,
             'sku', v.sku,
             'stock', v.stock,
             'reserved_stock', vr.reserved_stock,
             'available_stock', GREATEST(v.stock - vr.reserved_stock, 0),
             'active', v.active,
             'low_stock_threshold', COALESCE(i.low_stock_threshold, 5),
             'updated_at', i.updated_at
           )
           ORDER BY v.display_order ASC, v.created_at ASC
         ) FILTER (WHERE v.id IS NOT NULL),
         '[]'::JSON
       ) AS variants,
       CASE
         WHEN COUNT(v.id) FILTER (WHERE v.active = TRUE) > 0
           THEN COALESCE(SUM(v.stock) FILTER (WHERE v.active = TRUE), 0)::INTEGER
         ELSE p.stock
       END AS stock,
       CASE
         WHEN COUNT(v.id) FILTER (WHERE v.active = TRUE) > 0
           THEN COALESCE(SUM(vr.reserved_stock) FILTER (WHERE v.active = TRUE), 0)::INTEGER
         ELSE COALESCE((
           SELECT SUM(ir.quantity)
           FROM inventory_reservations ir
           WHERE ir.product_id = p.id
             AND ir.variant_id IS NULL
             AND ir.status = 'RESERVED'
             AND ir.stock_deducted = FALSE
             AND ir.expires_at > NOW()
         ), 0)::INTEGER
       END AS reserved_stock,
       CASE
         WHEN COUNT(v.id) FILTER (WHERE v.active = TRUE) > 0
           THEN COALESCE(
             SUM(GREATEST(v.stock - vr.reserved_stock, 0))
               FILTER (WHERE v.active = TRUE),
             0
           )::INTEGER
         ELSE GREATEST(
           p.stock - COALESCE((
             SELECT SUM(ir.quantity)
             FROM inventory_reservations ir
             WHERE ir.product_id = p.id
               AND ir.variant_id IS NULL
               AND ir.status = 'RESERVED'
               AND ir.stock_deducted = FALSE
               AND ir.expires_at > NOW()
           ), 0),
           0
         )::INTEGER
       END AS available_stock,
       GREATEST(
         p.updated_at,
         COALESCE(MAX(i.updated_at), p.updated_at)
       ) AS updated_at
     FROM products p
     LEFT JOIN product_variants v ON v.product_id = p.id
     LEFT JOIN inventory i ON i.variant_id = v.id
     LEFT JOIN LATERAL (
       SELECT COALESCE(SUM(ir.quantity), 0)::INTEGER AS reserved_stock
       FROM inventory_reservations ir
       WHERE ir.variant_id = v.id
         AND ir.status = 'RESERVED'
         AND ir.stock_deducted = FALSE
         AND ir.expires_at > NOW()
     ) vr ON TRUE
     GROUP BY p.id, p.name, p.slug, p.sku, p.active, p.stock, p.updated_at,
              p.display_order, p.created_at
     ORDER BY p.display_order ASC, p.created_at DESC`,
  );
  return rows;
}

async function adjustStock({
  productId,
  variantId,
  type,
  quantity,
  reason,
  adminId,
}) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    let previous;
    let next;
    let transactionType;
    let change;

    if (variantId) {
      const result = await client.query(
        `SELECT p.id AS product_id, v.id AS variant_id, v.stock
         FROM product_variants v
         JOIN products p ON p.id = v.product_id
         WHERE v.id = $1 AND v.product_id = $2
         FOR NO KEY UPDATE OF v`,
        [variantId, productId],
      );
      if (!result.rows[0]) {
        await client.query("ROLLBACK");
        return { status: "not_found" };
      }
      previous = result.rows[0].stock;
      if (type === "add") next = previous + quantity;
      if (type === "remove") next = previous - quantity;
      if (type === "set") next = quantity;
      if (next < 0) {
        await client.query("ROLLBACK");
        return { status: "insufficient" };
      }
      const reservations = await client.query(
        `SELECT COALESCE(SUM(quantity), 0)::INTEGER AS reserved_quantity
         FROM inventory_reservations
         WHERE variant_id = $1 AND status = 'RESERVED'
           AND stock_deducted = FALSE AND expires_at > NOW()`,
        [variantId],
      );
      if (next < reservations.rows[0].reserved_quantity) {
        await client.query("ROLLBACK");
        return { status: "reserved" };
      }
      transactionType =
        type === "add" ? "STOCK_IN" : type === "remove" ? "STOCK_OUT" : "ADJUSTMENT";
      change = next - previous;

      await client.query(
        `UPDATE product_variants
         SET stock = $1, updated_at = NOW()
         WHERE id = $2`,
        [next, variantId],
      );
      await client.query(
        `INSERT INTO inventory (variant_id, low_stock_threshold, updated_at)
         VALUES ($1, 5, NOW())
         ON CONFLICT (variant_id)
         DO UPDATE SET updated_at = NOW()`,
        [variantId],
      );
    } else {
      const result = await client.query(
        `SELECT id, stock
         FROM products
         WHERE id = $1
         FOR NO KEY UPDATE`,
        [productId],
      );
      if (!result.rows[0]) {
        await client.query("ROLLBACK");
        return { status: "not_found" };
      }
      previous = result.rows[0].stock;
      if (type === "add") next = previous + quantity;
      if (type === "remove") next = previous - quantity;
      if (type === "set") next = quantity;
      if (next < 0) {
        await client.query("ROLLBACK");
        return { status: "insufficient" };
      }
      const reservations = await client.query(
        `SELECT COALESCE(SUM(quantity), 0)::INTEGER AS reserved_quantity
         FROM inventory_reservations
         WHERE product_id = $1 AND variant_id IS NULL
           AND status = 'RESERVED'
           AND stock_deducted = FALSE AND expires_at > NOW()`,
        [productId],
      );
      if (next < reservations.rows[0].reserved_quantity) {
        await client.query("ROLLBACK");
        return { status: "reserved" };
      }
      transactionType =
        type === "add" ? "STOCK_IN" : type === "remove" ? "STOCK_OUT" : "ADJUSTMENT";
      change = next - previous;
      await client.query(
        `UPDATE products
         SET stock = $1, updated_at = NOW()
         WHERE id = $2`,
        [next, productId],
      );
    }

    await client.query(
      `INSERT INTO inventory_transactions (
         product_id,
         variant_id,
         transaction_type,
         quantity,
         stock_before,
         stock_after,
         quantity_change,
         previous_quantity,
         new_quantity,
         note,
         created_by
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        productId,
        variantId || null,
        transactionType,
        Math.abs(change),
        previous,
        next,
        change,
        previous,
        next,
        reason || null,
        adminId,
      ],
    );

    await client.query("COMMIT");
    return {
      status: "success",
      product_id: productId,
      variant_id: variantId || null,
      previous_quantity: previous,
      quantity_change: change,
      new_quantity: next,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function getTransactions(productId = null) {
  const values = productId ? [productId] : [];
  const filter = productId
    ? "WHERE it.product_id = $1 OR it.product_id_snapshot = $1"
    : "";
  const { rows } = await pool.query(
    `SELECT
       it.id,
       COALESCE(it.product_id, it.product_id_snapshot) AS product_id,
       COALESCE(it.variant_id, it.variant_id_snapshot) AS variant_id,
       it.transaction_type,
       it.quantity,
       it.quantity_change,
       it.previous_quantity,
       it.new_quantity,
       it.stock_before,
       it.stock_after,
       it.note,
       it.created_by,
       it.created_at,
       COALESCE(p.name, it.product_name_snapshot) AS product_name,
       COALESCE(v.variant_name, it.variant_name_snapshot) AS variant_name,
       COALESCE(v.size, it.variant_size_snapshot) AS size,
       COALESCE(v.sku, it.variant_sku_snapshot) AS variant_sku,
       COALESCE(p.sku, it.product_sku_snapshot) AS product_sku,
       a.name AS created_by_name
     FROM inventory_transactions it
     LEFT JOIN products p ON p.id = it.product_id
     LEFT JOIN product_variants v ON v.id = it.variant_id
     LEFT JOIN admins a ON a.id = it.created_by
     ${filter}
     ORDER BY it.created_at DESC
     LIMIT 500`,
    values,
  );
  return rows;
}

async function setVariantThreshold(variantId, lowStockThreshold) {
  const { rows } = await pool.query(
    `INSERT INTO inventory (variant_id, low_stock_threshold, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (variant_id)
     DO UPDATE SET low_stock_threshold = EXCLUDED.low_stock_threshold,
                   updated_at = NOW()
     RETURNING variant_id, low_stock_threshold, updated_at`,
    [variantId, lowStockThreshold],
  );
  return rows[0] || null;
}

module.exports = {
  getInventory,
  adjustStock,
  getTransactions,
  setVariantThreshold,
};
