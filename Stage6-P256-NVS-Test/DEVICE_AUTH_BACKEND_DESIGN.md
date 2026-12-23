# RJ Stage 1 — Supabase Device Authentication Backend Design

**Status:** Proposed backend design only. No migration, Edge Function, live Supabase project, firmware, or test was changed or accessed.

## 1. Scope and repository findings

This design covers the first practical RJ device-authentication backend: one physical RJ per owner account, identified by its ESP32 factory base MAC, enrolled using an owner-configured one-time setup password, and authenticated thereafter with a random backend-issued bearer token. The token is stored in ordinary device NVS and is not hardware protected.

### Verified in the repository

- The local project contains three migrations: `202611050001_cloud_library.sql`, `202611050002_revoke_legacy_device_registration.sql`, and `202611050003_cloud_library_owner_access.sql`.
- Migration 001 defines `public.rj_devices` with `user_id` as its primary key, a unique `device_id`, and `registered_at`. It defines `rj_device_credentials` with a `password_hash`; access to that credential table is revoked from `anon` and `authenticated`, and RLS is enabled.
- Migration 001 also created `register_rj_device(text, text)`. It required `auth.uid()`, inserted a device row, and stored a bcrypt-style `crypt(..., gen_salt('bf', 12))` password hash. That RPC did not prove physical possession of an RJ.
- Migration 002 revokes execution of that exact legacy RPC from `public`, `anon`, `authenticated`, and `service_role`. The new design must not restore or call it.
- Migration 003 removes the initial device-existence requirement from the `cloud_videos` owner read policy and replaces device-gated checks in `reserve_cloud_video` and `rename_cloud_video`.
- The current Cloud Library reads and mutates owner-scoped records and storage objects under the signed-in Supabase user. Its authorization is independent of RJ online status and device registration. Existing tests assert this separation.
- `RJ-Video-Studio/src/library/supabase-cloud.js` configures the browser client with `VITE_SUPABASE_URL` and a publishable/anon key, supports Supabase email/password sign-up and sign-in, and persists the Supabase session. It does not expose a service-role key.
- The browser currently reads device status from `rj_devices`, but physical registration is explicitly disabled. No device-token, enrollment, or revocation endpoint is implemented in the repository.
- The repository has no Supabase Edge Function source or function configuration. The contents and configuration of any deployed Supabase project have not been inspected.

The existing device tables are legacy schema, not evidence that a physical device was authenticated. Existing rows must not automatically become active device identities. Cloud Library data and owner sessions must be preserved while device rows are migrated or re-enrolled.

## 2. Recommended architecture and trust boundaries

```text
Owner phone/browser
  | Supabase Auth access token; owner-only API calls
  | HTTPS
  v
Owner Edge Functions ----------------------+
  | verifies Supabase user and owner_id     |
  | uses server-only database credentials  |
  v                                         |
Postgres: owner/device/claim/token records  |
                                            |
ESP32 RJ                                     |
  | setup password during enrollment        |
  | random device token after enrollment    |
  | HTTPS; validates backend certificate    |
  +---------------> Device Edge Functions -+
                    | validates device token,
                    | MAC association, status
                    +----> Postgres

Owner phone/browser ---- Supabase Auth/RLS ----> Cloud Library
          (separate authorization path; no RJ-status dependency)
```

**Trust boundaries**

- Supabase Auth authenticates the human owner to owner-only endpoints. The server derives the owner UUID from a verified access token; it never trusts an `owner_id` supplied in JSON.
- RJ authenticates to device endpoints using its independent high-entropy device token. The public Supabase anon/publishable key is not device authentication.
- The ESP32 factory MAC is a public identifier and consistency check, not proof of ownership. MAC addresses can be copied or spoofed.
- The one-time setup password proves knowledge of a value the owner configures on the physical RJ; it is not itself proof of the owner's identity. Its physical entry and transfer flow is an unresolved product/security decision. Its Portal-to-backend and RJ-to-backend transmissions use HTTPS request bodies; never place it in a URL or log. No phone-to-RJ transfer mechanism or local interface is approved.
- Edge Functions (or an equivalent controlled API) hold database/service credentials. Those credentials and any setup-password fingerprint key are never sent to the browser or ESP32.
- The device token is an ordinary bearer secret. HTTPS protects it in transit; ordinary NVS does not protect it from physical extraction or compromised firmware.

All proposed endpoint names below are logical contracts, not existing deployed endpoints. Use HTTPS for every route. Never put a setup password, enrollment ticket, or device token in a URL, query string, redirect, analytics event, or ordinary log.

### HTTPS certificate-time bootstrap (implementation blocker)

The ESP32 must validate the backend certificate chain against approved trust material, verify the expected backend hostname, and check certificate validity dates. HTTPS without all three checks is not sufficient. Do not use insecure HTTP, disable certificate validation, use `setInsecure()`, or fall back to an unvalidated connection when validation fails.

Certificate-date validation requires trustworthy UTC time before the first TLS connection. An unauthenticated network-time response by itself is not a trust anchor: an attacker able to alter the time response could undermine certificate validity checks. Select and approve an independent trusted-time bootstrap mechanism, and verify it works with the actual ESP32/Arduino build and recovery behavior. Do not assume the standard ESP32 has a trusted clock or that SNTP alone is trustworthy. If trustworthy time cannot be established, fail closed and do not enroll or make authenticated backend requests. This blocks firmware enrollment until resolved.

### Physical setup-password workflow (unresolved)

The approved requirement is that the owner configures the one-time setup password on the physical RJ, enters the exact same password in RJ Portal, and RJ uses it only for enrollment. The OLED and touch input do not establish that manually entering a long random password is practical; this design does not assume that it is.

RJ-Setup is activated only when the owner opens Sharing in the RJ menu; it must not start automatically at boot. This does not approve any particular phone connection, local webpage, AP security mode, pairing mechanism, or password-transfer protocol. None is proposed here.

Before implementation, decide:

1. How the phone connects to RJ-Setup and returns to internet access across supported Android/iOS devices.
2. How the owner enters the password on the phone and transfers it to RJ securely.
3. How unauthorized nearby access to any setup interface is prevented, without assuming an open AP, local webpage, pairing button, external dongle, or temporary OLED pairing code.
4. How RJ holds the password only as long as needed and clears RAM copies after use. Recommended: never persist setup-password plaintext; keep it only in volatile buffers, clear those buffers after verification succeeds or fails using a zeroization method verified for the target build, and rely on reset/power loss to clear volatile state. If persistent storage is proposed, reject it unless its exposure, erase semantics, and recovery behavior are separately approved; do not claim ordinary NVS provides secure erasure.
5. What the owner and RJ do if Wi-Fi, power, or the phone connection interrupts setup. RJ must not silently use the setup password as its normal token; recovery follows the claim/password lifecycle below.

Firmware enrollment remains blocked until secure phone-to-RJ password transfer, local-interface access control, and trustworthy UTC-time bootstrap are approved and technically verified.

## 3. Proposed database schema

The following is a target schema description, not executable migration SQL. Use UUID primary keys and UTC `timestamptz` timestamps. Keep enrollment history and revoked-token records as audit/replay-prevention records; do not store credentials in plaintext.

### Shared MAC transaction lock

Define one shared PostgreSQL helper, `public.rj_mac_lock_key_v1(p_canonical_mac text) returns bigint`. It accepts only the already validated, canonical uppercase colon-separated MAC and returns:

```sql
hashtextextended('rj-device-mac-lock:v1:' || p_canonical_mac, 0)
```

Every identity lifecycle write calls `pg_advisory_xact_lock(public.rj_mac_lock_key_v1(canonical_mac))` before taking any row lock. Use this same helper for claim creation, ticket creation/replacement, token issue and confirmation, authentication updates such as `last_seen_at`, revocation, display-name changes, ownership transfer, and decommission. Preserve the shared row-lock order after the advisory lock: device row if present, claim row, then fingerprint/token rows. Do not copy or independently reimplement the hash expression in endpoint code.

The fixed namespace/version is `rj-device-mac-lock:v1:` and the fixed `hashtextextended` seed is `0`. The advisory key is a transaction-serialization aid, not a credential or correctness boundary. A 64-bit hash collision may harmlessly serialize unrelated MACs; it must never bypass the unique constraints on owner, MAC, fingerprint, or token. Any future lock-key version change requires a coordinated rollout that avoids concurrent writers using different locks (for example, quiesce identity writes or acquire both versions during transition).

### `public.rj_devices`

One durable association per owner and factory MAC:

| Column | Purpose |
|---|---|
| `id uuid primary key` | Backend device-row identifier; not a secret and not the MAC. |
| `owner_id uuid not null references auth.users(id)` | The sole owning account. Unique across this table. |
| `factory_mac text not null` | Canonical uppercase colon-separated six-byte factory base MAC. |
| `display_name text not null default 'RJ-Device-01'` | Mutable, owner-visible label; never an identity credential. |
| `status text not null` | `pending`, `active`, or `revoked`; constrained to these values. |
| `created_at`, `registered_at`, `updated_at` | Creation and lifecycle timestamps. `registered_at` is set on first successful confirmation. |
| `revoked_at timestamptz null` | Set on revocation; cleared only after successful re-enrollment. |
| `last_seen_at timestamptz null` | Updated sparingly on successful device authentication. |

Constraints and indexes:

- `unique (owner_id)`: one RJ row per owner, including a revoked row.
- `unique (factory_mac)`: one owner association for a physical RJ identity.
- Validate MAC syntax in both the API and a database `CHECK`. Normalize before lookup and insertion; reject malformed and all-zero values. Do not infer proof of physical possession from format validity.
- Check display-name length and reject control characters. The initial value is `RJ-Device-01`.
- The row remains associated with the same owner when revoked. Account deletion/ownership transfer requires an explicit lifecycle policy; do not silently free a MAC for a different owner by cascading away identity history.
- Do not allow deletion of an owner account with a registered device until an authorized device-transfer or permanent-decommission procedure completes. Transfer the existing device association and its password-fingerprint history to the new owner. Permanent decommission revokes tokens, cancels claims, then may remove the identity and its fingerprints; only that explicit process releases the MAC.

### `public.rj_enrollment_claims`

An owner-created, short-lived authorization to enroll or re-enroll the matching physical device:

| Column | Purpose |
|---|---|
| `id uuid primary key` | Claim identifier. |
| `owner_id uuid not null references auth.users(id)` | Verified owner who created the claim. |
| `factory_mac text not null` | Canonical MAC supplied by the owner; matched against the device request. |
| `setup_password_verifier text not null` | Salted, slow verifier (prefer Argon2id; use a runtime-supported, reviewed password KDF). Never plaintext. |
| `setup_fingerprint jsonb null` | Temporary working set of keyed HMAC candidates, each containing a key ID and digest for a retained fingerprint-key version. Copy candidates to the authoritative registry when the claim is reserved, then clear the working set. Never use historical claim rows for anti-reuse checks. |
| `state text not null` | `open`, `reserved`, `consumed`, `expired`, or `cancelled`. `reserved` means a token was issued and the password cannot be reused; `consumed` means successful device confirmation. |
| `idempotency_key uuid not null` | Makes an owner claim-create retry return the same claim rather than create duplicates. |
| `verify_ticket_hash bytea null`, `ticket_expires_at timestamptz null` | Hash and expiry of the short-lived device enrollment ticket; ticket plaintext is returned only to RJ. |
| `attempt_count integer not null default 0`, `locked_until timestamptz null` | Per-claim throttling metadata. |
| `created_at`, `expires_at`, `reserved_at`, `consumed_at` | State-transition timestamps. |

Constraints:

- `unique (owner_id, idempotency_key)`.
- A partial unique index allows at most one `open` or `reserved` claim per owner.
- `setup_fingerprint` is a temporary working copy only. At reservation, insert it into `rj_setup_password_fingerprints` in the same transaction that reserves the claim and issues a pending token, then clear the claim copy. For an unused open claim that expires before reservation, clear the copy and do not create a registry entry. A verification ticket alone does not reserve or consume the password. `reserved_at` distinguishes a reserved claim that later expired from an unused expired claim.
- `rj_setup_password_fingerprints` is the single authoritative source for anti-reuse checks. Never scan historical `rj_enrollment_claims` as a substitute for this registry. Retain reserved fingerprints for the lifetime of the associated device identity, including when a pending token expires; mark `consumed_at` only after successful confirmation. At claim creation, compute one HMAC candidate for each retained fingerprint-key version into the temporary `setup_fingerprint` working set and compare those candidates with the registry. At reservation, repeat that registry check under the MAC lock, insert one registry row per candidate with the claim ID, then clear the working set in the same transaction. If a key is lost, fail closed and require operator-supported recovery rather than silently permitting reuse.
- Fingerprint-key rotation must be coordinated: stop identity writes, expire/cancel open claims and tickets that have not reserved a password, wait for in-flight transactions, then enable the new key version. New claims include candidates for every retained key version, so prior passwords remain detectable. Keep each version available while any registry row references it; do not silently drop old keys or rotate while a working candidate set is incomplete.
- Historical claim rows and their lifecycle fields may be retained for audit. Retain the salted setup-password verifier while its idempotency record is retained so an exact retry can be checked; it may be used only to resolve the same owner/idempotency-key retry as specified in Section 5.1. It is never an anti-reuse source, and claim history is never queried instead of the authoritative registry. Do not expose claim verifiers.
- Account deletion requires device transfer or permanent decommission first, never cascade deletion. Transfer preserves the identity-scoped registry; permanent decommission may delete it only when the identity is formally retired and released.
- Apply a defined maximum lifetime to open claims and verification tickets. Proposed initial defaults are 30 minutes for an open claim and 2 minutes for a verification ticket; confirm these before implementation.
- Expiration must be persisted as a state transition by a scheduled cleanup or a transactional lazy-expiry path. Merely checking timestamps does not release the partial unique index for an expired `open` or `reserved` claim. Expire its pending token at the same time; retain the authoritative registry row if the claim reached `reserved` or `consumed` (use `reserved_at` to distinguish a reserved claim that later expired).
- Do not allow arbitrary owner-supplied state transitions. Only server transactions change claim state.

The salted verifier supports password verification; the keyed fingerprint supports efficient same-password reuse detection across historical claims. The fingerprint key is a server-side secret, not a Supabase browser secret. Password input must meet an approved strength policy; rate limiting is still mandatory. Do not reuse the legacy 8–32 alphanumeric validator as the new security policy without reviewing the physical-entry UX and entropy.

### `public.rj_setup_password_fingerprints`

Identity-scoped, durable anti-reuse history, separate from owner-bound enrollment claims:

| Column | Purpose |
|---|---|
| `factory_mac text not null` | Device identity to which the setup password was assigned. |
| `fingerprint_key_id text not null` | HMAC key version used to derive the fingerprint. |
| `setup_fingerprint bytea not null` | Keyed fingerprint; never the plaintext setup password. |
| `claim_id uuid not null` | Identifies the reservation that created this candidate; no foreign key, so claim cleanup cannot cascade-delete the registry row. |
| `reserved_at timestamptz not null` | Inserted atomically with token issuance/claim reservation. |
| `consumed_at timestamptz null` | Set atomically after successful device confirmation. |

Use `primary key (factory_mac, fingerprint_key_id, setup_fingerprint)` and `unique (claim_id, fingerprint_key_id)`. This is the single authoritative anti-reuse registry; claim history is never a substitute. This table has no `owner_id` foreign key so account deletion or transfer cannot silently remove history. `reserved_at` means the password is unavailable for reuse, not that enrollment succeeded; `consumed_at` records successful confirmation. An open claim that expires before reservation never enters this table. Keep each fingerprint-key version available while any identity row needs it. RLS is enabled and no browser/device role can read or mutate this table.

### `public.rj_device_tokens`

One row per issued token; token plaintext is never stored:

| Column | Purpose |
|---|---|
| `id uuid primary key` | Token-row identifier. |
| `device_id uuid not null references public.rj_devices(id)` | Device to which this credential is bound. |
| `claim_id uuid not null references public.rj_enrollment_claims(id)` | Enrollment claim that issued this token; retain the referenced claim for historical token records. |
| `token_hash bytea not null unique` | SHA-256 digest of a versioned canonical token encoding. |
| `status text not null` | `pending`, `active`, `revoked`, or `expired`. |
| `created_at`, `pending_expires_at`, `activated_at`, `revoked_at` | Lifecycle timestamps. |
| `replaced_by uuid null references public.rj_device_tokens(id)` | Optional rotation/re-enrollment audit link. |
| `last_used_at timestamptz null` | Throttled operational metadata, not a secret. |

Generate at least 256 bits using a cryptographically secure backend RNG and encode as a versioned base64url bearer token. Because it is uniformly random and high entropy, a fast SHA-256 token digest is appropriate; use domain separation/versioning in the hash input. Never log the token. Enforce at most one active token and at most one pending token per device with partial unique indexes. These constraints intentionally allow one active token and one pending replacement simultaneously. Keep old revoked hashes so they cannot become valid by accident.

### Relationships and transition invariants

- `auth.users 1 — 0..1 rj_devices`; `rj_devices 1 — many rj_device_tokens`; owner may have historical enrollment claims.
- Each factory MAC may have many identity-scoped setup-password fingerprint rows. Those rows remain linked to the MAC across owner transfer and are independent of mobile Supabase Auth ownership.
- A new `rj_devices` row is created only within the transaction that accepts an enrollment ticket and issues a pending token—not merely because an owner typed a MAC into Portal.
- An initially enrolling device row is `pending` with no active token and at most one pending token. An `active` device row has exactly one active token and may temporarily have one pending replacement. Immediately after revocation commits, a `revoked` device has no active or pending token; a later owner-authorized re-enrollment may create one pending token while the device remains revoked. A pending token cannot call normal device APIs. Enforce these cross-row invariants through the same locked transactions that update token and device state, in addition to the unique indexes.
- Re-enrollment binds to the same owner and same MAC. While a currently active token is being replaced, leave the device row `active` and the old token `active`; the replacement remains `pending`. On successful confirmation, one transaction activates the replacement, revokes the old token, and leaves/sets the device `active`. If confirmation fails or the pending token expires, the old active token remains active. If the owner suspects compromise, the owner revocation transaction immediately revokes both active and pending tokens and marks the device `revoked`.
- For re-enrollment after prior revocation, keep the device `revoked` while a replacement is pending. Set it to `active` only when confirmation succeeds.
- The database constraints are the final defense against simultaneous claims. API-side prechecks alone are not sufficient.

## 4. RLS and database access

- Enable RLS on all four tables.
- `rj_devices`: permit `SELECT` to `authenticated` only when `owner_id = auth.uid()`. Grant no direct `INSERT`, `UPDATE`, or `DELETE` to `anon` or `authenticated`. Return only owner-safe fields; never expose token hashes, setup verifiers, fingerprints, tickets, or backend secrets.
- `rj_enrollment_claims`, `rj_setup_password_fingerprints`, and `rj_device_tokens`: grant no direct access to `anon` or `authenticated`; no user-facing SELECT policies. They are read/changed only by tightly scoped backend transactions.
- Do not expose a service-role key to the browser, firmware, or public repository. Edge Functions must verify owner JWTs before using privileged database access and must bind every operation to the verified owner UUID.
- Any `SECURITY DEFINER` transaction functions must use a fixed safe `search_path`, validate all inputs, be non-executable by `public`, `anon`, and `authenticated`, and be callable only by the intended server role. Keep multi-row state changes atomic.
- The physical device never receives SQL access or a service-role credential.

## 5. Endpoint contracts and authorization

All endpoint request bodies below are JSON over HTTPS. Production error responses should be generic enough not to reveal whether a MAC, owner, claim, or password was found. Do not log request bodies for enrollment routes. Apply IP, MAC, owner, and claim rate limits; return `429` without leaking verifier details.

### 5.1 Create owner-authorized enrollment claim

`POST /owner/rj/enrollment-claims`

**Authorization:** Supabase Auth access token. The function verifies the token with Supabase Auth; it derives `owner_id` from the verified subject and ignores any client-supplied owner ID.

Request:

```json
{
  "factory_mac": "AA:BB:CC:DD:EE:FF",
  "setup_password": "<owner-configured one-time password>",
  "idempotency_key": "2e5385d2-8e55-4ce8-858a-ec33e60ea7a7"
}
```

Response `201`:

```json
{
  "claim_id": "claim-uuid",
  "state": "open",
  "expires_at": "2026-11-13T10:00:00Z"
}
```

The function normalizes the MAC and verifies the owner. Inside the transaction it acquires the shared MAC lock before any row locks, then handles an existing `(owner_id, idempotency_key)` before checking the anti-reuse registry:

- If that key already identifies a claim with the same normalized MAC and the submitted password verifies against that claim's salted verifier, lock and recheck the claim in the documented order, then return only the existing `claim_id`, safe `state`, and original `expires_at`. This applies even when the claim is reserved, consumed, or expired. Do not extend its expiry, issue another ticket/token, or change any claim fields.
- If the key exists but the normalized MAC differs or the password does not match that claim's verifier, return `409 Conflict`. Do not overwrite or silently modify the original claim. Do not disclose whether the MAC or password differed, and never return the password, verifier, or fingerprint.
- If the key is new, enforce one device per owner, verify any existing device belongs to this owner and MAC, and check `rj_setup_password_fingerprints` for this MAC using all retained fingerprint-key versions. Only the authoritative registry is used for anti-reuse. Then compute the slow verifier and the temporary working set of HMAC candidates and insert the claim. Use `unique (owner_id, idempotency_key)` plus conflict-safe insert/re-read logic to resolve concurrent same-key requests without updating the winning row; if a competing insert won, apply the same MAC/password comparison and return-or-conflict rules above.

The response contains no verifier information. An `open` claim that expires without token issuance is unused, not consumed; clear its temporary fingerprint and allow a new idempotency key to create a claim with the same password. Retain the verifier only while its idempotency record exists so an exact retry can return the original safe status.

Portal must submit the password only in this HTTPS body, clear it from UI state afterward, and never place it in logs, browser storage, URLs, analytics, or error text.

### 5.2 Verify MAC and one-time setup password

`POST /device/rj/enrollment/verify`

**Authorization:** No Supabase user session. Authorization is possession of the owner-created, unexpired claim's setup password over validated HTTPS.

Request:

```json
{
  "factory_mac": "AA:BB:CC:DD:EE:FF",
  "setup_password": "<same one-time password configured on RJ>"
}
```

Response `200`:

```json
{
  "enrollment_ticket": "<short-lived opaque ticket>",
  "expires_at": "2026-11-13T09:37:00Z"
}
```

The endpoint finds a matching open claim using its temporary working fingerprint and checks the slow verifier, MAC equality, claim expiry, and rate limits. It then starts a transaction, takes the shared MAC lock, locks the device row if present, locks the claim row, rechecks that the claim is still open and unexpired, and stores only a hash of a fresh one-use ticket. Only one unexpired ticket may be valid for a claim. Replacing a ticket atomically overwrites its stored hash and expiry, immediately invalidating the previous ticket; concurrent verification requests serialize on the same row, and only the last committed ticket remains valid. If issuance has already reserved the claim while verification was checking the password, the recheck fails and no ticket is created. Return the same generic failure for unknown MAC, wrong password, expired claim, or locked claim, and a generic invalid-ticket response for superseded/replayed tickets. Do not consume/reserve the setup password at this stage. The ticket is held only in device RAM and is never placed in a URL or log.

### 5.3 Reserve the password and issue a pending token

`POST /device/rj/enrollment/issue-token`

**Authorization:** The one-use enrollment ticket from 5.2, plus the same factory MAC. This endpoint is accepted only over HTTPS.

Request:

```json
{
  "factory_mac": "AA:BB:CC:DD:EE:FF",
  "enrollment_ticket": "<short-lived opaque ticket>"
}
```

Response `201`:

```json
{
  "device_token": "<256-bit random bearer token>",
  "token_state": "pending",
  "confirmation_expires_at": "2026-11-13T09:50:00Z"
}
```

The server generates the token and hashes it, then in one database transaction calls the shared MAC-lock helper, locks the device row if present, locks the claim, verifies its state and the exact current ticket hash/expiry, consumes and clears that ticket, marks the claim `reserved`, checks every temporary setup-password candidate against the authoritative registry, inserts one registry row per candidate with the claim ID, clears the claim's `setup_fingerprint` working set, and creates exactly one pending token with that claim's `claim_id`, subject to the partial unique pending-token index. All these writes either commit together or roll back together. Use the same lock order in every multi-row lifecycle transaction; row locks and database constraints, not API-side prechecks, are the final defense. A consumed, expired, superseded, or replayed ticket can never issue another token. Concurrent issue requests serialize on the claim; only the first can reserve the claim and create a pending token, and every later request fails generically. If a second claim races for the same device, unique MAC/owner constraints and the pending-token index reject it atomically.

On initial enrollment, create a `pending` device row. On normal re-enrollment while the old token is active, leave the device row and old token `active`; only the replacement token is `pending`. After an owner revocation, leave the device row `revoked` while any replacement is pending. Issuing a replacement never revokes a valid old token. The response token is sent once, directly to RJ—not to Portal. No endpoint may later redisplay it.

If the HTTP response is lost after commit, the backend cannot recover the plaintext token. Expire the pending token and reserved claim; the owner must configure a fresh setup password and create a fresh claim. The previous active token remains active during ordinary re-enrollment unless the owner explicitly revoked it. Do not permit retry with the reserved password or ticket to mint another token.

### 5.4 Confirm that RJ stored the token

`POST /device/rj/enrollment/confirm`

**Authorization:** Pending device token in `Authorization: Bearer <device-token>`; the endpoint computes its hash and requires matching MAC and a non-expired pending token.

Request:

```json
{ "factory_mac": "AA:BB:CC:DD:EE:FF" }
```

Response `200`:

```json
{ "state": "active", "device_id": "device-uuid" }
```

RJ calls this only after successfully writing and reading back the token from ordinary NVS. The backend hashes the presented token and loads its token row; that row's `claim_id` identifies the claim to confirm. Require the token, device, and claim to have matching device/claim relationships and valid states. A single atomic transaction takes the shared MAC lock before row locks, changes the replacement token from `pending` to `active`, revokes the old active token (if any), sets the device `active`, marks the identified claim `consumed`, and sets `consumed_at` on every authoritative fingerprint-registry row with that same `claim_id`. Until that transaction commits, the old active token and device row remain active during normal re-enrollment. If the device was already revoked, it stays revoked until this transaction succeeds. Repeated confirmation of the already-active same token is idempotent and returns success using the token row's retained `claim_id`. Retain claim rows referenced by token history; the token-to-claim relationship remains available after token revocation or expiry. The setup password is marked `consumed` only on successful confirmation; its registry fingerprints are retained for the lifetime of the device identity. A reserved password whose pending token expires is not marked successfully consumed, but is permanently unavailable for reuse; a fresh password is required. If the device cannot persist the token or confirmation fails, it must not claim enrollment succeeded.

### 5.5 Validate normal device authentication

`POST /device/rj/v1/authenticate` is a minimal contract example. Other device API routes must perform the same token/device/status checks within each request; a prior standalone successful check is not a reusable session.

**Authorization:** `Authorization: Bearer <active device token>`. Request body:

```json
{ "factory_mac": "AA:BB:CC:DD:EE:FF" }
```

Response `200`:

```json
{
  "authenticated": true,
  "device_id": "device-uuid",
  "display_name": "RJ-Device-01"
}
```

The backend hashes the presented token, finds an `active` token, checks device status is `active`, and compares the request MAC with the token's registered device MAC. During normal re-enrollment the old token continues to pass these checks while the replacement is pending. The pending replacement never passes normal authentication. A MAC match is a consistency check; the bearer token is the credential. Missing, malformed, unknown, pending, expired, or revoked tokens; inactive devices; and MAC mismatch fail closed with `401` or `403`, without returning account information. Do not fall back to the anon key, setup password, MAC-only access, or mobile Supabase session.

### 5.6 Revoke the device token

`POST /owner/rj/devices/{device_id}/revoke`

**Authorization:** Verified Supabase owner JWT; the device row must belong to that owner. In one transaction take the shared MAC lock before row locks, mark every active and pending token revoked, mark the device `revoked`, set timestamps, and invalidate open/reserved claims and tickets as appropriate. This applies both to routine revocation and suspected compromise; suspected compromise must not preserve an active token for availability. Return `200 { "state": "revoked" }`; repeated revocation is idempotent.

Revocation takes effect on the next backend request (or immediately for online requests); it cannot erase a token from an offline ESP32. Revocation does not sign out phones, change Supabase Auth sessions, delete cloud videos, or deny the owner Cloud Library.

### 5.7 Start re-enrollment with a fresh setup password

`POST /owner/rj/devices/{device_id}/reenrollment-claims`

**Authorization:** Verified owner JWT and exact ownership of the device row. Request includes the physical device's unchanged factory MAC, a newly configured setup password, and an idempotency key. The server rejects a MAC change and any password fingerprint previously reserved or consumed for this identity. It creates a new short-lived claim; it does not activate a new token. For ordinary re-enrollment, the existing active token remains active through pending issuance and is replaced only on successful confirmation. For suspected compromise, revoke first; that immediately revokes active and pending tokens, and the device stays revoked until a new token is confirmed.

If NVS was erased but the old server token remains active, the owner should revoke it before re-enrollment when its status is uncertain. This avoids leaving an unknown token usable.

### 5.8 Change display name

`PATCH /owner/rj/devices/{device_id}`

**Authorization:** Verified owner JWT and ownership check. Request:

```json
{ "display_name": "RJ-Device-01" }
```

Response:

```json
{ "device_id": "device-uuid", "display_name": "RJ-Device-01" }
```

Validate a bounded length and safe printable characters. The update takes the shared MAC lock before the device-row lock. Changing the name updates no MAC, token, owner, Supabase Auth session, or Cloud Library data.

## 6. Enrollment state transitions

```text
No device row
  -> owner creates claim: claim=open
  -> RJ proves MAC + setup password: one short-lived ticket; claim still open
  -> RJ exchanges current ticket once: claim=reserved, token=pending
     device=pending (initial enrollment)
  -> RJ persists token in NVS and confirms
  -> claim=consumed, token=active, device=active

Active device re-enrollment
  -> old token=device active; replacement token=pending; device stays active
  -> replacement saved/read back and confirmed
  -> atomically activate replacement, revoke old token, consume claim;
     device remains active

Revoked-device re-enrollment
  -> device stays revoked; replacement token=pending
  -> confirmation atomically activates replacement and device

Expired unused open claim -> expired; no password consumption; owner may
  create a new claim, including with the same password.
Reserved claim or pending token lost/interrupted -> expire reserved claim
  and pending token; the password is unavailable for reuse. During normal
  re-enrollment the old active token remains active; after owner revocation
  no old active token remains. Configure a fresh password and claim.
Active token -> owner revoke -> token=revoked, device=revoked.
Only one current ticket per claim exists. Ticket replacement invalidates the
previous ticket; ticket consumption and pending-token creation are atomic.
```

Atomicity and recovery requirements:

- Multi-row transactions take locks in one documented order: identity/MAC lock, device row (if it exists), claim row, then fingerprint/token rows. Serialize ticket replacement and ticket consumption on the claim row. Use database uniqueness constraints to resolve races even when no device row exists yet.
- Setup password verification is checked before the short transaction; that transaction locks and rechecks the claim before replacing its ticket. Issuance atomically consumes the current ticket, reserves the claim, writes the identity-scoped fingerprint, and creates exactly one pending token; confirmation atomically activates the replacement, revokes the old token if present, and consumes the claim.
- Never infer success from a browser response alone. RJ's confirmation is the evidence that it received and persisted the token, not cryptographic proof of NVS durability.
- A consumed, expired, superseded, or replayed ticket can never issue a token. On duplicate/replayed tickets, return a generic error and do not mint or return another token. Database row locks and partial unique indexes—not API prechecks—are the final defense against concurrent verification/issue requests and duplicate pending tokens.
- A confirmation response lost after commit is safe to retry using the same pending/active token; confirmation must be idempotent.
- If replacement confirmation fails or its pending token expires, keep the old active token and device status active unless the owner explicitly revoked them. If compromise is suspected, revoke active and pending tokens immediately.
- Expired or uncertain state fails closed. Recovery after a reserved attempt uses a new owner-created claim and a fresh setup password, not the reserved password.

## 7. Token validation and revocation flow

1. RJ sends its bearer token only in the HTTPS `Authorization` header and includes its factory MAC as a consistency field.
2. The device endpoint hashes the token using the versioned token-hash format and looks up the row. It does not call Supabase Auth as the device.
3. Authorization succeeds only if the presented token and device are active and the supplied MAC matches the stored MAC. During ordinary re-enrollment, the old token remains the active credential and the device stays active while the replacement token is pending. The pending token is not accepted for normal requests.
4. The handler authorizes the requested operation for the bound device/owner inside that same request. It does not accept an owner ID supplied by RJ.
5. After RJ saves the replacement token to NVS, reads it back, and confirms, one transaction activates the replacement and revokes the old token. If this confirmation fails or the pending token expires, the old token remains valid.
6. If compromise is suspected, owner revocation atomically revokes all active and pending tokens and marks the device revoked; do not preserve a possibly compromised token for availability. Subsequent requests fail, even if RJ is offline during revocation.
7. Backend errors, missing status rows, database unavailability, and malformed credentials are failures; do not use cached authorization as a success-shaped fallback.

Use an initial long-lived token with server-side revocation; routine token rotation can be deferred. Re-enrollment replaces the token. Decide separately whether the first release needs a maximum token age and an owner-facing rotate action.

## 8. Cloud Library and mobile-auth separation

The new device tables and endpoints must not become prerequisites for Cloud Library access:

- Owners continue to sign in through Supabase Auth on each phone. Phones for the same account see the same owner-scoped Cloud Library under existing RLS.
- Device token requests never create, refresh, or revoke Supabase Auth sessions.
- RJ uses the one-time setup password only for enrollment. The approved owner-configures-on-RJ and enters-the-same-value-in-Portal requirement remains; the physical entry/transfer UX is unresolved. No local webpage, open AP, pairing mechanism, or transfer protocol is selected or approved.
- Device revocation never signs out mobile sessions or deletes videos/files.
- Do not add `rj_devices` existence/status checks to Cloud Library SELECT, reserve, upload, download, rename, delete, or storage policies.
- A device being offline, pending, or revoked does not block the owner from viewing or managing Cloud videos.

Migration 001 initially gated some cloud operations on a device row; migration 003 explicitly removes those checks. Preserve the final owner-only behavior and the existing owner/file-path RLS. Do not replace these policies as part of device authentication unless separately reviewed and approved.

## 9. Legacy schema and migration considerations

The target schema needs an additive, carefully ordered migration plan because `rj_devices` and `rj_device_credentials` already exist locally:

- Do not assume legacy `device_id` values are factory MACs or that old rows were physically paired. Mark them unverified/re-enrollment-required; do not create active tokens from them.
- Decide whether to add `factory_mac`, `display_name`, and lifecycle fields while preserving a compatibility view/column for the current browser, or replace the legacy relation and update the browser in a coordinated release.
- The current browser's `getRegisteredDevice()` selects `device_id, registered_at`. The future UI needs a deliberate contract for status, display name, and MAC; it must never select token hashes or claim verifiers.
- `rj_device_credentials.password_hash` is a legacy password hash, not a device token hash. Do not reinterpret it as the new setup-password verifier. Retire it only after confirming no live function uses it and establishing an approved data-retention plan.
- Keep the owner UUID and Cloud Library records stable. Avoid cascading device cleanup that deletes Cloud videos or changes their owner.
- Verify policies and constraints against the actual Supabase project before applying any migration. The repository does not establish whether these migrations are deployed.

## 10. Failure and recovery handling

| Condition | Required result |
|---|---|
| Owner JWT missing, expired, or invalid | Owner endpoint rejects; no claim or device state changes. |
| Device has no matching claim, wrong setup password, or wrong MAC | Generic denial; no ticket/token; rate-limit repeated attempts. |
| Setup password already reserved or consumed for this MAC | Reject claim creation; owner must configure a fresh password. |
| Owner already has another device or MAC belongs to another owner | Reject atomically; do not expose the other owner's identity. |
| Two claims race for one MAC | Only one transaction can create/bind the unique device row; loser fails with no token activation. |
| Unused open claim or ticket expires before token issuance | Reject the expired claim/ticket; no password was consumed. The owner may create a new claim with the same password, subject to claim policy. |
| Network fails before ticket verification | No claim reservation; retry within claim expiry, otherwise create a new claim. |
| Network fails after verification but before issue | Ticket expires; claim remains open; retry with a new ticket if claim remains valid. |
| Issue committed but response lost | Pending token cannot be redisplayed; expire it and require a fresh setup password/claim. During normal re-enrollment, retain the old active token unless explicitly revoked. |
| Device power fails after receiving token but before NVS save | No confirmation; pending token expires. During normal re-enrollment, the old token/device remain active unless revoked. The reserved password cannot be reused; recovery uses a fresh password. |
| Device saves token but confirmation response is lost | Retry confirmation with the same token; server returns idempotent success if already active. The old token is revoked only when confirmation commits. |
| Device cannot read/write token in NVS | Do not confirm or claim success. Expire the pending token; preserve the old token during normal re-enrollment unless explicitly revoked. The reserved password cannot be reused. |
| Replacement confirmation fails or pending token expires | Existing active token and device row remain active unless owner revocation occurred. |
| Owner suspects compromise during replacement | Owner revocation immediately revokes both active and pending tokens; device becomes revoked. |
| Token absent, malformed, wrong, pending, expired, or revoked | Device request fails closed; no MAC/anon-key/password fallback. |
| Backend/database unavailable | Reject/return unavailable; RJ may keep local offline behavior, but cannot perform cloud-authenticated operations. |
| RJ is offline when owner revokes | Backend revocation is immediate; RJ's next request is rejected after reconnect. |
| Owner changes display name | Only owner-visible metadata changes; identity and token do not. |
| Supabase Auth session on phone expires | Phone signs in again; RJ device token and enrollment state are unaffected. |

## 11. Testing plan

### Schema, RLS, and transaction tests

- Exactly one device row per owner and exactly one owner per canonical MAC; invalid MAC/name/status rejected.
- Authenticated user can read only their device-safe fields; cannot insert/update/delete device rows or read claims, fingerprint history, or token hashes.
- `anon` cannot read or mutate any device-auth table. Service credentials are absent from browser bundles and firmware.
- Verify exact grants and RLS with anon, authenticated owner A, authenticated owner B, and backend role.
- Verify one pending ticket per claim, atomic replacement of a prior ticket, and that only the latest unexpired ticket can be consumed.
- Verify token/device state constraints permit exactly one active plus one pending token during normal re-enrollment, while pending tokens cannot authenticate; after revocation commits there are no active/pending tokens, though a later authorized re-enrollment may create one pending token while device status remains revoked.
- Legacy RPC remains revoked from `public`, `anon`, `authenticated`, and `service_role`; no new path calls it.
- Cloud Library owner A and owner B remain isolated; a user can access their library with no device, with RJ offline, and after RJ revocation. Revocation does not delete storage objects or change phone sessions.
- Concurrent claim, ticket, token-issue, confirmation, revocation, and re-enrollment tests prove atomic state transitions and uniqueness constraints.

### Endpoint and abuse tests

- Owner claim: valid JWT, forged owner ID, invalid/duplicate MAC, second device for same owner, same idempotency key with identical normalized MAC/password returns only original safe status/expiry, same key with changed MAC or password returns `409` without modifying the claim, expired claim, and password reuse rejected only through the authoritative registry.
- Enrollment verification: correct/wrong password, wrong MAC, expired/cancelled/consumed claim, concurrent ticket requests, replacement invalidating the old ticket, verification racing token issuance, ticket expiry, ticket replay, brute-force throttling, and generic error equivalence.
- Token issue: invalid, superseded, replayed, and expired tickets; concurrent/duplicate issuance using one ticket and different claims; same-password races across claims/key versions; pending-token uniqueness; response loss after commit; and unique MAC/owner conflict.
- Confirmation: invalid token, wrong MAC, pending token, expired token, duplicate confirmation, lost response/retry, atomic replacement activation, and old-token retirement only after successful confirmation.
- Normal auth: missing token, malformed token, wrong random token, altered MAC, pending/revoked/expired token, inactive device, valid token, and database outage. Confirm the old token remains valid while the replacement is pending.
- Revocation: owner-only authorization, wrong-owner request, idempotent retry, immediate revocation of active and pending tokens, device status change, no phone sign-out, and no Cloud Library deletion.
- Re-enrollment: fresh password after a reserved attempt, old consumed/reserved password rejected, old active token remains valid if replacement confirmation fails or expires, explicit revoke-first compromise recovery, and old token rejection after successful replacement confirmation.
- Fingerprints: verify the identity-scoped registry receives all temporary candidate rows atomically on reservation, the claim working copy is cleared, and registry rows are marked consumed only on confirmation; claim history is never used for anti-reuse; reserved fingerprints remain after pending-token expiry and for the identity lifetime; expired unused claims (including claims with an expired ticket) do not create registry rows; lost fingerprint key fails closed; key rotation quiesces open claims and preserves required versions; account deletion/approved transfer cleanup preserves identity history.
- Physical setup UX: do not infer OLED/touch entry feasibility; test the approved phone-to-AP and secure password transfer flow on supported phones only after that product/security flow is approved.
- Display name: owner-only update, validation errors, unchanged MAC/token/owner/library.
- Operational checks: certificate chain, hostname, and validity-date verification; approved trustworthy UTC-time bootstrap; unauthenticated NTP/SNTP alone is rejected as a time trust anchor; no HTTP or disabled-validation fallback; fail closed when trusted time is unavailable; no secret in URLs/logs/errors/telemetry; fingerprint-key rotation; and rate-limit behavior.

Run database tests against a local Supabase test stack or isolated project only after implementation approval. Do not test by applying unreviewed migrations to production.

## 12. Implementation sequence

1. **Resolve physical setup-password UX:** preserve owner configuration on RJ and same-password entry in Portal; choose phone connection, secure transfer/access control, RAM clearing, and interruption recovery. Do not assume OLED entry of a long random secret is practical or choose a local interface before approval.
2. **Approve trustworthy-time bootstrap:** select an independent trusted UTC-time source/mechanism, verify certificate chain/hostname/date validation in the exact ESP32 build, and confirm fail-closed behavior. Unauthenticated NTP/SNTP alone and insecure HTTP/TLS fallback are not acceptable.
3. **Approve product/security parameters:** setup-password length/entropy, claim/ticket/pending-token TTLs, rate limits, token expiration policy, device ownership transfer/account deletion, and supported Supabase Edge Function auth configuration.
4. **Specify API contract:** finalize MAC canonicalization, endpoint names, generic error codes, idempotency, privacy-safe logging, retry semantics, and whether Portal creates a new claim or re-enrollment claim.
5. **Plan legacy data migration:** inventory deployment state with owner approval; classify legacy rows as unverified, preserve owner/library data, decide compatibility for `getRegisteredDevice()`, and define retirement of `rj_device_credentials`.
6. **Implement and test schema/RLS:** create device, claim, fingerprint-history, and token structures, uniqueness constraints, narrowly scoped grants, and transactional functions in a new reviewed migration.
7. **Implement owner Edge Functions:** verified JWT handling for create claim, start re-enrollment, revoke, and rename; derive owner from JWT, never body.
8. **Implement device Edge Functions:** setup-password verification/ticket, token issue, confirmation, and authenticated device routes. Verify the deployment's JWT-gateway behavior; device bearer validation must remain separate from Supabase Auth.
9. **Add backend tests:** state-machine, ticket replacement/concurrency/replay, duplicate issuance, token replacement, rate-limit, RLS, token secrecy, revocation, and Cloud Library independence tests.
10. **Integrate Portal:** show status and display name, claim/re-enrollment/revocation flows, clear setup-password fields, and retain Cloud access regardless of device state.
11. **Implement firmware only after backend contract, secure phone-to-RJ transfer/access control, and trustworthy-time bootstrap are approved and verified:** Sharing-only AP, approved password transfer, Wi-Fi provisioning, validated HTTPS, direct enrollment, ordinary NVS token save/readback, confirmation, normal token requests, and offline behavior. No local interface or transfer method is assumed by this design.
12. **Release verification:** validate certificate chain, hostname, and date checks in the actual Arduino build; test trustworthy-time bootstrap and fail-closed behavior; test two phones on one owner, full reset/re-enrollment, revocation while offline, migrations/RLS in a staging project, and backup/recovery procedures.

## 13. Decisions requiring approval

Recommended defaults are shown, but these should be approved before implementation:

The lifecycle corrections in this revision are fixed design requirements, not open choices: ordinary re-enrollment keeps the old active token and device status active until successful replacement confirmation; failed/expired replacement preserves that old token unless owner-revoked; suspected compromise revokes active and pending tokens immediately. A claim has only one current ticket, replacement invalidates the prior ticket, and row-locked transactions plus database uniqueness constraints prevent replay or duplicate issue. Reserved/consumed password fingerprints remain for the identity lifetime; an unused expired claim is not consumed.

1. **Physical setup-password UX:** the owner configures the password on RJ and enters the same value in Portal. How the phone joins RJ-Setup, enters/transfers the value securely, prevents nearby unauthorized setup access, and returns to internet access remains unresolved. No local webpage, open AP, pairing mechanism, or transfer protocol is selected or approved. Do not assume the OLED/touch controls can practically enter a long random password.
2. **Setup-password strength:** do not reuse the legacy 8–32 alphanumeric rule without review. Recommended: owner-configured random password with at least 100 bits of entropy, subject to a viable approved physical transfer method and Portal support.
3. **Trustworthy UTC-time bootstrap (implementation blocker):** select and approve a trustworthy source/mechanism independent of unauthenticated network time; verify certificate chain, hostname, and validity-date checks in the actual ESP32 build. Fail closed if trusted time is unavailable; HTTP or disabled-certificate-validation fallback is prohibited.
4. **Claim lifecycle:** proposed open-claim TTL 30 minutes, verification-ticket TTL 2 minutes, and pending-token confirmation TTL 15 minutes.
5. **Rate limits:** approve per-IP, per-MAC, per-owner, and per-claim thresholds and lockout/support behavior.
6. **Account deletion and ownership transfer:** registered-device accounts cannot be deleted until an approved transfer or permanent decommission completes. Transfer preserves the device association and identity-scoped fingerprint registry; permanent decommission revokes credentials and may release the MAC/delete fingerprints only after the device identity is formally retired.
7. **Legacy rows:** decide how owners with old unverified `rj_devices` entries are prompted to re-enroll and whether a temporary compatibility field/view is needed for the browser.
8. **Token policy:** approve a non-expiring-until-revoked initial token versus a maximum age/rotation schedule. Rotation can be deferred; server-side revocation is required.
9. **Supabase deployment model:** verify project support/configuration for device endpoints that do not require a Supabase user JWT at the gateway but do enforce the device token inside the handler. If unsupported or unsuitable, use a separately controlled HTTPS API rather than weakening checks.
10. **Database/Edge runtime cryptography:** confirm a maintained Argon2id implementation or use of the existing Postgres `pgcrypto` bcrypt facility for setup verification and the operational availability/rotation of fingerprint keys.

## 14. Recommendation and limitations

Proceed with owner-authenticated, short-lived enrollment claims; direct device HTTPS verification using the owner-configured one-time password; a pending 256-bit random token returned only to RJ; NVS save/readback followed by idempotent confirmation; and server-side hashed-token validation/revocation. Use strict owner/MAC uniqueness, private credential tables, and atomic state transitions. Keep Cloud Library and mobile Supabase Auth independent.

This design does not make the MAC secret, prove that a MAC cannot be spoofed, protect a token from physical flash extraction, provide hardware-backed storage, or authenticate offline requests. It does not claim the existing repository has deployed these tables or endpoints. Secure physical password transfer and trustworthy UTC-time bootstrap are implementation blockers. The Supabase Edge Function gateway/JWT configuration and exact password-KDF runtime support must also be verified before implementation. No live project was inspected.
