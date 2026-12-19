# Shringar General Store Backend

Node.js/Express REST API and PostgreSQL data layer for the Shringar General Store storefront and admin panel.

## Technology Stack

- Node.js
- Express.js 5
- JavaScript/CommonJS
- PostgreSQL through `pg`
- Raw parameterized SQL; no Prisma, Sequelize, or TypeORM
- JWT and HTTP-only cookies
- bcryptjs
- Zod
- Helmet
- CORS
- Morgan
- Nodemailer/SMTP
- Multer and persistent filesystem image storage
- Razorpay checkout, verification, webhook reconciliation, and payment-attempt tracking
- Order status history and Delhivery shipment/tracking integration

## Requirements

- Node.js 20 or newer
- PostgreSQL
- SMTP credentials for customer OTP email delivery
- A writable persistent filesystem directory for uploaded images

## Setup

```bash
cd sgs-backend
npm install
cp .env.example .env
```

Configure the environment variables used by `src/config/env.js`, then migrate and optionally seed a development database:

```bash
npm run migrate
npm run seed
npm run seed:reviews
# Optional initial catalog examples (inactive until reviewed)
npm run seed:catalog
npm run dev
```

`npm run seed` is development-only and requires `ADMIN_EMAIL` and `ADMIN_PASSWORD`.
`npm run seed:reviews` is also development-only and idempotently adds three
approved sample reviews and one pending sample review for an active product.
`npm run seed:categories` idempotently adds the six initial categories and fills
only missing descriptions or images. It preserves existing category IDs and
admin-managed names, active status, and display order. Missing initial images use
the shared frontend placeholder at `/images/product.png`.
`npm run seed:catalog` requires the base catalog schema, then idempotently adds
12 development subcategories and 24 development products. It uses only suitable
local images already in the frontend public folder, stores copies through the
existing `UPLOAD_DIR` image service, and leaves unsupported image slots empty.
Seed products are inactive; verify their details, prices, stock, and images
before activating them. Existing products with matching slugs and existing
subcategories with matching category/slug pairs are preserved without changes.
Migration `022_remove_sample_data_flags.sql` drops the obsolete
`is_sample_data` columns from products and subcategories without deleting those
records or changing their other fields.

Local development defaults image storage to `sgs-backend/uploads`. Production must
set `UPLOAD_DIR` to an absolute, writable persistent directory outside the backend
application directory. On a VPS, provision the directory on persistent disk, grant
the API process read/write access, and include it in the server's backup plan. Do
not place uploads in an ephemeral release, build, or deployment directory.

## Available Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start with Nodemon |
| `npm start` | Start the API server |
| `npm test` | Run Node tests |
| `npm run migrate` | Apply ordered SQL migrations transactionally |
| `npm run seed` | Seed development catalog/auth data |
| `npm run seed:reviews` | Idempotently seed development review examples |
| `npm run seed:categories` | Idempotently seed the initial category records |
| `npm run seed:catalog` | Idempotently add inactive development catalog examples |

## Architecture

```text
HTTP request
  -> Express route
  -> authentication/validation middleware
  -> controller
  -> service
  -> repository
  -> parameterized PostgreSQL query
```

The shared PostgreSQL pool is configured in `src/config/database.js`. Controllers do not access SQL directly.

## Project Structure

```text
sgs-backend/
├── src/
│   ├── app.js
│   ├── server.js
│   ├── config/
│   ├── controllers/
│   ├── database/
│   │   ├── migrations/
│   │   ├── categorySeedData.js
│   │   ├── catalogSeedData.js
│   │   ├── migrate.js
│   │   ├── seedCatalog.js
│   │   ├── seedCategories.js
│   │   ├── seedReviews.js
│   │   └── seed.js
│   ├── middlewares/
│   ├── repositories/
│   ├── routes/
│   ├── services/
│   ├── utils/
│   └── validators/
├── test/
├── .env.example
├── package.json
└── README.md
```

## API Response Format

Success:

```json
{
  "success": true,
  "message": "Description",
  "data": {}
}
```

Failure:

```json
{
  "success": false,
  "message": "Description",
  "errors": []
}
```

Zod validation errors use HTTP 400. Authentication and authorization failures use 401 and 403. PostgreSQL uniqueness/foreign-key conflicts are normalized in the central error handler.

## Authentication

### Customer Authentication

- `POST /api/auth/signup`
- `POST /api/auth/send-otp`
- `POST /api/auth/login`
- `POST /api/auth/verify-otp`
- `POST /api/auth/logout`
- `GET /api/auth/me`

OTP records are bcrypt-hashed and expire after 10 minutes. Successful verification creates an HTTP-only `sgs_auth_token` cookie. Protected customer middleware checks the current `users.status` value, so suspended customers cannot continue protected operations. Login also rejects suspended customers.

### Admin Authentication

- `POST /api/admin/auth/login`
- `POST /api/admin/auth/logout`
- `GET /api/admin/auth/me`

The HTTP-only `sgs_admin_token` cookie is JWT-backed. Admin middleware verifies both JWT type/role and the active status of the database admin record.

## Implemented API Endpoints

### Health

| Method | Endpoint | Auth |
| --- | --- | --- |
| `GET` | `/api/health` | Public |

### Categories

| Method | Endpoint | Auth |
| --- | --- | --- |
| `GET` | `/api/categories` | Public |
| `GET` | `/api/categories/slug/:slug` | Public |
| `GET` | `/api/categories/:id` | Public |
| `GET` | `/api/admin/categories` | Admin |
| `POST` | `/api/admin/categories` | Admin; multipart image |
| `GET` | `/api/admin/categories/:id` | Admin |
| `PUT` | `/api/admin/categories/:id` | Admin; multipart image |
| `PATCH` | `/api/admin/categories/:id/status` | Admin |
| `PATCH` | `/api/admin/categories/:id/order` | Admin |
| `DELETE` | `/api/admin/categories/:id/image` | Admin |
| `DELETE` | `/api/admin/categories/:id` | Admin |

### Subcategories

| Method | Endpoint | Auth |
| --- | --- | --- |
| `GET` | `/api/admin/subcategories` | Admin |
| `GET` | `/api/admin/subcategories/:id` | Admin |
| `POST` | `/api/admin/subcategories` | Admin; multipart image |
| `PUT` | `/api/admin/subcategories/:id` | Admin; optional multipart image |
| `PATCH` | `/api/admin/subcategories/reorder` | Admin |
| `DELETE` | `/api/admin/subcategories/:id` | Admin |

Optional list filter: `?category_id=<UUID>`.

### Products

| Method | Endpoint | Auth |
| --- | --- | --- |
| `GET` | `/api/products` | Public |
| `GET` | `/api/products/featured` | Public |
| `GET` | `/api/products/search` | Public |
| `GET` | `/api/products/slug/:slug` | Public |
| `GET` | `/api/admin/products` | Admin |
| `GET` | `/api/admin/products/:id` | Admin |
| `POST` | `/api/admin/products` | Admin |
| `PUT` | `/api/admin/products/:id` | Admin |
| `DELETE` | `/api/admin/products/:id` | Admin |
| `POST` | `/api/admin/products/:id/images` | Admin; multipart images |
| `DELETE` | `/api/admin/products/:id/images/:imageId` | Admin |
| `PATCH` | `/api/admin/products/:id/images/reorder` | Admin |
| `POST` | `/api/admin/products/:id/variants` | Admin |
| `PUT` | `/api/admin/products/:id/variants/:variantId` | Admin |
| `DELETE` | `/api/admin/products/:id/variants/:variantId` | Admin |

The public product list, featured list, and search list support `page` (default
`1`), `limit` (default `20`, maximum `100`), `category_id`, `subcategory_id`,
`q`, `available=true|false`, and `sort`. Search requires `q`; the other routes
allow it optionally. The Shop uses validated `sortBy` values `featured`,
`popular`, `bestseller`, `new`, `name_asc`, `name_desc`, `price_asc`,
`price_desc`, `date_asc`, and `date_desc`; the legacy `sort` parameter and
existing keys remain supported. Public results always exclude inactive
products and inactive categories/subcategories; `available` filters by
effective stock after active reservations.

Paginated responses retain `data.products` and add
`data.pagination: { page, limit, total, totalPages, hasMore }`. `total` counts
the complete filtered result set. Product ordering includes the product ID as a
unique tie-breaker. Public category detail responses include their active
subcategories.

Product create and update requests can include variant rows in the `variants`
array. Each row has a required `variant_name`, `size`, `price`, and `stock`; an
existing row may use `null` for `price` to inherit the product price. Variant
`sku` is optional and globally unique when provided. A product update that omits
`variants` leaves them unchanged; an included array updates rows by `id`,
inserts rows without an `id`, and deactivates omitted active rows. Product and
variant changes, inventory records, and stock adjustments are committed in one
transaction. Active variant rows own stock while present; with no active
variants, product-level stock is used.

### Inventory

| Method | Endpoint | Auth |
| --- | --- | --- |
| `GET` | `/api/admin/inventory` | Admin |
| `GET` | `/api/admin/inventory/transactions` | Admin |
| `PATCH` | `/api/admin/inventory/adjust` | Admin |
| `PATCH` | `/api/admin/inventory/variants/:variantId/threshold` | Admin |

Adjustments use `type: add|remove|set`, a non-negative quantity, and an optional reason. Variant and product stock updates are transactional and create inventory transaction records.

### Banners

| Method | Endpoint | Auth |
| --- | --- | --- |
| `GET` | `/api/banners/home` | Public |
| `GET` | `/api/banners/category/:categoryId` | Public |
| `GET` | `/api/admin/banners` | Admin |
| `GET` | `/api/admin/banners/:id` | Admin |
| `POST` | `/api/admin/banners` | Admin; desktop/mobile uploads |
| `PUT` | `/api/admin/banners/:id` | Admin; optional replacements |
| `DELETE` | `/api/admin/banners/:id` | Admin |
| `PATCH` | `/api/admin/banners/reorder` | Admin |

### Instagram Reels

| Method | Endpoint | Auth |
| --- | --- | --- |
| `GET` | `/api/instagram-reels` | Public |
| `GET` | `/api/admin/instagram-reels` | Admin |
| `GET` | `/api/admin/instagram-reels/:id` | Admin |
| `POST` | `/api/admin/instagram-reels` | Admin; `multipart/form-data` with `video` (required, MP4/WebM, `MAX_VIDEO_SIZE_MB`, default 25) and optional `thumbnail`. Needs migration 041 and persistent disk (refused on Vercel) |
| `PUT` | `/api/admin/instagram-reels/:id` | Admin; optional replacement `video` and `thumbnail` |
| `DELETE` | `/api/admin/instagram-reels/:id` | Admin |
| `PATCH` | `/api/admin/instagram-reels/reorder` | Admin |

### Reviews

| Method | Endpoint | Auth |
| --- | --- | --- |
| `GET` | `/api/reviews` | Public; approved reviews and rating summary |
| `GET` | `/api/reviews/products/:productId` | Public |
| `POST` | `/api/reviews` | Customer |
| `GET` | `/api/reviews/my` | Customer |
| `GET` | `/api/admin/reviews` | Admin |
| `GET` | `/api/admin/reviews/:id` | Admin |
| `PATCH` | `/api/admin/reviews/:id/status` | Admin |
| `DELETE` | `/api/admin/reviews/:id` | Admin |

Customer submissions always begin in `PENDING`. The existing database schema enforces one review per customer per product.

### Customers

| Method | Endpoint | Auth |
| --- | --- | --- |
| `GET` | `/api/admin/customers` | Admin |
| `GET` | `/api/admin/customers/:id` | Admin |
| `GET` | `/api/admin/customers/:id/orders` | Admin |
| `PATCH` | `/api/admin/customers/:id/status` | Admin |

List query parameters: `search`, `status=ACTIVE|SUSPENDED`, `page`, and `limit`.

### Checkout and Payments

| Method | Endpoint | Auth |
| --- | --- | --- |
| `POST` | `/api/customer/checkout/quote` | Customer |
| `POST` | `/api/customer/orders` | Customer |
| `GET` | `/api/customer/orders` | Customer |
| `GET` | `/api/customer/orders/:id` | Customer; own order only |
| `POST` | `/api/payments/razorpay/verify` | Customer |
| `POST` | `/api/payments/razorpay/webhook` | Public; Razorpay signature required |
| `POST` | `/api/admin/orders/:id/payments/:paymentId/refund` | Admin |

Checkout persists the order, inventory reservations, coupon reservation, and
payment attempt in PostgreSQL before creating the Razorpay order. A successful
capture commits reserved stock; expired reservations restore stock and release
coupon usage. Repeated checkout requests reuse an active payment attempt, while
subsequent attempts retain their own attempt numbers. Webhook event IDs are
stored transactionally to make event delivery idempotent.

Captured payments that cannot be fulfilled or do not match the stored amount
are marked for reconciliation and are not treated as paid orders. An admin must
complete any required refund in the Razorpay Dashboard first, then record its
refund ID through the admin endpoint. The API does not automatically issue
refunds.

Configure `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`,
`RAZORPAY_WEBHOOK_SECRET`, and `PAYMENT_RESERVATION_TTL_MINUTES` in the backend
`.env`. Production startup requires a live (`rzp_live_`) key ID and the webhook
secret, `COOKIE_SECURE=true`, and HTTPS frontend origins. Configure Razorpay
webhooks in the Razorpay Dashboard to the deployed
backend URL followed by `/api/payments/razorpay/webhook`; the deployment URL
must come from the deployment environment and is not hard-coded here.

### Order tracking and Delhivery

| Method | Endpoint | Auth |
| --- | --- | --- |
| `GET` | `/api/admin/orders/:id` | Admin |
| `PATCH` | `/api/admin/orders/:id/status` | Admin; audited transition to `PROCESSING` only |
| `POST` | `/api/admin/orders/:id/shipping/serviceability` | Admin |
| `POST` | `/api/admin/orders/:id/shipping/shipments` | Admin; paid orders only |
| `PATCH` | `/api/admin/orders/:id/shipping/resolve-unknown` | Admin; manually reconcile after checking with Delhivery |
| `GET` | `/api/admin/orders/:id/shipping/label` | Admin |
| `POST` | `/api/admin/orders/:id/shipping/tracking/refresh` | Admin; returns 501 until the response schema is verified |
| `POST` | `/api/admin/orders/pickup-requests` | Admin |
| `POST` | `/api/webhooks/delhivery/scan-push` | Delhivery; configured shared header token |

Order creation, payment confirmation, admin processing, carrier milestones, and
customer-visible exceptions are recorded in the order timeline. Shipment
manifestation is reserved transactionally before the Delhivery carrier request.
If the network result is ambiguous, the attempt is marked `UNKNOWN`; the API
will not automatically submit another manifest request. Resolve it by checking
with Delhivery. An admin can
then record an existing waybill or confirm that no shipment was created; only
the latter makes a retry available. In-progress requests must age ten minutes
before manual reconciliation. The fallback tracking API is intentionally not
used to update order state until Delhivery's response schema has been verified;
authenticated Scan Push events currently drive tracking updates.

Checkout stores the order's total package weight in `package_weight_grams`, and
shipment lookup exposes that stored value for manifest preparation. The
Delhivery B2C Shipment Manifestation API maps this value directly to the numeric
`weight` field in grams (`gms`). No second quantity multiplication or unit
conversion is applied. Diagnostics record both the internal field and provider
mapping separately from the sanitized manifest body.
SGS accepts online prepaid payments only: supported captured payment methods
map to Delhivery `Prepaid`. COD and unsupported methods are rejected rather
than silently mapped. Existing explicit `Pickup` and `REPL` shipment modes are
preserved where supplied by those workflows.

Configure `DELHIVERY_ENVIRONMENT`, `DELHIVERY_API_BASE_URL`,
`DELHIVERY_API_TOKEN`, `DELHIVERY_PICKUP_LOCATION`, `DELHIVERY_ORIGIN_PINCODE`,
`DELHIVERY_WEBHOOK_AUTH_HEADER`, and `DELHIVERY_WEBHOOK_TOKEN` in the backend
`.env` after the Delhivery account and webhook settings are approved. Staging
must use `https://staging-express.delhivery.com`; production must use
`https://track.delhivery.com`. Configure Scan Push to
`/api/webhooks/delhivery/scan-push` with the agreed header and token. Never put
carrier credentials in frontend configuration. The order-tracking schema is
defined in `023_order_tracking.sql`; review the migration and confirm the target
database before running `npm run migrate`. Do not create real shipments until
production credentials, pickup location, and carrier operations are verified.

Delhivery operations are recorded in the additive
`028_delhivery_api_operations.sql` migration and are available to administrators
from the Orders page and `GET /api/admin/orders/diagnostics/delhivery`. Use the
same path with an operation UUID to view its sanitized request and response.
Records are retained for 90 days by default; configure
`DELHIVERY_DIAGNOSTICS_RETENTION_DAYS` to an integer from 1 to 3650. Expired
records are purged during operation writes and admin diagnostic reads. Diagnostics do not
include authorization headers, and request/response payloads are masked and
size-limited before persistence. Review and apply the migration to the intended
database before enabling the diagnostics view.

Checkout Surface rates come from Delhivery's shipping charge API
(`/api/kinko/v1/invoice/charges/.json`) using `total_amount`, which Delhivery
describes as approximate. `DELHIVERY_ORIGIN_PINCODE` must be the registered
pickup warehouse pincode. Every cart product needs a weight; variants use the
parent product's weight and no packaging weight is added. Successful rates are
cached per server instance for `DELHIVERY_RATE_CACHE_TTL_SECONDS` (default 120,
maximum 300). Delhivery is optional. In production, a partial or invalid configuration never stops startup: it disables Delhivery rates, serviceability, shipments, labels and pickups until all six required settings are valid. `/health` reports this as `delhivery.status`, and the startup log names the missing variables. Scan Push authentication needs only its own token.

A shipment is saved as created only when Delhivery reports success with a valid
waybill; refusals are retryable and anything unclear must be reconciled. Pickup
requests that are unclear are never resent. After checking the Delhivery panel,
resolve them with `PATCH /api/admin/orders/pickup-requests/:id/resolve`
(`outcome`: `BOOKED`, `NOT_BOOKED` or `COMPLETED`, plus `reason`); list them with
`GET /api/admin/orders/pickup-requests`. Migration
`038_delhivery_pickup_failed_status.sql` must be applied before this code runs.

### DTDC Surface and Air

`src/services/dtdcAdapter.js` defines separate `DTDC_SURFACE` and `DTDC_AIR`
adapter instances and a normalized internal serviceability/quote/shipment
contract. It also provides quantity-aware conversion of catalog weights to
grams. The adapters accept injected provider operations so documented API
requests and response mappings can be added independently for Surface and Air.
No DTDC URLs, payloads, authentication, service codes, or provider response
formats are assumed or called by this implementation.

DTDC is not yet a selectable checkout or shipment-creation option. Checkout
reports it unavailable until the official DTDC API documentation, account
credentials, and confirmed origin pincode are provided and the provider
operations are implemented and verified. `DTDC_ORIGIN_PINCODE` is backend-only;
DTDC credentials must remain backend environment variables and must not be
added to frontend configuration. The existing checkout shipping calculation
and Delhivery workflow are unchanged. No DTDC shipment, label, pickup, tracking,
or cancellation requests are sent. Migration
`027_carrier_service_metadata.sql` adds the selected-service and carrier-service
fields while backfilling existing shipments as Delhivery Surface. Apply it with
`npm run migrate` after reviewing the target database.

## Database

PostgreSQL migrations are maintained in `src/database/migrations/` and applied by `npm run migrate`. The migrations cover:

- Users/admin identities and addresses
- Catalog categories/subcategories/products/images/variants/inventory
- Orders, payments, and order items
- Inventory/coupon reservations, payment attempts, and Razorpay webhook events
- Coupons and coupon usage
- Reviews
- Hero banners
- Instagram reels
- Admin status/login fields
- Inventory transaction audit fields
- Customer status/login fields
- Order status history, Delhivery shipments, pickup requests, and tracking events
- Guest bearer-token revocations; apply migration
  `034_guest_order_access_revocation.sql` before deploying guest logout changes.

Guest logout stores revoked token hashes separately from orders and guest-order
access records. It does not delete or modify historical orders, payments,
addresses, shipment data, or tracking history.

## Image storage

Images are stored under `UPLOAD_DIR` using generated UUID filenames and served
from `/uploads/...` by the API. The category, subcategory, product, banner, and
Instagram reel admin upload routes use the existing Multer limits and image
signature validation (JPG, JPEG, PNG, and WebP; `MAX_IMAGE_SIZE_MB`, 5 MB by
default). The upload directory is not indexed, and only generated image paths are
served. Existing external image URLs remain unchanged; newly uploaded files are
stored as relative `/uploads/...` references in PostgreSQL.

The storefront resolves those relative media references against the origin from
`NEXT_PUBLIC_API_URL`. Keep this API URL environment-based in each deployment.
There is no database migration required for filesystem storage.

## SMTP

Nodemailer is used for customer OTP emails. SMTP configuration is optional; if it is not configured, OTP delivery returns a server configuration error.

## Security

- HTTP-only customer/admin cookies
- JWT authentication
- bcrypt password/OTP hashing
- Zod request validation
- Parameterized PostgreSQL SQL
- Helmet
- CORS allowlist from `FRONTEND_URL`
- Authentication and OTP rate limits
- Centralized error handling
- Customer status re-check in protected customer middleware

## Environment Variables

```env
NODE_ENV=development
PORT=5050
FRONTEND_URL=http://localhost:3000
DATABASE_URL=
DATABASE_SSL=false
DATABASE_SSL_REJECT_UNAUTHORIZED=true
DATABASE_POOL_MAX=10

JWT_SECRET=
JWT_EXPIRES_IN=7d
COOKIE_SECURE=false

SMTP_HOST=
SMTP_PORT=
SMTP_USER=
SMTP_PASSWORD=
SMTP_FROM=

RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=
RAZORPAY_WEBHOOK_SECRET=
PAYMENT_RESERVATION_TTL_MINUTES=20

UPLOAD_DIR=./uploads
MAX_IMAGE_SIZE_MB=5

ADMIN_EMAIL=
ADMIN_PASSWORD=
```

`UPLOAD_DIR` may be relative for local development. In production, set it to an
absolute persistent path outside the backend application directory; startup
rejects an unset, relative, or in-application production path and verifies that
the directory is writable. Never expose secrets in source or frontend code.

## Planned or Not Implemented

The following are not complete backend implementations:

- Coupon CRUD and coupon validation APIs
- DTDC authenticated API integration and shipment lifecycle
- Pincode/delivery availability APIs
- Invoice generation/download
## Vercel Deployment

Deploy this directory as the backend project. The repository provides `api/index.js`
and `vercel.json` for Express serverless routing.

Configure these Vercel environment variables:

- `NODE_ENV=production`
- `PORT` is not required for Vercel serverless functions
- `FRONTEND_URL=https://shringar-general-store.vercel.app`
- `CORS_ALLOWED_ORIGINS=https://shringar-general-store.vercel.app`
- `DATABASE_URL` for the production PostgreSQL database
- `DATABASE_SSL=true` when the database requires SSL
- `DATABASE_SSL_REJECT_UNAUTHORIZED=true`
- `DATABASE_POOL_MAX=2`
- `JWT_SECRET` with at least 32 random characters
- `JWT_EXPIRES_IN=7d`
- `COOKIE_SECURE=true`
- Production Razorpay variables when payment is enabled

After changing environment variables or the backend entrypoint, redeploy the backend
and then configure the frontend Vercel environment variable:

- `NEXT_PUBLIC_API_URL=https://sgs-backend-ebon.vercel.app/api`

Redeploy the frontend after changing `NEXT_PUBLIC_API_URL`. Verify:

- `GET https://sgs-backend-ebon.vercel.app/api/health`
- `GET https://sgs-backend-ebon.vercel.app/api/categories`
- `GET https://sgs-backend-ebon.vercel.app/api/banners/home`
- `GET https://sgs-backend-ebon.vercel.app/api/reviews`
- `GET https://sgs-backend-ebon.vercel.app/api/products/featured`
- `GET https://sgs-backend-ebon.vercel.app/api/instagram-reels`

