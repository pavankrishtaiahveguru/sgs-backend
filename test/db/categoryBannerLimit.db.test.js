// Database-backed tests for the 4-banners-per-category limit (migration 043).
// Real PostgreSQL concurrency: advisory lock, transaction and unique index.
//
// Like the other test/db files, these run ONLY against a dedicated test/staging
// PostgreSQL database with all migrations applied (SGS_TEST_DATABASE_URL), and
// are skipped otherwise:
//
//   SGS_TEST_DATABASE_URL=postgres://user@127.0.0.1:5432/sgs_staging_test \
//     node --test test/db/categoryBannerLimit.db.test.js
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
  test("category banner limit database integration tests", { skip: problem }, () => {});
} else {
  registerTests();
}

function registerTests() {
  const testUrl = process.env.SGS_TEST_DATABASE_URL;
  const os = require("node:os");
  const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgs-banner-uploads-"));
  process.env.DATABASE_URL = testUrl;
  process.env.UPLOAD_DIR = uploadDir;
  if (["127.0.0.1", "localhost", "::1"].includes(new URL(testUrl).hostname)) {
    process.env.DATABASE_SSL = "false";
  }
  const pool = require("../../src/config/database");
  const bannerRepository = require("../../src/repositories/bannerRepository");
  const bannerService = require("../../src/services/bannerService");

  const sfx = randomBytes(4).toString("hex");
  const PNG = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(32),
  ]);
  const png = () => [{ originalname: "b.png", mimetype: "image/png", size: PNG.length, buffer: PNG }];
  const images = () => ({ desktop_image: png(), mobile_image: png() });
  const fx = {};
  const one = async (sql, values = []) => (await pool.query(sql, values)).rows[0];
  const count = async (where, values) =>
    Number((await one(`SELECT COUNT(*) FROM hero_banners WHERE ${where}`, values)).count);
  const rejects = (promise, status, pattern) =>
    assert.rejects(promise, (error) => {
      assert.equal(error.statusCode, status, error.message);
      if (pattern) assert.match(error.message, pattern);
      return true;
    });
  const raw = (categoryId, position, active = true) => ({
    eyebrow: null, title: `raw ${position}`, highlight: null, description: null,
    desktop_image: `/uploads/banners/x/d${position}.png`,
    mobile_image: `/uploads/banners/x/m${position}.png`,
    alt_text: null, type: "CATEGORY", category_id: categoryId, position, active,
  });
  const createVia = (categoryId, position, active = true) =>
    bannerService.createBanner(
      { type: "CATEGORY", category_id: categoryId, position, active, title: `t${position}` },
      images(),
    );

  test.before(async () => {
    for (const key of ["a", "b", "c"]) {
      fx[key] = await one(
        "INSERT INTO categories (name, slug) VALUES ($1, $2) RETURNING id",
        [`Banner Cat ${key} ${sfx}`, `banner-cat-${key}-${sfx}`],
      );
    }
  });

  test.after(async () => {
    await pool.query("DELETE FROM hero_banners WHERE category_id = ANY($1::UUID[]) OR title LIKE $2", [
      [fx.a.id, fx.b.id, fx.c.id], `home-${sfx}%`,
    ]);
    await pool.query("DELETE FROM categories WHERE id = ANY($1::UUID[])", [[fx.a.id, fx.b.id, fx.c.id]]);
    await pool.end();
    fs.rmSync(uploadDir, { recursive: true, force: true });
  });

  test("migration 043 widens category positions to 4 and keeps HOME at 6", async () => {
    await assert.rejects(
      pool.query(`INSERT INTO hero_banners (type, category_id, position, display_order, title, desktop_image, mobile_image)
                  VALUES ('CATEGORY', $1, 5, 5, 't', 'x', 'y')`, [fx.a.id]),
      (error) => error.code === "23514",
    );
    await assert.rejects(
      pool.query(`INSERT INTO hero_banners (type, position, display_order, title, desktop_image, mobile_image)
                  VALUES ('HOME', 7, 7, 't', 'x', 'y')`),
      (error) => error.code === "23514",
    );
  });

  test("service: first banner, up to 4 (active and inactive), fifth rejected with 409", async () => {
    await createVia(fx.a.id, 1);
    await createVia(fx.a.id, 2, false);
    await createVia(fx.a.id, 3);
    await createVia(fx.a.id, 4, false);
    assert.equal(await count("category_id = $1", [fx.a.id]), 4);
    await rejects(createVia(fx.a.id, 1), 409, /Maximum 4 banners are allowed for this category\./);
    assert.equal(await count("category_id = $1", [fx.a.id]), 4);
  });

  test("service: a different category and homepage banners are unaffected", async () => {
    await createVia(fx.b.id, 1);
    assert.equal(await count("category_id = $1", [fx.b.id]), 1);
    const used = (await pool.query("SELECT position FROM hero_banners WHERE type = 'HOME'")).rows.map((row) => row.position);
    const free = [1, 2, 3, 4, 5, 6].find((position) => !used.includes(position));
    if (free) {
      // a category with 4 banners must not stop a homepage banner being created
      const home = await bannerService.createBanner(
        { type: "HOME", position: free, active: true, title: `home-${sfx}` },
        images(),
      );
      assert.equal(home.type, "HOME");
      await bannerService.deleteBanner(home.id);
    }
  });

  test("service: editing inside a full category works and preserves images", async () => {
    const [target] = (await pool.query("SELECT * FROM hero_banners WHERE category_id = $1 AND position = 2", [fx.a.id])).rows;
    const updated = await bannerService.updateBanner(target.id, { title: "Edited", active: true });
    assert.equal(updated.title, "Edited");
    assert.equal(updated.active, true);
    assert.equal(updated.desktop_image, target.desktop_image);
    assert.equal(updated.mobile_image, target.mobile_image);
    const swapped = await bannerService.updateBanner(target.id, { position: 2, category_id: fx.a.id });
    assert.equal(swapped.position, 2);
  });

  test("service: moving into a full category is refused, into one with room is allowed", async () => {
    const mover = (await pool.query("SELECT id FROM hero_banners WHERE category_id = $1", [fx.b.id])).rows[0];
    await rejects(bannerService.updateBanner(mover.id, { category_id: fx.a.id, position: 1 }), 409, /Maximum 4/);
    assert.equal((await one("SELECT category_id FROM hero_banners WHERE id = $1", [mover.id])).category_id, fx.b.id);
    const moved = await bannerService.updateBanner(mover.id, { category_id: fx.c.id, position: 3 });
    assert.equal(moved.category_id, fx.c.id);
    await bannerService.updateBanner(mover.id, { category_id: fx.b.id, position: 1 });
  });

  test("service: deleting frees capacity", async () => {
    const victim = (await pool.query("SELECT id FROM hero_banners WHERE category_id = $1 AND position = 4", [fx.a.id])).rows[0];
    await bannerService.deleteBanner(victim.id);
    assert.equal(await count("category_id = $1", [fx.a.id]), 3);
    await createVia(fx.a.id, 4);
    assert.equal(await count("category_id = $1", [fx.a.id]), 4);
  });

  test("concurrent creates cannot exceed 4 (repository, real transactions)", async () => {
    await pool.query("DELETE FROM hero_banners WHERE category_id = $1", [fx.c.id]);
    const attempts = Array.from({ length: 12 }, (_, index) =>
      bannerRepository.createBanner(raw(fx.c.id, (index % 4) + 1), { maxPerCategory: 4 }).then(
        () => "ok",
        (error) => error.statusCode === 409 ? "limit" : error.code === "23505" ? "position" : `other:${error.message}`,
      ),
    );
    const outcomes = await Promise.all(attempts);
    assert.equal(outcomes.filter((o) => o === "ok").length, 4, JSON.stringify(outcomes));
    assert.equal(outcomes.filter((o) => o.startsWith("other")).length, 0, JSON.stringify(outcomes));
    assert.equal(await count("category_id = $1", [fx.c.id]), 4);
  });

  test("creates wait on the per-category lock (serialisation is real)", async () => {
    await pool.query("DELETE FROM hero_banners WHERE category_id = $1", [fx.c.id]);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`hero_banners:category:${fx.c.id}`]);
      let finished = false;
      const pending = bannerRepository
        .createBanner(raw(fx.c.id, 1), { maxPerCategory: 4 })
        .finally(() => { finished = true; });
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(finished, false, "create must block while another transaction holds the category lock");
      assert.equal(await count("category_id = $1", [fx.c.id]), 0);
      await holder.query("COMMIT");
      await pending;
      assert.equal(await count("category_id = $1", [fx.c.id]), 1);
    } finally {
      holder.release();
    }
  });

  test("the count check itself rejects when the category is full, even without a position clash", async () => {
    await pool.query("DELETE FROM hero_banners WHERE category_id = $1", [fx.c.id]);
    for (const position of [1, 2, 3, 4]) await bannerRepository.createBanner(raw(fx.c.id, position, position > 2), { maxPerCategory: 4 });
    await rejects(bannerRepository.createBanner(raw(fx.c.id, 4), { maxPerCategory: 4 }), 409, /Maximum 4/);
    // A caller that bypasses the service still cannot exceed the cap at the database.
    await assert.rejects(
      bannerRepository.createBanner(raw(fx.c.id, 5), { maxPerCategory: 4 }),
      (error) => error.statusCode === 409 || error.code === "23514",
    );
    assert.equal(await count("category_id = $1", [fx.c.id]), 4);
  });

  test("concurrent moves into a category with one free slot admit exactly one", async () => {
    await pool.query("DELETE FROM hero_banners WHERE category_id = ANY($1::UUID[])", [[fx.a.id, fx.b.id, fx.c.id]]);
    for (const position of [1, 2, 3]) await bannerRepository.createBanner(raw(fx.a.id, position), { maxPerCategory: 4 });
    const m1 = await bannerRepository.createBanner(raw(fx.b.id, 1), { maxPerCategory: 4 });
    const m2 = await bannerRepository.createBanner(raw(fx.c.id, 1), { maxPerCategory: 4 });
    const outcomes = await Promise.all([m1, m2].map((banner) =>
      bannerRepository.updateBanner(banner.id, { category_id: fx.a.id, position: 4 }, { capacityCheck: { categoryId: fx.a.id, max: 4 } })
        .then(() => "ok", (error) => (error.statusCode === 409 ? "limit" : error.code === "23505" ? "position" : `other:${error.message}`)),
    ));
    assert.equal(outcomes.filter((o) => o === "ok").length, 1, JSON.stringify(outcomes));
    assert.equal(await count("category_id = $1", [fx.a.id]), 4);
  });
}
