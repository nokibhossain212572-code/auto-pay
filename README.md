# Auto Pay PRO — Multi-user Wallet Backend

Standalone Node.js + PostgreSQL API. This project is separate from MobCash.

## Included
- User registration/login (bcrypt password hashes + JWT)
- One private wallet per user; all amounts use PostgreSQL NUMERIC(18,2)
- Immutable-style wallet transaction ledger and unique references
- Servcul player linking, idempotent player deposit/payout operations, and admin-only cashdesk balance lookup
- Withdrawal funds are reserved before review; rejected requests release the reserve
- Admin user list, block/unblock, wallet adjustment, request review and Servcul balance
- Idempotency-Key protection, audit logs, rate limiting, Helmet and strict CORS allowlist
- SMS payment event intake with transaction-ID deduplication, pending review queue and admin-only manual approval

## Important deployment notes
1. Create a PostgreSQL database (Neon, Supabase or managed PostgreSQL).
2. Copy `.env.example` to `.env` and fill every secret. Never commit `.env`.
3. Set `JWT_SECRET` to a random secret with at least 32 bytes.
4. Set Servcul `HASH`, `CASHIERPASS`, and `CASHDESK_ID` from the manager. `SERVCUL_LOGIN` is stored as configuration context but the supplied API documentation did not define an endpoint/signature use for it.
5. Add only your deployed frontend origins to `CORS_ORIGINS`.
6. Run `npm install`, `npm run db:init`, `npm run admin:create`, then `npm start`.
7. Deploy the API on a Node 20+ host and set the same environment variables in its dashboard. Run `npm run db:init` once as a release/migration step.

## API
All routes are prefixed by `/api`. Send `Authorization: Bearer <token>` after login.

### Public
- `GET /health`
- `POST /auth/register` `{name, identifier, password}` (password min 8)
- `POST /auth/login` `{identifier, password}` → `{token,user}`

### Authenticated user
- `GET /auth/me`
- `GET /wallet` → private wallet and last 50 transactions
- `POST /wallet/link-servcul` `{servculUserId}`
- `POST /wallet/deposit` is disabled (legacy endpoint; it must not credit the local wallet).
- `POST /wallet/withdrawals` `{amount}` and header `Idempotency-Key: unique-value` (reserves funds for manual review; payout approval remains disabled until a bKash/Nagad provider is integrated).
- `GET /wallet/requests`

- `POST /servcul/player` `{playerId}` verifies and links a Servcul player.
- `POST /servcul/deposit` `{playerId,amount}` and header `Idempotency-Key: unique-value` transfers wallet funds to the linked Servcul player.
- `POST /servcul/payout` `{playerId,code}` and header `Idempotency-Key: unique-value` credits the Mini App wallet only from confirmed Servcul `summa`.
- `GET /servcul/balance` (admin JWT only).

### Admin (admin JWT required)
- `GET /admin/users`
- `GET /admin/requests`
- `GET /admin/servcul/balance`
- `POST /admin/requests/:id/approve-withdrawal` `{code}`
- `POST /admin/requests/:id/reject-withdrawal` `{note}`
- `POST /admin/users/:id/status` `{status:"active"|"blocked"}`
- `POST /admin/users/:id/adjust` `{amount,direction:"credit"|"debit",note}`

### SMS Manager bridge
- `POST /sms-bridge/verify` is protected by the `x-sms-relay-secret` header and records supported incoming-money SMS events.
- `GET /sms-bridge/requests/count` and `GET /sms-bridge/history` are protected by the same relay secret.
- `GET /sms-bridge/admin/events` and admin approve/reject endpoints require an admin JWT.
- SMS is not payment proof. The bridge never credits a wallet automatically from an SMS. An admin must independently verify the payment in the official provider/merchant account, then approve the event with a review note. Duplicate `(payment_method, transaction_id)` events and wallet references are rejected.
- Nagad mobile recharge request notifications are explicitly excluded from incoming-money events.
- Set a random `SMS_RELAY_SECRET` (32+ characters) in the Worker/backend environment. Pair the Android app with this secret through a secure device setup; never commit it to Git or ship a shared default secret in the APK.

## Database migration

The Cloudflare Worker runs idempotent `servcul_operations`, admin content, Add Balance and SMS bridge table/index migrations automatically before serving its first request. The SMS bridge migration is also available at `db/migrations/004_sms_bridge.sql` for manual review. The standalone SQL is also available at `db/migrations/001_servcul_operations.sql` for manual review or environments that do not use the Worker entry point. The health endpoint reports `schema: "ready"` only after all required wallet tables exist.

- Servcul credentials exist only in backend environment variables. Never expose them to browser JavaScript.
- A Servcul player deposit reserves Mini App wallet funds before the provider call; it finalizes only after explicit `success: true`. A payout credits only the confirmed response `summa`.
- Network timeouts, 5xx responses, malformed success responses, or database-finalization errors are treated as unknown outcomes. Funds are not automatically released or credited; reconcile with Servcul before any manual action.
- bKash/Nagad Add Funds verification and bKash/Nagad Cash Out disbursement are not implemented by the Servcul API. The legacy Mini App wallet deposit endpoint is disabled, and Servcul payout must not be used to approve a bKash/Nagad cash-out.
- A withdrawal first reserves local funds. Admin approval calls Servcul payout; rejection releases the reserved funds.
- A provider timeout can have an ambiguous outcome. Check Servcul transaction/balance before retrying or manually reconciling a failed payout. Do not blindly retry a payout.
- The supplied API notes did not explain how `login` is used, so it is not included in request signatures.
- This backend is an integration starter, not a claim of live verification. Before public-money launch, confirm every signature/confirm field and response shape with Servcul, add provider transaction reconciliation/webhooks if available, and run end-to-end tests with a test cashdesk.

## Before public launch
Configure HTTPS, database backups, monitoring/alerts, email or phone verification, password reset, stricter deposit/withdrawal limits, KYC/AML and local legal/payment compliance. Add a real admin frontend and replace the current HTML's browser-local authentication with these API endpoints. Do not let users choose their own Servcul credentials or cashdesk.
