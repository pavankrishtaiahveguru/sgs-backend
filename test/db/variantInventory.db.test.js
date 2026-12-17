// Database-backed tests for variant images and variant-level stock.
//
// Like the other test/db files, these run ONLY against a dedicated test/staging
// PostgreSQL database with all migrations applied (SGS_TEST_DATABASE_URL), and
// are skipped otherwise. Uploads go to a temporary directory. Razorpay is
// replaced with in-process fakes; no payment or carrier request is ever made.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHmac, randomBytes, randomUUID } = require("node:crypto");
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
  test("variant inventory database integration tests", { skip: problem }, () => {});
} else {
  registerTests();
}

function registerTests() {
  const testUrl = process.env.SGS_TEST_DATABASE_URL;
  const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgs-variant-uploads-"));
  const KEY_SECRET = "test-key-secret";
  const WEBHOOK_SECRET = "test-webhook-secret";
  process.env.DATABASE_URL = testUrl;
  process.env.UPLOAD_DIR = uploadDir;
  process.env.RAZORPAY_KEY_ID = "rzp_test_fake";
  process.env.RAZORPAY_KEY_SECRET = KEY_SECRET;
  process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
  if (["127.0.0.1", "localhost", "::1"].includes(new URL(testUrl).hostname)) {
    process.env.DATABASE_SSL = "false";
  }

  const jwt = require("jsonwebtoken");
  const pool = require("../../src/config/database");
  const { env } = require("../../src/config/env");
  const { razorpay } = require("../../src/config/razorpay");
  const app = require("../../src/app");
  const orderService = require("../../src/services/orderService");

  const sfx = randomBytes(4).toString("hex");
  const PINCODE = "503111";
  const PNG = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(32),
  ]);
  const fx = {};
  const gatewayPayments = new Map();
  const originalRapidoPincodes = env.rapidoLocalServiceablePincodes;
  let server;
  let baseUrl;
  let sequence = 0;

  // Replace every gateway call this flow makes.
  razorpay.orders.create = async ({ amount, currency }) => ({
    id: `order_${randomUUID().replaceAll("-", "")}`,
    amount,
    currency,
  });
  razorpay.payments.fetch = async (id) => gatewayPayments.get(id);

  const one = async (sql, values = []) => (await pool.query(sql, values)).rows[0];
  const stockOf = async (variantId) =>
    (await one("SELECT stock FROM product_variants WHERE id = $1", [variantId])).stock;
  const imageOf = async (variantId) =>
    (await one("SELECT image_url FROM product_variants WHERE id = $1", [variantId]))
      .image_url;
  const fileExists = (imageUrl) =>
    fs.existsSync(path.join(uploadDir, imageUrl.replace("/uploads/", "")));
  const randomSku = () =>
    Array.from(randomBytes(5), (byte) => String.fromCharCode(65 + (byte % 26))).join("");

  async function api(method, url, { body, form, admin = true } = {}) {
    const response = await fetch(`${baseUrl}${url}`, {
      method,
      headers: {
        ...(admin ? { authorization: `Bearer ${fx.adminToken}` } : {}),
        ...(env.frontendUrl ? { origin: env.frontendUrl } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: form || (body ? JSON.stringify(body) : undefined),
    });
    return { status: response.status, body: await response.json() };
  }

  function imageForm(buffer = PNG, name = "swatch.png", type = "image/png") {
    const form = new FormData();
    form.append("image", new Blob([buffer], { type }), name);
    return form;
  }

  const uploadImage = (product, variantId, form = imageForm()) =>
    api("POST", `/api/admin/products/${product.id}/variants/${variantId}/image`, { form });

  const variantInput = (value, stock, extra = {}) => ({
    variant_name: "Size",
    size: value,
    sku: null,
    price: 100,
    stock,
    active: true,
    ...extra,
  });

  async function createProduct(variants) {
    sequence += 1;
    const response = await api("POST", "/api/admin/products", {
      body: {
        name: `Bangle ${sfx} ${sequence}`,
        sku: randomSku(),
        category_id: fx.categoryId,
        price: 100,
        weight: 100,
        weight_unit: "g",
        rapido_local_delivery_price: 40,
        active: true,
        variants,
      },
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body.data.product;
  }

  const byValue = (product, value) =>
    product.variants.find((variant) => variant.size === value);

  async function publicProduct(slug) {
    const response = await api("GET", `/api/products/slug/${slug}`, { admin: false });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body.data.product;
  }

  async function makeBuyer() {
    sequence += 1;
    return (
      await one("INSERT INTO users (name, email, mobile) VALUES ($1,$2,$3) RETURNING id", [
        "Variant Buyer",
        `variant-${sfx}-${sequence}@example.test`,
        `8${String(parseInt(sfx, 16) + sequence).padStart(9, "0").slice(-9)}`,
      ])
    ).id;
  }

  const checkoutInput = (product, variantId, quantity) => ({
    delivery_service: "RAPIDO_LOCAL",
    address: {
      recipient_name: "Variant Buyer",
      mobile: "9000000002",
      address_line_1: "1 Test Street",
      city: "Kamareddy",
      state: "Telangana",
      postal_code: PINCODE,
      country: "India",
    },
    items: [{ slug: product.slug, variant_id: variantId, quantity }],
  });

  async function placeOrder(product, variantId, quantity, buyerId) {
    const userId = buyerId || (await makeBuyer());
    await orderService.createCustomerOrder(userId, checkoutInput(product, variantId, quantity));
    const row = await one(
      `SELECT o.id AS order_id, o.total_amount, p.id AS payment_id, p.razorpay_order_id
       FROM orders o JOIN payments p ON p.order_id = o.id
       WHERE o.user_id = $1
       ORDER BY o.created_at DESC, p.attempt_number DESC LIMIT 1`,
      [userId],
    );
    return { ...row, userId };
  }

  const amountPaise = (order) => Math.round(Number(order.total_amount) * 100);

  function verifyInput(order, paymentId = `pay_${randomUUID().slice(0, 12)}`) {
    gatewayPayments.set(paymentId, {
      id: paymentId,
      order_id: order.razorpay_order_id,
      amount: amountPaise(order),
      currency: "INR",
      status: "captured",
      method: "upi",
    });
    return {
      razorpay_order_id: order.razorpay_order_id,
      razorpay_payment_id: paymentId,
      razorpay_signature: createHmac("sha256", KEY_SECRET)
        .update(`${order.razorpay_order_id}|${paymentId}`)
        .digest("hex"),
    };
  }

  function webhook(event, order, paymentId) {
    const raw = Buffer.from(
      JSON.stringify({
        id: `evt_${randomUUID()}`,
        event,
        payload: {
          payment: {
            entity: {
              id: paymentId,
              order_id: order.razorpay_order_id,
              amount: amountPaise(order),
              currency: "INR",
              status: event === "payment.captured" ? "captured" : "failed",
              method: "upi",
            },
          },
        },
      }),
    );
    const signature = createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex");
    return () => orderService.handleWebhook(raw, signature);
  }

  const deductions = async (orderId) =>
    (
      await one(
        `SELECT COUNT(*)::INTEGER AS n FROM inventory_transactions
         WHERE reference_id = $1 AND transaction_type = 'ORDER_DEDUCTION'`,
        [orderId],
      )
    ).n;

  const expire = async (orderId) => {
    await pool.query(
      `UPDATE inventory_reservations SET expires_at = NOW() - INTERVAL '1 minute'
       WHERE order_id = $1`,
      [orderId],
    );
    await pool.query(
      `UPDATE orders SET reservation_expires_at = NOW() - INTERVAL '1 minute'
       WHERE id = $1`,
      [orderId],
    );
  };

  test.before(async () => {
    env.rapidoLocalServiceablePincodes = [PINCODE];
    fx.categoryId = (
      await one("INSERT INTO categories (name, slug) VALUES ($1,$2) RETURNING id", [
        `Variant ${sfx}`,
        `variant-${sfx}`,
      ])
    ).id;
    const adminId = (
      await one(
        "INSERT INTO admins (name, email, password_hash) VALUES ($1,$2,'x') RETURNING id",
        ["Variant Admin", `variant-admin-${sfx}@example.test`],
      )
    ).id;
    fx.adminId = adminId;
    fx.adminToken = jwt.sign({ sub: adminId, type: "admin", role: "admin" }, env.jwtSecret);
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  test.after(async () => {
    env.rapidoLocalServiceablePincodes = originalRapidoPincodes;
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
    fs.rmSync(uploadDir, { recursive: true, force: true });
  });

  test("variants are created without images and accept one each", async () => {
    let product = await createProduct([variantInput("2-4", 3), variantInput("2-6", 3)]);
    assert.deepEqual(product.variants.map((v) => v.image_url), [null, null]);

    for (const value of ["2-4", "2-6"]) {
      const response = await uploadImage(product, byValue(product, value).id);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      product = response.body.data.product;
    }
    const first = byValue(product, "2-4").image_url;
    const second = byValue(product, "2-6").image_url;
    assert.match(first, new RegExp(`^/uploads/products/${product.id}/.+\\.png$`));
    assert.notEqual(first, second);
    assert.ok(fileExists(first) && fileExists(second));
    assert.equal(product.images.length, 0, "product images are unaffected");

    const detail = await publicProduct(product.slug);
    assert.equal(byValue(detail, "2-4").image_url, first);
    assert.equal(byValue(detail, "2-6").image_url, second);
    assert.ok(!("reserved_stock" in detail.variants[0]), "not exposed publicly");

    const list = await api("GET", "/api/admin/products");
    const listed = list.body.data.products.find((item) => item.id === product.id);
    assert.equal(byValue(listed, "2-4").image_url, first);
    assert.equal(byValue(listed, "2-4").reserved_stock, 0);
  });

  test("replacing and removing an image cleans up only unreferenced files", async () => {
    const product = await createProduct([variantInput("A", 1), variantInput("B", 1)]);
    const [a, b] = [byValue(product, "A"), byValue(product, "B")];
    await uploadImage(product, a.id);
    const original = await imageOf(a.id);

    await uploadImage(product, a.id);
    const replacement = await imageOf(a.id);
    assert.notEqual(replacement, original);
    assert.ok(!fileExists(original));
    assert.ok(fileExists(replacement));

    // Another variant pointing at the same file keeps it alive.
    await pool.query("UPDATE product_variants SET image_url = $2 WHERE id = $1", [
      b.id,
      replacement,
    ]);
    const removed = await api(
      "DELETE",
      `/api/admin/products/${product.id}/variants/${a.id}/image`,
    );
    assert.equal(removed.status, 200);
    assert.equal(await imageOf(a.id), null);
    assert.ok(fileExists(replacement));

    const deleted = await api(
      "DELETE",
      `/api/admin/products/${product.id}/variants/${b.id}`,
    );
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.ok(!fileExists(replacement));
  });

  test("deleting a product removes its variant image files", async () => {
    const product = await createProduct([variantInput("only", 1)]);
    await uploadImage(product, product.variants[0].id);
    const imageUrl = await imageOf(product.variants[0].id);
    const response = await api("DELETE", `/api/admin/products/${product.id}`);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.ok(!fileExists(imageUrl));
  });

  test("invalid, oversized, missing and misaddressed uploads are rejected", async () => {
    const product = await createProduct([variantInput("A", 1)]);
    const other = await createProduct([variantInput("A", 1)]);
    const variantId = product.variants[0].id;
    const tooLarge = Buffer.concat([PNG, Buffer.alloc(env.maxImageSizeMb * 1024 * 1024)]);

    for (const [form, status] of [
      [imageForm(Buffer.from("GIF89a"), "a.gif", "image/gif"), 400],
      [imageForm(Buffer.from("not an image"), "a.png", "image/png"), 400],
      [imageForm(tooLarge), 400],
      [new FormData(), 400],
    ]) {
      const response = await uploadImage(product, variantId, form);
      assert.equal(response.status, status, JSON.stringify(response.body));
    }
    assert.equal((await uploadImage(other, variantId)).status, 404);
    assert.equal(await imageOf(variantId), null);
    assert.equal(
      (await api("POST", `/api/admin/products/${product.id}/variants/${variantId}/image`, {
        form: imageForm(),
        admin: false,
      })).status,
      401,
    );
  });

  test("a failed upload leaves the saved product and its images untouched", async () => {
    const product = await createProduct([variantInput("A", 3), variantInput("B", 4)]);
    const [a, b] = [byValue(product, "A"), byValue(product, "B")];
    await uploadImage(product, a.id);
    const url = `/api/admin/products/${product.id}`;
    const before = (await api("GET", url)).body.data.product;

    for (const variantId of [a.id, b.id]) {
      const response = await uploadImage(
        product,
        variantId,
        imageForm(Buffer.from("not an image"), "a.png", "image/png"),
      );
      assert.equal(response.status, 400);
      assert.equal(response.body.message, "Image content does not match its file type.");
    }
    assert.deepEqual((await api("GET", url)).body.data.product, before);
    assert.ok(fileExists(byValue(before, "A").image_url));

    const shopper = jwt.sign({ sub: randomUUID(), type: "customer" }, env.jwtSecret);
    for (const method of ["POST", "DELETE"]) {
      const response = await fetch(`${baseUrl}${url}/variants/${a.id}/image`, {
        method,
        headers: { authorization: `Bearer ${shopper}` },
      });
      assert.equal(response.status, 403);
      const malformed = await api(method, `${url}/variants/not-a-uuid/image`);
      assert.equal(malformed.status, 400);
    }
    assert.equal(await imageOf(a.id), byValue(before, "A").image_url);
  });

  test("reordering and editing keep each image with its variant", async () => {
    let product = await createProduct([variantInput("A", 4), variantInput("B", 4)]);
    for (const variant of product.variants) await uploadImage(product, variant.id);
    const before = Object.fromEntries(
      await Promise.all(product.variants.map(async (v) => [v.id, await imageOf(v.id)])),
    );

    const response = await api("PUT", `/api/admin/products/${product.id}`, {
      body: {
        variants: [...product.variants].reverse().map((v, index) =>
          variantInput(v.size, v.stock, {
            id: v.id,
            previous_stock: v.stock,
            display_order: index,
            // The product form cannot set or clear an image through this call.
            image_url: "/uploads/products/elsewhere.png",
          }),
        ),
      },
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    product = response.body.data.product;
    assert.deepEqual(product.variants.map((v) => v.size), ["B", "A"]);
    for (const variant of product.variants) {
      assert.equal(variant.image_url, before[variant.id]);
    }
  });

  test("each variant's stock is independent and drives the public figures", async () => {
    const product = await createProduct([
      variantInput("zero", 0),
      variantInput("one", 1),
      variantInput("edge", 5),
      variantInput("many", 25),
    ]);
    const response = await api("PATCH", "/api/admin/inventory/adjust", {
      body: {
        product_id: product.id,
        variant_id: byValue(product, "many").id,
        type: "remove",
        quantity: 19,
      },
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));

    const detail = await publicProduct(product.slug);
    assert.deepEqual(
      Object.fromEntries(detail.variants.map((v) => [v.size, v.available_stock])),
      { zero: 0, one: 1, edge: 5, many: 6 },
    );
    assert.ok(detail.variants.every((v) => v.low_stock_threshold === 5));
    assert.equal(detail.available_stock, 12);

    const negative = await api("PATCH", "/api/admin/inventory/adjust", {
      body: {
        product_id: product.id,
        variant_id: byValue(product, "one").id,
        type: "remove",
        quantity: 2,
      },
    });
    assert.equal(negative.status, 400);
    const negativeForm = await api("PUT", `/api/admin/products/${product.id}`, {
      body: { variants: [variantInput("one", -1, { id: byValue(product, "one").id })] },
    });
    assert.equal(negativeForm.status, 400);
    assert.equal(await stockOf(byValue(product, "one").id), 1);
  });

  test("a stale product form cannot put sold units back", async () => {
    const product = await createProduct([variantInput("A", 5), variantInput("B", 5)]);
    const [a, b] = [byValue(product, "A"), byValue(product, "B")];
    // Stock moves after the form was loaded.
    await pool.query("UPDATE product_variants SET stock = 2 WHERE id = $1", [a.id]);
    const save = (aStock, bStock) =>
      api("PUT", `/api/admin/products/${product.id}`, {
        body: {
          variants: [
            variantInput("A", aStock, { id: a.id, previous_stock: 5 }),
            variantInput("B", bStock, { id: b.id, previous_stock: 5 }),
          ],
        },
      });

    assert.equal((await save(5, 8)).status, 200);
    assert.equal(await stockOf(a.id), 2);
    assert.equal(await stockOf(b.id), 8);

    const conflict = await save(9, 8);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.errors[0].field, "variants.0.stock");
    assert.equal(await stockOf(a.id), 2);
  });

  test("checkout rejects unavailable and excessive variant quantities", async () => {
    const product = await createProduct([variantInput("none", 0), variantInput("two", 2)]);
    const buyer = await makeBuyer();
    const order = (value, quantity) =>
      orderService.createCustomerOrder(
        buyer,
        checkoutInput(product, byValue(product, value).id, quantity),
      );
    const rejects = (promise, code) =>
      assert.rejects(promise, (error) => {
        assert.equal(error.statusCode, 409, error.message);
        assert.equal(error.errors[0].code, code);
        return true;
      });

    await rejects(order("none", 1), "OUT_OF_STOCK");
    await rejects(order("two", 3), "INSUFFICIENT_STOCK");
    await assert.rejects(
      orderService.createCustomerOrder(buyer, checkoutInput(product, product.id, 1)),
      (error) => error.statusCode === 409,
      "a product ID is not accepted as a variant ID",
    );
  });

  test("two buyers cannot both take the last unit", async () => {
    const product = await createProduct([variantInput("last", 1), variantInput("other", 4)]);
    const last = byValue(product, "last").id;
    const buyers = [await makeBuyer(), await makeBuyer()];
    const results = await Promise.allSettled(
      buyers.map((buyer) =>
        orderService.createCustomerOrder(buyer, checkoutInput(product, last, 1)),
      ),
    );
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    const reason = results.find((r) => r.status === "rejected").reason;
    assert.equal(reason.statusCode, 409, reason.message);
    const reserved = await one(
      `SELECT COALESCE(SUM(quantity), 0)::INTEGER AS n FROM inventory_reservations
       WHERE variant_id = $1 AND status = 'RESERVED'`,
      [last],
    );
    assert.equal(reserved.n, 1);
    const detail = await publicProduct(product.slug);
    assert.equal(byValue(detail, "last").available_stock, 0);
    assert.equal(byValue(detail, "other").available_stock, 4);
  });

  test("simultaneous orders for plentiful stock all succeed", async () => {
    const product = await createProduct([variantInput("A", 20)]);
    const variantId = product.variants[0].id;
    for (let round = 0; round < 3; round += 1) {
      const buyers = [await makeBuyer(), await makeBuyer(), await makeBuyer()];
      const results = await Promise.allSettled(
        buyers.map((buyer) =>
          orderService.createCustomerOrder(buyer, checkoutInput(product, variantId, 1)),
        ),
      );
      assert.deepEqual(
        results.filter((r) => r.status === "rejected").map((r) => r.reason.message),
        [],
      );
    }
    assert.equal((await publicProduct(product.slug)).variants[0].available_stock, 11);
  });

  test("admin responses keep physical stock while the storefront sees availability", async () => {
    const product = await createProduct([variantInput("A", 5)]);
    const variantId = product.variants[0].id;
    await placeOrder(product, variantId, 2);
    const admin = await api("GET", `/api/admin/products/${product.id}`);
    assert.equal(admin.body.data.product.variants[0].stock, 5);
    assert.equal(admin.body.data.product.variants[0].reserved_stock, 2);
    const detail = await publicProduct(product.slug);
    assert.equal(detail.variants[0].available_stock, 3);
  });

  test("repeated payment verification and webhooks deduct once", async () => {
    const product = await createProduct([variantInput("A", 5), variantInput("B", 5)]);
    const [a, b] = [byValue(product, "A"), byValue(product, "B")];
    const order = await placeOrder(product, a.id, 2);
    assert.equal(await stockOf(a.id), 5, "reserved, not yet deducted");

    const input = verifyInput(order);
    await orderService.verifyCustomerPayment(order.userId, input);
    await orderService.verifyCustomerPayment(order.userId, input);
    const captured = webhook("payment.captured", order, input.razorpay_payment_id);
    await captured();
    assert.equal((await captured()).duplicate, true);

    assert.equal(await stockOf(a.id), 3);
    assert.equal(await stockOf(b.id), 5);
    assert.equal(await deductions(order.order_id), 1);
  });

  test("a failed payment holds stock until expiry, then frees it", async () => {
    const product = await createProduct([variantInput("A", 1)]);
    const variantId = product.variants[0].id;
    const order = await placeOrder(product, variantId, 1);
    await webhook("payment.failed", order, `pay_${randomUUID().slice(0, 12)}`)();
    assert.equal((await publicProduct(product.slug)).variants[0].available_stock, 0);

    await expire(order.order_id);
    await orderService.expirePendingOrders();
    await orderService.expirePendingOrders();
    assert.equal((await publicProduct(product.slug)).variants[0].available_stock, 1);
    assert.equal(await stockOf(variantId), 1);
    const restored = await one(
      `SELECT COUNT(*)::INTEGER AS n FROM inventory_transactions
       WHERE reference_id = $1 AND transaction_type = 'ORDER_CANCELLATION'`,
      [order.order_id],
    );
    assert.equal(restored.n, 1);
  });

  test("a payment captured after expiry is flagged and deducts nothing", async () => {
    const product = await createProduct([variantInput("A", 2)]);
    const variantId = product.variants[0].id;
    const order = await placeOrder(product, variantId, 2);
    await expire(order.order_id);
    await orderService.expirePendingOrders();

    await webhook("payment.captured", order, `pay_${randomUUID().slice(0, 12)}`)();
    assert.equal(await stockOf(variantId), 2);
    assert.equal(await deductions(order.order_id), 0);
    const row = await one("SELECT payment_status FROM orders WHERE id = $1", [order.order_id]);
    assert.equal(row.payment_status, "RECONCILIATION_REQUIRED");
  });

  test("removing an ordered variant from the form keeps its history", async () => {
    const product = await createProduct([variantInput("A", 3), variantInput("B", 3)]);
    const [a, b] = [byValue(product, "A"), byValue(product, "B")];
    const order = await placeOrder(product, a.id, 1);
    await orderService.verifyCustomerPayment(order.userId, verifyInput(order));

    const response = await api("PUT", `/api/admin/products/${product.id}`, {
      body: { variants: [variantInput("B", 3, { id: b.id, previous_stock: 3 })] },
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const item = await one("SELECT variant_id FROM order_items WHERE order_id = $1", [
      order.order_id,
    ]);
    assert.equal(item.variant_id, a.id);
    assert.deepEqual((await publicProduct(product.slug)).variants.map((v) => v.size), ["B"]);
  });
}
