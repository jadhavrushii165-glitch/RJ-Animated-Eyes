# RJ P-256 Firmware/Browser Interoperability Test

This isolated test checks the raw ECDSA P-256 signature format shared by the installed ESP32 Mbed TLS build and browser-native Web Crypto. It is not production authentication and does not change the RJ firmware, portal authentication, Supabase, partitions, NVS, or device configuration.

## Test vector and security boundary

- Message (UTF-8, no trailing newline): `RJ Stage 6 P-256 interoperability test`
- SHA-256 digest: `24BF13C8F3E716392C2247AECAD3F33E97E1F38D5E3124B9A6CD6734F942521A`
- Curve: NIST P-256 / secp256r1.
- Fixed test private scalar: 1. This is intentionally public and insecure; never use it for production or as a real device key.
- Corresponding public point: the published P-256 generator, SEC1 uncompressed encoding (65 bytes): `04 || X[32] || Y[32]`. The sketch derives the point and does not print private material.
- ECDSA signatures: exactly 64 bytes, `r[32] || s[32]`, each integer unsigned big-endian and left-padded to 32 bytes. This is the raw format expected by Web Crypto, not ASN.1 DER.
- The sketch uses Mbed TLS deterministic ECDSA (RFC 6979) and a fixed-seed xorshift callback solely for ECP multiplication blinding in this public test vector. This predictable RNG is unsafe for any production use.

## Requirements and exact build target

The inspected toolchain is Arduino-ESP32 3.3.12, ESP-IDF 5.5.5, Mbed TLS 3.6.6, standard ESP32 Dev Module (`esp32:esp32:esp32`), 4 MB flash, PSRAM disabled, and default 4 MB partition profile. This is an explicit test build target, not confirmation of the user's currently selected IDE profile. No partition, flash-security, or eFuse settings are changed.

From the repository root, compile (do not upload):

```powershell
arduino-cli compile --fqbn esp32:esp32:esp32 --board-options PSRAM=disabled,PartitionScheme=default P256-Interop-Test
```

The `P256-Interop-Test` sketch directory contains a same-named `.ino`, as required by Arduino CLI.

## Validation run

On 2026-11-12, the sketch compiled for the configuration above, and the browser page passed native Web Crypto public-key import, 64-byte raw-signature output, and sign/verify checks. On an ESP32-D0WD-V3 revision 3.1 with 4 MB flash, the sketch reported `TEST_VECTOR_INITIALIZATION=PASS`; browser verification of the ESP32 signature, ESP32 import/validation of the browser SEC1 point, and ESP32 verification of the browser signature all passed. This validates this test vector on that board only.

## Browser test and physical procedure

Serve this directory over localhost (a secure context), for example from the repository root:

```powershell
python -m http.server 8000 --directory P256-Interop-Test --bind 127.0.0.1
```

Open `http://localhost:8000/P256-Interop-Test.html` in a modern browser. No external scripts, packages, network endpoints, or Supabase services are used.

1. Compile the sketch. Upload only after separately obtaining explicit permission.
2. With permission, open Serial Monitor at 115200 baud and reset the test board.
3. Paste `PUBLIC_KEY_SEC1_UNCOMPRESSED_HEX` and `ESP32_SIGNATURE_RAW_R_THEN_S_HEX` from Serial into the browser fields.
4. Click **Run browser Web Crypto test**. `ESP32_SIGNATURE_VERIFIED_BY_BROWSER=PASS` proves ESP32-to-browser verification. The page also exports the browser-imported point as SEC1 and independently signs and verifies a browser raw signature.
5. Copy the `PUBKEY:...` command from the page into Serial Monitor and press Enter; confirm `ESP32_IMPORT_BROWSER_PUBLIC_KEY=PASS`. Then copy the `SIGNATURE:...` command and press Enter; confirm `ESP32_VERIFY_BROWSER_SIGNATURE=PASS`. This imports and validates the browser-side public point before verifying its signature.

Expected successful output includes `TEST_VECTOR_INITIALIZATION=PASS`, `BROWSER_PUBLIC_KEY_IMPORT=PASS`, `BROWSER_SIGN_THEN_VERIFY=PASS`, `ESP32_SIGNATURE_VERIFIED_BY_BROWSER=PASS`, `ESP32_IMPORT_BROWSER_PUBLIC_KEY=PASS`, and `ESP32_VERIFY_BROWSER_SIGNATURE=PASS`. Invalid point encodings or signatures produce corresponding `FAIL` results.

If a signature is absent, malformed, DER encoded, generated for another message/key, or has invalid `r`/`s`, the receiving side must report failure. Serial output never includes private material.

## API/format notes and limitations

- The sketch uses installed Mbed TLS 3.6.6 headers: `mbedtls_ecp_group_load`, `mbedtls_ecp_point_write_binary` / `mbedtls_ecp_point_read_binary`, `mbedtls_ecp_check_pubkey`, `mbedtls_mpi_read_binary` / `mbedtls_mpi_write_binary`, `mbedtls_ecdsa_sign_det_ext`, `mbedtls_ecdsa_verify`, and `mbedtls_sha256`.
- Mbed TLS MPI binary APIs use unsigned big-endian integers. The sketch writes and reads each ECDSA component at exactly 32 bytes, retaining leading zero bytes when needed.
- The Mbed TLS convenience APIs `mbedtls_ecdsa_write_signature` / `mbedtls_ecdsa_read_signature` use ASN.1 DER, which is not the Web Crypto raw signature format. The sketch deliberately uses MPI conversion instead.
- The browser imports the supplied SEC1 point via JWK coordinates, validates the uncompressed-point prefix and length, and imports the fixed test-only private JWK solely to produce the reverse-direction signature. It exports the imported point in SEC1 form so the ESP32 can import and validate that public point before verification.
- Web Crypto `sign()` accepts the message and applies SHA-256 as configured; it does not accept a pre-hashed digest for ECDSA. The ESP32 hashes the exact same message once and signs/verifies that digest using Mbed TLS APIs.
- This test uses a fixed, publicly known key, deterministic test RNG, a short fixed message, and no persistence. It proves format/API interoperability only; it provides no evidence of secure key generation, entropy, private-key storage, TLS, enrollment, or production authentication.
- A browser-only run can validate Web Crypto API availability, public-key import, its 64-byte raw signature output, and sign/verify round-trip. Actual ESP32-signature verification and board verification of the browser signature require physical hardware testing.
