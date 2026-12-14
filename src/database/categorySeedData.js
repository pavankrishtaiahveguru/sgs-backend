const categories = [
  {
    name: "Imitation Jewellery",
    slug: "imitation-jewellery",
    description:
      "Discover elegant imitation jewellery selected for every celebration and occasion.",
    image: null,
    displayOrder: 1,
  },
  {
    name: "Baby Cradles",
    slug: "baby-cradles",
    description:
      "Comfortable and carefully selected products for your little ones.",
    image: null,
    displayOrder: 2,
  },
  {
    name: "Fancy Costumes",
    slug: "fancy-costumes",
    description: "Beautiful styles for every celebration.",
    image: null,
    displayOrder: 3,
  },
  {
    name: "Cosmetics",
    slug: "cosmetics",
    description: "Everyday beauty, beautifully curated.",
    image: null,
    displayOrder: 4,
  },
  {
    name: "General Store",
    slug: "general-store",
    description: "Everyday essentials for every home.",
    image: null,
    displayOrder: 5,
  },
  {
    name: "Glass Bangles",
    slug: "glass-bangles",
    description: "Traditional beauty in every colour.",
    image: null,
    displayOrder: 6,
  },
];

async function seedCategoryRecords(client) {
  const categoryIds = new Map();
  for (const category of categories) {
    const { rows } = await client.query(
      `INSERT INTO categories
         (name, slug, description, image, display_order, active)
       VALUES ($1, $2, $3, $4, $5, TRUE)
       ON CONFLICT (slug) DO UPDATE
       SET description = COALESCE(NULLIF(categories.description, ''), EXCLUDED.description),
           image = COALESCE(NULLIF(categories.image, ''), EXCLUDED.image),
           updated_at = CASE
             WHEN categories.description IS NULL OR categories.description = ''
               OR categories.image IS NULL OR categories.image = ''
             THEN NOW()
             ELSE categories.updated_at
           END
       RETURNING id, slug`,
      [
        category.name,
        category.slug,
        category.description,
        category.image,
        category.displayOrder,
      ],
    );
    categoryIds.set(rows[0].slug, rows[0].id);
  }
  return categoryIds;
}

module.exports = { categories, seedCategoryRecords };
