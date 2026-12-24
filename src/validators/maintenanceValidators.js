const { z } = require("zod");

const text = (label, max) =>
  z.string({ error: `${label} is required.` }).trim().min(1, `${label} is required.`).max(max, `${label} must be at most ${max} characters.`);

const saveMaintenanceSchema = z.object({
  is_enabled: z.boolean({ error: "is_enabled must be true or false." }),
  heading: text("Heading", 120),
  message: text("Message", 600),
  reopening_message: z
    .string()
    .trim()
    .max(200, "Reopening message must be at most 200 characters.")
    .nullish()
    .transform((value) => value || null),
}).strict();

module.exports = { saveMaintenanceSchema };
