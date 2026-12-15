const pool = require("../config/database");

function formatCoupon(row) {
  if (!row) return null;
  return {
    ...row,
    status: row.active
      ? row.end_date && new Date(row.end_date) < new Date()
        ? "Expired"
        : row.start_date && new Date(row.start_date) > new Date()
          ? "Scheduled"
          : "Active"
      : "Inactive",
  };
}

async function listCoupons({ search = "", status = "" } = {}) {
  const where = [];
  const values = [];
  if (search) {
    values.push(`%${search.toUpperCase()}%`);
    where.push(`UPPER(c.code) LIKE $${values.length}`);
  }
  if (status) {
    if (status === "active") where.push("c.active = TRUE AND (c.start_date IS NULL OR c.start_date <= NOW()) AND (c.end_date IS NULL OR c.end_date >= NOW())");
    if (status === "inactive") where.push("c.active = FALSE");
    if (status === "expired") where.push("c.end_date IS NOT NULL AND c.end_date < NOW()");
    if (status === "scheduled") where.push("c.active = TRUE AND c.start_date IS NOT NULL AND c.start_date > NOW()");
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const { rows } = await pool.query(
    `SELECT c.*,
            COUNT(cu.id) FILTER (WHERE cu.status = 'REDEEMED')::INTEGER AS successful_uses,
            COALESCE(SUM(cu.discount_amount) FILTER (WHERE cu.status = 'REDEEMED'), 0)::NUMERIC(12,2) AS discount_amount,
            COUNT(DISTINCT cu.order_id) FILTER (WHERE cu.status = 'REDEEMED')::INTEGER AS associated_orders
     FROM coupons c
     LEFT JOIN coupon_usage cu ON cu.coupon_id = c.id
     ${whereSql}
     GROUP BY c.id
     ORDER BY c.created_at DESC`,
    values,
  );
  return rows.map(formatCoupon);
}

async function getCouponById(id) {
  const { rows } = await pool.query(
    `SELECT c.*,
            COALESCE((
              SELECT json_agg(cc.category_id)
              FROM coupon_categories cc
              WHERE cc.coupon_id = c.id
            ), '[]'::JSON) AS categories,
            COALESCE((
              SELECT json_agg(cs.subcategory_id)
              FROM coupon_subcategories cs
              WHERE cs.coupon_id = c.id
            ), '[]'::JSON) AS subcategories,
            COALESCE((
              SELECT json_agg(cp.product_id)
              FROM coupon_products cp
              WHERE cp.coupon_id = c.id
            ), '[]'::JSON) AS products
     FROM coupons c
     WHERE c.id = $1
     LIMIT 1`,
    [id],
  );
  if (!rows[0]) return null;
  return {
    ...formatCoupon(rows[0]),
  };
}

async function getCouponStats(id) {
  const { rows } = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE cu.status = 'REDEEMED')::INTEGER AS successful_uses,
       COALESCE(SUM(cu.discount_amount) FILTER (WHERE cu.status = 'REDEEMED'), 0)::NUMERIC(12,2) AS discount_amount,
       COUNT(DISTINCT cu.order_id) FILTER (WHERE cu.status = 'REDEEMED')::INTEGER AS associated_orders,
       COALESCE(json_agg(
         json_build_object(
           'order_id', cu.order_id,
           'customer_id', cu.user_id,
           'discount_amount', cu.discount_amount,
           'status', cu.status,
           'created_at', cu.created_at
         ) ORDER BY cu.created_at DESC
       ) FILTER (WHERE cu.status = 'REDEEMED'), '[]'::JSON) AS usage_details
     FROM coupon_usage cu
     WHERE cu.coupon_id = $1`,
    [id],
  );
  return rows[0];
}

async function syncCouponRelations(client, couponId, fields) {
  const relations = [
    ["coupon_categories", "category_id", fields.categories],
    ["coupon_subcategories", "subcategory_id", fields.subcategories],
    ["coupon_products", "product_id", fields.products],
  ];
  for (const [table, column, ids] of relations) {
    const { rows } = await client.query("SELECT to_regclass($1) AS table_name", [`public.${table}`]);
    if (!rows[0]?.table_name) continue;
    await client.query(`DELETE FROM ${table} WHERE coupon_id = $1`, [couponId]);
    if (ids?.length) {
      await client.query(
        `INSERT INTO ${table} (coupon_id, ${column})
         SELECT $1, id FROM UNNEST($2::UUID[]) AS id
         ON CONFLICT DO NOTHING`,
        [couponId, [...new Set(ids)]],
      );
    }
  }
}

async function createCoupon(fields) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT id FROM coupons WHERE LOWER(code) = LOWER($1) FOR SHARE", [fields.code]);
    const { rows } = await client.query(
      `INSERT INTO coupons (
         code, description, discount_type, discount_value,
         minimum_order_amount, maximum_order_amount, maximum_discount,
         usage_limit, per_customer_limit, first_order_only, free_shipping,
         start_date, end_date, active
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING id`,
      [
        fields.code,
        fields.description || null,
        fields.discount_type,
        fields.discount_value,
        fields.minimum_order_amount,
        fields.maximum_order_amount ?? null,
        fields.maximum_discount ?? null,
        fields.usage_limit ?? null,
        fields.per_customer_limit,
        fields.first_order_only,
        fields.free_shipping,
        fields.start_date,
        fields.end_date,
        fields.active,
      ],
    );
    await syncCouponRelations(client, rows[0].id, fields);
    await client.query("COMMIT");
    return getCouponById(rows[0].id);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function updateCoupon(id, fields) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query("SELECT id FROM coupons WHERE id = $1 FOR UPDATE", [id]);
    if (!found.rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }
    const entries = Object.entries(fields).filter(
      ([key]) => !["categories", "subcategories", "products"].includes(key),
    );
    if (entries.length) {
      const setClauses = entries.map(([key], index) => `${key} = $${index + 1}`);
      const values = entries.map(([, value]) => value);
      values.push(id);
      await client.query(
        `UPDATE coupons SET ${setClauses.join(", ")}, updated_at = NOW()
         WHERE id = $${values.length}`,
        values,
      );
    }
    if (
      Object.hasOwn(fields, "categories") ||
      Object.hasOwn(fields, "subcategories") ||
      Object.hasOwn(fields, "products")
    ) {
      await syncCouponRelations(client, id, fields);
    }
    await client.query("COMMIT");
    return getCouponById(id);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function setCouponActive(id, active) {
  const { rows } = await pool.query(
    `UPDATE coupons SET active = $2, updated_at = NOW()
     WHERE id = $1
     RETURNING id`,
    [id, active],
  );
  return rows[0] ? getCouponById(rows[0].id) : null;
}

async function deleteCoupon(id) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const coupon = await client.query(
      "SELECT id FROM coupons WHERE id = $1 FOR UPDATE",
      [id],
    );
    if (!coupon.rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }
    const usage = await client.query(
      "SELECT 1 FROM coupon_usage WHERE coupon_id = $1 LIMIT 1",
      [id],
    );
    const orders = await client.query(
      "SELECT 1 FROM orders WHERE coupon_id = $1 LIMIT 1",
      [id],
    );
    if (usage.rows[0] || orders.rows[0]) {
      await client.query(
        "UPDATE coupons SET active = FALSE, updated_at = NOW() WHERE id = $1",
        [id],
      );
      await client.query("COMMIT");
      return { id, deactivated: true };
    }
    await client.query("DELETE FROM coupons WHERE id = $1", [id]);
    await client.query("COMMIT");
    return { id, deleted: true };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  listCoupons,
  getCouponById,
  getCouponStats,
  createCoupon,
  updateCoupon,
  setCouponActive,
  deleteCoupon,
};
