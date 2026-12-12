import * as rentalDaySettings from "../services/rentalDaySettingsService.js";
import catchAsync from "../utils/catchAsync.js";

// GET /api/super-admin/tenants/:id/rental-day
export const getRentalDay = catchAsync(async (req, res) => {
  const data = await rentalDaySettings.getTenantRentalDay(req.params.id);
  res.status(200).json({ status: "success", data });
});

// PUT /api/super-admin/tenants/:id/rental-day   { grace_minutes }
export const saveRentalDay = catchAsync(async (req, res) => {
  const data = await rentalDaySettings.saveTenantRentalDay(req.params.id, req.body || {});
  res.status(200).json({ status: "success", data });
});
