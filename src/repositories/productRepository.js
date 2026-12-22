const pool = require("../config/database");
const AppError = require("../utils/appError");

const DEFAULT_LOW_STOCK_THRESHOLD = 5;

async function getCategory(id) {
  const { rows } = await pool.query(
    "SELECT id, name, slug FROM categories WHERE id = $1",
    [id],
  );
  return rows[0] || null;
}

async function getSubcategory(id, categoryId) {
  if (!id) return null;
  const { rows } = await pool.query(
    "SELECT id, name, slug, category_id FROM subcategories WHERE id = $1 AND category_id = $2",
    [id, categoryId],
  );
  return rows[0] || null;
}

async function getNestedSubcategory(id, subcategoryId) {
  if (!id) return null;
  const { rows } = await pool.query(
    `SELECT id, name, slug, subcategory_id, active
     FROM nested_subcategories
     WHERE id = $1 AND subcategory_id = $2`,
    [id, subcategoryId],
  );
  return rows[0] || null;
}

// Storefront filter validation: the nested subcategory must be active and sit
// under the given subcategory, which in turn must sit under the given category.
async function getActiveNestedSubcategoryInScope(
  nestedSubcategoryId,
  subcategoryId,
  categoryId,
) {
  const { rows } = await pool.query(
    `SELECT n.id
     FROM nested_subcategories n
     JOIN subcategories s ON s.id = n.subcategory_id
     WHERE n.id = $1
       AND n.subcategory_id = $2
       AND s.category_id = $3
       AND n.active = TRUE
     LIMIT 1`,
    [nestedSubcategoryId, subcategoryId, categoryId],
  );
  return rows[0] || null;
}

// Storefront filter validation helpers (hierarchy of a multi-select filter).
async function getSubcategoriesByIds(ids) {
  const { rows } = await pool.query(
    "SELECT id, category_id, active FROM subcategories WHERE id = ANY($1::UUID[])",
    [ids],
  );
  return rows;
}

async function getNestedSubcategoriesByIds(ids) {
  const { rows } = await pool.query(
    "SELECT id, subcategory_id, active FROM nested_subcategories WHERE id = ANY($1::UUID[])",
    [ids],
  );
  return rows;
}

async function getProductBySlug(slug, excludeId = null) {
  const { rows } = await pool.query(
    `SELECT id FROM products
     WHERE slug = $1 AND ($2::UUID IS NULL OR id <> $2)
     LIMIT 1`,
    [slug, excludeId],
  );
  return rows[0] || null;
}

async function getProductSkuOwner(sku, excludeId = null) {
  if (!sku) return null;
  const { rows } = await pool.query(
    `SELECT id, 'product' AS source FROM products
     WHERE sku = $1 AND ($2::UUID IS NULL OR id <> $2)
     UNION ALL
     SELECT id, 'variant' AS source FROM product_variants
     WHERE sku = $1
     LIMIT 1`,
    [sku, excludeId],
  );
  return rows[0] || null;
}

async function getVariantSkuOwner(sku, excludeId = null) {
  if (!sku) return null;
  const { rows } = await pool.query(
    `SELECT id, 'variant' AS source FROM product_variants
     WHERE sku = $1 AND ($2::UUID IS NULL OR id <> $2)
     UNION ALL
     SELECT id, 'product' AS source FROM products
     WHERE sku = $1
     LIMIT 1`,
    [sku, excludeId],
  );
  return rows[0] || null;
}

async function getProductRelations(id, availableStock = false) {
  const { rows } = await pool.query(
    `SELECT p.id,
            p.name,
            p.slug,
            p.sku,
            p.description,
            p.short_description,
            p.category_id,
            p.subcategory_id,
            p.nested_subcategory_id,
            p.price,
            p.original_price,
            p.weight,
            p.weight_unit,
            p.package_length_cm, p.package_width_cm, p.package_height_cm,
            p.rapido_local_delivery_price,
            p.discount,
            p.rating,
            p.featured,
            p.popular,
            p.bestseller,
            p.is_new,
            p.sale,
            p.active,
            CASE WHEN $2::BOOLEAN THEN GREATEST(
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
            )::INTEGER ELSE p.stock END AS stock,
            p.badges,
            p.display_order,
            p.created_at,
            p.updated_at,
            c.name AS category_name,
            c.slug AS category_slug,
            s.name AS subcategory_name,
            s.slug AS subcategory_slug,
            ns.name AS nested_subcategory_name,
            ns.slug AS nested_subcategory_slug
     FROM products p
     JOIN categories c ON c.id = p.category_id
     LEFT JOIN subcategories s ON s.id = p.subcategory_id
     LEFT JOIN nested_subcategories ns ON ns.id = p.nested_subcategory_id
     WHERE p.id = $1
     LIMIT 1`,
    [id, availableStock],
  );
  return rows[0] || null;
}

async function getProductChildren(
  id,
  availableStock = false,
  includeInactiveVariants = true,
) {
  const [imagesResult, variantsResult] = await Promise.all([
    pool.query(
      `SELECT id, product_id, image_url, alt_text, display_order, is_primary, created_at
       FROM product_images
       WHERE product_id = $1
       ORDER BY is_primary DESC, display_order ASC, created_at ASC`,
      [id],
    ),
    pool.query(
      `SELECT v.id, v.product_id, v.variant_name, v.image_url,
            COALESCE((
              SELECT SUM(rr.quantity)
              FROM inventory_reservations rr
              WHERE rr.variant_id = v.id
                AND rr.status = 'RESERVED'
                AND rr.stock_deducted = FALSE
                AND rr.expires_at > NOW()
            ), 0)::INTEGER AS reserved_stock, v.size, v.sku,
              v.price, v.original_price,
              v.weight, v.weight_unit,
              v.package_length_cm, v.package_width_cm, v.package_height_cm,
              CASE WHEN $2::BOOLEAN THEN GREATEST(
                v.stock - COALESCE((
                  SELECT SUM(ir.quantity)
                  FROM inventory_reservations ir
                  WHERE ir.variant_id = v.id
                    AND ir.status = 'RESERVED'
                    AND ir.stock_deducted = FALSE
                    AND ir.expires_at > NOW()
                ), 0),
                0
              )::INTEGER ELSE v.stock END AS stock,
              v.active,
              v.display_order, v.created_at, v.updated_at,
              COALESCE(i.low_stock_threshold, 5) AS low_stock_threshold
       FROM product_variants v
       LEFT JOIN inventory i ON i.variant_id = v.id
       WHERE v.product_id = $1
         AND ($3::BOOLEAN OR v.active = TRUE)
       ORDER BY v.display_order ASC, v.created_at ASC`,
      [id, availableStock, includeInactiveVariants],
    ),
  ]);
  return { images: imagesResult.rows, variants: variantsResult.rows };
}

async function getProductById(
  id,
  {
    availableStock = false,
    includeInactiveVariants = true,
    includeAdminFields = false,
  } = {},
) {
  const product = await getProductRelations(id, availableStock);
  if (!product) return null;
  const children = await getProductChildren(
    id,
    availableStock,
    includeInactiveVariants,
  );
  return formatProduct(product, children, availableStock, includeAdminFields);
}

async function getPublicProductBySlug(slug) {
  const { rows } = await pool.query(
    `SELECT p.id
     FROM products p
     JOIN categories c ON c.id = p.category_id
     LEFT JOIN subcategories s ON s.id = p.subcategory_id
     WHERE p.slug = $1
       AND p.active = TRUE
       AND c.active = TRUE
       AND (p.subcategory_id IS NULL OR s.active = TRUE)
     LIMIT 1`,
    [slug],
  );
  return rows[0]
    ? getProductById(rows[0].id, {
        availableStock: true,
        includeInactiveVariants: false,
      })
    : null;
}

const productSortOrders = {
  display_order: "p.display_order ASC, p.created_at DESC",
  relevance: "p.display_order ASC, p.created_at DESC",
  featured:
    "(CASE WHEN p.featured = TRUE OR p.badges ? 'FEATURED' THEN 0 ELSE 1 END) ASC, p.display_order ASC, p.created_at DESC",
  popular:
    "(CASE WHEN p.popular = TRUE OR p.badges ? 'POPULAR' THEN 0 ELSE 1 END) ASC, p.display_order ASC, p.created_at DESC",
  bestseller:
    "(CASE WHEN p.bestseller = TRUE OR p.badges ? 'BESTSELLER' THEN 0 ELSE 1 END) ASC, p.display_order ASC, p.created_at DESC",
  new:
    "(CASE WHEN p.is_new = TRUE OR p.badges ? 'NEW' THEN 0 ELSE 1 END) ASC, p.display_order ASC, p.created_at DESC",
  newest: "p.created_at DESC",
  date_desc: "p.created_at DESC NULLS LAST",
  date_asc: "p.created_at ASC NULLS LAST",
  price_asc: "p.price ASC NULLS LAST",
  price_desc: "p.price DESC NULLS LAST",
  name_asc: "LOWER(p.name) ASC NULLS LAST",
  name_desc: "LOWER(p.name) DESC NULLS LAST",
  best_selling: `COALESCE((
    SELECT SUM(sold_items.quantity)
    FROM order_items sold_items
    JOIN orders sold_orders ON sold_orders.id = sold_items.order_id
    WHERE sold_items.product_id = p.id
      AND sold_orders.payment_status = 'PAID'
      AND sold_orders.shipping_status NOT IN ('CANCELLED', 'RETURNED')
  ), 0) DESC, p.display_order ASC, p.created_at DESC`,
  highest_rated: "p.rating DESC NULLS LAST, p.display_order ASC, p.created_at DESC",
};

const PRODUCT_BADGE_COLUMNS = {
  FEATURED: "p.featured",
  POPULAR: "p.popular",
  BESTSELLER: "p.bestseller",
  NEW: "p.is_new",
};

const publicProductVisibilitySql = `p.active = TRUE
  AND c.active = TRUE
  AND (p.subcategory_id IS NULL OR s.active = TRUE)`;

async function getPublicProductIdById(id) {
  const { rows } = await pool.query(
    `SELECT p.id
     FROM products p
     JOIN categories c ON c.id = p.category_id
     LEFT JOIN subcategories s ON s.id = p.subcategory_id
     WHERE p.id = $1
       AND (${publicProductVisibilitySql})
     LIMIT 1`,
    [id],
  );
  return rows[0] || null;
}

const availableProductSql = `(
  EXISTS (
    SELECT 1
    FROM product_variants available_variant
    WHERE available_variant.product_id = p.id
      AND available_variant.active = TRUE
      AND GREATEST(
        available_variant.stock - COALESCE((
          SELECT SUM(ir.quantity)
          FROM inventory_reservations ir
          WHERE ir.variant_id = available_variant.id
            AND ir.status = 'RESERVED'
            AND ir.stock_deducted = FALSE
            AND ir.expires_at > NOW()
        ), 0),
        0
      ) > 0
  )
  OR (
    NOT EXISTS (
      SELECT 1
      FROM product_variants active_variant
      WHERE active_variant.product_id = p.id
        AND active_variant.active = TRUE
    )
    AND GREATEST(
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
    ) > 0
  )
)`;

function uniqueValues(...groups) {
  const values = groups.flatMap((group) =>
    Array.isArray(group) ? group : group ? [group] : [],
  );
  return [...new Set(values.filter(Boolean))];
}

function buildProductListConditions({
  includeInactive = true,
  categoryId = null,
  categoryIds = [],
  subcategoryId = null,
  subcategoryIds = [],
  scopeCategoryId = null,
  scopeSubcategoryId = null,
  nestedSubcategoryId = null,
  nestedSubcategoryIds = [],
  scopeNestedSubcategoryId = null,
  featured = false,
  search = null,
  available = null,
  availability = [],
  minPrice = null,
  maxPrice = null,
  badges = [],
  relatedProductId = null,
} = {}) {
  const conditions = [];
  const params = [];
  let relatedTargetJoinSql = "";
  const addParam = (value, cast) => {
    params.push(value);
    return `$${params.length}${cast ? `::${cast}` : ""}`;
  };

  if (!includeInactive) conditions.push(`(${publicProductVisibilitySql})`);

  if (scopeCategoryId) {
    conditions.push(
      `p.category_id = ${addParam(scopeCategoryId, "UUID")}`,
    );
  }
  const categoryFilter = uniqueValues(categoryId, categoryIds);
  if (categoryFilter.length) {
    conditions.push(
      `p.category_id = ANY(${addParam(categoryFilter, "UUID[]")})`,
    );
  }

  if (scopeSubcategoryId) {
    conditions.push(
      `p.subcategory_id = ${addParam(scopeSubcategoryId, "UUID")}`,
    );
  }
  const subcategoryFilter = uniqueValues(subcategoryId, subcategoryIds);
  if (subcategoryFilter.length) {
    conditions.push(
      `p.subcategory_id = ANY(${addParam(subcategoryFilter, "UUID[]")})`,
    );
  }

  if (scopeNestedSubcategoryId) {
    conditions.push(
      `p.nested_subcategory_id = ${addParam(scopeNestedSubcategoryId, "UUID")}`,
    );
  }
  const nestedFilter = uniqueValues(nestedSubcategoryId, nestedSubcategoryIds);
  if (nestedFilter.length) {
    conditions.push(
      `p.nested_subcategory_id = ANY(${addParam(nestedFilter, "UUID[]")})`,
    );
  }

  if (featured) conditions.push("p.featured = TRUE");

  if (search) {
    const searchParam = addParam(search, "TEXT");
    conditions.push(`(
      STRPOS(LOWER(p.name), LOWER(${searchParam})) > 0
      OR STRPOS(LOWER(COALESCE(p.description, '')), LOWER(${searchParam})) > 0
      OR STRPOS(LOWER(COALESCE(p.sku, '')), LOWER(${searchParam})) > 0
      OR STRPOS(LOWER(c.name), LOWER(${searchParam})) > 0
      OR STRPOS(LOWER(COALESCE(s.name, '')), LOWER(${searchParam})) > 0
    )`);
  }

  const availabilityValues = uniqueValues(availability);
  let availabilityFilter = available;
  if (availabilityValues.length === 1) {
    availabilityFilter = availabilityValues[0] === "in_stock";
  } else if (availabilityValues.length > 1) {
    availabilityFilter = null;
  }
  if (availabilityFilter === true || availabilityFilter === false) {
    conditions.push(
      `(${availableProductSql}) = ${addParam(availabilityFilter, "BOOLEAN")}`,
    );
  }

  if (Number.isFinite(minPrice)) {
    conditions.push(`p.price >= ${addParam(minPrice, "NUMERIC")}`);
  }
  if (Number.isFinite(maxPrice)) {
    conditions.push(`p.price <= ${addParam(maxPrice, "NUMERIC")}`);
  }

  if (relatedProductId) {
    const relatedProductParam = addParam(relatedProductId, "UUID");
    relatedTargetJoinSql = `JOIN products related_target ON related_target.id = ${relatedProductParam}`;
    conditions.push(`p.id <> ${relatedProductParam}`);
  }

  const badgeFilter = uniqueValues(badges).filter(
    (badge) => PRODUCT_BADGE_COLUMNS[badge],
  );
  if (badgeFilter.length) {
    const badgeParam = addParam(badgeFilter, "TEXT[]");
    const badgeColumnMatches = badgeFilter
      .map((badge) => `${PRODUCT_BADGE_COLUMNS[badge]} = TRUE`)
      .join(" OR ");
    conditions.push(
      `(p.badges ?| ${badgeParam} OR ${badgeColumnMatches})`,
    );
  }

  return {
    whereSql: conditions.length ? conditions.join("\n    AND ") : "TRUE",
    params,
    relatedTargetJoinSql,
  };
}

async function getAllProducts(options = {}) {
  const {
    includeInactive = true,
    includeAdminFields = false,
    sort = "display_order",
    page = null,
    limit = null,
    relatedProductId = null,
  } = options;
  const isPaginated = Number.isInteger(page) && Number.isInteger(limit);
  const offset = isPaginated ? (page - 1) * limit : null;
  const orderBy = relatedProductId
    ? `CASE
         WHEN related_target.subcategory_id IS NOT NULL
           AND p.subcategory_id = related_target.subcategory_id THEN 0
         WHEN p.category_id = related_target.category_id THEN 1
         ELSE 2
       END ASC, ${productSortOrders[sort] || productSortOrders.display_order}`
    : productSortOrders[sort] || productSortOrders.display_order;
  const { whereSql, params, relatedTargetJoinSql } =
    buildProductListConditions(options);
  const paginationSql = isPaginated
    ? `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`
    : "";
  const queryParams = isPaginated ? [...params, limit, offset] : params;
  const productStockSql = includeInactive
    ? "p.stock"
    : `GREATEST(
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
            )::INTEGER`;
  const variantStockSql = includeInactive
    ? "pv.stock"
    : `GREATEST(
                          pv.stock - COALESCE((
                            SELECT SUM(ir.quantity)
                            FROM inventory_reservations ir
                            WHERE ir.variant_id = pv.id
                              AND ir.status = 'RESERVED'
                              AND ir.stock_deducted = FALSE
                              AND ir.expires_at > NOW()
                          ), 0),
                          0
                        )::INTEGER`;
  const productsQuery = pool.query(
    `SELECT p.id,
            p.name,
            p.slug,
            p.sku,
            p.description,
            p.short_description,
            p.category_id,
            p.subcategory_id,
            p.nested_subcategory_id,
            p.price,
            p.original_price,
            p.weight,
            p.weight_unit,
            p.package_length_cm, p.package_width_cm, p.package_height_cm,
            p.rapido_local_delivery_price,
            p.discount,
            p.rating,
            p.featured,
            p.popular,
            p.bestseller,
            p.is_new,
            p.sale,
            p.active,
            ${productStockSql} AS stock,
            p.badges,
            p.display_order,
            p.created_at,
            p.updated_at,
            c.name AS category_name,
            c.slug AS category_slug,
            s.name AS subcategory_name,
            s.slug AS subcategory_slug,
            ns.name AS nested_subcategory_name,
            ns.slug AS nested_subcategory_slug,
            COALESCE(
              (SELECT json_agg(img ORDER BY img.is_primary DESC, img.display_order ASC, img.created_at ASC)
               FROM (
                 SELECT id, product_id, image_url, alt_text, display_order, is_primary, created_at
                 FROM product_images
                 WHERE product_id = p.id
               ) img),
              '[]'::JSON
            ) AS images,
            COALESCE(
              (SELECT json_agg(v ORDER BY v.display_order ASC, v.created_at ASC)
               FROM (
                 SELECT pv.id, pv.product_id, pv.variant_name, pv.size, pv.sku,
                        pv.image_url,
                        COALESCE((
              SELECT SUM(rr.quantity)
              FROM inventory_reservations rr
              WHERE rr.variant_id = pv.id
                AND rr.status = 'RESERVED'
                AND rr.stock_deducted = FALSE
                AND rr.expires_at > NOW()
            ), 0)::INTEGER AS reserved_stock,
                        pv.price, pv.original_price,
                        pv.weight, pv.weight_unit,
                        pv.package_length_cm, pv.package_width_cm, pv.package_height_cm,
                        ${variantStockSql} AS stock,
                        pv.active,
                        pv.display_order, pv.created_at, pv.updated_at,
                        COALESCE(i.low_stock_threshold, 5) AS low_stock_threshold
                 FROM product_variants pv
                 LEFT JOIN inventory i ON i.variant_id = pv.id
                 WHERE pv.product_id = p.id
                   AND (${includeInactive ? "TRUE" : "pv.active = TRUE"})
               ) v),
              '[]'::JSON
            ) AS variants
     FROM products p
     JOIN categories c ON c.id = p.category_id
     LEFT JOIN subcategories s ON s.id = p.subcategory_id
     LEFT JOIN nested_subcategories ns ON ns.id = p.nested_subcategory_id
     ${relatedTargetJoinSql}
     WHERE ${whereSql}
     ORDER BY ${orderBy}, p.id ASC
     ${paginationSql}`,
    queryParams,
  );
  if (!isPaginated) {
    const { rows } = await productsQuery;
    return rows.map((row) =>
      formatProduct(row, null, !includeInactive, includeAdminFields),
    );
  }

  const countQuery = pool.query(
    `SELECT COUNT(*)::INTEGER AS total
     FROM products p
     JOIN categories c ON c.id = p.category_id
     LEFT JOIN subcategories s ON s.id = p.subcategory_id
     ${relatedTargetJoinSql}
     WHERE ${whereSql}`,
    params,
  );
  const [{ rows }, { rows: countRows }] = await Promise.all([
    productsQuery,
    countQuery,
  ]);
  return {
    products: rows.map((row) =>
      formatProduct(row, null, !includeInactive, includeAdminFields),
    ),
    total: Number(countRows[0].total),
  };
}

async function getProductFilterFacets({
  categoryId = null,
  subcategoryId = null,
  nestedSubcategoryId = null,
} = {}) {
  const baseFrom = `FROM products p
    JOIN categories c ON c.id = p.category_id
    LEFT JOIN subcategories s ON s.id = p.subcategory_id`;
  const scopeConditions = [publicProductVisibilitySql];
  const scopeParams = [];
  if (categoryId) {
    scopeParams.push(categoryId);
    scopeConditions.push(`p.category_id = $${scopeParams.length}::UUID`);
  }
  if (subcategoryId) {
    scopeParams.push(subcategoryId);
    scopeConditions.push(`p.subcategory_id = $${scopeParams.length}::UUID`);
  }
  if (nestedSubcategoryId) {
    scopeParams.push(nestedSubcategoryId);
    scopeConditions.push(
      `p.nested_subcategory_id = $${scopeParams.length}::UUID`,
    );
  }
  const scopedWhere = scopeConditions.join("\n           AND ");
  const [priceResult, categoryResult, subcategoryResult, nestedResult, availabilityResult, badgeResult] =
    await Promise.all([
      pool.query(
        `SELECT MIN(p.price) AS min_price,
                MAX(p.price) AS max_price,
                COUNT(*)::INTEGER AS total
         ${baseFrom}
         WHERE ${scopedWhere}`,
        scopeParams,
      ),
      pool.query(
        `SELECT p.category_id AS id,
                c.name,
                COUNT(*)::INTEGER AS products_count
         ${baseFrom}
         WHERE ${scopedWhere}
         GROUP BY p.category_id, c.name, c.display_order
         ORDER BY c.display_order ASC, c.name ASC`,
        scopeParams,
      ),
      pool.query(
        `SELECT p.subcategory_id AS id,
                p.category_id,
                s.name,
                COUNT(*)::INTEGER AS products_count
         ${baseFrom}
         WHERE ${scopedWhere}
           AND p.subcategory_id IS NOT NULL
         GROUP BY p.subcategory_id, p.category_id, s.name, s.display_order
         ORDER BY s.display_order ASC, s.name ASC`,
        scopeParams,
      ),
      pool.query(
        `SELECT p.nested_subcategory_id AS id,
                p.subcategory_id,
                p.category_id,
                ns.name,
                COUNT(*)::INTEGER AS products_count
         ${baseFrom}
         JOIN nested_subcategories ns ON ns.id = p.nested_subcategory_id
         WHERE ${scopedWhere}
           AND ns.active = TRUE
         GROUP BY p.nested_subcategory_id, p.subcategory_id, p.category_id,
                  ns.name, ns.display_order
         ORDER BY ns.display_order ASC, ns.name ASC`,
        scopeParams,
      ),
      pool.query(
        `SELECT COUNT(*) FILTER (WHERE ${availableProductSql})::INTEGER AS in_stock,
                COUNT(*) FILTER (WHERE NOT (${availableProductSql}))::INTEGER AS out_of_stock
         ${baseFrom}
         WHERE ${scopedWhere}`,
        scopeParams,
      ),
      pool.query(
        `SELECT COUNT(*) FILTER (WHERE p.featured = TRUE OR p.badges ? 'FEATURED')::INTEGER AS featured,
                COUNT(*) FILTER (WHERE p.popular = TRUE OR p.badges ? 'POPULAR')::INTEGER AS popular,
                COUNT(*) FILTER (WHERE p.bestseller = TRUE OR p.badges ? 'BESTSELLER')::INTEGER AS bestseller,
                COUNT(*) FILTER (WHERE p.is_new = TRUE OR p.badges ? 'NEW')::INTEGER AS new
         ${baseFrom}
         WHERE ${scopedWhere}`,
        scopeParams,
      ),
    ]);

  const priceRow = priceResult.rows[0] || {};
  const availabilityRow = availabilityResult.rows[0] || {};
  const badgeRow = badgeResult.rows[0] || {};
  return {
    priceRange: {
      min: priceRow.min_price === null ? 0 : Number(priceRow.min_price),
      max: priceRow.max_price === null ? 0 : Number(priceRow.max_price),
    },
    totalProducts: Number(priceRow.total || 0),
    categories: categoryResult.rows.map((row) => ({
      id: row.id,
      name: row.name,
      products_count: Number(row.products_count),
    })),
    subcategories: subcategoryResult.rows.map((row) => ({
      id: row.id,
      category_id: row.category_id,
      name: row.name,
      products_count: Number(row.products_count),
    })),
    nestedSubcategories: nestedResult.rows.map((row) => ({
      id: row.id,
      subcategory_id: row.subcategory_id,
      category_id: row.category_id,
      name: row.name,
      products_count: Number(row.products_count),
    })),
    availability: {
      in_stock: Number(availabilityRow.in_stock || 0),
      out_of_stock: Number(availabilityRow.out_of_stock || 0),
    },
    badges: [
      { value: "FEATURED", count: Number(badgeRow.featured || 0) },
      { value: "POPULAR", count: Number(badgeRow.popular || 0) },
      { value: "BESTSELLER", count: Number(badgeRow.bestseller || 0) },
      { value: "NEW", count: Number(badgeRow.new || 0) },
    ],
  };
}

function formatProduct(
  product,
  children = null,
  includeAvailableStock = false,
  includeAdminFields = false,
) {
  const images = children?.images || product.images || [];
  const variants = children?.variants || product.variants || [];
  const activeVariants = variants.filter((variant) => variant.active !== false);
  const stock = activeVariants.length
    ? activeVariants.reduce(
        (sum, variant) => sum + Number(variant.stock || 0),
        0,
      )
    : Number(product.stock || 0);
  return {
    id: product.id,
    name: product.name,
    slug: product.slug,
    sku: product.sku,
    description: product.description,
    short_description: product.short_description,
    category_id: product.category_id,
    subcategory_id: product.subcategory_id,
    nested_subcategory_id: product.nested_subcategory_id ?? null,
    category: {
      id: product.category_id,
      name: product.category_name,
      slug: product.category_slug,
    },
    subcategory: product.subcategory_id
      ? {
          id: product.subcategory_id,
          name: product.subcategory_name,
          slug: product.subcategory_slug,
        }
      : null,
    nested_subcategory: product.nested_subcategory_id
      ? {
          id: product.nested_subcategory_id,
          name: product.nested_subcategory_name,
          slug: product.nested_subcategory_slug,
        }
      : null,
    price: Number(product.price),
    original_price:
      product.original_price === null ? null : Number(product.original_price),
    weight:
      product.weight === null || product.weight === undefined
        ? null
        : Number(product.weight),
    weight_unit: product.weight_unit ?? null,
    package_length_cm: toNumberOrNull(product.package_length_cm),
    package_width_cm: toNumberOrNull(product.package_width_cm),
    package_height_cm: toNumberOrNull(product.package_height_cm),
    ...(includeAdminFields
      ? {
          rapido_local_delivery_price:
            product.rapido_local_delivery_price === null ||
            product.rapido_local_delivery_price === undefined
              ? null
              : Number(product.rapido_local_delivery_price),
        }
      : {}),
    discount: Number(product.discount || 0),
    rating: Number(product.rating || 0),
    badges: Array.isArray(product.badges)
      ? product.badges.filter((badge) => PRODUCT_BADGE_COLUMNS[badge])
      : [],
    featured: Boolean(product.featured),
    popular: Boolean(product.popular),
    bestseller: Boolean(product.bestseller),
    is_new: Boolean(product.is_new),
    sale: Boolean(product.sale),
    active: Boolean(product.active),
    product_stock: Number(product.stock || 0),
    stock,
    low_stock_threshold: DEFAULT_LOW_STOCK_THRESHOLD,
    ...(includeAvailableStock ? { available_stock: Math.max(stock, 0) } : {}),
    display_order: product.display_order,
    images,
    // Reserved quantities are only meaningful to administrators.
    variants: variants.map(({ reserved_stock: reservedStock, ...variant }) => ({
      ...variant,
      // Always numbers (or null), exactly like the parent product's fields.
      weight: toNumberOrNull(variant.weight),
      weight_unit: variant.weight_unit ?? null,
      package_length_cm: toNumberOrNull(variant.package_length_cm),
      package_width_cm: toNumberOrNull(variant.package_width_cm),
      package_height_cm: toNumberOrNull(variant.package_height_cm),
      ...(includeAdminFields && reservedStock !== undefined
        ? { reserved_stock: Number(reservedStock) }
        : {}),
      low_stock_threshold: Number(
        variant.low_stock_threshold ?? DEFAULT_LOW_STOCK_THRESHOLD,
      ),
      ...(includeAvailableStock
        ? { available_stock: Math.max(Number(variant.stock || 0), 0) }
        : {}),
    })),
    created_at: product.created_at,
    updated_at: product.updated_at,
  };
}

function toNumberOrNull(value) {
  return value === null || value === undefined ? null : Number(value);
}

async function createProductWithChildren(fields, images, variants) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const productResult = await client.query(
      `INSERT INTO products (
         name, slug, sku, description, short_description,
         category_id, subcategory_id, nested_subcategory_id, price, original_price, discount,
         featured, popular, bestseller, is_new, sale, active, stock,
         weight, weight_unit, rapido_local_delivery_price, badges,
         package_length_cm, package_width_cm, package_height_cm
       )
       VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,
         $23,$24,$25
       )
       RETURNING id`,
      [
        fields.name, fields.slug, fields.sku, fields.description,
        fields.short_description, fields.category_id, fields.subcategory_id,
        fields.nested_subcategory_id ?? null,
        fields.price, fields.original_price, fields.discount,
        fields.featured, fields.popular, fields.bestseller, fields.is_new,
        fields.sale, fields.active, fields.stock, fields.weight,
        fields.weight_unit, fields.rapido_local_delivery_price,
        JSON.stringify(fields.badges),
        fields.package_length_cm ?? null, fields.package_width_cm ?? null,
        fields.package_height_cm ?? null,
      ],
    );
    const productId = productResult.rows[0].id;

    for (let index = 0; index < images.length; index += 1) {
      const image = images[index];
      await client.query(
        `INSERT INTO product_images (
           product_id, image_url, alt_text, display_order, is_primary
         ) VALUES ($1,$2,$3,$4,$5)`,
        [
          productId,
          image.image_url,
          image.alt_text || fields.name,
          image.display_order ?? index + 1,
          image.is_primary ?? index === 0,
        ],
      );
    }

    for (let index = 0; index < variants.length; index += 1) {
      const variant = variants[index];
      await assertVariantSkuAvailable(client, variant.sku);
      const variantResult = await client.query(
        `INSERT INTO product_variants (
           product_id, variant_name, size, sku, price, original_price,
           stock, active, display_order,
           weight, weight_unit, package_length_cm, package_width_cm, package_height_cm
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING id`,
        [
          productId, variant.variant_name, variant.size || null, variant.sku || null,
          variant.price ?? null, variant.original_price ?? null,
          variant.stock, variant.active, index,
          variant.weight ?? null, variant.weight_unit ?? null,
          variant.package_length_cm ?? null, variant.package_width_cm ?? null,
          variant.package_height_cm ?? null,
        ],
      );
      await client.query(
        "INSERT INTO inventory (variant_id, low_stock_threshold) VALUES ($1, 5) ON CONFLICT (variant_id) DO NOTHING",
        [variantResult.rows[0].id],
      );
    }

    await client.query("COMMIT");
    return getProductById(productId, { includeAdminFields: true });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function assertVariantSkuAvailable(client, sku, excludeId = null) {
  if (!sku) return;
  const { rows } = await client.query(
    `SELECT id FROM product_variants
     WHERE sku = $1 AND ($2::UUID IS NULL OR id <> $2)
     UNION ALL
     SELECT id FROM products WHERE sku = $1
     LIMIT 1`,
    [sku, excludeId],
  );
  if (rows.length) {
    const error = new Error("A record with the provided unique SKU already exists.");
    error.code = "23505";
    throw error;
  }
}

async function updateProduct(id, fields, variants = undefined, adminId = null) {
  if (!Object.keys(fields).length && variants === undefined) {
    return getProductById(id);
  }

  const allowedFields = new Set([
    "name",
    "description",
    "short_description",
    "category_id",
    "subcategory_id",
    "nested_subcategory_id",
    "price",
    "original_price",
    "weight",
    "weight_unit",
    "package_length_cm",
    "package_width_cm",
    "package_height_cm",
    "rapido_local_delivery_price",
    "sku",
    "stock",
    "active",
    "featured",
    "popular",
    "bestseller",
    "is_new",
    "sale",
    "badges",
    "slug",
    "discount",
  ]);
  const entries = Object.entries(fields);
  if (entries.some(([column]) => !allowedFields.has(column))) {
    throw new Error("Unsupported product update field.");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const productResult = await client.query(
      "SELECT id FROM products WHERE id = $1 FOR NO KEY UPDATE",
      [id],
    );
    if (!productResult.rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }

    if (entries.length) {
      const values = entries.map(([, value]) => value);
      const setClauses = entries.map(([column], index) =>
        column === "badges"
          ? `badges = $${index + 1}::JSONB`
          : `${column} = $${index + 1}`,
      );
      const badgesIndex = entries.findIndex(([column]) => column === "badges");
      if (badgesIndex >= 0) {
        values[badgesIndex] = JSON.stringify(entries[badgesIndex][1]);
      }
      values.push(id);
      await client.query(
        `UPDATE products
         SET ${setClauses.join(", ")}, updated_at = NOW()
         WHERE id = $${values.length}`,
        values,
      );
    }

    if (variants !== undefined) {
      await syncProductVariants(client, id, variants, adminId);
    }

    await client.query("COMMIT");
    return getProductById(id, { includeAdminFields: true });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function syncProductVariants(client, productId, variants, adminId) {
  const existingResult = await client.query(
    `SELECT id, stock, original_price, weight, weight_unit,
            package_length_cm, package_width_cm, package_height_cm
     FROM product_variants
     WHERE product_id = $1
     FOR NO KEY UPDATE`,
    [productId],
  );
  const existingVariants = new Map(
    existingResult.rows.map((variant) => [variant.id, variant]),
  );
  const requestedIds = variants.map((variant) => variant.id).filter(Boolean);
  if (new Set(requestedIds).size !== requestedIds.length) {
    throw new AppError("Variant IDs must be unique.", 400);
  }
  if (requestedIds.some((variantId) => !existingVariants.has(variantId))) {
    throw new AppError("A product variant was not found.", 404);
  }

  const skus = variants.map((variant) => variant.sku).filter(Boolean);
  if (skus.length) {
    const skuConflict = await client.query(
      `SELECT sku FROM products
       WHERE sku = ANY($1::VARCHAR[])
       UNION ALL
       SELECT sku FROM product_variants
       WHERE sku = ANY($1::VARCHAR[])
         AND NOT (id = ANY($2::UUID[]))
       LIMIT 1`,
      [skus, requestedIds],
    );
    if (skuConflict.rows[0]) {
      const index = variants.findIndex(
        (variant) => variant.sku === skuConflict.rows[0].sku,
      );
      throw new AppError("Variant SKU must be unique.", 409, [
        {
          field: `variants.${index}.sku`,
          message: "Variant SKU must be unique.",
        },
      ]);
    }
  }

  const retainedIds = [];
  for (let index = 0; index < variants.length; index += 1) {
    const variant = variants[index];
    if (!variant.id) {
      const result = await client.query(
        `INSERT INTO product_variants (
           product_id, variant_name, size, sku, price, original_price,
           stock, active, display_order,
           weight, weight_unit, package_length_cm, package_width_cm, package_height_cm
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING id`,
        [
          productId,
          variant.variant_name,
          variant.size,
          variant.sku || null,
          variant.price,
          variant.original_price ?? null,
          variant.stock,
          variant.active,
          variant.display_order ?? index,
          variant.weight ?? null,
          variant.weight_unit ?? null,
          variant.package_length_cm ?? null,
          variant.package_width_cm ?? null,
          variant.package_height_cm ?? null,
        ],
      );
      const variantId = result.rows[0].id;
      retainedIds.push(variantId);
      await client.query(
        `INSERT INTO inventory (variant_id, low_stock_threshold)
         VALUES ($1, 5)
         ON CONFLICT (variant_id) DO NOTHING`,
        [variantId],
      );
      continue;
    }

    const existing = existingVariants.get(variant.id);
    const { stock, id: _variantId, ...variantFields } = variant;
    await client.query(
      `UPDATE product_variants
       SET variant_name = $1,
           size = $2,
           sku = $3,
           price = $4,
           original_price = $5,
           active = $6,
           display_order = $7,
           weight = $10,
           weight_unit = $11,
           package_length_cm = $12,
           package_width_cm = $13,
           package_height_cm = $14,
           updated_at = NOW()
       WHERE product_id = $8 AND id = $9`,
      [
        variantFields.variant_name,
        variantFields.size,
        variantFields.sku || null,
        variantFields.price,
        variantFields.original_price !== undefined
          ? variantFields.original_price
          : existing.original_price,
        variantFields.active,
        variantFields.display_order ?? index,
        productId,
        variant.id,
        // Omitted shipping fields keep their stored values; null clears them.
        ...["weight", "weight_unit", "package_length_cm", "package_width_cm", "package_height_cm"]
          .map((column) => variantFields[column] !== undefined ? variantFields[column] : existing[column]),
      ],
    );
    retainedIds.push(variant.id);
    // previous_stock is what the editor was showing. An untouched quantity is
    // left alone, so saving other fields cannot put back units sold meanwhile.
    if (variant.previous_stock !== undefined) {
      if (stock === variant.previous_stock) continue;
      if (variant.previous_stock !== Number(existing.stock)) {
        const message =
          "Stock changed while you were editing. Reload the product and try again.";
        throw new AppError(message, 409, [
          { field: `variants.${index}.stock`, message },
        ]);
      }
    }
    await adjustVariantStock(
      client,
      productId,
      variant.id,
      Number(existing.stock),
      stock,
      index,
      adminId,
    );
  }

  await client.query(
    `UPDATE product_variants
     SET active = FALSE, updated_at = NOW()
     WHERE product_id = $1
       AND active = TRUE
       AND NOT (id = ANY($2::UUID[]))`,
    [productId, retainedIds],
  );
}

async function adjustVariantStock(
  client,
  productId,
  variantId,
  previousStock,
  nextStock,
  variantIndex,
  adminId,
) {
  if (previousStock === nextStock) return;

  const reservations = await client.query(
    `SELECT COALESCE(SUM(quantity), 0)::INTEGER AS reserved_quantity
     FROM inventory_reservations
     WHERE variant_id = $1
       AND status = 'RESERVED'
       AND stock_deducted = FALSE
       AND expires_at > NOW()`,
    [variantId],
  );
  if (nextStock < reservations.rows[0].reserved_quantity) {
    throw new AppError(
      "Stock cannot be reduced below quantities reserved for pending orders.",
      409,
      [
        {
          field: `variants.${variantIndex}.stock`,
          message: "Stock cannot be reduced below quantities reserved for pending orders.",
        },
      ],
    );
  }

  await client.query(
    `UPDATE product_variants
     SET stock = $1, updated_at = NOW()
     WHERE product_id = $2 AND id = $3`,
    [nextStock, productId, variantId],
  );
  await client.query(
    `INSERT INTO inventory (variant_id, low_stock_threshold, updated_at)
     VALUES ($1, 5, NOW())
     ON CONFLICT (variant_id)
     DO UPDATE SET updated_at = NOW()`,
    [variantId],
  );

  const change = nextStock - previousStock;
  await client.query(
    `INSERT INTO inventory_transactions (
       product_id, variant_id, transaction_type, quantity,
       stock_before, stock_after, quantity_change,
       previous_quantity, new_quantity, note, created_by
     )
     VALUES ($1,$2,'ADJUSTMENT',$3,$4,$5,$6,$4,$5,$7,$8)`,
    [
      productId,
      variantId,
      Math.abs(change),
      previousStock,
      nextStock,
      change,
      "Updated from the product form.",
      adminId,
    ],
  );
}

async function deleteProductIfUnused(id) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const product = await client.query(
      "SELECT id FROM products WHERE id = $1 FOR UPDATE",
      [id],
    );
    if (!product.rows[0]) {
      await client.query("ROLLBACK");
      return { status: "not_found" };
    }

    const references = await client.query(
      `SELECT
         EXISTS (
           SELECT 1 FROM order_items oi WHERE oi.product_id = $1
         ) AS has_orders,
         EXISTS (
           SELECT 1 FROM reviews r WHERE r.product_id = $1
         ) AS has_reviews`,
      [id],
    );
    const { has_orders: hasOrders, has_reviews: hasReviews } =
      references.rows[0];
    if (hasOrders || hasReviews) {
      await client.query("ROLLBACK");
      return { status: "blocked", hasOrders, hasReviews };
    }

    const images = await client.query(
      `SELECT image_url FROM product_images WHERE product_id = $1
       UNION
       SELECT image_url FROM product_variants
       WHERE product_id = $1 AND image_url IS NOT NULL`,
      [id],
    );
    await client.query(
      `DELETE FROM inventory i
       USING product_variants v
       WHERE i.variant_id = v.id AND v.product_id = $1`,
      [id],
    );

    const deleted = await client.query(
      "DELETE FROM products WHERE id = $1 RETURNING id",
      [id],
    );
    if (!deleted.rows[0]) {
      await client.query("ROLLBACK");
      return { status: "not_found" };
    }

    const unsharedImages = await getUnreferencedImages(
      images.rows.map((image) => image.image_url),
      client,
    );

    await client.query("COMMIT");
    return { status: "deleted", images: unsharedImages };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// Filters upload paths down to those no product or variant still points at.
async function getUnreferencedImages(imageUrls, client = pool) {
  if (!imageUrls.length) return [];
  const { rows } = await client.query(
    `SELECT DISTINCT candidates.image_url
     FROM UNNEST($1::TEXT[]) AS candidates(image_url)
     WHERE NOT EXISTS (
       SELECT 1 FROM product_images pi
       WHERE pi.image_url = candidates.image_url
     )
     AND NOT EXISTS (
       SELECT 1 FROM product_variants pv
       WHERE pv.image_url = candidates.image_url
     )`,
    [imageUrls],
  );
  return rows.map((row) => row.image_url);
}

// Sets (or clears, with null) a variant's image and reports the one it replaced.
async function setVariantImage(productId, variantId, imageUrl) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query(
      `SELECT image_url FROM product_variants
       WHERE product_id = $1 AND id = $2
       FOR UPDATE`,
      [productId, variantId],
    );
    if (!existing.rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query(
      `UPDATE product_variants
       SET image_url = $3, updated_at = NOW()
       WHERE product_id = $1 AND id = $2`,
      [productId, variantId, imageUrl],
    );
    await client.query("COMMIT");
    return { previousImageUrl: existing.rows[0].image_url };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function countProductImageUsage(id) {
  const { rows } = await pool.query(
    "SELECT COUNT(*)::INTEGER AS count FROM product_images WHERE product_id = $1",
    [id],
  );
  return rows[0].count;
}

async function countImageReferences(id) {
  const { rows } = await pool.query(
    "SELECT COUNT(*)::INTEGER AS count FROM product_images WHERE id = $1",
    [id],
  );
  return rows[0].count;
}

async function addProductImages(productId, images) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query(
      "SELECT COUNT(*)::INTEGER AS count FROM product_images WHERE product_id = $1",
      [productId],
    );
    const existingCount = existing.rows[0].count;
    if (existingCount + images.length > 5) {
      const error = new Error("A product can have a maximum of 5 images");
      error.statusCode = 400;
      await client.query("ROLLBACK");
      throw error;
    }
    const hasPrimary = await client.query(
      "SELECT COUNT(*)::INTEGER AS count FROM product_images WHERE product_id = $1 AND is_primary = TRUE",
      [productId],
    );
    const inserted = [];
    for (let index = 0; index < images.length; index += 1) {
      const image = images[index];
      const result = await client.query(
        `INSERT INTO product_images (
           product_id, image_url, alt_text, display_order, is_primary
         ) VALUES ($1,$2,$3,$4,$5)
         RETURNING id, product_id, image_url, alt_text, display_order, is_primary, created_at`,
        [
          productId,
          image.image_url,
          image.alt_text || null,
          existingCount + index + 1,
          hasPrimary.rows[0].count === 0 && index === 0,
        ],
      );
      inserted.push(result.rows[0]);
    }
    await client.query("COMMIT");
    return inserted;
  } catch (error) {
    if (!error.statusCode) await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function deleteProductImage(productId, imageId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `DELETE FROM product_images
       WHERE id = $1 AND product_id = $2
       RETURNING id, image_url, is_primary`,
      [imageId, productId],
    );
    if (!rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query(
      `WITH ordered AS (
         SELECT id, ROW_NUMBER() OVER (ORDER BY is_primary DESC, display_order ASC, created_at ASC) AS row_number
         FROM product_images
         WHERE product_id = $1
       )
       UPDATE product_images pi
       SET display_order = ordered.row_number,
           is_primary = ordered.row_number = 1,
           updated_at = NOW()
       FROM ordered
       WHERE pi.id = ordered.id`,
      [productId],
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

async function reorderProductImages(productId, items) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const ids = items.map((item) => item.id);
    const existing = await client.query(
      "SELECT id FROM product_images WHERE product_id = $1 AND id = ANY($2::UUID[])",
      [productId, ids],
    );
    if (existing.rowCount !== ids.length) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query(
      `UPDATE product_images AS pi
       SET display_order = changes.display_order,
           is_primary = (changes.display_order = 0),
           updated_at = NOW()
       FROM UNNEST($1::UUID[], $2::INTEGER[]) AS changes(id, display_order)
       WHERE pi.id = changes.id AND pi.product_id = $3`,
      [ids, items.map((item) => item.display_order), productId],
    );
    await client.query("COMMIT");
    const product = await getProductById(productId);
    return product?.images || null;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function createVariant(productId, variant) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await assertVariantSkuAvailable(client, variant.sku);
    const result = await client.query(
      `INSERT INTO product_variants (
         product_id, variant_name, size, sku, price, original_price,
         stock, active, display_order,
         weight, weight_unit, package_length_cm, package_width_cm, package_height_cm
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING *`,
      [
        productId, variant.variant_name, variant.size || null,
        variant.sku || null, variant.price ?? null,
        variant.original_price ?? null, variant.stock,
        variant.active, variant.display_order ?? 0,
        variant.weight ?? null, variant.weight_unit ?? null,
        variant.package_length_cm ?? null, variant.package_width_cm ?? null,
        variant.package_height_cm ?? null,
      ],
    );
    await client.query(
      "INSERT INTO inventory (variant_id, low_stock_threshold) VALUES ($1, 5) ON CONFLICT (variant_id) DO NOTHING",
      [result.rows[0].id],
    );
    await client.query("COMMIT");
    return result.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function getVariant(productId, variantId) {
  const { rows } = await pool.query(
    `SELECT v.*,     COALESCE(i.low_stock_threshold, 5) AS low_stock_threshold
     FROM product_variants v
     LEFT JOIN inventory i ON i.variant_id = v.id
     WHERE v.product_id = $1 AND v.id = $2
     LIMIT 1`,
    [productId, variantId],
  );
  return rows[0] || null;
}

async function updateVariant(productId, variantId, fields) {
  const entries = Object.entries(fields);
  if (!entries.length) return getVariant(productId, variantId);
  const setClauses = entries.map((entry, index) => `${entry[0]} = $${index + 1}`);
  const values = entries.map(([, value]) => value);
  values.push(productId, variantId);
  const { rowCount } = await pool.query(
    `UPDATE product_variants
     SET ${setClauses.join(", ")}, updated_at = NOW()
     WHERE product_id = $${values.length - 1} AND id = $${values.length}
     RETURNING id`,
    values,
  );
  return rowCount ? getVariant(productId, variantId) : null;
}

async function deleteVariant(productId, variantId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const variant = await client.query(
      "SELECT id FROM product_variants WHERE product_id = $1 AND id = $2 FOR UPDATE",
      [productId, variantId],
    );
    if (!variant.rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }
    // inventory references the variant with ON DELETE RESTRICT, so it goes first.
    // Inventory transactions keep their snapshots; their variant_id becomes NULL.
    await client.query("DELETE FROM inventory WHERE variant_id = $1", [variantId]);
    const { rows } = await client.query(
      "DELETE FROM product_variants WHERE id = $1 RETURNING id, image_url",
      [variantId],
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

module.exports = {
  publicProductVisibilitySql,
  availableProductSql,
  getUnreferencedImages,
  setVariantImage,
  getCategory,
  getSubcategory,
  getNestedSubcategory,
  getActiveNestedSubcategoryInScope,
  getProductBySlug,
  getProductSkuOwner,
  getVariantSkuOwner,
  getProductById,
  getPublicProductBySlug,
  getPublicProductIdById,
  getAllProducts,
  getProductFilterFacets,
  getSubcategoriesByIds,
  getNestedSubcategoriesByIds,
  createProductWithChildren,
  updateProduct,
  deleteProductIfUnused,
  countProductImageUsage,
  addProductImages,
  deleteProductImage,
  reorderProductImages,
  createVariant,
  getVariant,
  updateVariant,
  deleteVariant,
};
