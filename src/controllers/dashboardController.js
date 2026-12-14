const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const dashboardRepository = require("../repositories/dashboardRepository");

const summary = asyncHandler(async (request, response) => {
  const [summaryData, recentOrders, lowStock, pendingReviews] =
    await Promise.all([
      dashboardRepository.getSummary(),
      dashboardRepository.getRecentOrders(request.query.limit || 5),
      dashboardRepository.getLowStockProducts(5),
      dashboardRepository.getPendingReviews(5),
    ]);
  success(response, "Dashboard summary fetched successfully.", {
    summary: {
      totalOrders: summaryData.total_orders,
      revenue: Number(summaryData.revenue),
      products: summaryData.products,
      lowStock: summaryData.low_stock,
      pendingReviews: summaryData.pending_reviews,
      activeCoupons: summaryData.active_coupons,
    },
    recentOrders,
    lowStock,
    pendingReviews,
  });
});

module.exports = { summary };
