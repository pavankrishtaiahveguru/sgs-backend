const assert = require("node:assert/strict");
const test = require("node:test");
const invoiceService = require("../src/services/invoiceService");

function createPaidOrder(overrides = {}) {
  return {
    id: "order-id",
    order_number: "SGS-TEST-1001",
    created_at: "2025-03-10T10:30:00.000Z",
    payment_status: "PAID",
    shipping_status: "CONFIRMED",
    is_guest_order: true,
    guest_name: "Test Guest",
    guest_mobile: "9876543210",
    shipping_address: {
      recipient_name: "Test Guest",
      mobile: "9876543210",
      address_line_1: "12 Market Road",
      city: "Kamareddy",
      state: "Telangana",
      postal_code: "503111",
      country: "India",
    },
    subtotal: "199.00",
    discount: "9.00",
    shipping_amount: "5.00",
    tax_amount: "7.00",
    total_amount: "221.00",
    coupon_id: "coupon-id",
    items: [
      {
        product_name: "Invoice test item",
        sku: "TEST-001",
        variant_name: "Gold",
        quantity: 2,
        unit_price: "99.50",
        line_total: "199.00",
      },
    ],
    payments: [{ status: "CAPTURED", method: "upi" }],
    ...overrides,
  };
}

test("generates a stable A4 invoice from persisted order data", async () => {
  const first = await invoiceService.generateInvoice(createPaidOrder());
  const second = await invoiceService.generateInvoice(createPaidOrder());
  const pdfText = first.buffer.toString("latin1");

  assert.equal(first.invoiceNumber, "INV-SGS-TEST-1001");
  assert.equal(second.invoiceNumber, first.invoiceNumber);
  assert.equal(first.filename, "INV-SGS-TEST-1001.pdf");
  assert.equal(first.buffer.subarray(0, 5).toString(), "%PDF-");
  assert.match(pdfText, /\/Type \/Page/);
  assert.match(pdfText, /\/MediaBox \[0 0 595\.28 841\.89\]/);
  assert.deepEqual(invoiceService.invoiceTotals(createPaidOrder()), [
    ["Subtotal", "INR 199.00"],
    ["Discount", "INR 9.00"],
    ["Coupon", "Applied (code not recorded)"],
    ["Shipping", "INR 5.00"],
    ["Tax", "INR 7.00"],
    ["Grand total", "INR 221.00"],
  ]);
});

test("does not issue invoices for unpaid or cancelled orders", async () => {
  await assert.rejects(
    invoiceService.generateInvoice(
      createPaidOrder({ payment_status: "PENDING" }),
    ),
    { statusCode: 409 },
  );
  await assert.rejects(
    invoiceService.generateInvoice(
      createPaidOrder({ shipping_status: "CANCELLED" }),
    ),
    { statusCode: 409 },
  );
});
