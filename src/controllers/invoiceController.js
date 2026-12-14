const asyncHandler = require("../utils/asyncHandler");
const AppError = require("../utils/appError");
const customerService = require("../services/customerService");
const invoiceService = require("../services/invoiceService");
const orderRepository = require("../repositories/orderRepository");
const orderService = require("../services/orderService");

function sendInvoice(response, order) {
  return invoiceService.generateInvoice(order).then(({ buffer, filename }) =>
    response
      .status(200)
      .set({
        "Cache-Control": "private, no-store, max-age=0",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(buffer.length),
        "Content-Type": "application/pdf",
        "Pragma": "no-cache",
        "X-Content-Type-Options": "nosniff",
      })
      .send(buffer),
  );
}

const downloadAdmin = asyncHandler(async (request, response) => {
  const order = await orderRepository.getAdminOrderById(request.params.id);
  if (!order) throw new AppError("Order not found.", 404);
  return sendInvoice(response, order);
});

const downloadCustomer = asyncHandler(async (request, response) => {
  const order = await customerService.getOwnOrder(
    request.customer.id,
    request.params.id,
  );
  return sendInvoice(response, {
    ...order,
    customer_name: request.customer.name,
    customer_email: request.customer.email,
    customer_mobile: request.customer.mobile,
  });
});

const downloadGuest = asyncHandler(async (request, response) => {
  const order = await orderService.getGuestOrder(
    request.params.id,
    request.get("x-guest-order-token"),
  );
  return sendInvoice(response, order);
});

module.exports = { downloadAdmin, downloadCustomer, downloadGuest };
