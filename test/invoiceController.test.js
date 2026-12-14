const assert = require("node:assert/strict");
const test = require("node:test");
const customerService = require("../src/services/customerService");
const invoiceController = require("../src/controllers/invoiceController");
const invoiceService = require("../src/services/invoiceService");
const orderRepository = require("../src/repositories/orderRepository");
const orderService = require("../src/services/orderService");

function invoke(handler, request) {
  return new Promise((resolve, reject) => {
    const response = {
      headers: {},
      statusCode: 0,
      status(code) {
        this.statusCode = code;
        return this;
      },
      set(headers) {
        this.headers = headers;
        return this;
      },
      send(buffer) {
        resolve({ statusCode: this.statusCode, headers: this.headers, buffer });
        return this;
      },
    };
    handler(request, response, reject);
  });
}

test("customer, guest, and admin invoice handlers use their verified order sources", async () => {
  const originalGetOwnOrder = customerService.getOwnOrder;
  const originalGetGuestOrder = orderService.getGuestOrder;
  const originalGetAdminOrderById = orderRepository.getAdminOrderById;
  const originalGenerateInvoice = invoiceService.generateInvoice;
  const calls = [];

  customerService.getOwnOrder = async (userId, orderId) => {
    calls.push(["customer", userId, orderId]);
    return { id: orderId, order_number: "CUSTOMER-1" };
  };
  orderService.getGuestOrder = async (orderId, token) => {
    calls.push(["guest", orderId, token]);
    return { id: orderId, order_number: "GUEST-1" };
  };
  orderRepository.getAdminOrderById = async (orderId) => {
    calls.push(["admin", orderId]);
    return { id: orderId, order_number: "ADMIN-1" };
  };
  invoiceService.generateInvoice = async (order) => ({
    buffer: Buffer.from(order.order_number),
    filename: `${order.order_number}.pdf`,
  });

  try {
    const customerResponse = await invoke(invoiceController.downloadCustomer, {
      customer: {
        id: "authenticated-customer",
        name: "Customer Name",
        email: "customer@example.test",
        mobile: "9876543210",
      },
      params: { id: "customer-order" },
    });
    const guestResponse = await invoke(invoiceController.downloadGuest, {
      params: { id: "guest-order" },
      get: (name) =>
        name.toLowerCase() === "x-guest-order-token" ? "verified-token" : null,
    });
    const adminResponse = await invoke(invoiceController.downloadAdmin, {
      params: { id: "admin-order" },
    });

    assert.deepEqual(calls, [
      ["customer", "authenticated-customer", "customer-order"],
      ["guest", "guest-order", "verified-token"],
      ["admin", "admin-order"],
    ]);
    assert.equal(customerResponse.headers["Content-Type"], "application/pdf");
    assert.equal(guestResponse.buffer.toString(), "GUEST-1");
    assert.equal(adminResponse.buffer.toString(), "ADMIN-1");
  } finally {
    customerService.getOwnOrder = originalGetOwnOrder;
    orderService.getGuestOrder = originalGetGuestOrder;
    orderRepository.getAdminOrderById = originalGetAdminOrderById;
    invoiceService.generateInvoice = originalGenerateInvoice;
  }
});
