const { z } = require("zod");

const activeValue = z.preprocess((value) => {
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}, z.boolean());

const instagramUrl = z
  .string()
  .trim()
  .url("A valid Instagram Reel URL is required.")
  .refine(
    (value) => {
      try {
        const url = new URL(value);
        return (
          ["www.instagram.com", "instagram.com"].includes(url.hostname) &&
          /^\/(?:reel|reels)\//i.test(url.pathname)
        );
      } catch {
        return false;
      }
    },
    { message: "Enter a valid Instagram Reel URL." },
  );

const createReelSchema = z.object({
  reel_url: instagramUrl,
  position: z.coerce.number().int().min(1),
  active: activeValue.optional().default(true),
});

const updateReelSchema = z
  .object({
    reel_url: instagramUrl.optional(),
      position: z.coerce.number().int().min(1).optional(),
    active: activeValue.optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "Provide at least one reel field to update.",
  });

const reelIdParamsSchema = z.object({
  id: z.string().uuid("Reel ID must be a valid UUID."),
});

const reorderReelsSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string().uuid("Reel ID must be a valid UUID."),
        position: z.coerce.number().int().min(1),
      }),
    )
    .min(1)
    .refine(
      (items) => new Set(items.map((item) => item.id)).size === items.length,
      { message: "Reel IDs must be unique.", path: ["items"] },
    )
    .refine(
      (items) => new Set(items.map((item) => item.position)).size === items.length,
      { message: "Reel positions must be unique.", path: ["items"] },
    ),
});

module.exports = {
  createReelSchema,
  updateReelSchema,
  reelIdParamsSchema,
  reorderReelsSchema,
};
