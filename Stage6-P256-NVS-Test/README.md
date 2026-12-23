# Stage 6 P-256 Identity and Encrypted-NVS Feasibility Test

This isolated sketch is a test-only feasibility exercise. It is not production authentication and must never be used to create or persist a production device identity. It does not contain a fixed key, credentials, or a private-key logging path.

## Installed environment inspected

- ESP32-D0WD-V3, classic ESP32; 4 MB flash; no PSRAM
- Arduino-ESP32 3.3.12; bundled ESP-IDF 5.5.5; Mbed TLS 3.6.6
- FQBN: `esp32:esp32:esp32`
- Approved root partition CSV has an `nvs_keys` data partition with the `encrypted` flag.
- Installed SDK configuration enables `CONFIG_MBEDTLS_ECP_C`, `CONFIG_MBEDTLS_ECDSA_C`, and `CONFIG_MBEDTLS_ECP_DP_SECP256R1_ENABLED`.
- `CONFIG_SECURE_FLASH_ENC_ENABLED` is unset; `CONFIG_NVS_ENCRYPTION` is absent from the installed configuration. The classic ESP32 `soc_caps.h` does not define `SOC_HMAC_SUPPORTED`.

The presence of the encrypted-marked `nvs_keys` partition does not prove that NVS encryption or flash encryption is enabled or provisioned.

## Test behavior

1. `WiFi.mode(WIFI_STA)` starts the station-mode radio without joining a network; Wi-Fi persistence is disabled. A short wait ensures the radio is active before the DRBG is seeded.
2. `mbedtls_entropy_init()` registers Mbed TLS's default entropy sources. On ESP-IDF this is wired to its hardware entropy poll; the ESP32 RNG supplies true entropy when the RF subsystem is active. `mbedtls_ctr_drbg_seed()` is checked and the resulting CTR-DRBG supplies all test randomness.
3. Generate a fresh P-256 keypair with `mbedtls_ecp_group_load` and `mbedtls_ecp_gen_keypair`, validate its public point, export an uncompressed SEC1 point and retain its 64-byte X||Y portion, hash the documented message with SHA-256, sign the digest, and verify it locally. Mbed TLS 3 marks the keypair internals private, so the test uses the supported group/MPI/point API instead of direct structure-field access.
4. Generate a random UUIDv4 and print it as a **test-only internal UUID**. The sample public label `RJ-Device-01` is shown separately and is not an authenticator.
5. No key or identity is persisted by default. The setup-time storage path is gated on build-time NVS/flash-encryption configuration and the explicit `RJ_STAGE6_TEST_PROVISIONING_APPROVED` build macro, none of which is enabled in the current build. If the gate is enabled in a separately approved future test, the path first verifies the `nvs_keys` partition and only reads existing key material using `nvs_flash_read_security_cfg`; it never calls `nvs_flash_generate_keys` or `nvs_flash_init`. Missing keys/configuration cause a fail-closed stop. There is no plaintext fallback.

The provisioning macro is intentionally not set in the current build. Even when set, an approved hardware provisioning procedure must have independently confirmed the actual flash-encryption state; build flags and the partition table cannot prove the device's eFuse state. This project has not read or modified eFuses. Do not upload or run this test unless its partition/slot conditions are verified and the exact application-only write is separately approved.

## Cryptographic encoding

- Public key: 64 bytes, big-endian `X || Y` for P-256. It is public test output.
- Test signature: Mbed TLS ECDSA `r` and `s` are generated and verified in memory; no signature/private material is printed.
- Test message: `RJ Stage 6 P-256 identity feasibility test v1`
- Test UUID: 16 random bytes with RFC 4122 version-4 and variant bits set.
- The private scalar remains in RAM for the test and is freed using `mbedtls_mpi_free`. Temporary scalar buffers are explicitly zeroized. This sketch does not test secure-element/non-exportable keys.

The installed Mbed TLS API also exposes `mbedtls_pk_write_key_der`, `mbedtls_pk_parse_key`, `mbedtls_pk_write_pubkey_der`, and `mbedtls_pk_parse_public_key`. The gated persistence probe encodes the scalar as a fixed-width 32-byte big-endian MPI blob, not DER. Generic PK DER serialization APIs are not used; any future private DER buffer must be handled only through verified encrypted storage and zeroized after use.

## Encrypted-NVS findings and APIs

The installed headers expose:

- `nvs_flash_read_security_cfg(const esp_partition_t *, nvs_sec_cfg_t *)`
- `nvs_flash_secure_init_partition(const char *, nvs_sec_cfg_t *)`
- `nvs_open_from_partition`, `nvs_set_blob`, `nvs_commit`, and `nvs_get_blob`
- `ESP_ERR_NVS_KEYS_NOT_INITIALIZED` for an uninitialized NVS key partition

The gated test path checks that the `nvs_keys` partition exists and is marked encrypted, reads already-existing NVS key configuration, securely initializes `nvs`, then writes and reads back only the test identity. It never creates keys. API declarations and link compatibility are checked by the local build; the gated storage path is not executed.

For production-level protection on this classic ESP32, the installed target has no HMAC-backed alternative (`SOC_HMAC_SUPPORTED` is not defined). The available NVS key-partition approach therefore depends on flash-encryption-based key protection. Its prerequisites include a correctly configured firmware build, the dedicated NVS key partition, and separately reviewed flash-encryption provisioning/protection of that key partition. The current build has flash encryption and NVS encryption disabled. Do not call ordinary `nvs_flash_init()` as a substitute: with NVS encryption enabled, the documented initialization path may generate keys automatically when none exist.

NVS encryption alone does not make the private key non-exportable while authorized firmware runs. This test does not enable encryption, generate NVS keys, provision flash keys, access eFuses, or modify any device state.

## Local verification results (2026-11-12)

- Final sketch build: **SUCCESS** using Arduino CLI with `esp32:esp32:esp32`, Arduino-ESP32 3.3.12, and the staged root `partitions.csv`.
- An initial compile caught Mbed TLS 3's private keypair fields; the sketch was corrected to use the installed group, MPI, and point APIs and then compiled successfully.
- Generated partition binary: **3,072 bytes**; the installed `gen_esp32part.py --flash-size 4MB` parser decoded all seven approved entries, including the encrypted flag. The staged and generated `partitions.csv` SHA-256 matched the approved root CSV.
- Application image: **883,472 bytes**; OTA slot limit: **1,310,720 bytes**; remaining margin: **427,248 bytes**.
- The linked ELF contains the tested entropy/CTR-DRBG, ECP key generation/validation/export, ECDSA sign/verify, SHA-256, and NVS secure-init/blob APIs. This is compile/link evidence, not execution evidence.
- The NVS storage path was not executed: the installed build has no NVS-encryption or flash-encryption configuration and the provisioning macro was not defined.
- No upload or physical cryptographic/NVS test occurred. The later authorized Step 3 hardware attempt stopped at the partition check because the device table differed from the approved table; no flash write was attempted. Random generation, signatures, UUID formatting, radio entropy, and NVS persistence remain untested on the device.

## Local compile

From the repository root in PowerShell, stage only this sketch and the approved partition table in a temporary matching Arduino sketch directory:

```powershell
$stage = Join-Path $env:TEMP "Stage6-P256-NVS-Test\Stage6-P256-NVS-Test"
$build = Join-Path $env:TEMP "Stage6-P256-NVS-Test\build"
New-Item -ItemType Directory -Force -Path $stage, $build | Out-Null
Copy-Item "Stage6-P256-NVS-Test\Stage6-P256-NVS-Test.ino" $stage
Copy-Item partitions.csv $stage
& "$env:LOCALAPPDATA\Programs\Arduino IDE\resources\app\lib\backend\resources\arduino-cli.exe" compile --fqbn esp32:esp32:esp32 --build-path $build --verbose $stage
```

Compilation is local only. Do not upload. The generated application image must fit a 1,310,720-byte OTA slot. Hardware execution, UUID behavior, radio-backed entropy, and NVS readback remain untested pending explicit authorization.

## Stage 6 Step 3B — production design and migration assessment (2026-11-13)

This is a local-only assessment. No COM port was opened, no device was reset, and no flash, NVS, eFuse, or Supabase access occurred. No production firmware or credential-storage code was added.

### Test-sketch boundary

The sketch demonstrates P-256 key generation, public-point validation/export, SHA-256, ECDSA sign/verify, and a random test UUID. It is not a production identity implementation:

- It regenerates its keypair and UUID on each run; the UUID and `RJ-Device-01` label are not authenticators.
- Its private scalar is an ordinary software key in RAM and is exportable by firmware. Zeroizing temporary buffers does not make the key non-exportable.
- The NVS path is compile-time gated, but build flags and a partition flag cannot establish the device's actual encryption/provisioning state.
- The test does not establish production identity registration, credential lifecycle, secure boot, or encrypted-NVS persistence on this device.

### Production-oriented implementation plan

1. **Approve a security and identity contract before implementing persistence.** Decide whether a software P-256 key protected by flash encryption is acceptable or whether a secure element/non-exportable key is required. Define identity enrollment, server-side public-key registration, challenge/nonce signing, replay protection, rotation, revocation, recovery, and device re-enrollment. A UUID or printed device label must never substitute for proof of key possession.
2. **Keep the identity layer independent of cloud services.** Define a versioned record and canonical public-key encoding, validate loaded key material and the P-256 public point, and expose signing through a narrow interface. Any later cloud integration requires its own approved design and changes; none are included here.
3. **Make encrypted storage a hard prerequisite.** For this classic ESP32 target, the reviewed build notes that the HMAC-backed NVS key-protection alternative is unavailable. The proposed NVS encryption path therefore depends on separately reviewed flash-encryption protection for the NVS key partition. The presence of `nvs_keys` or its `encrypted` CSV flag is insufficient evidence that encryption is active or provisioned.
4. **Fail closed on storage preflight.** Production code may use only an explicitly approved secure-initialization path with already provisioned key material. If the partition, encryption metadata, or existing key configuration is absent or invalid, report storage unavailable and do not load credentials, generate/persist an identity, associate with Wi-Fi, call ordinary `nvs_flash_init()`, generate NVS keys, or fall back to plaintext `Preferences`/NVS.
5. **Define durable-record semantics.** After provisioning is approved, persist a versioned identity record and credentials atomically in encrypted storage. On boot, load and validate the existing record; do not silently replace a missing, corrupt, or mismatched identity with a newly generated one. Specify schema migration, interrupted-write recovery, credential updates, key rotation, and zeroization of temporary secret buffers.
6. **Validate locally before hardware work.** Pure host-side tests can cover record encoding/decoding, length/version rejection, public-key validation, UUID parsing, signing/verification, and storage-state behavior with mocks. A local compile can verify API/link compatibility. These tests do not prove radio entropy, encryption provisioning, flash protection, or on-device persistence.

### Safe scope without hardware testing

Safe for a separately scoped local implementation: documentation, pure serialization/validation helpers, software-crypto interface code, host tests with test-only keys, and a mocked fail-closed storage state machine. Such work must not read or write device storage or introduce any plaintext credential path.

Not safe to implement or claim verified from this step: provisioning/generating a durable device identity, initializing or writing NVS, storing real credentials, enabling encryption/Secure Boot, migrating partitions or filesystem data, or asserting that this device's flash is encrypted. No firmware source changes are authorized by this assessment.

### Recorded partition mismatch and data-impact assessment

The previously read and decoded on-device table is:

| Name | Offset | Size | Flags |
|---|---:|---:|---|
| `nvs` | `0x9000` | `0x5000` (20 KiB) | — |
| `otadata` | `0xE000` | `0x2000` (8 KiB) | — |
| `app0` | `0x10000` | `0x140000` (1280 KiB) | — |
| `app1` | `0x150000` | `0x140000` (1280 KiB) | — |
| `spiffs` | `0x290000` | `0x160000` (1408 KiB) | — |
| `coredump` | `0x3F0000` | `0x10000` (64 KiB) | — |

It does not match the approved root [`partitions.csv`](../partitions.csv): the device has no `nvs_keys`; NVS size, OTA metadata offset, both OTA app offsets, and SPIFFS offset/size differ. `coredump` matches.

The ranges make blind migration unsafe:

- Approved NVS at `0x9000`–`0x11000` overlaps the device's old `otadata` at `0xE000`–`0x10000` and the start of old `app0`. Approved `nvs_keys` at `0x11000`–`0x12000` and `otadata` at `0x12000`–`0x14000` also lie within old `app0`.
- Approved `ota_0` at `0x20000`–`0x160000` overlaps old `app0` and the first `0x10000` bytes of old `app1`. Approved `ota_1` at `0x160000`–`0x2A0000` overlaps old `app1` and the first `0x10000` bytes of old SPIFFS.
- Approved SPIFFS starts `0x10000` later than the device SPIFFS. Mounting old filesystem bytes at the new offset could start in the middle of the old filesystem structure. The coredump range is unchanged.

Therefore existing NVS, OTA-selection metadata, applications, and SPIFFS must not be assumed compatible or preserved by changing the partition map. Do not flash the approved table to this device as part of this step.

### Backup limitations and recovery prerequisites

No complete 4 MB backup was created in Step 3A. The earlier readback decoded the 4 KB partition-table area at `0x8000`; the 8 KB read at `0x12000` was not the actual OTA metadata under the decoded device layout (`otadata` is at `0xE000`, and `0x12000` falls within old `app0`). The actual OTA metadata was not decoded. There is no full-flash backup or full-image hash to rely on.

A future full-flash backup requires a separately approved readback procedure, verified 4 MB length and SHA-256, protected local storage, and a documented chain of custody. A raw backup may contain credentials and must not be shared. It does not include eFuse-resident security state or keys. Whether flash encryption or Secure Boot is active remains unknown; a byte-for-byte restore may be unusable or unsafe without the same device, compatible encryption state/keys, and a boot chain accepted by the device. A backup is not proof that restoration works.

Before any migration or recovery, require separate authorization and:

- a verified protected backup and an explicit decision about preserving versus deliberately re-enrolling credentials and identity;
- an independently reviewed security/provisioning state and a compatible recovery image/boot chain;
- a partition-aware data migration plan, especially for NVS and SPIFFS; do not byte-copy data across changed boundaries and assume it remains valid;
- exact approved flash regions/addresses, recovery steps, validation criteria, and a tested recovery route.

The approved table has no factory application slot; the documented recovery path is ROM download mode over USB/serial. Recovery through that path requires its own approval and may require a reset, which was not allowed here. Do not treat this assessment as authorization to change partitions or flash anything.

## Stage 6 Step 3C — host-only identity and rotation helpers

The `host/identity-storage.js` module is dependency-free host-side reference logic. It uses Node's built-in crypto and test runner; it is not included by the Arduino sketch and performs no ESP32, NVS, filesystem, network, or cloud I/O.

### Record formats and guarantees

- **Public P-256 point:** accepts raw 64-byte big-endian `X || Y` or 65-byte uncompressed SEC1 (`0x04 || X || Y`), validates the point using Node's P-256 implementation, and serializes to uncompressed SEC1.
- **Identity record, version 1 (90 bytes):** `RJID` magic (4), version (1), UUIDv4 bytes (16), uncompressed P-256 public point (65), CRC-32 (4). A generated UUID becomes permanent only if a future, separately approved secure-storage integration stores and reuses this record; this helper does not persist it or regenerate it on load failure.
- **Credential record, version 2:** `RJCR` magic, version, slot, AES-256-GCM algorithm identifier, record type, generation, request UUIDv4, key ID, 12-byte nonce, length-prefixed ciphertext, 16-byte authentication tag, and CRC-32. The record parser checks structure and CRC only; use the Step 3G wrapper-to-GCM helper to authenticate its metadata.
- **Rotation model:** writes the candidate to the inactive slot, requires exact readback, then requires a verified server signature over the device, slot, request, key ID, record type, generation, one-time challenge, and full record digest before changing the active slot. A caller boolean cannot confirm a rotation. Recovery never trusts a persisted `confirmed` marker; it demotes a pending candidate to `verified`. A newly active record carries the signed evidence and recovery verifies it against trusted server keys. Unmodified process-local snapshots are also guarded against direct mutation.
- **Storage gate:** the helper invokes an operation only when a host adapter explicitly reports `verified-encrypted-ready`; unavailable or unknown states return unavailable. There is no plaintext storage adapter or fallback path. This marker is only a mockable policy input, not evidence about the physical ESP32.

The test fixtures use generated test-only P-256 key material in process memory and deterministic opaque byte arrays labeled as test ciphertext. No private-key or real-credential fixture is stored or printed. The tests exercise serialized snapshots and simulated interrupted writes; they do not prove NVS atomicity, flash encryption, credential confidentiality, or physical power-loss behavior.

Run the Stage 6 host tests from the repository root with:

```powershell
node --test Stage6-P256-NVS-Test/host/*.test.js
```

This uses Node's built-in `node:test` runner, already used by the repository's existing `npm test` setup. No package or dependency changes are needed. The helpers require a separate reviewed port/integration for Arduino/Mbed TLS and the eventual encrypted-storage adapter. No production provisioning or hardware test is authorized by this host-only work.

## Stage 6 Step 3D — host credential envelope

`host/credential-crypto.js` is separate from the Step 3C rotation state machine and uses only Node's built-in `crypto`. It does not import ESP32/NVS code or write records anywhere.

### AES-256-GCM record version 1

Encryption requires an explicit 32-byte key, UUIDv4, supported record type, generation in `1..0xFFFFFFFF`, valid RJCR metadata, and 1–4096 plaintext bytes. Each call obtains a 12-byte nonce with `randomBytes`; GCM uses a 16-byte tag. Empty credentials and unsupported metadata are rejected. Random nonces make reuse unlikely, not impossible; GCM nonce reuse under one key is catastrophic.

The canonical envelope is big-endian and has this layout:

| Offset | Length | Field |
|---:|---:|---|
| 0 | 4 | Magic `RJCE` |
| 4 | 1 | Format version (`1`) |
| 5 | 1 | Record type (`1` Wi-Fi credentials; `2` device credentials) |
| 6 | 16 | Device UUIDv4 bytes |
| 22 | 4 | Generation (`uint32`) |
| 26 | 12 | Random GCM nonce |
| 38 | 4 | Ciphertext length (`uint32`, 1–4096) |
| 42 | length | AES-256-GCM ciphertext |
| 42 + length | 16 | GCM authentication tag |

The nonce is supplied as the GCM IV. The parser rejects unsupported versions/types, invalid UUIDs/generations, oversized records, inconsistent lengths, truncation, and trailing data. The serialized envelope contains ciphertext only, not plaintext. The complete AAD format is specified in Step 3G.

The key is never part of the envelope. The helper clears its local key and plaintext copies and temporary decrypted chunks, but cannot guarantee erasure of caller-owned buffers, OpenSSL/Node internal copies, or garbage-collected memory. Callers must also clear returned plaintext after use.

Tests use only synthetic test credentials and test-only keys held in process memory; test output does not print keys, plaintext, or decrypted bytes. They cover round trips, wrong keys, tampering with ciphertext/tag/nonce/AAD metadata, malformed and unsupported records, empty/oversized inputs, distinct nonces, and plaintext absence from the serialized envelope. Independent known-answer values are taken from the official [NIST CAVP GCM test vectors](https://csrc.nist.gov/Projects/cryptographic-algorithm-validation-program/CAVP-Testing-Block-Cipher-Modes), `gcmtestvectors.zip`, AES-256 file `gcmEncryptExtIV256.rsp`, Count 0 cases.

This is not evidence that credentials are encrypted at rest. No NVS adapter, key provisioning, key derivation, persistent key handling, or Arduino/Mbed TLS implementation is included. GCM authentication only applies if the eventual storage layer preserves and verifies the envelope and keeps its key protected.

## Stage 6 Step 3F — KATs and authenticated-metadata boundaries

The host tests use two AES-256-GCM known-answer cases from the NIST CAVP vector file cited above. The exact identifiers in `gcmEncryptExtIV256.rsp` are `[Keylen = 256] [IVlen = 96] [PTlen = 0] [AADlen = 128] [Taglen = 128] Count = 0` and `[Keylen = 256] [IVlen = 96] [PTlen = 128] [AADlen = 128] [Taglen = 128] Count = 0`. Tests compare ciphertext and tag with the published values, then decrypt using the published key, nonce, AAD, ciphertext, and tag. NIST describes these vectors as informal verification and explicitly notes that they do not replace CAVP validation.

### What is authenticated

`credential-crypto.js` authenticates the RJCE version, record type, Device UUID, generation, and the RJCR slot, request ID, and key ID in its GCM AAD. A CRC-recomputed change to any RJCR metadata field is rejected by `decryptCredentialRecord`. The standalone RJCR parser still verifies structure and CRC only; callers must authenticate/decrypt through the composition helper before trusting the metadata. Device UUID comes from the independently validated identity record and is supplied as expected context.

## Stage 6 Step 3G — wrapper binding, nonce policy, and server confirmation

### Canonical AES-GCM AAD

AAD is exactly 55 bytes, in this order:

| Offset | Length | Field |
|---:|---:|---|
| 0 | 12 | ASCII `RJCE-AAD-V1` followed by NUL |
| 12 | 1 | RJCE envelope version (`1`) |
| 13 | 1 | Credential record type (`1` Wi-Fi; `2` device) |
| 14 | 16 | Device UUIDv4 bytes |
| 30 | 4 | Generation, unsigned big-endian |
| 34 | 1 | RJCR slot (`0` A; `1` B) |
| 35 | 16 | Request UUIDv4 bytes |
| 51 | 4 | Credential key ID, unsigned big-endian |

`RJCR` format version 2 adds the record-type byte at offset 7 and shifts generation, request ID, key ID, nonce, and ciphertext length to offsets 8, 12, 28, 32, and 44 respectively. RJCR integer fields are little-endian. Ciphertext begins at offset 46, followed by the 16-byte GCM tag and CRC-32. Version 1 wrappers are rejected rather than silently interpreted under the new AAD contract. `encryptCredentialRecord` encrypts using all canonical AAD fields and serializes the RJCR wrapper; `decryptCredentialRecord` reconstructs RJCE context from RJCR plus the expected identity UUID and verifies the GCM tag. Recomputing CRC after changing slot, request ID, key ID, generation, or record type does not produce a valid tag.

### Per-key nonce and rotation policy

This is the host design policy, not an implemented persistent device counter:

- Each `keyId` maps to one distinct 256-bit key; never reuse an ID for different key material or reset a key's usage count.
- Generate each 96-bit nonce from the platform CSPRNG. Random generation does **not** guarantee uniqueness. Limit a key to at most **2^16 encryption attempts**, counting failed/incomplete attempts; this gives a birthday collision probability of roughly 2^-65 for uniformly random 96-bit nonces, not zero.
- Reserve/increment the per-key usage counter in integrity-protected, monotonic durable state **before** invoking GCM. If the count is missing, rolled back, corrupted, at the cap, or the CSPRNG is unavailable/unhealthy, fail closed and do not encrypt with that key. An uncertain attempt consumes its reservation.
- For an idempotent request, return/recover the exact previously stored envelope rather than encrypting it again. Never reuse a nonce with the same key. If a candidate must be re-encrypted and nonce-use state is uncertain, retire that key.
- Rotate to a new key and new key ID before the cap; also rotate after suspected key exposure, nonce/RNG failure, or state rollback. Retain the old key only as long as needed for a confirmed transition, then revoke/retire it. Never reset a counter to make a retired key reusable.

The host code does not persist keys or counters, enforce this quota, or prove that NVS can atomically reserve a nonce-use count. The eventual adapter needs protected monotonic state or a server-backed allocation/rotation protocol; absent that, it must stop using the key.

### Signed confirmation and recovery

`credential-confirmation.js` defines a fixed 127-byte signed message:

| Offset | Length | Field |
|---:|---:|---|
| 0 | 16 | ASCII `RJCR-CONFIRM-V1` followed by NUL |
| 16 | 1 | Confirmation version (`1`) |
| 17 | 16 | Device UUIDv4 bytes |
| 33 | 1 | Slot (`0` A; `1` B) |
| 34 | 16 | Request UUIDv4 bytes |
| 50 | 4 | Credential key ID, unsigned big-endian |
| 54 | 1 | Record type |
| 55 | 4 | Generation, unsigned big-endian |
| 59 | 32 | Per-rotation challenge |
| 91 | 32 | SHA-256 digest of the complete RJCR record |
| 123 | 4 | Server signing-key ID, unsigned big-endian |

The server evidence is version, server key ID, and a strict DER P-256/SHA-256 signature over those bytes. The rotation helper accepts only an opaque receipt produced by signature verification; `true`, forged objects, receipts for another candidate, and altered persisted fields cannot activate credentials.

The device must trust a pinned server-verification key set, generate and durably retain a fresh challenge for each rotation, and send the challenge plus candidate metadata/digest to the server. The server must verify the candidate credential and device enrollment, sign only the exact pending context, record the challenge as one logical use, and reject stale generations or conflicting/replayed requests. Retries for the exact same pending tuple may return the identical stored evidence; they must never authorize changed metadata or a second generation. The device verifies the signature against the pinned key and exact pending context before commit. Before commit, persist the signed evidence with the pending candidate or retrieve the same evidence from the server after recovery. After commit, retain it with the active record and reverify during recovery. If evidence is missing or invalid, recovery fails closed. A recovered pending `confirmed` marker is demoted and must be reverified; do not treat the marker itself as evidence.

The initial active record is trusted only within the host model's process-local creation lineage. A serialized/reloaded initial record without server-authenticated enrollment evidence fails closed. Production must define signed enrollment evidence for the initial identity and a protected anti-rollback/high-watermark source; a valid old signature alone cannot detect restoration of an older snapshot. Host trust-key injection is test infrastructure, not a protected trust anchor. No NVS serialization, key pinning, server implementation, or durable challenge/counter adapter is included.

The NIST source is the [CAVP GCM test-vectors page](https://csrc.nist.gov/Projects/cryptographic-algorithm-validation-program/CAVP-Testing-Block-Cipher-Modes) and its [`gcmtestvectors.zip`](https://csrc.nist.gov/CSRC/media/Projects/Cryptographic-Algorithm-Validation-Program/documents/mac/gcmtestvectors.zip) (SP 800-38D). The tested entries are in `gcmEncryptExtIV256.rsp` at the exact groups and Count 0 values above. These checks are independent of RJ's encryption function and do not constitute CAVP validation.

No changes were made to production firmware or NVS integration. Host tests do not establish ESP32/Mbed TLS correctness, NVS encryption, write atomicity, nonce-counter durability, or physical power-loss recovery.
