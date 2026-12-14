const pool = require("../config/database");
const AppError = require("../utils/appError");

function accountStatus(status) {
  return status === "suspended" ? "SUSPENDED" : "ACTIVE";
}

async function listCustomers({ search, status, page, limit }) {
  const offset = (page - 1) * limit;
  const databaseStatus =
    status === "ACTIVE" ? "active" : status === "SUSPENDED" ? "suspended" : null;
  const searchValue = search ? `%${search.toLowerCase()}%` : null;
  const { rows } = await pool.query(
    `SELECT u.id, u.name, u.email, u.mobile, u.status,
            u.created_at, u.updated_at, u.last_login_at,
            COUNT(o.id)::INTEGER AS order_count,
            COALESCE(SUM(
              CASE WHEN o.payment_status = 'PAID' THEN o.total_amount ELSE 0 END
            ), 0)::NUMERIC(12,2) AS total_spent,
            MAX(o.created_at) AS last_order_at
     FROM users u
     LEFT JOIN orders o ON o.user_id = u.id
     WHERE ($1::TEXT IS NULL OR u.status = $1)
       AND (
         $2::TEXT IS NULL
         OR LOWER(u.name) LIKE $2
         OR LOWER(u.email) LIKE $2
         OR u.mobile LIKE $2
       )
     GROUP BY u.id
     ORDER BY u.created_at DESC
     LIMIT $3 OFFSET $4`,
    [databaseStatus, searchValue, limit, offset],
  );
  const countResult = await pool.query(
    `SELECT COUNT(*)::INTEGER AS total
     FROM users u
     WHERE ($1::TEXT IS NULL OR u.status = $1)
       AND (
         $2::TEXT IS NULL
         OR LOWER(u.name) LIKE $2
         OR LOWER(u.email) LIKE $2
         OR u.mobile LIKE $2
       )`,
    [databaseStatus, searchValue],
  );
  return {
    customers: rows.map((row) => ({
      id: row.id,
      name: row.name,
      email: row.email,
      phone: row.mobile,
      account_status: accountStatus(row.status),
      status: accountStatus(row.status),
      created_at: row.created_at,
      updated_at: row.updated_at,
      last_login_at: row.last_login_at,
      order_count: row.order_count,
      total_spent: Number(row.total_spent),
      last_order_at: row.last_order_at,
    })),
    total: countResult.rows[0].total,
  };
}

async function getCustomerById(id) {
  const { rows } = await pool.query(
    `SELECT u.id, u.name, u.email, u.mobile, u.status,
            u.created_at, u.updated_at, u.last_login_at,
            COUNT(o.id)::INTEGER AS order_count,
            COALESCE(SUM(
              CASE WHEN o.payment_status = 'PAID' THEN o.total_amount ELSE 0 END
            ), 0)::NUMERIC(12,2) AS total_spent,
            MAX(o.created_at) AS last_order_at
     FROM users u
     LEFT JOIN orders o ON o.user_id = u.id
     WHERE u.id = $1
     GROUP BY u.id
     LIMIT 1`,
    [id],
  );
  if (!rows[0]) return null;
  const row = rows[0];
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.mobile,
    account_status: accountStatus(row.status),
    status: accountStatus(row.status),
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_login_at: row.last_login_at,
    order_count: row.order_count,
    total_spent: Number(row.total_spent),
    last_order_at: row.last_order_at,
  };
}

async function getCustomerOrders(id) {
  const { rows } = await pool.query(
    `SELECT o.id, o.order_number, o.created_at,
            o.payment_status, o.shipping_status,
            o.subtotal, o.discount, o.shipping_amount,
            o.tax_amount, o.total_amount,
            COALESCE(
              json_agg(
                json_build_object(
                  'product_id', oi.product_id,
                  'product_name', oi.product_name,
                  'product_image', (
                    SELECT pi.image_url
                    FROM product_images pi
                    WHERE pi.product_id = oi.product_id
                    ORDER BY pi.is_primary DESC, pi.display_order, pi.created_at
                    LIMIT 1
                  ),
                  'variant_name', oi.variant_name,
                  'sku', oi.sku,
                  'quantity', oi.quantity,
                  'unit_price', oi.unit_price,
                  'line_total', oi.line_total
                )
                ORDER BY oi.id
              ) FILTER (WHERE oi.id IS NOT NULL),
              '[]'::JSON
            ) AS items
     FROM orders o
     LEFT JOIN order_items oi ON oi.order_id = o.id
     WHERE o.user_id = $1
     GROUP BY o.id
     ORDER BY o.created_at DESC`,
    [id],
  );
  return rows;
}

async function updateCustomerStatus(id, status) {
  const databaseStatus = status === "ACTIVE" ? "active" : "suspended";
  const { rows } = await pool.query(
    `UPDATE users
     SET status = $1, updated_at = NOW()
     WHERE id = $2
     RETURNING id, name, email, mobile, status, created_at, updated_at, last_login_at`,
    [databaseStatus, id],
  );
  if (!rows[0]) return null;
  const row = rows[0];
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.mobile,
    account_status: accountStatus(row.status),
    status: accountStatus(row.status),
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_login_at: row.last_login_at,
  };
}

async function updateCustomerProfile(id, { name, mobile }) {
  const { rows } = await pool.query(
    `UPDATE users
     SET name = COALESCE($1, name),
         mobile = COALESCE($2, mobile),
         updated_at = NOW()
     WHERE id = $3 AND status = 'active'
     RETURNING id, name, email, mobile, status, created_at, updated_at, last_login_at`,
    [name ?? null, mobile ?? null, id],
  );
  if (!rows[0]) return null;
  const row = rows[0];
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.mobile,
    account_status: accountStatus(row.status),
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_login_at: row.last_login_at,
  };
}

async function getCustomerAddresses(id) {
  const { rows } = await pool.query(
    `SELECT id, label, recipient_name, mobile,
            address_line_1, address_line_2, city, state,
            postal_code, country, is_default, created_at, updated_at
     FROM addresses
     WHERE user_id = $1
     ORDER BY is_default DESC, created_at DESC`,
    [id],
  );
  return rows;
}

async function createCustomerAddress(userId, input) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
    const { rows: countRows } = await client.query(
      "SELECT COUNT(*)::INTEGER AS count FROM addresses WHERE user_id = $1",
      [userId],
    );
    if (countRows[0].count >= 3) {
      throw new AppError("You can save up to 3 addresses.", 409);
    }

    const makeDefault = input.is_default || countRows[0].count === 0;
    if (makeDefault) {
      await client.query(
        "UPDATE addresses SET is_default = FALSE WHERE user_id = $1",
        [userId],
      );
    }
    const { rows } = await client.query(
      `INSERT INTO addresses (
         user_id, label, recipient_name, mobile, address_line_1,
         address_line_2, city, state, postal_code, country, is_default
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [
        userId,
        input.label || "Home",
        input.recipient_name,
        input.mobile,
        input.address_line_1,
        input.address_line_2 || null,
        input.city,
        input.state,
        input.postal_code,
        input.country || "India",
        makeDefault,
      ],
    );
    await client.query("COMMIT");
    return rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function updateCustomerAddress(id, userId, input) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
    const { rows: existingRows } = await client.query(
      "SELECT * FROM addresses WHERE id = $1 AND user_id = $2 FOR UPDATE",
      [id, userId],
    );
    const existing = existingRows[0];
    if (!existing) {
      await client.query("ROLLBACK");
      return null;
    }

    const updated = { ...existing, ...input };
    if (updated.is_default) {
      await client.query(
        "UPDATE addresses SET is_default = FALSE WHERE user_id = $1 AND id <> $2",
        [userId, id],
      );
    }
    const { rows } = await client.query(
      `UPDATE addresses SET
         label = $3,
         recipient_name = $4,
         mobile = $5,
         address_line_1 = $6,
         address_line_2 = $7,
         city = $8,
         state = $9,
         postal_code = $10,
         country = $11,
         is_default = $12,
         updated_at = NOW()
       WHERE id = $1 AND user_id = $2
       RETURNING *`,
      [
        id,
        userId,
        updated.label || "Home",
        updated.recipient_name,
        updated.mobile,
        updated.address_line_1,
        updated.address_line_2 || null,
        updated.city,
        updated.state,
        updated.postal_code,
        updated.country || "India",
        Boolean(updated.is_default),
      ],
    );
    await client.query("COMMIT");
    return rows[0] || null;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function deleteCustomerAddress(id, userId) {
  const { rows } = await pool.query(
    `DELETE FROM addresses WHERE id=$1 AND user_id=$2 RETURNING id`,
    [id, userId],
  );
  return rows[0] || null;
}

module.exports = {
  listCustomers,
  getCustomerById,
  getCustomerOrders,
  updateCustomerStatus,
  updateCustomerProfile,
  getCustomerAddresses,
  createCustomerAddress,
  updateCustomerAddress,
  deleteCustomerAddress,
};
