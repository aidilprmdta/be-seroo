# API Contract — Seroo Backend

Status: Authentication v1, account provisioning/status, POS catalog/order, stock read/write ledger, waste, internal stock requests, audited expenses, generic activity audit, reports/export, and outlet access are implemented in code. No production catalog or inventory seed values have been approved. Manager/Owner app-abandon session retention (OD-20/21) is implemented as a temporary decision: mobile reports `POST /api/v1/auth/session-status` with `state` `BACKGROUND`/`FOREGROUND`, and sessions whose `backgroundedAt` is older than 15 minutes are revoked with `401 SESSION_ABANDONED`. Offline data retention/protection, and exact offline price-conflict recovery remain open. QRIS manual reconciliation is implemented; no payment gateway is used for MVP.

## 1. Base path and media type

- Local base URL: `http://localhost:3000/api/v1`.
- Production base URL: HTTPS origin yang dikonfigurasi saat deployment.
- Request/response JSON menggunakan `application/json`, kecuali health endpoint.
- Gunakan REST resource naming dan HTTP semantics.
- Semua tanggal response memakai ISO 8601 UTC (`Z`). Client menampilkan tanggal menurut timezone yang disepakati.

## 2. Standard response shape

Success:

```json
{
  "success": true,
  "data": {}
}
```

Error:

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Periksa kembali data yang dikirim."
  }
}
```

Do not expose stack traces, Prisma error text, SQL, password hashes, tokens, secret values, or internal file paths.

## 3. HTTP status conventions

- `200`: successful read/update/action with response body.
- `201`: resource created.
- `204`: successful deletion/revocation with no body, only when deletion is semantically appropriate.
- `400`: malformed request or invalid state transition.
- `401`: missing/invalid authentication.
- `403`: authenticated but not allowed.
- `404`: resource not found or intentionally concealed due to scope policy.
- `409`: conflict, duplicate idempotency key, invalid concurrency/state.
- `422`: semantically invalid domain input, if adopted consistently.
- `429`: rate limit.
- `500`: generic internal error.

## 4. Implemented authentication contract

Base path: `/api/v1/auth`. JSON dates use UTC ISO 8601. There is no public registration endpoint.

### Session and token rules

- Access token is an HS256 JWT with a 900-second lifetime and is accepted only as a Bearer token.
- Refresh token is an opaque 32-byte random value. PostgreSQL stores only its SHA-256 hash.
- Each device has its own `AuthSession`; generic `AuditLog` records auth/business activity without storing tokens or passwords.
- Active-session caps are enforced: Crew 1; Manager/Owner 2. Mixed-role edge cases and app-abandon retention remain pending policy details.
- Auto-lock is 10 minutes for every role. Server idle timeout is 30 minutes from last authenticated activity.
- Crew absolute session lifetime is 12 hours and cannot be extended by refresh. Manager/Owner session is retained no more than 15 minutes after the app is left. The trigger definition (background/closed), server signaling, and re-auth behavior need implementation-contract detail.
- Every successful refresh atomically consumes the previous token and inserts its replacement. Refresh must never extend the role-defined absolute session boundary; app-abandon and idle revocation are additional limits.
- Reuse of a consumed token revokes the whole device session and all its refresh tokens.
- Access requests re-check the session and active account in PostgreSQL so revocation takes effect before JWT expiry.
- Failed login attempts are limited to five per normalized email per 15 minutes in each backend process. A successful login clears that email's failed-attempt counter, so ordinary login and re-login do not create a cooldown. Production deployments with multiple instances must also apply a shared/IP-based limit at the trusted edge.
- A `429 RATE_LIMITED` auth response includes a `Retry-After` header in seconds and a localized error message with the remaining cooldown. Clients should show the server message and avoid retrying before that time.
- Production traffic must terminate HTTPS at the API server or a trusted reverse proxy. The current Node server does not configure TLS termination itself.

### `POST /api/v1/auth/login`

Request (unknown fields are rejected):

```json
{
  "email": "crew@seroo.com",
  "password": "password_pengguna",
  "deviceName": "Seroo Kasir Tablet Rumbai"
}
```

`deviceName` is optional. Success (`200`) returns `data.accessToken`, `data.tokenType`, `data.expiresIn`, `data.refreshToken`, `data.refreshExpiresAt`, `data.session`, and `data.user`. `user` contains only `id`, `name`, `email`, `mustChangePassword`, and active outlet `memberships` (`outletId`, `outletCode`, `outletName`, `role`). `passwordHash` is never selected for the response. A reset password can authenticate but its session cannot access protected features until the password is changed. Wrong passwords and unknown email addresses both return `401 INVALID_CREDENTIALS`.

### `POST /api/v1/auth/refresh`

Request:

```json
{ "refreshToken": "<opaque-token>" }
```

Success (`200`) returns a new access token, a new refresh token, the unchanged absolute `refreshExpiresAt`, and the same session DTO. No user profile is included; clients call `/api/v1/auth/me` for the profile.

### `GET /api/v1/auth/me`

Requires `Authorization: Bearer <accessToken>`. Success (`200`) returns `data.user` with `id`, `name`, `email`, `mustChangePassword`, active memberships, and `data.session` with `id` and `expiresAt`. It does not expose a global role. Membership role and outlet scope are the authority source for future business endpoints.

### `POST /api/v1/auth/change-password`

Requires an active Bearer session. Request fields are `currentPassword` and `newPassword`; unknown fields are rejected. The new password must be 12–128 characters and differ from the current password. Success (`200`) returns `{ "passwordChanged": true }`. A user with `mustChangePassword` may access only `/auth/me`, `/auth/change-password`, and logout until the change succeeds. Other active sessions and their refresh tokens are revoked; the current session remains active.

### `POST /api/v1/auth/logout`

Request: `{ "refreshToken": "<opaque-token>" }`. Success (`200`) is idempotent and returns `{ "loggedOut": true }`; the associated session and its refresh tokens are revoked when the token is known.

### `POST /api/v1/auth/logout-all`

Requires an active Bearer access token. Success (`200`) returns `{ "loggedOut": true, "revokedSessions": 2 }` with the actual number of active sessions revoked for the authenticated user.

### Authentication errors

| HTTP | Codes |
|---|---|
| 400 | `VALIDATION_ERROR` |
| 401 | `UNAUTHORIZED`, `ACCESS_TOKEN_EXPIRED`, `INVALID_CREDENTIALS`, `INVALID_REFRESH_TOKEN`, `REFRESH_TOKEN_REUSE_DETECTED`, `SESSION_REVOKED` |
| 403 | `ACCOUNT_DISABLED`, `FORBIDDEN`, `PASSWORD_CHANGE_REQUIRED` |
| 400 | `INVALID_CURRENT_PASSWORD` |
| 409 | `PASSWORD_CHANGED` |
| 403 | `PASSWORD_RESET_NOT_ALLOWED` |
| 409 | `SELF_PASSWORD_RESET_NOT_ALLOWED` |
| 429 | `RATE_LIMITED` |
| 500 | `INTERNAL_SERVER_ERROR` |

Unexpected failures are logged only by error class and return a generic `INTERNAL_SERVER_ERROR`. Role session caps, Crew lifetime, server idle timeout, refresh rotation/hash-at-rest, and mobile auto-lock are implemented and tested. Manager/Owner app-abandon retention remains open until lifecycle signaling and server revocation semantics are finalized.

### Authorization scope boundary

Authentication endpoints and membership DTOs are implemented. No outlet business endpoints exist yet. Every future business endpoint must derive `userId` from the authenticated session, query the requested `OutletMembership` for the requested outlet on every request, and enforce action-specific role rules on the server. `OWNER` must remain read-only. Membership information in a mobile client is not authorization proof.

### User identity, permissions, and audit

- Every Crew, Manager, and Owner is an individual account. Shared accounts and public registration are not allowed.
- Only `ADMIN_PUSAT` can create `OWNER_MITRA`, `MANAGER`, and `CREW` accounts in MVP. Each new account must have one active outlet membership; `ADMIN_PUSAT` itself is not creatable through this API and has global account-management access.
- The initial password is submitted by Admin Pusat and stored only as an Argon2id hash. Account responses never include password hashes. There is no self-registration or invitation endpoint.
- Only `ADMIN_PUSAT` can reset passwords for accounts whose membership roles are exclusively `OWNER_MITRA`, `MANAGER`, or `CREW`. The backend generates a cryptographically random temporary password and returns it only in the successful reset response. It is never stored or logged in plaintext; the account is marked `mustChangePassword`, and its sessions and refresh tokens are revoked atomically.
- A non-disabled user can change their own password by verifying the old password and submitting a 12–128-character new password. The new hash, forced-change flag, revocation of other sessions, and password audit event are committed atomically. The current session remains active.
- Only `ADMIN_PUSAT` can list accounts/outlets and change account status. Deactivation marks the user inactive and revokes active sessions; reactivation requires a fresh login. Admin Pusat cannot deactivate its own account or another Admin Pusat account through this API.
- Prepare permission-based authorization: role defaults map to capabilities, and each action checks capability plus outlet scope server-side. The future Manager capability may create/manage Crew accounts only for authorized outlets; it must not grant Manager/Owner/Admin management or cross-outlet access.
- Every session and security/business activity must be auditable with server-derived actor/user, session, action/resource, outlet when relevant, outcome, and server timestamp. Never log credentials, tokens, or secrets. Audit retention and reader permissions remain to be decided.

### Account management endpoints (implemented)

All routes require an active session and a server-verified `ADMIN_PUSAT` membership. The role and actor are never accepted from the request body.

| Method | Path | Behavior |
|---|---|---|
| GET | `/api/v1/admin/accounts?page=1&pageSize=50` | Paginated account list with name, email, status, role memberships, and outlet details |
| GET | `/api/v1/admin/outlets` | List active outlets for account assignment; each row includes `membershipCount` |
| POST | `/api/v1/admin/accounts` | Create `OWNER_MITRA`, `MANAGER`, or `CREW` with one active outlet membership |
| PATCH | `/api/v1/admin/accounts/:userId/status` | Activate or deactivate an account using `{ "isActive": boolean }` |
| POST | `/api/v1/admin/accounts/:userId/reset-password` | Reset an eligible account, revoke all sessions/refresh tokens, and return a one-time temporary password. Body `{ "reason": "..." }` is required (4-500 chars) and stored in the `PASSWORD_RESET` audit metadata |

Creation body (unknown fields are rejected):

```json
{
  "name": "Nama Pengguna",
  "email": "user@seroo.id",
  "password": "password-awal-minimal-12",
  "role": "CREW",
  "outletId": "outlet-id"
}
```

Email is trimmed and normalized to lowercase. Password length is 12–128 characters and is hashed with Argon2id. Duplicate email returns `409 EMAIL_ALREADY_EXISTS`; a missing outlet returns `404 NOT_FOUND`; an inactive outlet returns `409 OUTLET_INACTIVE`. User and membership creation are atomic. `ADMIN_PUSAT`, `OWNER`, and any role outside the allowlist cannot be created through this route.

The reset route accepts no password in the request body. It does not modify account status or memberships. `UserPasswordAudit` stores actor, target, activity (`ADMIN_RESET` or `SELF_CHANGE`), and server timestamp only; credentials and tokens are excluded.

Success returns `{ "userId": "...", "temporaryPassword": "...", "mustChangePassword": true }`. The temporary password is included only in this successful response and is never persisted as plaintext.

Deactivation sets `User.isActive=false` and revokes every active `AuthSession` in one database transaction. A disabled account cannot authenticate; reactivation does not restore revoked sessions. Self-deactivation and deactivation of Admin Pusat accounts are rejected. No dedicated account audit log is introduced in this slice; the broader activity-audit requirement remains open.

## 5. Limited-offline POS and waste contract

The mobile app is online-first. Only POS transactions and waste records may be temporarily persisted in Expo SQLite and synchronized later. Transfer and stock-adjustment operations require an online connection on MVP and must not enter the offline queue.

Each POS/waste logical write must carry a client-generated `clientTransactionId` (UUID recommended), generated once and durably stored before queueing. It must remain unchanged across app restarts, retries, and sync attempts. The server idempotency scope must include authenticated actor, outlet, operation/resource type, and client ID:

- Same scope + same ID + same canonical payload returns the original server resource/result and creates no duplicate.
- Same scope + same ID + different payload returns `409 IDEMPOTENCY_KEY_REUSED`; it must not overwrite the original.
- Scope/identity comes from the authenticated session and verified membership, not trusted client-supplied actor or role.

Offline queue status is client sync state, not business status. Suggested local states: `queued`, `syncing`, `synced`, `retryable_failure`, `needs_review`. The server response remains authoritative for resource/business status. Transient errors may retry with bounded backoff; validation, authorization, price conflicts, and ID/payload conflicts require correction/review rather than blind retry.

For offline QRIS records, use the business status `PENDING_RECONCILIATION`. It explicitly means QRIS payment is unverified and not confirmed/settled. A reconciliation workflow, allowed actors, evidence, and transition rules must be approved before implementation. Do not count this state as verified QRIS settlement.

The mobile may retain item IDs and the price snapshot shown when the transaction was entered, but the backend recalculates authoritative prices on sync. If the catalog price changed, do not silently alter a transaction already represented to the user as paid; return a conflict/needs-review result. Exact recovery and cash-versus-QRIS handling remain open.

### Proposed POS and waste payload addition

The following is a target field addition to the proposed order/waste create operations; it is not an implemented endpoint shape:

```json
{
  "clientTransactionId": "client-generated-uuid"
}
```

This illustrates only the required added field, not a complete POS or waste body. Server DTOs should expose separate sync acknowledgement and business status. A successful sync acknowledges persistence on the server; it does not by itself mean an offline QRIS payment has been reconciled.

## 6. Initial resource groups

Except where marked implemented, endpoint names below are proposals and must be confirmed against current routes before implementation.

| Group | Endpoints | Status / access |
|---|---|---|
| Health | `GET /health`, `GET /health/ready` | Implemented; public generic status, readiness checks database availability without exposing connection details |
| Auth | `POST /api/v1/auth/login`, `POST /api/v1/auth/refresh`, `POST /api/v1/auth/logout`, `GET /api/v1/auth/me`, `POST /api/v1/auth/logout-all`, `POST /api/v1/auth/change-password` | Routes implemented; refresh rotation/hash-at-rest, role-based session cap, 30-minute idle revocation, password-change audit, and auth activity audit are implemented. Auto-lock is implemented as mobile UX; Manager/Owner app-abandon signaling and server retention remain open |
| Account management | `GET/POST /api/v1/admin/accounts`, `GET /api/v1/admin/outlets`, `PATCH /api/v1/admin/accounts/:userId/status`, `POST /api/v1/admin/accounts/:userId/reset-password` | Implemented; only `ADMIN_PUSAT`; created/reset target roles limited to `OWNER_MITRA`, `MANAGER`, and `CREW` |
| Audit review | `GET /api/v1/admin/audit-logs` | Implemented; read-only `ADMIN_PUSAT`, bounded pagination/filtering, metadata redaction; retention policy remains open |
| Outlets | `GET /api/v1/outlets`, `GET /api/v1/outlets/:outletId` | Implemented; active membership-scoped outlets for users, all active outlets for `ADMIN_PUSAT`; out-of-scope detail returns `404` |
| Catalog | `GET /outlets/:outletId/catalog` | Implemented; active catalog for authorized Crew membership |
| Products | `POST/PATCH /products`, activate/deactivate | Not implemented; catalog ownership remains Admin Pusat in the current MVP, so Manager catalog mutation requires an explicit product decision |
| Orders | `POST /outlets/:outletId/orders` | Implemented; Crew create, server-priced and idempotent; optional `cashReceived` returns change computed from the cash allocation of the order |
| Cash flow | `GET /outlets/:outletId/reports/cash-flow` | Implemented; Manager/Owner/Owner Mitra per outlet membership. Definitions: `totalSalesAmount` = gross order value of COMPLETED orders (all payment methods, order CANCELLED excluded); `refundedPaymentsAmount` = payment lines marked REFUNDED; `collectedSalesAmount` = payment lines actually received (net refund); `cashSalesAmount`/`qrisSalesAmount` = received payments per method; `netCash = cashSalesAmount − cashExpensesAmount` is the cash-drawer balance only |
| Order item cancel | `POST /outlets/:outletId/orders/:orderId/items/:itemId/cancel` | Implemented; per-item cancellation with mandatory reason for not-yet-paid orders (BELUM_LUNAS / PENDING_RECONCILIATION); paid orders require full cancellation |
| Order history | `GET /outlets/:outletId/orders`, `GET .../:orderId` | Implemented; Crew/Manager scoped list/detail with validated payment-status filtering and bounded pagination |
| Expenses | `GET/POST /outlets/:outletId/expenses`, `PATCH .../:expenseId`, `POST .../:expenseId/cancel`, `GET .../:expenseId/audit`, `GET /expense-categories` | Implemented; Manager writes; Manager/Owner read by membership |
| Inventory | `GET /outlets/:outletId/stocks`, `GET /outlets/:outletId/stock-movements`, `POST /outlets/:outletId/stock-movements` | Implemented; Crew/Manager/Owner read within membership; Manager records stock in/adjustments |
| Stock requests | `GET/POST /outlets/:outletId/stock-requests`, `PATCH .../:requestId` | Implemented for same-outlet request and approve/reject; no stock movement or transfer |
| Waste | `GET /outlets/:outletId/waste`, `POST /outlets/:outletId/waste` | Implemented; Crew/Manager create; Crew reads own, Manager reads outlet records |
| Reports | daily/monthly sales, expenses, summary | Manager; Owner read-only by permitted outlet scope |
| Report export | `GET /outlets/:outletId/reports/export/{csv,html,pdf,xlsx}?type=DAILY\|MONTHLY&periodKey=...` | Implemented; CSV (Excel-compatible), printable HTML, server-generated PDF 1.4, and SpreadsheetML workbook (opens as .xls). Manager/Owner/Admin Pusat only; every export writes `REPORT_EXPORTED` audit |
| Closing cash review | `PATCH /outlets/:outletId/closings/:closingId/cash-difference` | Implemented; Manager only; updates `cashDifferenceStatus` (`BELUM_DIPERIKSA`, `SEDANG_DIPERIKSA`, `SUDAH_DIKETAHUI`, `BELUM_TERSELESAIKAN`) with optional note; audit `CASH_DIFFERENCE_REVIEWED` |
| Notifications | `GET /api/v1/outlets/:outletId/notifications` | Implemented; derived read-only notifications (low stock, pending loss reports, waste in last 24h, pending QRIS); Crew receives only their own pending QRIS |

## 7. Request validation rules

- Validate route params, query params, and JSON body separately using Zod.
- Set sensible maximum page size; cap pagination and date range.
- Reject unknown writable fields for sensitive entities.
- Parse IDs and enums explicitly.
- Quantity must be a positive bounded integer/decimal according to item unit.
- Money is a decimal string or integer minor-unit representation according to one contract; decide and document consistently. Do not accept JavaScript floating-point values as an authoritative total.
- Request may provide `outletId`, but server must verify membership and scope.
- Request must never set `createdById`, `crewId`, role, permission, or audit actor.

### Implemented inventory and waste contract

All routes require an active Bearer session and an active membership for the requested outlet. Outlet IDs are checked server-side; stock mutation is Manager-only. Crew, Manager, and Owner can read stock and stock movement history within their outlet membership. Waste create is Crew/Manager; Crew history is limited to the authenticated creator, while Manager can read up to the latest 100 outlet records. Owner has no waste access. Manager report access is read-only; there is no review/approval state.

`GET /api/v1/outlets/:outletId/stocks` returns active inventory items and their outlet balance. Items without a balance row return quantity `"0"`. `GET /api/v1/outlets/:outletId/stock-movements` returns up to 100 newest ledger entries; `quantity` is a signed balance delta, with a negative value for a decrease.

`POST /api/v1/outlets/:outletId/stock-movements` is online-only and accepts only:

```json
{
  "clientTransactionId": "e75f8268-4ed1-4f5c-b853-b4c25178a107",
  "inventoryItemId": "inventory-item-id",
  "type": "ADJUSTMENT",
  "direction": "DECREASE",
  "quantity": "10.000",
  "note": "Rusak saat penerimaan"
}
```

For stock receipt use `type: "IN"` and omit `direction`; for `ADJUSTMENT`, `direction` and a non-empty reason (`note`) are required. Quantities are positive decimal strings with up to three fractional digits. The server applies the signed delta and writes the `OutletStock` balance and `StockMovement` ledger in the same database transaction. A decrease that would make stock negative returns `409 INSUFFICIENT_STOCK` and writes neither movement nor negative balance. A stable transaction ID is required for online retries; same ID/payload replays the original movement, while a changed payload returns `409 IDEMPOTENCY_KEY_REUSED`. Stock operations are never placed in the mobile offline queue.

`POST /api/v1/outlets/:outletId/waste` accepts `clientTransactionId`, optional `inventoryItemId`, `itemName`, `category`, positive `quantity`, `unit`, optional `description`, and ISO-8601 `wasteDate`. When an active inventory item is selected, the server uses its current name/unit as snapshots; otherwise the supplied name/unit are retained. The server derives outlet and creator from the session. Waste uses an idempotency key scoped by outlet + authenticated creator; same key/payload replays the original record and a changed payload conflicts.

**Current MVP decision:** waste records do not automatically change stock, even when linked to an inventory item. No stock movement is written from waste. Do not add a manual stock deduction for the same waste record as a workaround. A future stock-linked waste workflow must update the waste row and exactly one ledger/balance movement atomically.

Inventory/waste error codes include `FORBIDDEN` (403), `VALIDATION_ERROR` (400), `INVENTORY_ITEM_UNAVAILABLE` (409), `INSUFFICIENT_STOCK` (409), and `IDEMPOTENCY_KEY_REUSED` (409).

### Implemented internal stock request contract

These are requests for items within one outlet, not inter-outlet transfers. The route and database model are distinct from the older transfer draft. All requests require an active session and membership in the path outlet. Crew reads only requests they created; Manager reads and processes requests for the authorized outlet. Manager may also submit a request. Owner has no access to this workflow.

`GET /api/v1/outlets/:outletId/stock-requests` returns up to 100 newest requests visible to the caller.

`POST /api/v1/outlets/:outletId/stock-requests` accepts:

```json
{
  "clientTransactionId": "e75f8268-4ed1-4f5c-b853-b4c25178a107",
  "items": [
    { "inventoryItemId": "inventory-item-id", "quantity": "5.000" }
  ],
  "note": "Persediaan tinggal sedikit"
}
```

Quantities are positive decimal strings with up to three fractional digits. Each active inventory item may appear once. The server snapshots item name and unit, and derives requester and outlet from the verified session/path membership. Same outlet + requester + client ID + payload replays the request; changed payload returns `409 IDEMPOTENCY_KEY_REUSED`.

`PATCH /api/v1/outlets/:outletId/stock-requests/:requestId` is Manager-only and accepts `{ "status": "APPROVED" | "REJECTED", "decisionNote": "optional" }`. A request can be processed only from `PENDING`; a repeated same decision is a no-op replay, while an opposite or concurrent decision returns `409 INVALID_REQUEST_STATE`. Approval does not receive stock, write a StockMovement, or change OutletStock. Actual stock receipt is a separate online stock-in operation.

### Implemented expense contract

All expense resource routes require active session plus an active membership for the requested outlet. Manager may create, correct, and cancel expenses. Manager and Owner may read; Owner is read-only. Crew cannot use expense endpoints. Actor/creator IDs and outlet scope come from the verified session/membership, never the request body.

`GET /api/v1/expense-categories` requires an authenticated session and returns categories with `isProvisional` and `status` (`PROVISIONAL` or `CONFIRMED`). Provisional names are not final business rules.

`POST /api/v1/outlets/:outletId/expenses` accepts optional `fundingSource` (`DARI_LACI_KASIR` default, `TRANSFER_BANK_OWNER`). Only `DARI_LACI_KASIR` reduces closing `expectedCash` and the cash-flow `netCash`; `TRANSFER_BANK_OWNER` stays an outlet cost and is reported through `expenseSummary.cashTotal` versus `expenseSummary.total`, and in the cash-flow report through `cashExpensesAmount` versus `bankTransferExpensesAmount` (with `totalExpenses` covering both). `fundingSource` is stored on the expense, returned by the DTO, written to `EXPENSE_CREATED` audit metadata, and included in correction snapshots. It cannot be changed through `PATCH .../:expenseId`; a wrong funding source is corrected by cancelling the expense and recording a new one.

`POST /api/v1/outlets/:outletId/expenses` accepts:

```json
{
  "clientTransactionId": "e75f8268-4ed1-4f5c-b853-b4c25178a107",
  "categoryId": "expense-category-id",
  "amount": "25000.00",
  "expenseDate": "2026-11-13T00:00:00.000Z",
  "description": "Pembelian bahan"
}
```

Amount is a positive decimal string with at most two fractional digits. Same outlet + authenticated Manager + client ID + payload replays the created Expense; changed payload returns `409 IDEMPOTENCY_KEY_REUSED`. The response contains the server-created expense, category, creator, status, and recent audit records.

`GET /api/v1/outlets/:outletId/expenses` returns up to 100 newest expenses by expense date. `GET /api/v1/outlets/:outletId/expenses/:expenseId/audit` returns up to 100 newest audit events. Both are readable by Manager/Owner within their outlet membership.

`PATCH /api/v1/outlets/:outletId/expenses/:expenseId` is Manager-only. Body fields: required UUID `clientTransactionId`; one or more of `categoryId`, `amount`, `expenseDate`, and `description`; optional `reason`. Empty/no-op corrections are rejected. Only `ACTIVE` expenses can be corrected.

`POST /api/v1/outlets/:outletId/expenses/:expenseId/cancel` is Manager-only and accepts required UUID `clientTransactionId` plus optional `reason`. Cancellation changes status to `CANCELLED`; the Expense is not deleted. Corrections and cancellation store actor, server timestamp, reason, before/after snapshots, and idempotency payload hash in an append-only `ExpenseAudit` record in the same database transaction as the mutation. Same mutation ID/payload replays the result; changed payload returns `409 IDEMPOTENCY_KEY_REUSED`. Concurrent edits return `409 EXPENSE_CHANGED`; cancelled expenses cannot be corrected or cancelled again.

Relevant errors: `FORBIDDEN` (403), `VALIDATION_ERROR` (400), `CATEGORY_UNAVAILABLE` (400), `NOT_FOUND` (404), `IDEMPOTENCY_KEY_REUSED` (409), `INVALID_REQUEST_STATE` (409), `EXPENSE_NOT_ACTIVE` (409), `EXPENSE_CHANGED` (409), and `NO_CHANGES` (400).

### Implemented catalog and order contract

`GET /api/v1/outlets/:outletId/catalog` requires a valid Bearer session and an active `CREW` membership for that outlet. It returns active products with active variants and the active add-on list:

```json
{
  "success": true,
  "data": {
    "outletId": "outlet-id",
    "products": [
      {
        "id": "product-id",
        "name": "Nama dari master data",
        "category": null,
        "variants": [{ "id": "variant-id", "name": "Medium", "price": "12000" }]
      }
    ],
    "addOns": [{ "id": "add-on-id", "name": "Nama dari master data", "price": "3000" }]
  }
}
```

Prices are decimal strings from the existing required catalog price fields. Those fields are currently global in the schema; this is not approval of global pricing. Do not seed or treat prices as production values until the pending price-scope decision is resolved.

`POST /api/v1/outlets/:outletId/orders` accepts only:

```json
{
  "clientTransactionId": "e75f8268-4ed1-4f5c-b853-b4c25178a107",
  "recordedOffline": false,
  "paymentMethod": "CASH",
  "items": [
    {
      "productVariantId": "variant-id",
      "quantity": 2,
      "expectedVariantPrice": "12000",
      "addOns": [
        { "addOnId": "add-on-id", "quantity": 1, "expectedUnitPrice": "3000" }
      ]
    }
  ]
}
```

`expectedVariantPrice` and `expectedUnitPrice` are price snapshots for offline conflict detection only. The backend never accepts a client total or uses client prices to calculate an order. For `recordedOffline: true`, any catalog price change returns `409 PRICE_CHANGED` and creates no order. Orders also deduct recipe ingredients atomically and write `StockMovement` type `OUT`; insufficient stock returns `409 INSUFFICIENT_STOCK` with no order or movement created. The server derives Crew identity and outlet scope from the verified session and membership. Unknown body fields, including `role`, `crewId`, and `total`, are rejected.

Success creates an immutable order snapshot of product name, variant name, base unit price, add-on name/unit price, quantities, and calculated total. Response `201` returns `{ "success": true, "data": { "order": { ... }, "replayed": false } }`. A same-scope replay with the same client ID and canonical payload returns the original order with `200` and `replayed: true`; reusing the ID with a different payload returns `409 IDEMPOTENCY_KEY_REUSED`. The database uniqueness scope is outlet + authenticated Crew + client transaction ID.

`POST /api/v1/outlets/:outletId/orders` also accepts an optional `cashReceived` (decimal string). It is only valid for orders with a `CASH` payment line and must be greater than or equal to that cash allocation; the response returns `change = cashReceived - cashAllocation` (for a pure cash order the allocation equals the order total, so behaviour is unchanged). A `cashReceived` on an order without a cash component returns `400 VALIDATION_ERROR`; a value below the cash allocation returns `400 PAYMENT_AMOUNT_MISMATCH` with no order created. Payment lines in the order DTO expose `referenceNumber` (QRIS RRN) after manual verification, `null` before it.

For offline QRIS, the server stores `paymentStatus: "PENDING_RECONCILIATION"`. Other orders use `paymentStatus: "RECORDED"`; neither status represents gateway verification or settlement. Manual verification is implemented: `POST /api/v1/outlets/:outletId/orders/:orderId/verify-qris` requires `referenceNumber` (RRN, 6-24 digits) and records `verifiedAt`/`verifiedById` plus the RRN on the verified payment lines; no gateway settlement or API-based reconciliation exists.

### Implemented cash flow report definitions

`GET /api/v1/outlets/:outletId/reports/cash-flow` returns `data.report` with `summary`, `dailyRows`, `byMethod`, and a CSV/JSON `download`. Every number has exactly one definition:

| Field | Definition |
|---|---|
| `totalSales` / `totalSalesAmount` | Gross order value: `SUM(Order.total)` for orders with `status = COMPLETED` in the outlet and Jakarta calendar period, all payment methods included. `CANCELLED` orders are excluded. |
| `collectedSalesAmount` | Payments actually received: `SUM(OrderPayment.amount)` of those completed orders where `paymentStatus <> 'REFUNDED'`. |
| `refundedPaymentsAmount` | Payments returned: `SUM(OrderPayment.amount)` where `paymentStatus = 'REFUNDED'`. |
| `cashSalesAmount` | Received `CASH` payment lines only (`paymentStatus <> 'REFUNDED'`). |
| `qrisSalesAmount` | Received `QRIS` payment lines only (`paymentStatus <> 'REFUNDED'`). |
| `cashExpensesAmount` | `SUM(Expense.amount)` of `ACTIVE` expenses with `fundingSource = 'DARI_LACI_KASIR'`. |
| `bankTransferExpensesAmount` | `SUM(Expense.amount)` of `ACTIVE` expenses with `fundingSource = 'TRANSFER_BANK_OWNER'`. |
| `totalExpensesAmount` | All `ACTIVE` expenses (cash drawer plus Owner bank transfer). |
| `netCash` / `netCashAmount` | Cash-drawer balance only: `cashSalesAmount - cashExpensesAmount`. QRIS revenue and Owner bank transfers never reduce it. |

Each `dailyRows` entry carries the same fields for its day, and `byMethod` reports non-refunded payment totals per method.

**Invariant for orders created through the API:** `totalSales = collectedSalesAmount + refundedPaymentsAmount`. It holds because `POST /orders` only accepts payloads whose payment lines sum exactly to the authoritative order total, and no API path mutates a payment amount afterwards: `verify-qris` and `payment-mark-not-received` change status only, while full cancellation writes `REFUNDED` on every payment line and `CANCELLED` on the order, so that order leaves both sides of the equation at once. The invariant can fail only for legacy or directly written rows whose payment lines do not sum to `Order.total` (for example a completed order with no `OrderPayment` rows). Those rows are outside this contract and must be classified before being reported.

## 8. Pagination and filtering

Use one consistent style, e.g. `page` + `pageSize` with hard max, or cursor pagination for large feeds. Do not mix styles across modules without reason. All list filters must remain outlet-scoped.

## 9. Idempotency

POS and waste synchronization require the `clientTransactionId` policy above. Add server uniqueness constraints, canonical payload comparison, transactional write, replay response, and concurrency tests. Do not claim idempotency if only a client timestamp is stored.

## 10. Product price scope (pending confirmation)

Global product prices across outlets are a temporary assumption, **not an approved Seroo business decision**. Obtain confirmation from Seroo before treating it as final. Keep the data/API design extensible to per-outlet prices and avoid issuing a schema migration based solely on this assumption.

## 11. API versioning

Use `/api/v1` for the initial contract. Breaking response or behavior changes should be deliberate and documented.
