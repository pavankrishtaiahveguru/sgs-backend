const { z } = require("zod");

const MAX_POINTS = 4;

const noticePointSchema = z.object({
  content: z.string().trim().min(1, "Notice text is required.").max(300),
  is_enabled: z.boolean().optional().default(true),
});

const saveNoticeSchema = z.object({
  title: z.string().trim().min(1).max(80).optional().default("IMPORTANT NOTICE"),
  points: z
    .array(noticePointSchema)
    .max(MAX_POINTS, `A notice can have at most ${MAX_POINTS} points.`),
});

const noticeStatusSchema = z.object({ is_enabled: z.boolean() });

module.exports = { MAX_POINTS, saveNoticeSchema, noticeStatusSchema };
