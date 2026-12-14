WITH ranked_addresses AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY user_id
           ORDER BY is_default DESC, created_at ASC, id ASC
         ) AS address_rank
  FROM addresses
)
UPDATE addresses AS address
SET is_default = (ranked_addresses.address_rank = 1)
FROM ranked_addresses
WHERE ranked_addresses.id = address.id;

CREATE UNIQUE INDEX addresses_single_primary_per_user_idx
  ON addresses (user_id)
  WHERE is_default = TRUE;
