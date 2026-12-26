const customerRepository = require("../repositories/customerRepository");
const orderRepository = require("../repositories/orderRepository");
const orderTrackingRepository = require("../repositories/orderTrackingRepository");
const AppError = require("../utils/appError");

async function listCustomers(query) {
  const result = await customerRepository.listCustomers(query);
  return {
    customers: result.customers,
    pagination: {
      page: query.page,
      limit: query.limit,
      total: result.total,
      totalPages: Math.ceil(result.total / query.limit),
    },
  };
}

async function getCustomer(id) {
  const customer = await customerRepository.getCustomerById(id);
  if (!customer) throw new AppError("Customer not found.", 404);
  return customer;
}

async function getCustomerOrders(id) {
  await getCustomer(id);
  return customerRepository.getCustomerOrders(id);
}

async function updateStatus(id, status) {
  await getCustomer(id);
  return customerRepository.updateCustomerStatus(id, status);
}

async function updateProfile(id, input) {
  const customer = await customerRepository.updateCustomerProfile(id, input);
  if (!customer) throw new AppError("This customer account is not active.", 403);
  return customer;
}

async function getAddresses(id) {
  return customerRepository.getCustomerAddresses(id);
}

async function createAddress(id, input) {
  return customerRepository.createCustomerAddress(id, input);
}

async function updateAddress(addressId, userId, input) {
  const address = await customerRepository.updateCustomerAddress(addressId, userId, input);
  if (!address) throw new AppError("Address not found.", 404);
  return address;
}

async function deleteAddress(addressId, userId) {
  const address = await customerRepository.deleteCustomerAddress(addressId, userId);
  if (!address) throw new AppError("Address not found.", 404);
  return address;
}

async function getOwnOrder(userId, orderId) {
  // A malformed id is simply not an order; without this PostgreSQL rejects the cast.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId)) {
    throw new AppError("Order not found.", 404);
  }
  const order = await orderRepository.getOrderById(orderId, userId);
  if (!order) throw new AppError("Order not found.", 404);
  const tracking = await orderTrackingRepository.getTrackingDetails(orderId);
  return { ...order, ...tracking };
}

module.exports = {
  listCustomers,
  getCustomer,
  getCustomerOrders,
  updateStatus,
  updateProfile,
  getAddresses,
  createAddress,
  updateAddress,
  deleteAddress,
  getOwnOrder,
};
