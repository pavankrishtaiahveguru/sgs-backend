const { z } = require("zod");

const activeValue = z.preprocess((value) => {
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}, z.boolean());

const INSTAGRAM_HOSTS = new Set(["instagram.com", "www.instagram.com"]);
const REEL_PATH = /^\/(reel|reels|p)\/([A-Za-z0-9_-]{5,40})\/?$/i;

// Returns the canonical post URL without tracking parameters, or null.
// Keep in step with sgs-frontend/src/lib/reelUrls.js.
function normalizeReelUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !INSTAGRAM_HOSTS.has(url.hostname)) return null;
    const match = url.pathname.match(REEL_PATH);
    if (!match) return null;
    const kind = match[1].toLowerCase() === "p" ? "p" : "reel";
    return `https://www.instagram.com/${kind}/${match[2]}/`;
  } catch {
    return null;
  }
}

const instagramUrl = z
  .string({ error: "Instagram Reel URL is required." })
  .trim()
  .transform((value, context) => {
    const normalized = normalizeReelUrl(value);
    if (normalized) return normalized;
    context.addIssue({ code: "custom", message: "Enter a valid Instagram Reel URL." });
    return z.NEVER;
  });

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
