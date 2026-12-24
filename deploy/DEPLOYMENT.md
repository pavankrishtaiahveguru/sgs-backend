# SGS API on a Hostinger VPS

Architecture: Next.js frontend on Vercel, Express API on this VPS behind Nginx and
managed by PM2, uploads on the VPS's persistent disk, PostgreSQL from the
configured provider. The Vercel files (`vercel.json`, `api/index.js`) are not used
on the VPS: the process is always started from `src/server.js`.

Placeholders used below (replace them; nothing here assumes real values):
`<APP_USER>` service user, `<APP_DIR>` checkout of `sgs-backend`, `<UPLOAD_DIR>`
persistent uploads directory (absolute, outside `<APP_DIR>`), `<LOG_DIR>` PM2 log
directory, `<API_DOMAIN>` public API host name, `<API_PORT>` the `PORT` in `.env`,
`<FRONTEND_ORIGIN>` the storefront origin (https).

## 1. What the code guarantees

| Behaviour | Where |
| --- | --- |
| Production refuses a missing, relative, or application-local `UPLOAD_DIR` | `validateEnvironment` in `src/config/env.js` |
| Production does not create the directory: it must already exist, then the process creates, reads and deletes a probe file | `verifyUploadStorage` in `src/services/storageService.js`, called from `src/server.js` |
| UUID filenames, MIME + signature checks, size limits (`MAX_IMAGE_SIZE_MB`, `MAX_VIDEO_SIZE_MB`), path-contained deletes | `storageService.js`, `utils/imageValidation.js`, `utils/videoValidation.js` |
| `/uploads/...` served by Express, immutable caching, `nosniff`, sandbox CSP | `src/app.js` |
| Database stores relative `/uploads/...` paths; the frontend resolves them against `NEXT_PUBLIC_API_URL` | `sgs-frontend/src/lib/apiClient.js` |
| Pending-order expiry (60 s) and email queue (30 s) run inside the process | `src/server.js` |
| SIGTERM/SIGINT: timers stop, requests and the running job finish, PostgreSQL closes, 10 s deadline | `src/server.js` |

Run **one** PM2 instance in fork mode (rate limiters are in memory and the timers
would multiply). Tested with Node.js v24.22.2; use the same major version on the VPS.

## 2. One-time server setup

```bash
# Service user and directories (run as an administrator)
sudo adduser --system --group --home <APP_HOME> <APP_USER>
sudo mkdir -p <UPLOAD_DIR> <LOG_DIR>
sudo chown <APP_USER>:<APP_USER> <UPLOAD_DIR> <LOG_DIR>
sudo chmod 750 <UPLOAD_DIR>

# <UPLOAD_DIR> must NOT be inside <APP_DIR> and must survive redeployments:
# deploy by replacing <APP_DIR> only, never by cleaning <UPLOAD_DIR>.

# Install Node.js (same major as tested), PM2 and Nginx using your OS packages, then:
sudo npm install -g pm2
sudo apt install nginx certbot python3-certbot-nginx   # Debian/Ubuntu example

# Firewall: only SSH, HTTP and HTTPS. The API port stays closed.
sudo ufw allow OpenSSH && sudo ufw allow 'Nginx Full' && sudo ufw enable
```

Existing images (about 113 MB in the development checkout's `uploads/`) are not in
git. Copy them only when you approve, keeping the same relative paths:
`rsync -a --ignore-existing <LOCAL_UPLOADS>/ <APP_USER>@<VPS_HOST>:<UPLOAD_DIR>/`.

## 3. Production environment (`<APP_DIR>/.env`, mode 600, owner `<APP_USER>`)

Names only. Never commit values. `.env.example` documents each variable.

Required for the process to start in production:
`NODE_ENV=production`, `PORT`, `FRONTEND_URL` (https), `CORS_ALLOWED_ORIGINS`,
`DATABASE_URL`, `DATABASE_SSL` / `DATABASE_SSL_REJECT_UNAUTHORIZED` (as the provider
requires), `JWT_SECRET` (32+ random characters), `JWT_EXPIRES_IN`,
`COOKIE_SECURE=true`, `TRUST_PROXY_HOPS=1`, `UPLOAD_DIR` (absolute),
`RAZORPAY_KEY_ID` (live), `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`,
`EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL`.

Set for correct behaviour: `DEV_OTP_ENABLED=false`, `RESEND_FROM_NAME`,
`RESEND_REPLY_TO`, `ADMIN_NOTIFICATION_EMAIL`, `STORE_SUPPORT_EMAIL`,
`STORE_SUPPORT_PHONE`, `PAYMENT_RESERVATION_TTL_MINUTES`, `MAX_IMAGE_SIZE_MB`,
`MAX_VIDEO_SIZE_MB`.

Per carrier, only when enabled: `DELHIVERY_*` (environment, base URL, token, pickup
location, origin pincode, webhook header and token), `DTDC_*`,
`RAPIDO_LOCAL_SERVICEABLE_PINCODES`. `ADMIN_EMAIL` / `ADMIN_PASSWORD` are used only
by `npm run seed`; remove them afterwards. `NOTIFICATION_CRON_SECRET` is needed only
if an external scheduler calls `/api/internal/notifications/process`; the built-in
worker already processes the queue.

Frontend (Vercel): `NEXT_PUBLIC_API_URL=https://<API_DOMAIN>/api`. Use an API host
that shares a registrable domain with the storefront (for example `api.` and
`www.` under one domain). The session cookie is `SameSite=None; Secure` in
production, and browsers that block third-party cookies can break login when the
two sites differ completely.

## 4. Nginx and HTTPS

1. Point DNS for `<API_DOMAIN>` at the VPS.
2. Copy `deploy/nginx-sgs-api.conf.example` to `/etc/nginx/sites-available/sgs-api`,
   replace the placeholders, link it into `sites-enabled`.
3. `sudo certbot --nginx -d <API_DOMAIN>` then `sudo nginx -t && sudo systemctl reload nginx`.

Requirements the example already meets: HTTPS only, HTTP redirect, upstream on
`127.0.0.1:<API_PORT>`, `X-Forwarded-For/Proto` set to match `TRUST_PROXY_HOPS=1`,
`client_max_body_size` above `MAX_VIDEO_SIZE_MB`, no body rewriting (Razorpay and
Delhivery webhooks are verified over the raw body). Webhook URLs to register with
the providers: `https://<API_DOMAIN>/api/payments/razorpay/webhook` and
`https://<API_DOMAIN>/api/webhooks/delhivery/scan-push`.

## 5. First deployment

```bash
sudo -u <APP_USER> git clone <REPOSITORY_URL> <APP_DIR>   # or copy a release
cd <APP_DIR>
sudo -u <APP_USER> npm ci --omit=dev
# create <APP_DIR>/.env (section 3), chmod 600, chown <APP_USER>
# Back up the database, then (only when you approve the production migration):
sudo -u <APP_USER> npm run migrate
sudo -u <APP_USER> pm2 start deploy/ecosystem.config.cjs --env production
sudo -u <APP_USER> pm2 save
sudo env PATH=$PATH pm2 startup systemd -u <APP_USER> --hp <APP_HOME>   # run the printed command
```

Replace `<LOG_DIR>` in `deploy/ecosystem.config.cjs` before starting.

## 6. Verify

```bash
pm2 status && pm2 logs sgs-api --lines 50
curl -s http://127.0.0.1:<API_PORT>/api/health?check=db     # runtime "node", database ok
curl -s https://<API_DOMAIN>/api/health
```

Then, as an admin, upload a test image, open the returned `/uploads/...` URL over
HTTPS, run `pm2 restart sgs-api` and confirm the image is still served. Confirm the
log shows `listening on port`, and that no Vercel runtime is reported.

## 7. Updating and restarting

```bash
cd <APP_DIR>
sudo -u <APP_USER> git pull --ff-only          # never touch <UPLOAD_DIR>
sudo -u <APP_USER> npm ci --omit=dev
# new migrations only after a database backup and approval:
sudo -u <APP_USER> npm run migrate
sudo -u <APP_USER> pm2 reload sgs-api          # graceful: 10 s deadline
```

Rollback: check out the previous release, `npm ci --omit=dev`, `pm2 reload sgs-api`.
Migrations are not reversed automatically; restore the database backup if needed.

## 8. Backups

- **Uploads** (`<UPLOAD_DIR>`): the database holds only paths, so the files exist
  nowhere else. Take a nightly copy to a different machine or provider (`rsync`
  or `restic`, with retention), plus Hostinger VPS snapshots before upgrades.
- **Database**: back up with the provider's tools on the same schedule. Keep the
  upload and database backups from the same day together so paths and files match.
- **Test a restore** into a scratch directory and database at least once, and
  monitor free disk space under `<UPLOAD_DIR>`.
- Keep `.env` in a password manager or secrets store, not in git or the upload
  backups.
