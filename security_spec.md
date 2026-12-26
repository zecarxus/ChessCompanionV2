# ChessCompanion Licensing Security Spec

## 1. Data Invariants
1. **Default-Deny Baseline:** Every unlisted path denies read and write access.
2. **Admin Identity:** Only a verified `playzcurse@gmail.com` (`email_verified == true`) or a user with a trusted `/admins/{uid}` document can modify `/settings/store`, create/revoke/reset `/licenseKeys`, or approve/reject `/orders`. `/admins` denies all client writes.
3. **PII Isolation:** `/users/{userId}` and `/orders/{orderId}` can only be read by their owner or an admin. `/licenseKeys/{keyId}` `get` only returns unused keys (which contain empty PII fields) or keys owned by the caller; `list` is strictly scoped to `isAdmin() || resource.data.boundUserId == request.auth.uid`.
4. **One-Time Single-ID Binding:** A license key transitions `unused -> active` exactly once by a verified signed-in user, binding `boundUserId = request.auth.uid`, `boundEmail = request.auth.token.email`, `boundDeviceId` (non-empty ID), and `activatedAt = request.time`. Once `active`, non-admins cannot modify or rebind it.
5. **Atomic Profile Sync:** A user can only set `users/{userId}.licenseStatus = 'active'` if the same write batch binds `/licenseKeys/{activeKeyId}` to `request.auth.uid` and the same `boundDeviceId` (verified with `getAfter()`).
6. **Expiration Integrity:** For `monthly` keys, non-admin activation cannot set `expiresAtMs` beyond `request.time.toMillis() + (durationDays + 1) * 86400000`. For `lifetime` keys, `expiresAtMs` must be `0`.
7. **Order Integrity:** Buyers can only create orders with `status: 'pending'`, `issuedKeyId: ''`, `adminNote: ''`, `userId: request.auth.uid`, and `createdAt: request.time`. Buyers cannot modify or delete orders after submission.

## 2. The "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)
1. **Shadow Admin Creation on User Profile:** Create `/users/{uid}` with extra field `{ "isAdmin": true }`.
2. **Email Spoofing Admin Access:** Request write to `/settings/store` with `{ email: "playzcurse@gmail.com", email_verified: false }`.
3. **Self-Activated License Without Key:** Update `/users/{uid}` setting `licenseStatus: "active", activeKeyId: "CC-FAKE-0000-0000"` without activating a real key document in the same batch.
4. **Key Rebinding Attack:** Non-admin attempts to update an already-`active` `/licenseKeys/{keyId}` to change `boundDeviceId` or `boundUserId`.
5. **Key Scraping List Query:** Non-admin runs unfiltered `list` on `/licenseKeys` without `where('boundUserId', '==', uid)`.
6. **Expiration Forgery:** Non-admin activates a `monthly` key while setting `expiresAtMs: 9999999999999`.
7. **Self-Approved Order:** Buyer creates `/orders/{id}` with `status: "approved"` or updates their own pending order to `status: "approved"`.
8. **Cross-User Order Read:** User B attempts `get` on User A's `/orders/{orderId}`.
9. **ID Poisoning Attack:** Create `/orders/{'a'.repeat(500)}` exceeding 128 characters.
10. **Shadow Field Injection on Key Redeem:** Activate unused key while injecting extra `{ "plan": "lifetime" }` on a `monthly` key.
11. **Fake Server Timestamp:** Create `/orders/{id}` with client-forged `createdAt: 0`.
12. **PII Leak on Active Key:** User B attempts `get` on User A's `active` `/licenseKeys/{keyId}` containing User A's `boundEmail`.
