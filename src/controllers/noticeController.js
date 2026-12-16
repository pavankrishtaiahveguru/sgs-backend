const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const noticeService = require("../services/noticeService");

const getActive = asyncHandler(async (_request, response) => {
  const notice = await noticeService.getPublicNotice();
  success(response, "Notice fetched successfully.", { notice });
});

const getAdmin = asyncHandler(async (_request, response) => {
  const notice = await noticeService.getAdminNotice();
  success(response, "Notice fetched successfully.", { notice });
});

const save = asyncHandler(async (request, response) => {
  const notice = await noticeService.saveNotice(request.body);
  success(response, "Notice saved successfully.", { notice });
});

const updateStatus = asyncHandler(async (request, response) => {
  const notice = await noticeService.setStatus(request.body.is_enabled);
  success(response, "Notice status updated successfully.", { notice });
});

module.exports = { getActive, getAdmin, save, updateStatus };
