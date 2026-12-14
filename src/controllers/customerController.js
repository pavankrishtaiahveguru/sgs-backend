const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const customerService = require("../services/customerService");
const orderService = require("../services/orderService");

const list = asyncHandler(async (request, response) => {
  const result = await customerService.listCustomers(request.query);
  success(response, "Customers fetched successfully.", result);
});

const getById = asyncHandler(async (request, response) => {
  const customer = await customerService.getCustomer(request.params.id);
  success(response, "Customer fetched successfully.", { customer });
});

const getOrders = asyncHandler(async (request, response) => {
  const orders = await customerService.getCustomerOrders(request.params.id);
  success(response, "Customer orders fetched successfully.", { orders });
});

const updateStatus = asyncHandler(async (request, response) => {
  const customer = await customerService.updateStatus(
    request.params.id,
    request.body.status,
  );
  success(
    response,
    `Customer account ${request.body.status.toLowerCase()} successfully.`,
    { customer },
  );
});

const getProfile = asyncHandler(async (request, response) => {
  const customer = await customerService.getCustomer(request.auth.sub);
  success(response, "Customer fetched successfully.", { customer });
});

const updateProfile = asyncHandler(async (request, response) => {
  const customer = await customerService.updateProfile(request.auth.sub, request.body);
  success(response, "Profile updated successfully.", { customer });
});

const getOwnOrders = asyncHandler(async (request, response) => {
  const orders = await customerService.getCustomerOrders(request.auth.sub);
  success(response, "Customer orders fetched successfully.", { orders });
});

const getAddresses = asyncHandler(async (request, response) => {
  const addresses = await customerService.getAddresses(request.auth.sub);
  success(response, "Customer addresses fetched successfully.", { addresses });
});

const createAddress = asyncHandler(async (request, response) => {
  const address = await customerService.createAddress(request.auth.sub, request.body);
  success(response, "Address added successfully.", { address }, 201);
});

const updateAddress = asyncHandler(async (request, response) => {
  const address = await customerService.updateAddress(
    request.params.id,
    request.auth.sub,
    request.body,
  );
  success(response, "Address updated successfully.", { address });
});

const deleteAddress = asyncHandler(async (request, response) => {
  await customerService.deleteAddress(request.params.id, request.auth.sub);
  success(response, "Address deleted successfully.");
});

const checkoutQuote = asyncHandler(async (request, response) => {
  const quote = await orderService.buildQuote(request.auth.sub, request.body);
  success(response, "Checkout quote calculated.", { quote });
});

const createOrder = asyncHandler(async (request, response) => {
  const result = await orderService.createCustomerOrder(request.auth.sub, request.body);
  success(response, "Razorpay order created.", result, 201);
});

const getOrderById = asyncHandler(async (request, response) => {
  const order = await customerService.getOwnOrder(
    request.auth.sub,
    request.params.id,
  );
  success(response, "Order fetched successfully.", { order });
});

module.exports = {
  list,
  getById,
  getOrders,
  updateStatus,
  getProfile,
  updateProfile,
  getOwnOrders,
  getAddresses,
  createAddress,
  updateAddress,
  deleteAddress,
  checkoutQuote,
  createOrder,
  getOrderById,
};
