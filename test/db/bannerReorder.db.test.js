// Database-backed tests for banner reordering (position swaps under the
// non-deferrable unique indexes).
//
// Like the other test/db files, these run ONLY against a dedicated test/staging
// PostgreSQL database with all migrations applied (SGS_TEST_DATABASE_URL), and
// are skipped otherwise:
//
//   SGS_TEST_DATABASE_URL=postgres://user@127.0.0.1:5432/sgs_staging_test \
//     node --test test/db/bannerReorder.db.test.js
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes, randomUUID } = require("node:crypto");
const test = require("node:test");

function safetyProblem() {
  const testUrl = process.env.SGS_TEST_DATABASE_URL;
  if (!testUrl) return "SGS_TEST_DATABASE_URL is not set";
  let target;
  try {
    target = new URL(testUrl);
  } catch {
    return "SGS_TEST_DATABASE_URL is not a valid URL";
  }
  if (!/test|staging/i.test(target.pathname.slice(1))) {
    return "the test database name must contain 'test' or 'staging'";
  }
  let configured = process.env.DATABASE_URL;
  try {
    configured =
      configured ||
      require("dotenv").parse(
        fs.readFileSync(path.resolve(__dirname, "../../.env")),
      ).DATABASE_URL;
  } catch {
    // No .env file: nothing to collide with.
  }
  if (configured) {
    try {
      const other = new URL(configured);
      if (
        other.hostname === target.hostname &&
        other.port === target.port &&
        other.pathname === target.pathname
      ) {
        return "refusing to run against the application's configured DATABASE_URL";
      }
    } catch {
      // Unparseable configured URL cannot be the same database.
    }
  }
  return null;
}

const problem = safetyProblem();
if (problem) {
  test("banner reorder database integration tests", { skip: problem }, () => {});
} else {
  registerTests();
}

function registerTests() {
  const testUrl = process.env.SGS_TEST_DATABASE_URL;
  process.env.DATABASE_URL = testUrl;
  if (["127.0.0.1", "localhost", "::1"].includes(new URL(testUrl).hostname)) {
    process.env.DATABASE_SSL = "false";
  }
  const pool = require("../../src/config/database");
  const bannerService = require("../../src/services/bannerService");

  const sfx = randomBytes(4).toString("hex");
  const fx = {};
  const one = async (sql, values = []) => (await pool.query(sql, values)).rows[0];
  const insert = async (categoryId, position, active = true) =>
    (await one(
      `INSERT INTO hero_banners (type, category_id, position, display_order, title, desktop_image, mobile_image, active)
       VALUES ($1, $2, $3, $3, $4, $5, $6, $7) RETURNING id`,
      [categoryId ? "CATEGORY" : "HOME", categoryId, position, `rord-${sfx}-${position}`,
       `/uploads/d${position}.png`, `/uploads/m${position}.png`, active],
    )).id;
  const positions = async (where, values) =>
    Object.fromEntries((await pool.query(
      `SELECT id, position FROM hero_banners WHERE ${where}`, values,
    )).rows.map((r) => [r.id, r.position]));
  const reorderCat = (categoryId, items) =>
    bannerService.reorderBanners({ type: "CATEGORY", category_id: categoryId, items });

  test.before(async () => {
    for (const key of ["a", "b"]) {
      fx[key] = await one(
        "INSERT INTO categories (name, slug) VALUES ($1, $2) RETURNING id",
        [`Reorder Cat ${key} ${sfx}`, `reorder-cat-${key}-${sfx}`],
      );
    }
  });
  test.afterEach(async () => {
    await pool.query("DELETE FROM hero_banners WHERE category_id = ANY($1::UUID[]) OR title LIKE $2",
      [[fx.a.id, fx.b.id], `rord-${sfx}%`]);
  });
  test.after(async () => {
    await pool.query("DELETE FROM categories WHERE id = ANY($1::UUID[])", [[fx.a.id, fx.b.id]]);
    await pool.end();
  });

  test("two-way swap in a full category (4/4) succeeds and keeps data", async () => {
    const ids = [];
    for (const [i, active] of [[1, true], [2, false], [3, true], [4, false]]) ids.push(await insert(fx.a.id, i, active));
    const before = await pool.query("SELECT id, active, desktop_image, mobile_image, created_at FROM hero_banners WHERE category_id = $1 ORDER BY id", [fx.a.id]);
    await reorderCat(fx.a.id, [{ id: ids[0], position: 2 }, { id: ids[1], position: 1 }]);
    assert.deepEqual(await positions("category_id = $1", [fx.a.id]),
      { [ids[0]]: 2, [ids[1]]: 1, [ids[2]]: 3, [ids[3]]: 4 });
    const after = await pool.query("SELECT id, active, desktop_image, mobile_image, created_at FROM hero_banners WHERE category_id = $1 ORDER BY id", [fx.a.id]);
    assert.deepEqual(after.rows, before.rows);
    const sync = await pool.query("SELECT COUNT(*)::int AS n FROM hero_banners WHERE category_id = $1 AND position <> display_order", [fx.a.id]);
    assert.equal(sync.rows[0].n, 0);
  });

  test("moving up, moving down and a full rotation of 4", async () => {
    const [a, b, c, d] = [await insert(fx.a.id, 1), await insert(fx.a.id, 2), await insert(fx.a.id, 3), await insert(fx.a.id, 4)];
    // move d to the top: shifts everyone down
    await reorderCat(fx.a.id, [{ id: d, position: 1 }, { id: a, position: 2 }, { id: b, position: 3 }, { id: c, position: 4 }]);
    assert.deepEqual(await positions("category_id = $1", [fx.a.id]), { [d]: 1, [a]: 2, [b]: 3, [c]: 4 });
    // move d back to the bottom
    await reorderCat(fx.a.id, [{ id: a, position: 1 }, { id: b, position: 2 }, { id: c, position: 3 }, { id: d, position: 4 }]);
    assert.deepEqual(await positions("category_id = $1", [fx.a.id]), { [a]: 1, [b]: 2, [c]: 3, [d]: 4 });
  });

  test("HOME banners swap and category ordering stays isolated", async () => {
    const h1 = await insert(null, 5);
    const h2 = await insert(null, 6);
    const ca = await insert(fx.a.id, 1);
    const cb = await insert(fx.b.id, 1);
    await bannerService.reorderBanners({ type: "HOME", items: [{ id: h1, position: 6 }, { id: h2, position: 5 }] });
    const home = await positions("id = ANY($1::UUID[])", [[h1, h2]]);
    assert.deepEqual(home, { [h1]: 6, [h2]: 5 });
    assert.deepEqual(await positions("id = ANY($1::UUID[])", [[ca, cb]]), { [ca]: 1, [cb]: 1 });
    // a banner of another category cannot be reordered through this one
    await assert.rejects(reorderCat(fx.a.id, [{ id: cb, position: 2 }]), (e) => e.statusCode === 404);
    assert.deepEqual(await positions("id = $1", [cb]), { [cb]: 1 });
  });

  test("a failed reorder rolls back completely", async () => {
    const a = await insert(fx.a.id, 1);
    const b = await insert(fx.a.id, 2);
    const c = await insert(fx.a.id, 3);
    // moving a into c's position while c is not part of the request: unique violation
    await assert.rejects(reorderCat(fx.a.id, [{ id: a, position: 3 }, { id: b, position: 1 }]));
    assert.deepEqual(await positions("category_id = $1", [fx.a.id]), { [a]: 1, [b]: 2, [c]: 3 });
  });

  test("concurrent reorder requests never fail with 23505 and end in a consistent order", async () => {
    const [a, b, c, d] = [await insert(fx.a.id, 1), await insert(fx.a.id, 2), await insert(fx.a.id, 3), await insert(fx.a.id, 4)];
    const orders = [[a, b, c, d], [d, c, b, a], [b, a, d, c], [c, d, a, b]];
    const requests = [];
    for (let i = 0; i < 12; i += 1) {
      const order = orders[i % orders.length];
      requests.push(reorderCat(fx.a.id, order.map((id, index) => ({ id, position: index + 1 }))));
    }
    await Promise.all(requests);
    const final = await positions("category_id = $1", [fx.a.id]);
    assert.deepEqual(Object.values(final).sort(), [1, 2, 3, 4]);
    assert.equal(Object.keys(final).length, 4);
  });
}
