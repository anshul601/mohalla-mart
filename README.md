# Mohalla Mart – API (Node.js + PostgreSQL)

## Run it
1. `cp .env.example .env` and set strong values (`openssl rand -hex 32` for `JWT_SECRET`).
2. `docker compose up -d --build` (creates the tables from `db/schema.sql` on first start).
3. `docker compose exec api node seed.js` creates the admin from `ADMIN_PHONE` / `ADMIN_PASSWORD`.
4. Check `http://127.0.0.1:3000/healthz`, then put Caddy or nginx with HTTPS in front.

## API (JSON, `Authorization: Bearer <token>`)
| Who | Endpoint |
|---|---|
| Anyone | `POST /api/auth/register` (customers), `POST /api/auth/login`, `GET /api/vendors`, `/api/categories`, `/api/items?vendor=&category=&q=` |
| Admin | `POST/GET /api/admin/vendors`, `PATCH /api/admin/vendors/:id/active`, `POST /api/admin/riders`, `GET /api/admin/summary` |
| Vendor | `GET/POST /api/vendor/items` (multipart `image`, 2 MB, JPG/PNG/WebP), `PATCH/DELETE /api/vendor/items/:id` |
| Customer | `POST /api/orders` (cart split per shop, stock locked in one transaction), `PATCH /api/orders/:id/status` (cancel while placed) |
| Vendor / Rider | `PATCH /api/orders/:id/status`: placed→accepted→packed (vendor), packed→on_the_way→delivered (rider) |
| Rider | `POST /api/orders/:id/location` `{lat,lng}` every ~5 s while on the way |
| Customer / Vendor / Rider / Admin | `GET /api/orders`, `GET /api/orders/:id/track` (poll every 5 s for the live map) |

## Built in
bcrypt password hashing, 12 h JWTs, accounts can be disabled instantly, role and ownership checks on every route, input validation (zod), parameterised SQL only, helmet headers, CORS allow-list, rate limits (stricter on login), image type and size limits, status-transition rules, stock restored on cancel, stock locking against double-selling, graceful shutdown, health check, non-root container.

## Integrations (all need your own accounts and keys, see `.env.example`)
- **SMS codes:** `POST /api/auth/otp/request` `{phone, purpose: register|reset}`, then `/api/auth/register` (now needs `otp`) or `/api/auth/password/reset`. Codes are 6 digits, stored hashed, valid 10 minutes, 5 tries, one per minute, 10 per day per number. A reset signs out old sessions. Twilio is wired in; for India you must register your SMS template under DLT, or replace the single `sendSms` function with MSG91 or Fast2SMS. In production the server refuses to start without a real SMS provider.
- **Razorpay:** order with `method: "online"` returns `razorpay: {key_id, order_id, amount}`. The browser opens Razorpay Checkout with those, then calls `POST /api/payments/verify` with the three values Razorpay returns. Also add a webhook in the Razorpay dashboard to `https://your-domain/api/webhooks/razorpay` for `payment.captured` with the same secret as `RZP_WEBHOOK_SECRET`, so payments are recorded even if the customer closes the tab. Vendors cannot accept an unpaid online order, unpaid orders are cancelled after 30 minutes, and cancelling a paid order refunds it.
- **Images:** re-encoded to WebP (max 800 px) and uploaded to S3 (or R2/Spaces with `S3_ENDPOINT`). Make the bucket or CDN publicly readable and set `S3_PUBLIC_URL`. Without `S3_BUCKET` they are saved on disk (development only).
- **Backups:** the `backup` container dumps the database daily, copies it to `BACKUP_S3_URI`, keeps 14 days locally, and pings `BACKUP_PING_URL`. Create a free check at healthchecks.io so you get an alert when a backup is missing or fails. Restore: `gunzip -c file.sql.gz | psql "$DATABASE_URL"`. Test a restore once before launch.
- **Monitoring:** `SENTRY_DSN` sends server errors to Sentry. Point UptimeRobot or Better Stack at `/healthz`, and set `HEARTBEAT_URL` for a ping every 5 minutes. Hourly jobs delete old rider locations (30 days) and expired codes.
- **Existing database:** run `db/migration_002_production.sql` once. Everyone has to log in again after it.

## Still to do before real customers
- **Frontend:** the web page still stores data in the browser. Rewire it to this API: OTP sign-up, catalogue, cart, Razorpay Checkout, orders, rider GPS posting, and a Leaflet/OpenStreetMap live map.
- **HTTPS and domain**, and set `CORS_ORIGIN`.
- **Tests:** none of this has been run against live PostgreSQL, Twilio, Razorpay or S3. Do a full test with Razorpay test keys: sign up, pay, accept, deliver, cancel and refund.
