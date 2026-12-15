const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const couponService = require("../services/couponService");

const list = asyncHandler(async (request, response) => {
  const coupons = await couponService.listCoupons(request.query);
  success(response, "Coupons fetched successfully.", { coupons });
});

const get = asyncHandler(async (request, response) => {
  const coupon = await couponService.getCoupon(request.params.id);
  success(response, "Coupon fetched successfully.", { coupon });
});

const create = asyncHandler(async (request, response) => {
  const coupon = await couponService.createCoupon(request.body);
  success(response, "Coupon created successfully.", { coupon }, 201);
});

const update = asyncHandler(async (request, response) => {
  const coupon = await couponService.updateCoupon(request.params.id, request.body);
  success(response, "Coupon updated successfully.", { coupon });
});

const setStatus = asyncHandler(async (request, response) => {
  const coupon = await couponService.setCouponActive(request.params.id, request.body.active);
  success(response, "Coupon status updated successfully.", { coupon });
});

const remove = asyncHandler(async (request, response) => {
  const result = await couponService.deleteCoupon(request.params.id);
  success(
    response,
    result.deactivated
      ? "Coupon deactivated because it has usage history."
      : "Coupon deleted successfully.",
    result,
  );
});

module.exports = { list, get, create, update, setStatus, remove };
