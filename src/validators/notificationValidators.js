const { z } = require("zod");

const copy = z.string().max(1000).nullable().optional();

const templateSchema = z.object({
  enabled: z.boolean().optional(),
  subject: copy,
  intro: copy,
});

const previewSchema = z.object({ subject: copy, intro: copy });

const testSchema = z.object({
  to: z.string().trim().email().max(254),
  subject: copy,
  intro: copy,
});

const listSchema = z.object({
  status: z.enum(["PENDING", "PROCESSING", "ACCEPTED", "FAILED", "SKIPPED"]).optional(),
  template: z.string().max(60).optional(),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

module.exports = { templateSchema, previewSchema, testSchema, listSchema };
