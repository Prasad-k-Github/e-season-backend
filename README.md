# e_season backend

REST API (Node.js, Express, MySQL) for the e_season Sri Lanka Railways season-ticket **prototype**.
It uses mock data and a sandbox payment. It is not connected to Sri Lanka Railways, Pravesha or any real payment gateway.

## Quick start

Requirements: Node 20+ (Node 22.13+ to run the tests) and MySQL 8.0.16+.

```bash
npm install
cp .env.example .env        # then edit the DB_* values and set JWT_SECRET / NIC_PEPPER
npm run db:init             # creates the e_season database from db/schema.sql
npm run keys                # creates the ticket-signing key pair in ./keys
npm run db:seed             # sample stations, SAMPLE fares, demo institutions and demo staff
npm run fares:import -- fares.csv   # load your own fares from a CSV (or use Stations & fares > Import in the admin web)
npm start                   # http://localhost:3000
```

**Before you deploy or demo on a shared network, set `NODE_ENV=production`.** In any other mode the mock OTP code is
returned in the API response (so the app can be tested without an SMS gateway), which would let anyone log in as anyone.

### Demo accounts (from `npm run db:seed`)

| Role | E-mail | Password |
|---|---|---|
| Admin | admin@eseason.test | `ChangeMe#2026` |
| Station staff | station@eseason.test | `ChangeMe#2026` |
| Institution officer (Education) | officer.edu@eseason.test | `ChangeMe#2026` |
| Institution officer (Health) | officer.health@eseason.test | `ChangeMe#2026` |

Demo organisation codes: `DEMO-EDU-2026`, `DEMO-HEALTH-2026`, `DEMO-RAIL-2026`, `DEMO-WPC-2026`.
Set `SEED_STAFF_PASSWORD` to choose another password. The fares in the seed are invented numbers, not real railway fares.

**Upgrading an existing database:** run `npm run db:add-passenger-password` once. It adds `users.password_hash`.
Passengers created before that have no password; they sign in with the OTP and set one via `PUT /me/password`.

**Upgrading for e-mail verification:** run `npm run db:add-email-verification` once. It adds `users.email_verified_at`
and the `email_verifications` table. Safe to run twice. Accounts created earlier show `emailVerified: false`.

### Real SMS OTP (Text.lk)

Set `OTP_PROVIDER=textlk`, `TEXTLK_API_TOKEN` (from your Text.lk dashboard) and `TEXTLK_SENDER_ID`
(an approved sender ID; `TextLKDemo` works for testing), then restart the server.
With `OTP_PROVIDER=mock` no SMS is sent and the code is returned in the response (development only).

If Text.lk rejects the message, the API returns `502 sms_failed` and the reason is logged on the server.

### E-mail verification

During registration the passenger confirms their e-mail address with a 6-digit code, after the phone OTP step:

```
POST /auth/otp/verify     ─► registrationToken
POST /auth/email/request  {email}        (Bearer registrationToken)  ─► a code is e-mailed
POST /auth/email/verify   {email, code}  (Bearer registrationToken)  ─► { emailToken }
POST /register  (… email, emailToken)                                 ─► account with emailVerified: true
```

- The code expires after 10 minutes (`EMAIL_CODE_TTL_MINUTES`), locks after 5 wrong attempts, is stored hashed, and works once.
- The `emailToken` is valid for 30 minutes and is tied to **one e-mail address and one phone number**. If the person changes
  the e-mail after verifying, or someone else's token is used, `/register` answers `400 email_token_mismatch`.
- `REQUIRE_EMAIL_VERIFICATION=false` (default): `/register` still accepts a missing e-mail, so the current app keeps working.
  A token that is sent is always checked. Set it to **`true`** once the app has the e-mail step: then `/register` refuses a
  missing or unverified e-mail (`400 email_not_verified`).
- `GET /me` returns `emailVerified`.
- Requesting a code for an address that already has an account returns `409 email_in_use` (a prototype trade-off: it tells a
  stranger the address is registered, but it saves the person from filling in the whole form first).

**Sending real e-mail (SMTP).** With `EMAIL_PROVIDER=mock` (default) nothing is sent: the code is printed in the server log and
returned in the response as `devCode` (development only; the server refuses `mock` when `NODE_ENV=production`). For real e-mail:

```
EMAIL_PROVIDER=smtp
EMAIL_FROM="E-Season <youraddress@gmail.com>"
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=youraddress@gmail.com
SMTP_PASS=your-16-character-app-password
```

For Gmail, turn on 2-step verification and create an **App Password** at https://myaccount.google.com/apppasswords (your normal
password will not work). Services such as Brevo or Mailtrap work the same way with their own host and credentials.
If the mail server fails, the API returns `502 email_failed` and the person can retry straight away.

## How the flow works

```
Passenger app                                        Staff / officers
─────────────                                        ────────────────
POST /auth/otp/request  ─► code (mock)
POST /auth/otp/verify   ─► registrationToken (new)  or  token (existing account)
POST /auth/email/request, /auth/email/verify  ─► emailToken (e-mail confirmed)
POST /register (multipart: details + emailToken + 3 images)
   private    ─► pending_verification ───────────► admin: verification-decision ─► verified
   government ─► pending_institution_approval ───► officer: institution-decision ─► pending_verification ─► (admin) ─► verified
POST /fares/quote, POST /applications
   private    ─► approved_awaiting_payment
   government ─► approved_awaiting_payment too (the officer confirmed the employee already; admin can see/stop them)
POST /applications/:id/pay (sandbox) ─► paid + signed season ticket (qrToken)
Inspector app: POST /staff/tickets/scan {token}  ─►  valid | expired | revoked | invalid
```

Admins manage institutions, staff, stations, fares and application windows. They do **not** approve individual passengers.

## Endpoints

All paths are under `/api`. Errors look like `{ "error": { "code", "message", "details?" } }`.

**Public**: `GET /health`, `GET /stations`, `GET /institutions` (names only), `GET /ticket-public-key`

**Auth**: `POST /auth/otp/request {phone}`, `POST /auth/otp/verify {phone, code}`, `POST /auth/login {phone, password}` (passenger), `POST /auth/staff/login {email, password}`,
`POST /auth/email/request {email}` and `POST /auth/email/verify {email, code}` (both with `Bearer <registrationToken>`; see *E-mail verification*)

**Registration** (`Authorization: Bearer <registrationToken>`): `POST /register` as `multipart/form-data`

| Field | Notes |
|---|---|
| `passengerType` | `government`, `private` or `general` (the Flutter app's name for private) |
| `password` | required, 8 to 128 characters (stored as a bcrypt hash) |
| `fullName`, `nic`, `address` | required. NIC: 9 digits + V/X, or 12 digits |
| `email`, `dateOfBirth`, `preferredLanguage` | optional (`en`, `si`, `ta`). The e-mail becomes required when `REQUIRE_EMAIL_VERIFICATION=true` |
| `emailToken` | from `POST /auth/email/verify`. Must match `email` and the verified phone, otherwise `400 email_token_mismatch` |
| `consent` | must be `true` |
| `photo` (or `profilePhoto`), `nicFront`, `nicBack` | JPEG/PNG files, max 5 MB each |
| government only | `institutionId` or `institution` (name), `orgAuthCode`, optional `employeeNo`, `designation` |
| private only | optional `employerName` |

The phone number comes from the verified OTP, not from the form.

**Passenger** (`Bearer <user token>`): `GET /me`, `DELETE /me`, `POST /me/resubmit`, `PUT /me/password {currentPassword, newPassword}`, `POST /fares/quote`,
`POST /applications`, `GET /applications`, `GET /applications/:id`, `POST /applications/:id/cancel`,
`POST /applications/:id/pay`, `GET /tickets`, `GET /tickets/:id`

**Staff** (`Bearer <staff token>`):

| Endpoint | Roles |
|---|---|
| `GET /staff/users/pending`, `GET /staff/users/:id`, `GET /staff/users/:id/docs/:type` | station staff, institution officer (own institution only), admin |
| `POST /staff/users/:id/institution-decision {decision, reason?}` | institution officer |
| `POST /staff/users/:id/verification-decision {decision, reason?}` | admin |
| `GET /staff/employees?status=active\|removed`, `POST /staff/employees/:id/remove {reason}` | institution officer (own institution) |
| `GET /staff/employment-changes`, `POST /staff/employment-changes/:id/decision {decision, reason?}` | institution officer (requests addressed to their institution) |
| `GET /staff/me`, `PATCH /staff/me {fullName?, email?, currentPassword?, newPassword?}` | every staff role |
| `POST /staff/tickets/scan {token}` | station staff, admin |

`decision` is `approved` or `rejected`. A reason is required when rejecting.

**Admin**: `GET|POST /admin/institutions`, `GET|POST /admin/staff`, `POST /admin/staff/:id/decision {decision, reason?}` (approve a self-registered officer),
`GET /admin/overview`, `GET /admin/passengers?q=&status=`, `POST /admin/staff/:id/active {isActive}`, `GET /admin/applications?status=`, `POST /admin/applications/:id/reject {reason}`, `POST /admin/stations`, `POST /admin/fares`,
`POST /admin/application-windows`, `GET /admin/audit`

### Passwords

- **Change** (knows the current one): passengers `PUT /me/password {currentPassword, newPassword}`; staff `PATCH /staff/me` (admin web "My account", station app).
- **Forgot** (everyone, by e-mail code): `POST /auth/password/forgot {identifier}` then `POST /auth/password/reset {identifier, code, newPassword}` for passengers
  (identifier = e-mail or phone); `POST /auth/staff/password/forgot {email}` and `/auth/staff/password/reset {email, code, newPassword}` for staff.
  The answer never says whether the account exists. Codes: 6 digits, 10 minutes, 5 tries, single use, one per minute. Needs a passenger e-mail on the account
  (accounts without one cannot reset by e-mail). Existing tokens stay valid until they expire.
- **Admin sets a temporary password** for any staff account: `POST /admin/staff/:id/password {newPassword}`.
- Upgrade an existing database with `npm run db:add-password-reset`.
- Institutions can store an optional official number (gazette or Treasury reference). Upgrade an existing database with `npm run db:add-institution-ref`.
- Officer self-sign-up needs an e-mailed 6-digit code (`POST /auth/staff/register-officer/email-code`, then `register-officer` with `code`). No migration needed.
- Officers also give a job title, institutional ID number, phone and a photo of their institutional ID card (instead of a NIC). The photo is visible to admins only and is deleted when the registration is approved or rejected. Upgrade an existing database with `npm run db:add-officer-details`.
- Admin tools: switch a passenger off/on, fix phone or e-mail, set a temporary password, cancel a season ticket (payment marked refunded), switch an institution off/on. Passengers and officers get an e-mail when their request is decided (mock mode logs and keeps them in memory). Upgrade an existing database with `npm run db:add-admin-tools`.

### Officer workflow

- **Officer sign-up**: `POST /auth/staff/register-officer {fullName, email, password, institutionId}` creates a *pending* account. Login answers
  `403 pending_approval` (or `registration_rejected`) until an admin decides in `POST /admin/staff/:id/decision`.
- **Employee changes** (government passengers, `Bearer <user token>`): `GET /me/employment`, `POST /me/employment-change {institutionId?, designation?, employeeNo?}`,
  `POST /me/employment-change/cancel`. One open request at a time. It goes **only to the officer(s) of the institution the person wants to be in**
  (their own, for a designation change). The old institution's officers never see a move request; once it is approved the person leaves the old
  roster and the old officers can no longer open the profile. While a move is open the person cannot start a new application.
- **Removing an employee**: the officer gives a reason; unpaid applications are cancelled, new ones are blocked (`employment_removed`) until
  an officer confirms them again through a new employment change. Season tickets already paid for are not revoked.
- **Season applications**: no officer step any more. After the identity check everyone goes straight to payment.

Upgrading an existing database: `npm run db:add-officer-workflow` (or `npm run db:reset` for a clean start).

## Rules implemented

- Government concessionary tickets are monthly, for 1 to 3 months (fare = monthly fare x months). Private tickets can be weekly, monthly or quarterly.
- Government applications need institution approval before payment. Private applications go straight to payment.
- A passenger must be `verified` before applying. Overlapping applications for the same dates are refused.
- Fares work in both directions. A fare row for the passenger's type beats a generic row (a null `passenger_type` means "both").
- Approving a passenger deletes their NIC images and keeps the profile photo for inspectors.
- Application windows are only enforced when `ENFORCE_APPLICATION_WINDOWS=true`.

## Privacy and security choices

- The NIC is never stored. Only an HMAC hash (for duplicate checks) and the last 4 characters are kept.
- NIC images are deleted on approval, and failed registrations leave no files behind.
- Uploads are checked by file signature, not just the declared type. Staff must be logged in to view them, and every view is audit-logged.
- Tickets are ES256-signed tokens. The inspector app can verify them offline with the public key from `GET /ticket-public-key`. Tokens contain the holder's name and route, never the NIC.
- `DELETE /me` removes images, anonymises the record and revokes tickets (the row stays so payment and audit history keep working).
- OTP codes are stored hashed, expire after 5 minutes, lock after 5 wrong attempts, and the OTP, login and registration endpoints are rate-limited.
- E-mail codes follow the same rules (10 minutes, 5 attempts, hashed, single use) with a per-address cooldown, and are bound to the registering phone number.
- The institution/organisation-code check returns one generic error, so it doesn't reveal which part was wrong.
- Payments store a sandbox reference only. No card data is accepted anywhere.

## Tests

```bash
npm test      # needs Node 22.13+ (uses the built-in node:sqlite)
```

37 tests cover the validators, the signed tickets (tampering, wrong key, `alg: none`, expiry) and the full API flow:
registration, both approval paths, role scoping, applications, payment, ticket scanning, resubmission and account deletion,
plus the e-mail verification flow (`test/email.test.js`): wrong and expired codes, lockout, cooldown, the flag on and off,
tokens for another e-mail or phone, SMTP sending and failure, and account deletion.

**Important limitation:** the development machine had no MySQL server, so the tests run the same `db/schema.sql`
(converted automatically to SQLite syntax) through a SQLite adapter. That checks the business logic, but **not MySQL
itself**. Run `npm run db:init`, `npm run db:seed` and one manual pass through the flow against real MySQL before you demo.

## Not built (good "future work" for the report)

- A real SMS gateway (the mock OTP stands in) and a real payment gateway.
- Rotating or one-time QR codes. A screenshot of a valid QR currently stays valid until the ticket expires.
- Refunds, lost-ticket replacement, renewal links, push notifications and concession categories other than government and private.
- Real railway fare tables, and any integration with Pravesha or the Railways systems.
- A separate "inspector" role. Station staff do the scanning because the schema has no inspector role.
- Migrations and an ORM. The schema is a single SQL file, and there is no `down` script.

### E-mail-first registration (no phone verification)

The passenger app now verifies the **e-mail address** instead of the mobile number:

1. `POST /api/auth/email/request` `{ "email" }` (no token needed): a 6-digit code is e-mailed.
2. `POST /api/auth/email/verify` `{ "email", "code" }` returns `{ "registrationToken" }`.
3. `POST /api/register` (Bearer `registrationToken`, multipart): `phone` is required but only a contact number
   (not verified); the account is created with a verified e-mail.

Passengers sign in with `POST /api/auth/login` `{ "identifier": "<e-mail or phone>", "password" }` (`email` or `phone` also work).
The older phone-first flow (`/auth/otp/*`, then `/auth/email/*` with the registration token) still works.
