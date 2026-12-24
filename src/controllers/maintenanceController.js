const asyncHandler = require("../utils/asyncHandler");
const { success } = require("../utils/apiResponse");
const maintenanceService = require("../services/maintenanceService");

// Never cacheable: a CDN or browser serving a stale answer would defeat "immediate".
function noStore(response) {
  response.set("Cache-Control", "no-store, max-age=0");
  response.set("Pragma", "no-cache");
}

const getPublic = asyncHandler(async (_request, response) => {
  noStore(response);
  const maintenance = await maintenanceService.getPublic();
  success(response, "Maintenance status fetched successfully.", { maintenance });
});

const getAdmin = asyncHandler(async (_request, response) => {
  noStore(response);
  const maintenance = await maintenanceService.getAdmin();
  success(response, "Maintenance settings fetched successfully.", { maintenance });
});

const save = asyncHandler(async (request, response) => {
  noStore(response);
  const maintenance = await maintenanceService.save(request.body, request.admin);
  success(
    response,
    maintenance.changed ? "Maintenance settings saved successfully." : "No changes to save.",
    { maintenance },
  );
});

module.exports = { getPublic, getAdmin, save };
