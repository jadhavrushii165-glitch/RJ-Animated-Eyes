# RJ Stage 6 — Simple IoT Authentication Design

**Status:** Design proposal for the first working RJ version. This document replaces the earlier advanced-security architecture. No firmware, tests, Supabase resources, hardware, NVS, flash, or partitions were changed or tested for this revision.

## 1. Approved initial architecture

The initial version uses ordinary, practical IoT authentication:

- Hardware: standard ESP32 DevKit, 4 MB flash, no PSRAM.
- Permanent device identifier: the ESP32 factory base MAC address.
- User-facing name: `RJ-Device-01` by default; the owner can change it.
- One physical RJ device belongs to one owner account.
- Any phone signed into that same owner account can access the same RJ Cloud Library.
- Mobile Supabase Auth sessions and the device's authentication token are separate.
- A unique one-time setup password authorizes first registration.
- The backend issues a random high-entropy device token after registration.
- RJ stores the bearer token in ordinary NVS and sends it only over HTTPS.
- The backend binds and validates the token against the registered MAC, owner, and device status.
- Owners can revoke and re-register a device.

The device token is an ordinary bearer secret. HTTPS protects it in transit; ordinary NVS does not protect it from physical flash extraction or compromised firmware. The design makes no claim of hardware-protected storage.

The initial version explicitly does **not** require P-256 device keys, ES256 request signatures, signed confirmation receipts, AES-GCM credential envelopes, persistent nonce counters, rollback-resistant high-watermarks, complex two-slot credential rotation, Secure Boot, Flash Encryption, or security eFuse provisioning. These remain possible future upgrades only.

## 2. Device identity and ownership

### Factory MAC and display name

Read the factory **base MAC** from the ESP32 at runtime and use one canonical representation everywhere (recommended: uppercase hexadecimal with colon separators). Do not use a generated UUID or copy the MAC into NVS. The MAC is an identifier only: it is observable and can be spoofed, so it is never proof of device possession or owner authorization.

`RJ-Device-01` is a mutable display name stored as owner-controlled metadata in the backend. Renaming it does not change the MAC, owner, token, or cloud library.

### One device per owner; multiple phones

Enforce one normalized MAC per physical device and at most one registered RJ per owner account in v1. A device cannot be silently claimed by a second account. A transfer requires an explicit owner-release or support recovery process. Multiple phones signing into one owner account do not create additional device registrations.

Multiple phones use the same owner's existing RJ Portal/Supabase account. Cloud videos remain scoped to the Supabase user ID, not to the device token or a phone session. The device never signs into Supabase Auth as the owner and never receives a mobile refresh/access token.

### Trust boundaries

- **Owner browser/mobile app:** authenticates a person through Supabase Auth and can request owner-scoped operations.
- **ESP32:** proves possession of the one-time setup password for enrollment and the device token for normal requests. MAC is an asserted identifier, not a secret.
- **Backend:** binds owner, MAC, setup-password state, token hash, display name, and device status; enforces all authorization.
- **Ordinary NVS:** stores the device token and Wi-Fi configuration without a hardware-protection guarantee.

## 3. First registration and token handoff

### Recommended approach: menu-activated setup AP, then direct HTTPS enrollment

The RJ-Setup access point activates **only as part of the Sharing flow opened by the owner from RJ's menu**. It must not automatically start on every boot. RJ prompts the owner to choose a unique one-time setup password (not the Portal account password) and configure it on the physical device before enabling the password-protected AP. The owner enters the exact same password in RJ Portal. The setup password is never used for normal device authentication.

The local AP is used only to provision Wi-Fi credentials. After that, the ESP32 connects directly to the backend over HTTPS, proves the one-time setup password, receives the random device token in the HTTPS response, saves it in NVS, and confirms enrollment. The permanent device token never passes through the browser and must never appear in a URL, OLED output, log, or ordinary diagnostic message.

The current [`RJ_Animated_Eyes.ino`](../RJ_Animated_Eyes.ino) uses its TTP223 touch sensor to cycle eye expressions; the repository has no Sharing menu, setup AP, or password-entry UI. Implementing the approved menu and a usable owner-chosen password-entry method on the OLED/touch interface is therefore required. Do not assume a keyboard, pairing button, temporary OLED pairing code, or existing Wi-Fi setup screen.

### Phone/browser interaction with the setup AP

The owner should sign into RJ Portal and submit the MAC/password claim **before** switching the phone to RJ-Setup, because the AP may have no Internet access. Then the owner joins RJ-Setup using the chosen setup password and opens the ESP32's local setup page directly in the browser (for example, by manually navigating to the device's documented local address). The page collects Wi-Fi SSID/password only; it does not display or receive the permanent device token or a Supabase session.

Do not make the HTTPS Portal page's JavaScript call an `http://192.168.x.x` device endpoint. Browsers can block that as active mixed content; cross-origin requests also require CORS handling and may be subject to Private Network Access/local-network permission prompts or other browser-specific restrictions. Captive-portal windows can also behave differently from a full browser. These policies vary by browser/version and must be tested on supported phones. Direct navigation to a local HTTP page is different from an HTTPS page fetching an HTTP resource, but it does not make the local page HTTPS or remove local-network risks.

Use the local page only for Wi-Fi provisioning, keep the AP active only for the Sharing flow, avoid logging local inputs, and stop the AP when the owner exits setup or enrollment completes. Wi-Fi credentials are sensitive and local HTTP is not end-to-end TLS; the AP password protects the Wi-Fi link but does not eliminate evil-twin, nearby-attacker, or browser risks. If this local experience is unreliable on supported phones, practical alternatives are a separately implemented native companion app with local-network permission, or a supported manual Wi-Fi provisioning process. Do not assume a hosted Portal can freely bridge to the ESP32.

### Owner claim and device enrollment flow

1. The owner opens Sharing in RJ's menu. This starts the Sharing flow; RJ-Setup remains off until the owner has configured the password. RJ never starts the AP automatically during boot.
2. The owner chooses a one-time setup password and configures it on the physical RJ. The device stores it only for setup and uses it to protect RJ-Setup. No password or device token is shown on the OLED.
3. While the phone still has Internet access, the owner signs into RJ Portal and submits the factory MAC and the same setup password. The Portal sends these to an owner-authenticated backend endpoint over HTTPS.
4. The backend verifies the owner session, MAC format, and device status. Because the owner chooses the password rather than the backend pre-provisioning it, the backend validates its policy, rejects a value matching a retained consumed-password verifier for this MAC, and stores a salted, slow verifier in a short-lived pending claim bound to that owner and MAC. This Portal check does not consume the password, because the device still needs to prove possession.
5. The owner connects the phone to RJ-Setup and uses the local page to provide Wi-Fi credentials. The owner leaves the AP page; the RJ joins the configured Wi-Fi network. Portal JavaScript does not call the local ESP32 address.
6. The device sends its factory MAC and setup password to a device-enrollment HTTPS endpoint. The backend checks that there is exactly one unexpired owner claim for that MAC, verifies the device-supplied password against the pending claim verifier, and atomically:
   - reserves the matching one-time setup password so it cannot authorize another enrollment;
   - binds the MAC to the owner;
   - generates a random 32-byte device token using a cryptographically secure backend RNG;
   - stores only a hash of the token in a pending state.
7. The backend returns the raw token once, in the HTTPS response body directly to the device. It is not returned to the Portal, local setup page, or OLED.
8. RJ writes the token and schema/registration metadata to NVS, then calls a token-authenticated confirmation endpoint. The backend atomically marks the setup password consumed and activates the token/device only after this confirmation. RJ then clears the local setup-password copy. Retain a salted verifier/tombstone for consumed passwords so they cannot be submitted again as a new claim for that MAC. A reserved password is never reusable even if confirmation does not complete; recovery requires a fresh password.
9. After confirmation, the device deactivates RJ-Setup and uses the device token for subsequent HTTPS requests.

If concurrent Portal claims exist for the same MAC, enrollment must reject the conflict rather than choose an owner. Reserving the setup password and creating the pending token must be one transaction; consuming the reserved password and activating the token after device confirmation must be another atomic operation. An Edge Function making separate, non-atomic REST calls is not sufficient.

### Interruption and duplicate registration behavior

- **Before backend reservation:** the device may retry enrollment while Sharing setup is active. The pending Portal claim and setup password expire; no token is active. If the device reboots, the AP remains off until the owner opens Sharing again.
- **After the device receives and saves the token but before confirmation:** it retries confirmation using the saved token. Confirmation is idempotent for that pending token.
- **After backend reservation/token creation but before the device receives or saves the token:** the server cannot recover the raw token from its hash. The old password remains reserved and unusable. The owner must open Sharing on the physical RJ, choose and configure a fresh setup password, enter that same new password in the owner Portal, and start a new enrollment. The backend first revokes the pending token and invalidates the old setup verifier. The RJ-Setup AP starts only after the owner opens Sharing. Never reuse the reserved/consumed password or reveal a stored token to the Portal.
- **Duplicate claim by the same owner:** return the existing pending/registered status without returning a token. Re-enrollment requires an explicit reset flow.
- **Claim by a different owner or for an already-owned MAC:** reject; require explicit release/support recovery.

The owner-chosen password is configured on the RJ and submitted to Portal; do not use a fleet-wide default. The current repository lacks the required Sharing/password-entry UI, so its physical interaction must be implemented and usability-tested.

## 4. Normal authentication

For each device API request:

1. RJ connects to the configured backend hostname using HTTPS and validates the server certificate.
2. RJ sends the device token in an `Authorization: Bearer <token>` header. It never sends the token in a query string.
3. The backend hashes the presented token and looks up an active token record. It obtains the MAC and owner from that record, not from caller-supplied identity fields.
4. If the request includes a MAC header/body field, the backend compares its canonical value to the token's registered MAC as a consistency check. The comparison does not make MAC a proof of hardware identity.
5. The backend checks token status, device status, MAC association, owner association, and endpoint permissions before acting.

Reject requests with missing, malformed, unknown, revoked, pending, or mismatched tokens; a MAC alone never authorizes a request. Use a high-entropy token (proposed 32 random bytes), store only its hash server-side, and keep token permissions narrow. Since the token is uniformly random and high entropy, a cryptographic hash is suitable for lookup; setup passwords need a salted, slow password hash because they are a different credential type.

The device token is independent of Supabase Auth. The device does not use a phone's Supabase session, anon key as a secret, service-role key, or user refresh token. Normal token rotation is deferred in v1; issue a new token only during owner-authorized re-enrollment or recovery. A stolen token remains usable until the backend revokes it, which is a known consequence of this simple bearer-token design.

### Offline and reconnection behavior

- Wi-Fi or backend outages do not erase the token or cause plaintext/fallback authentication.
- RJ uses bounded retry/backoff and resumes normal requests when connectivity returns.
- Cloud operations requiring the backend are unavailable while RJ is offline; local eye animation can continue.
- The backend's revocation takes effect on the next request it receives. An offline device cannot be remotely notified or wiped.
- On a confirmed unauthorized/revoked response over validated HTTPS, stop authenticated operations and enter setup-required state. Do not treat timeouts or TLS failures as proof that the token is revoked.
- The owner's Cloud Library remains usable from signed-in phones even when RJ is offline or revoked.

## 5. HTTPS and certificate validation

### Arduino capability and current configuration

The repository's Stage 6 environment notes identify Arduino-ESP32 3.3.12, bundled ESP-IDF 5.5.5, and Mbed TLS 3.6.6. The installed `NetworkClientSecure` API provides `setCACert`, `setCACertBundle`, and `useBuiltinCACertBundle`; its documentation describes CA-chain verification. It also exposes `setInsecure()`, which explicitly disables certificate verification and must not be used.

The production [`RJ_Animated_Eyes.ino`](../RJ_Animated_Eyes.ino) currently has no Wi-Fi, HTTPS, certificate, or device-authentication code. The isolated test sketch starts the Wi-Fi station radio for entropy testing but does not connect to a network or perform HTTPS. The repository has no production `platformio.ini`, `sdkconfig.defaults`, or custom TLS build configuration.

Therefore:

- The installed Arduino core has APIs for CA validation.
- The repository does **not** currently configure or exercise those APIs.
- Whether the exact compiled Mbed TLS configuration performs certificate validity-date checks is **UNVERIFIED** from repository configuration. This must be confirmed from the actual Arduino build configuration and a target test before claiming the certificate requirement is met.

### Trust material and time

- Use `WiFiClientSecure`/`NetworkClientSecure` with an approved root CA certificate or CA bundle; use the backend hostname, not a raw IP, so server-name validation is applied.
- Embed public CA trust material in firmware/build data, or use the Arduino core's CA-bundle support only after verifying that the bundle is actually linked and fits the memory budget. Do not store public CA material in NVS as a secret; do not pin a rotating leaf certificate.
- Obtain a plausible wall-clock time with SNTP before the TLS handshake, then allow certificate validity checks to run. Require a successful time sync and a plausible timestamp; if unavailable or invalid, do not connect.
- SNTP is not authenticated by this proposal. A network attacker may cause time-sync failure or a bad clock and thereby deny service; the implementation must not respond by disabling TLS verification. If this residual time-source risk is unacceptable, approve a stronger time-bootstrap design separately.
- Test certificate chain, hostname, not-before/not-after dates, CA rotation, and clock failure with the actual board build. Do not assume that “HTTPS” alone proves either certificate validation or correct clock checking.

The target has 4 MB flash and no PSRAM. Measure CA-bundle and TLS handshake heap use; a small compiled-in CA set may be preferable to a large runtime bundle, subject to the backend certificate chain and update policy.

## 6. NVS storage

### Minimum persistent data

| Value | Storage/handling |
|---|---|
| Factory base MAC | Read from hardware at boot; do not duplicate it in NVS. |
| Device token | Store in ordinary NVS after enrollment; required for subsequent device requests. |
| Registration/schema metadata | Store a small schema version and state such as `unregistered`, `pending-confirmation`, or `registered`; keep consistent with token presence. |
| Wi-Fi credentials | Store in NVS if needed for reconnect; this is separate from device authentication and is also sensitive. |
| One-time setup password | The owner configures it on the physical RJ and enters the same value in Portal. The backend stores a salted verifier in a pending claim, reserves it when creating a pending token, and marks it consumed after device confirmation. Retain a verifier/tombstone to reject reuse. Erase the device copy after confirmation. It is never a normal-operation credential. |
| Display name | Authoritative value is backend owner metadata; cache on device only if the UI needs it. |

Do not store Supabase user sessions or service-role credentials on the device. Never log the device token, setup password, Wi-Fi password, or authorization header; diagnostics may report only state/error codes and a nonsecret MAC representation where approved.

### Empty, corrupt, and reset storage

- No token plus valid setup state means unregistered/setup mode; no authenticated API calls are made. RJ-Setup remains off until the owner opens Sharing in RJ's menu.
- Token/state mismatch, unreadable NVS, or malformed values fail closed. Report storage unavailable/setup required; do not invent a default token or fall back to plaintext storage.
- Do not silently erase the whole NVS partition on an initialization error. Any recovery/erase must be an explicit, reviewed user action with a defined effect on Wi-Fi credentials and registration.
- A credential reset clears the local token and registration marker in a controlled manner. The backend token should be revoked through the owner Portal independently; if RJ is offline, the backend can revoke it immediately and the device will be rejected when it reconnects.
- If all NVS content, including Wi-Fi credentials, is lost, the owner must open Sharing to activate RJ-Setup and configure new Wi-Fi and setup credentials. The AP must not start automatically on boot. If the Sharing UI cannot run because storage is corrupt, fail closed and use the approved service recovery path rather than opening an unauthenticated AP.

Ordinary NVS is not hardware-protected in this design. Someone with physical flash access may extract a token and impersonate RJ until revocation. No claim is made about confidentiality, anti-rollback, flash encryption, or secure boot.

## 7. Revocation and re-enrollment

### Owner revocation

The authenticated owner Portal revokes the device token on the backend. The backend marks the token and device inactive; all later device requests are rejected. Revoking RJ:

- does not sign out any phone or revoke the owner's Supabase Auth sessions;
- does not delete cloud videos or thumbnails;
- does not prevent the owner from accessing the Cloud Library from another phone;
- does not remotely erase a token from an offline ESP32.

The owner may change `RJ-Device-01` without changing MAC identity, ownership, or token.

### Re-enrollment and credential reset

After revocation, the owner explicitly opens Sharing on the physical RJ, chooses/configures a fresh setup password, and enters the same password in RJ Portal. The backend requires owner authentication, invalidates the old setup verifier, revokes any old/pending token, and creates a new pending claim. Only the explicit Sharing action activates RJ-Setup; neither a revoked token nor a reboot automatically starts the AP. The device joins Wi-Fi and enrolls directly with the backend over HTTPS. Token replacement is not an implicit retry or an automatic response to a transient outage.

If the setup password is lost, the owner opens Sharing, chooses/configures a fresh password on the physical RJ, and enters the same value in Portal. The owner-authorized backend flow invalidates the old verifier and starts a new claim; it must not generate a password that the owner has not configured on the device. If local NVS is reset while offline, the old token may remain active server-side until the owner revokes it; the owner must revoke before re-enrollment. One physical device remains associated with one owner unless the current owner releases it or an approved support process transfers ownership.

## 8. Supabase/backend responsibilities

### Existing repository capabilities (not evidence of a deployed project)

The local Cloud prototype uses Supabase Auth email/password in [`supabase-cloud.js`](../RJ-Video-Studio/src/library/supabase-cloud.js). Cloud video rows are scoped by `owner_id`; private storage buckets and owner RLS policies are defined in the migrations. Migration `202611050003_cloud_library_owner_access.sql` makes Cloud Library reads and reservations depend on the signed-in owner rather than a registered device. The owner-access tests verify that library loading and upload/download/rename/delete are not gated by device status. This supports multiple phones using the same account and keeps the library independent of RJ availability.

Migration `202611050001_cloud_library.sql` currently defines:

- `rj_devices` with `user_id` as primary key, a unique arbitrary `device_id`, and registration timestamp. It has no factory MAC, revocation state, or device token.
- `rj_device_credentials` with a salted password hash, but no token hash or one-time-consumption state.
- A legacy owner-session `register_rj_device` RPC.

Migration `202611050002_revoke_legacy_device_registration.sql` revokes that RPC from `public`, `anon`, `authenticated`, and `service_role`. The browser client has no active device-registration function, and the current UI says physical pairing is not available. The only local Supabase migrations are the three Cloud/legacy files above; there is no `supabase/functions` directory or `supabase/config.toml` in the repository. No live Supabase project or deployed migration state was checked.

### Required new backend work

1. **Schema/migration:** replace or extend the legacy device model with normalized unique factory MAC, unique owner association, mutable display name, device status, timestamps, pending setup-password verifier/expiry/reservation/consumption state plus consumed-password tombstones, and token hash/status/revocation metadata. Enforce one owner per MAC and at most one device per owner.
2. **Secret access:** enable RLS and revoke direct browser/device access to setup-secret and token tables. Do not expose hashes or service credentials through the anon key. Owner actions must verify `auth.uid()`/the authenticated owner.
3. **Atomic enrollment:** add transaction-safe database routines, called only by trusted server functions, which verify the pending owner claim and device-supplied password against the pending salted verifier, reserve the password while creating the pending token hash, then consume it and activate the token only after device confirmation. Retain consumed-password tombstones so a password cannot be claimed again. A reserved password must not authorize another enrollment. Handle concurrency with row locking/unique constraints; do not rely on separate REST requests being atomic.
4. **Owner endpoint:** add an authenticated endpoint to begin a claim, rename the device, revoke it, initiate recovery/re-enrollment, and inspect nonsecret status.
5. **Device endpoints:** add enrollment, pending-token confirmation, and normal device API endpoints. Generate the 32-byte token using a cryptographically secure backend RNG; return it once only over HTTPS to the device. Store only the hash. Validate token, status, MAC association, owner, and operation on every request.
6. **Edge Function/JWT boundary:** if Supabase Edge Functions are selected, the device's opaque bearer token is not a Supabase Auth JWT. Configure the function gateway so the request reaches the handler without requiring a Supabase user JWT (for example, a per-function `verify_jwt = false` configuration where supported), and have the handler itself require and validate the device token. Owner endpoints must still validate the owner's Supabase Auth session. Confirm the exact deployed Supabase configuration; disabling gateway JWT verification must never mean allowing unauthenticated device requests.
7. **Cloud isolation:** preserve Cloud video RLS and owner ID scoping. Device revocation must not change owner Auth sessions, delete cloud data, or gate the owner's library.
8. **Operational controls:** rate-limit setup-password attempts and enrollment requests; redact secrets from function/database logs; define token revocation and support recovery; never place service-role credentials in firmware or browser code.

Existing migrations and browser functions do **not** provide this device-token system. These are new backend requirements only; this task did not create or apply them.

## 9. Failure handling

| Condition | Required result |
|---|---|
| Wrong, expired, or consumed setup password | Reject enrollment; rate-limit repeated failures; do not create a token. |
| Owner not signed in or does not own pending claim | Reject Portal claim; do not reveal whether another owner's device exists beyond a generic error. |
| Duplicate MAC claim by same owner | Return pending/registered status without returning a token; require explicit re-enrollment to change credentials. |
| MAC already belongs to another owner | Reject; require release or approved support transfer. |
| Enrollment response lost before token is saved | Leave pending token unusable and setup password reserved; owner opens Sharing, configures a fresh setup password on RJ, enters it in Portal, and starts recovery. The backend revokes the pending token and does not accept the reserved password again. |
| Power loss after token NVS write but before confirmation | On reboot, retry confirmation with the saved token; keep it pending until confirmed. |
| Token missing or malformed in NVS | Do not call authenticated APIs. RJ-Setup remains off until the owner opens Sharing. |
| NVS corrupt/unreadable | Fail closed; do not auto-erase, substitute defaults, or automatically start the AP; report setup/storage error and use the explicit recovery path. |
| Invalid/revoked token | Backend returns unauthorized; stop protected operations and wait for the owner to open Sharing before starting setup/re-enrollment. |
| MAC mismatch | Reject; MAC is compared with the token's database association and never used alone for auth. |
| Backend unavailable | Keep token and NVS unchanged; retry with backoff; no privileged cloud operation. |
| Wi-Fi unavailable | Keep configuration/token; remain locally functional where possible and retry when connectivity returns. |
| Invalid TLS certificate or invalid time | Abort the connection; no plaintext or `setInsecure()` fallback. |
| Device offline when owner revokes | Backend revocation is immediate; physical token remains until reset, but is rejected on reconnection. |
| Owner uses another phone | Same owner account sees the same owner-scoped Cloud Library; device token is not copied to the phone. |
| Device revoked while owner has cloud videos | Mobile sessions and video objects/metadata remain unchanged; owner library access continues. |

## 10. Testing plan

Use test-only setup passwords and tokens. Do not print real credentials. Test backend transaction behavior and device behavior separately.

| Test | Expected result |
|---|---|
| First registration with correct owner, MAC, and setup password | One owner claim, setup password reserved during token issuance and consumed after device confirmation, token delivered directly to RJ, NVS write and confirmation activate the device. |
| Wrong setup password | Enrollment rejected; no owner binding/token; attempt throttling applies. |
| Reuse consumed setup password | Rejected; no second token. |
| Duplicate registration by same owner | Safe idempotent status only; no token disclosure or duplicate record. |
| Duplicate registration by another owner | Rejected; existing owner association unchanged. |
| Network interrupted before device enrollment transaction | Setup password remains unconsumed or claim expires; safe retry possible. |
| Network interrupted after backend reserves setup password | Pending token cannot be used; the reserved password cannot be retried; explicit owner recovery revokes the pending token and provisions fresh setup material. |
| Power loss before token NVS commit | On reboot, no authenticated request; owner recovery/re-enrollment required if token response was lost. |
| Power loss after token NVS commit but before confirmation | Device retries confirmation with saved token; backend activates idempotently. |
| Token saved and confirmed | Subsequent request authenticates using token; token never appears in logs, URL, or OLED output. |
| Missing/invalid token | Backend rejects; device stops protected requests and enters setup-required state. |
| Revoked token | Next backend request is rejected; device does not fall back to MAC-only or plaintext auth. |
| Request MAC differs from token-bound MAC | Backend rejects and logs only a redacted security event. |
| NVS empty | Device reads factory MAC, makes no authenticated request, and keeps RJ-Setup off until the owner opens Sharing. |
| NVS corrupt/unreadable | Fail closed; no automatic erase/default credential/AP; explicit recovery message/path. |
| Backend unavailable | Token remains intact; retries are bounded; no false “revoked” state. |
| Wi-Fi unavailable then restored | Local animation continues; token is retained; authenticated service resumes after reconnect. RJ-Setup does not start on boot. |
| Owner opens Sharing | RJ-Setup activates only as part of this explicit menu flow; booting, missing NVS, or a revoked token alone never auto-starts the AP. |
| Owner does not open Sharing | RJ-Setup remains off; normal token-authenticated behavior is unchanged. |
| HTTPS Portal attempts a fetch to local ESP32 HTTP address | Browser restrictions may block it; the supported flow uses a separate direct navigation to the local setup page and does not depend on Portal JavaScript/CORS bridging. |
| Setup password entered on RJ differs from Portal value | Device enrollment does not match the pending claim; no token is issued. |
| HTTPS CA/hostname/validity failure | Connection aborts; no token sent; no insecure fallback. |
| Device time unavailable | No TLS connection until accepted time is established; no disabled certificate-date checks. |
| Device reconnects after being offline | Server revalidates current token status; active token works, revoked token is rejected. |
| Owner accesses Cloud Library from two phones | Both phones signed into the same owner account see the same owner-scoped data. |
| Device revoked while Cloud Library is open | Owner sessions remain signed in; cloud videos are not deleted and remain accessible. |
| Owner changes `RJ-Device-01` | Display name changes; MAC, token, and owner association do not. |

Host tests can check transaction/state logic, authorization decisions, token hashing, and error handling. They do not prove Arduino TLS behavior, NVS confidentiality, physical reset behavior, or hardware entropy quality.

## 11. Deferred future security upgrades

Future work may separately evaluate P-256/ES256 device proof, protected credential storage, Secure Boot, Flash Encryption, or stronger device-side trust. Such work would require a new threat model, hardware/build verification, migration and recovery planning, and explicit approval. It must not be added as a prerequisite to first release.

The first-version API should keep device authentication behind a narrow backend interface and store device token data separately from user Auth data. That permits a future auth-method version without changing the permanent MAC identity, owner library model, or display name. Do not retain or activate the P-256 prototype as production authentication.

## 12. Remaining decisions and implementation sequence

### Recommended architecture

Activate the setup-password-protected RJ-Setup AP only when the owner opens Sharing in RJ's menu. The owner chooses and configures a one-time password on the physical RJ and enters the same value in RJ Portal. The Portal stores a short-lived salted verifier; the device proves possession through a direct HTTPS enrollment exchange, and the backend reserves the password while issuing a pending token. After the device saves and confirms the token, the backend marks the password consumed and retains a verifier tombstone to reject reuse. The backend issues a random 32-byte token, stores only its hash, and returns the raw token directly to RJ. RJ stores it in ordinary NVS. Normal requests use the token in an HTTPS authorization header. Mobile Supabase Auth and the owner's Cloud Library remain independent.

### Explicitly resolved decisions

- Use factory base MAC as permanent identifier; do not create a separate UUID.
- `RJ-Device-01` is an owner-changeable display name, not identity or authentication.
- One owner account can register only one physical RJ device; multiple phones share that owner's Supabase account/library.
- Device authentication uses a high-entropy bearer token, separate from mobile Supabase Auth.
- Store the token in ordinary NVS without claiming hardware protection.
- Validate backend TLS certificates; no insecure/plaintext fallback.
- The owner chooses the one-time setup password, configures it on the physical RJ, and enters the same password in RJ Portal. It is consumed after successful enrollment, cannot be reused after reservation/consumption, and never authenticates normal operations.
- RJ-Setup activates only when the owner opens Sharing in RJ's menu; it must not start automatically on boot.
- The permanent device token is delivered directly to RJ over HTTPS and never exposed in URLs, the Portal/browser, OLED output, logs, or ordinary diagnostics.
- Revoke tokens server-side; periodic token rotation is deferred. Reissue only through explicit re-enrollment/recovery.
- Cloud Library access is independent of RJ registration, revocation, and online status. Device revocation does not sign out phones or delete Cloud Library videos.
- The browser never receives the permanent device token or uses a Supabase Auth session as device authentication.

### Remaining decisions that genuinely need owner approval

1. The physical UI for entering/changing the owner-chosen password with the existing OLED/touch controls, including acceptable password length/charset and usability. The owner-chooses-and-configures-on-RJ requirement is fixed; the implementation interaction is not present today.
2. The local RJ-Setup page and supported phone/browser matrix. Keep the approved Sharing-menu trigger; test manual local-page navigation and do not depend on HTTPS Portal JavaScript reaching a private HTTP address.
3. Recovery when NVS is corrupt or the consumed setup password is lost, including how the owner configures a fresh password on RJ without opening an AP automatically.
4. The production backend hostname and CA trust material/update policy; whether unauthenticated SNTP is acceptable for initial certificate time bootstrap.
5. Token lifetime/permissions and which API operations the device needs. Recommendation: long-lived but revocable, with no scheduled rotation in v1.
6. Account recovery and ownership transfer when the original owner cannot sign in.
7. Whether the actual production partition layout is changed later; resolve the recorded device/root `partitions.csv` mismatch separately and do not assume any migration.

### Numbered implementation plan

1. **Confirm setup UX:** implement and validate the Sharing-menu action, owner password entry, and RJ-Setup local Wi-Fi page. AP activation must be explicit, never boot-automatic.
2. **Specify backend contract:** canonical MAC format, one-device-per-owner constraint, owner-claim expiry, one-time setup-password state machine, token record/status, enrollment confirmation, revocation, and safe retry semantics.
3. **Add backend schema and transactions:** create migration(s) and atomic enrollment/revocation routines; restrict all credential tables from browser/device direct SQL access.
4. **Implement owner and device endpoints:** owner endpoints validate Supabase Auth; device endpoints validate opaque device tokens themselves and never treat the MAC or anon key as authentication.
5. **Implement firmware connectivity:** Wi-Fi setup AP only from Sharing, NVS handling, base MAC reading, SNTP/time prerequisite, CA-based HTTPS, direct enrollment, token persistence, confirmation, and fail-closed errors.
6. **Host/backend and browser tests:** cover all rows in the test matrix, transaction races, duplicate/replayed setup attempts, interrupted enrollment, token revocation, owner/device auth separation, and supported Android/iOS browser behavior on the local setup page.
7. **Target validation:** compile for the approved Arduino-ESP32 version; verify certificate-date checking in the actual Mbed TLS build; measure heap/TLS use; test NVS failure behavior and Wi-Fi recovery locally before any separately approved hardware test.
8. **Release readiness:** review the actual Supabase deployment/migrations, test owner access from multiple phones, verify revocation does not affect owner sessions or videos, and document recovery/support steps.

### Risks and limitations

- A copied token can impersonate the device until backend revocation; ordinary NVS and software alone do not prevent extraction.
- MAC spoofing is possible; MAC is only a database identifier and consistency check.
- A lost enrollment response after backend password reservation requires the owner to open Sharing and configure a fresh password; the server stores only token hashes and cannot redisplay the token. The reserved password must not be reused.
- The local setup page is not the authenticated Portal; browser mixed-content, CORS, local-network permission, and captive-portal behavior require explicit device/phone testing.
- The TTP223/OLED production sketch currently has no Sharing menu or password-entry UI, so the approved physical interaction needs implementation without adding an assumed button or temporary pairing code.
- SNTP is unauthenticated and may cause time-related denial or incorrect time; TLS must still fail closed.
- The current repository does not implement device Wi-Fi, HTTPS, token auth, setup AP, or device registration endpoints.
- The current Arduino API exposes CA-validation methods, but certificate validity-date support in the exact compiled configuration remains unverified.
- The existing device/root partition mismatch remains unresolved. No hardware state, live Supabase deployment, or migration status was inspected or modified for this task.
