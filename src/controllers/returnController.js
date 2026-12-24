const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const service = require("../services/returnService");

const tokenFrom = (request) => request.get("x-return-token") || request.body?.token;

module.exports = {
  lookup: asyncHandler(async (req, res) => {
    const data = await service.lookupOrder({
      orderNumber: req.body.order_number,
      contact: req.body.contact,
    });
    success(res, "Order found.", data);
  }),
  submitSimple: asyncHandler(async (req, res) => {
    const request = await service.submitSimpleRequest({
      orderNumber: req.body.order_number,
      contact: req.body.contact,
      type: req.body.type,
    });
    success(res, "Your request has been submitted.", { request }, 201);
  }),
  order: asyncHandler(async (req, res) => {
    success(res, "Order fetched.", await service.getOrderByToken(tokenFrom(req)));
  }),
  submit: asyncHandler(async (req, res) => {
    const request = await service.submitRequest(req.body.token, req.body);
    success(res, "Your request has been submitted.", { request }, 201);
  }),
  requestsByToken: asyncHandler(async (req, res) => {
    success(res, "Requests fetched.", { requests: await service.listByToken(tokenFrom(req)) });
  }),
  policy: asyncHandler(async (_req, res) => {
    success(res, "Policy fetched.", { policy: await service.getPublicPolicy() });
  }),
  mine: asyncHandler(async (req, res) => {
    success(res, "Requests fetched.", { requests: await service.listMine(req.customer.id) });
  }),
  mineById: asyncHandler(async (req, res) => {
    success(res, "Request fetched.", {
      request: await service.getMine(req.customer.id, req.params.id),
    });
  }),

  adminList: asyncHandler(async (req, res) => {
    const [result, stats] = await Promise.all([
      service.adminList(req.query),
      service.adminStats(req.query.type, req.query.category),
    ]);
    success(res, "Requests fetched.", { ...result, stats });
  }),
  adminDetail: asyncHandler(async (req, res) => {
    success(res, "Request fetched.", { request: await service.adminDetail(req.params.id) });
  }),
  approve: asyncHandler(async (req, res) => {
    success(res, "Request approved.", {
      request: await service.approve(req.params.id, req.admin, req.body.note),
    });
  }),
  reject: asyncHandler(async (req, res) => {
    success(res, "Request rejected.", {
      request: await service.reject(req.params.id, req.admin, req.body.reason),
    });
  }),
  transportCharge: asyncHandler(async (req, res) => {
    success(res, "Return transport charge recorded.", {
      request: await service.recordTransportCharge(req.params.id, req.admin, req.body.amount_paise, req.body.reason),
    });
  }),
  correctTransportCharge: asyncHandler(async (req, res) => {
    success(res, "Return transport charge corrected.", {
      request: await service.correctTransportCharge(req.params.id, req.admin, {
        amountPaise: req.body.amount_paise,
        expectedPaise: req.body.expected_paise,
        reason: req.body.reason,
      }),
    });
  }),
  arrangeShipment: asyncHandler(async (req, res) => {
    success(res, "Return shipment recorded.", {
      request: await service.arrangeShipment(req.params.id, req.admin, req.body),
    });
  }),
  updateShipment: asyncHandler(async (req, res) => {
    success(res, "Return shipment updated.", {
      request: await service.updateShipment(req.params.id, req.admin, req.body.status, req.body.note),
    });
  }),
  confirmReceipt: asyncHandler(async (req, res) => {
    success(res, "Receipt confirmed.", {
      request: await service.confirmReceipt(req.params.id, req.admin, req.body.note),
    });
  }),
  inspect: asyncHandler(async (req, res) => {
    success(res, "Inspection recorded.", {
      request: await service.inspect(req.params.id, req.admin, req.body),
    });
  }),
  close: asyncHandler(async (req, res) => {
    success(res, "Request closed.", {
      request: await service.closeRequest(req.params.id, req.admin, req.body.note),
    });
  }),
  replacement: asyncHandler(async (req, res) => {
    success(res, "Replacement order created.", {
      request: await service.createReplacementOrder(req.params.id, req.admin),
    });
  }),
  syncReplacement: asyncHandler(async (req, res) => {
    success(res, "Replacement status refreshed.", { request: await service.syncReplacement(req.params.id, req.admin) });
  }),
  dispatchFailed: asyncHandler(async (req, res) => {
    success(res, "Dispatch failure recorded.", { request: await service.markDispatchFailed(req.params.id, req.admin, req.body.note) });
  }),
  retryDispatch: asyncHandler(async (req, res) => {
    success(res, "Dispatch retry recorded.", { request: await service.retryDispatch(req.params.id, req.admin, req.body.note) });
  }),
  pickupFailed: asyncHandler(async (req, res) => {
    success(res, "Pickup failure recorded.", { request: await service.markPickupFailed(req.params.id, req.admin, req.body.note) });
  }),
  completeExchange: asyncHandler(async (req, res) => {
    success(res, "Exchange completed.", {
      request: await service.completeExchange(req.params.id, req.admin),
    });
  }),
  refund: asyncHandler(async (req, res) => {
    success(res, "Refund submitted.", {
      request: await service.initiateRefund(req.params.id, req.admin, req.body),
    });
  }),
  reconcile: asyncHandler(async (req, res) => {
    success(res, "Refund reconciled.", {
      request: await service.reconcileRefund(req.params.id, req.admin),
    });
  }),
  adminPolicy: asyncHandler(async (_req, res) => {
    success(res, "Policy fetched.", await service.getAdminPolicy());
  }),
  policyHistory: asyncHandler(async (_req, res) => {
    success(res, "Policy history fetched.", await service.getPolicyHistory());
  }),
  policyVersion: asyncHandler(async (req, res) => {
    success(res, "Policy version fetched.", await service.getPolicyVersion(Number(req.params.version)));
  }),
  savePolicy: asyncHandler(async (req, res) => {
    success(res, "Policy saved.", { policy: await service.savePolicy(req.body, req.admin.id) }, 201);
  }),
};
