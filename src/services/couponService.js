const couponRepository = require("../repositories/couponRepository");
const AppError = require("../utils/appError");

function normalizeFilterStatus(value) {
  if (!value) return "";
  const status = String(value).trim().toLowerCase();
  return ["active", "inactive", "expired", "scheduled"].includes(status) ? status : "";
}

async function listCoupons(query = {}) {
  return couponRepository.listCoupons({
    search: String(query.search || "").trim(),
    status: normalizeFilterStatus(query.status),
  });
}

async function getCoupon(id) {
  const coupon = await couponRepository.getCouponById(id);
  if (!coupon) throw new AppError("Coupon not found.", 404);
  const stats = await couponRepository.getCouponStats(id);
  const successfulUses = stats?.successful_uses ?? 0;
  const discountAmount = stats?.discount_amount ?? 0;
  const associatedOrders = stats?.associated_orders ?? 0;
  const usageLimit = coupon.usage_limit;
  return {
    ...coupon,
    stats: {
      successful_uses: successfulUses,
      discount_amount: discountAmount,
      associated_orders: associatedOrders,
      remaining_uses: usageLimit === null || usageLimit === undefined
        ? null
        : Math.max(Number(usageLimit) - Number(successfulUses), 0),
      usage_details: stats?.usage_details ?? [],
    },
  };
}

async function createCoupon(data) {
  if (data.discount_type === "percentage" && Number(data.discount_value) > 100) {
    throw new AppError("Percentage discount cannot exceed 100.", 400);
  }
  if (data.end_date && data.start_date && data.end_date <= data.start_date) {
    throw new AppError("End date must be after the start date.", 400);
  }
  return couponRepository.createCoupon(data);
}

async function updateCoupon(id, data) {
  const existing = await couponRepository.getCouponById(id);
  if (!existing) throw new AppError("Coupon not found.", 404);
  const discountType = data.discount_type ?? existing.discount_type;
  const discountValue = data.discount_value ?? existing.discount_value;
  if (discountType === "percentage" && Number(discountValue) > 100) {
    throw new AppError("Percentage discount cannot exceed 100.", 400);
  }
  const startDate = data.start_date !== undefined ? data.start_date : existing.start_date;
  const endDate = data.end_date !== undefined ? data.end_date : existing.end_date;
  if (endDate && startDate && new Date(endDate) <= new Date(startDate)) {
    throw new AppError("End date must be after the start date.", 400);
  }
  const updated = await couponRepository.updateCoupon(id, data);
  if (!updated) throw new AppError("Coupon not found.", 404);
  return updated;
}

async function setCouponActive(id, active) {
  const coupon = await couponRepository.setCouponActive(id, active);
  if (!coupon) throw new AppError("Coupon not found.", 404);
  return coupon;
}

async function deleteCoupon(id) {
  const result = await couponRepository.deleteCoupon(id);
  if (!result) throw new AppError("Coupon not found.", 404);
  return result;
}

module.exports = {
  listCoupons,
  getCoupon,
  createCoupon,
  updateCoupon,
  setCouponActive,
  deleteCoupon,
};
