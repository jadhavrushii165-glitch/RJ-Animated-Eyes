#include <Arduino.h>

#include "mbedtls/bignum.h"
#include "mbedtls/ecp.h"
#include "mbedtls/ecdsa.h"
#include "mbedtls/sha256.h"

#include <cstring>

namespace {

constexpr char kMessage[] = "RJ Stage 6 P-256 interoperability test";
constexpr size_t kCoordinateSize = 32;
constexpr size_t kPublicKeySize = 65;
constexpr size_t kSignatureSize = 64;
constexpr size_t kSerialLineSize = 160;

const unsigned char kTestPrivateScalar[kCoordinateSize] = {
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1
};

uint32_t testRngState = 0x6A09E667;
unsigned char publicKey[kPublicKeySize];
unsigned char digest[32];
unsigned char espSignature[kSignatureSize];
mbedtls_ecp_group group;
mbedtls_mpi privateScalar;
mbedtls_ecp_point publicPoint;
mbedtls_ecp_point browserPublicPoint;
bool testReady = false;
bool browserPublicKeyReady = false;
char serialLine[kSerialLineSize];
size_t serialLineLength = 0;
bool serialLineOverflow = false;

int deterministicTestRng(void *, unsigned char *output, size_t length) {
  for (size_t i = 0; i < length; ++i) {
    testRngState ^= testRngState << 13;
    testRngState ^= testRngState >> 17;
    testRngState ^= testRngState << 5;
    output[i] = static_cast<unsigned char>(testRngState >> 24);
  }
  return 0;
}

void printHex(const unsigned char *bytes, size_t length) {
  static const char hex[] = "0123456789ABCDEF";
  for (size_t i = 0; i < length; ++i) {
    Serial.write(hex[bytes[i] >> 4]);
    Serial.write(hex[bytes[i] & 0x0F]);
  }
}

int hexValue(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  return -1;
}

bool decodeSignature(const char *text, unsigned char *signature) {
  if (strlen(text) != kSignatureSize * 2) return false;
  for (size_t i = 0; i < kSignatureSize; ++i) {
    const int high = hexValue(text[i * 2]);
    const int low = hexValue(text[i * 2 + 1]);
    if (high < 0 || low < 0) return false;
    signature[i] = static_cast<unsigned char>((high << 4) | low);
  }
  return true;
}

bool decodePublicKey(const char *text, unsigned char *point) {
  if (strlen(text) != kPublicKeySize * 2) return false;
  for (size_t i = 0; i < kPublicKeySize; ++i) {
    const int high = hexValue(text[i * 2]);
    const int low = hexValue(text[i * 2 + 1]);
    if (high < 0 || low < 0) return false;
    point[i] = static_cast<unsigned char>((high << 4) | low);
  }
  return true;
}

bool writeFixedWidth(const mbedtls_mpi *value, unsigned char *output) {
  return mbedtls_mpi_write_binary(value, output, kCoordinateSize) == 0;
}

void importBrowserPublicKey(const char *encodedPoint) {
  browserPublicKeyReady = false;
  unsigned char pointBytes[kPublicKeySize];
  if (!decodePublicKey(encodedPoint, pointBytes)) {
    Serial.println("ESP32_IMPORT_BROWSER_PUBLIC_KEY=FAIL (invalid hex)");
    return;
  }

  if (pointBytes[0] != 0x04) {
    Serial.println("ESP32_IMPORT_BROWSER_PUBLIC_KEY=FAIL (expected SEC1 uncompressed point)");
    return;
  }

  int result = mbedtls_ecp_point_read_binary(
    &group, &browserPublicPoint, pointBytes, sizeof(pointBytes));
  if (result == 0) {
    result = mbedtls_ecp_check_pubkey(&group, &browserPublicPoint);
  }
  browserPublicKeyReady = result == 0;
  Serial.println(browserPublicKeyReady
    ? "ESP32_IMPORT_BROWSER_PUBLIC_KEY=PASS"
    : "ESP32_IMPORT_BROWSER_PUBLIC_KEY=FAIL (invalid P-256 point)");
}

void verifyBrowserSignature(const char *encodedSignature) {
  unsigned char signature[kSignatureSize];
  if (!decodeSignature(encodedSignature, signature)) {
    Serial.println("ESP32_VERIFY_BROWSER_SIGNATURE=FAIL (expected 128 hex characters)");
    return;
  }
  if (!browserPublicKeyReady) {
    Serial.println("ESP32_VERIFY_BROWSER_SIGNATURE=FAIL (import a valid browser public key first)");
    return;
  }

  mbedtls_mpi r;
  mbedtls_mpi s;
  mbedtls_mpi_init(&r);
  mbedtls_mpi_init(&s);

  int result = mbedtls_mpi_read_binary(&r, signature, kCoordinateSize);
  if (result == 0) {
    result = mbedtls_mpi_read_binary(&s, signature + kCoordinateSize, kCoordinateSize);
  }
  if (result == 0) {
    result = mbedtls_ecdsa_verify(
      &group, digest, sizeof(digest), &browserPublicPoint, &r, &s);
  }

  mbedtls_mpi_free(&r);
  mbedtls_mpi_free(&s);
  Serial.println(result == 0
    ? "ESP32_VERIFY_BROWSER_SIGNATURE=PASS"
    : "ESP32_VERIFY_BROWSER_SIGNATURE=FAIL");
}

void processSerialLine(const char *line) {
  constexpr char kPublicKeyPrefix[] = "PUBKEY:";
  constexpr char kSignaturePrefix[] = "SIGNATURE:";
  if (strncmp(line, kPublicKeyPrefix, sizeof(kPublicKeyPrefix) - 1) == 0) {
    importBrowserPublicKey(line + sizeof(kPublicKeyPrefix) - 1);
  } else if (strncmp(line, kSignaturePrefix, sizeof(kSignaturePrefix) - 1) == 0) {
    verifyBrowserSignature(line + sizeof(kSignaturePrefix) - 1);
  } else {
    Serial.println("Enter PUBKEY:<130 hex characters> or SIGNATURE:<128 hex characters>.");
  }
}

void readSerialInput() {
  while (Serial.available() > 0) {
    const char c = static_cast<char>(Serial.read());
    if (c == '\r') continue;
    if (c == '\n') {
      if (serialLineOverflow) {
        Serial.println("SERIAL_INPUT=FAIL (line too long)");
      } else if (serialLineLength == 0) {
        Serial.println("Enter PUBKEY:<130 hex characters> or SIGNATURE:<128 hex characters>.");
      } else if (!testReady) {
        Serial.println("SERIAL_INPUT=FAIL (test initialization failed)");
      } else {
        serialLine[serialLineLength] = '\0';
        processSerialLine(serialLine);
      }
      serialLineLength = 0;
      serialLineOverflow = false;
      continue;
    }

    if (serialLineLength < sizeof(serialLine) - 1) {
      serialLine[serialLineLength++] = c;
    } else {
      serialLineOverflow = true;
    }
  }
}

void initializeTestVector() {
  int result = mbedtls_ecp_group_load(&group, MBEDTLS_ECP_DP_SECP256R1);
  if (result == 0) {
    result = mbedtls_mpi_read_binary(
      &privateScalar, kTestPrivateScalar, sizeof(kTestPrivateScalar));
  }
  if (result == 0) {
    result = mbedtls_ecp_mul(
      &group, &publicPoint, &privateScalar, &group.G,
      deterministicTestRng, nullptr);
  }
  if (result == 0) {
    result = mbedtls_ecp_check_pubkey(&group, &publicPoint);
  }

  size_t publicKeyLength = 0;
  if (result == 0) {
    result = mbedtls_ecp_point_write_binary(
      &group, &publicPoint, MBEDTLS_ECP_PF_UNCOMPRESSED,
      &publicKeyLength, publicKey, sizeof(publicKey));
  }
  if (result == 0 && publicKeyLength != sizeof(publicKey)) {
    result = -1;
  }

  if (result == 0) {
    result = mbedtls_sha256(
      reinterpret_cast<const unsigned char *>(kMessage),
      strlen(kMessage), digest, 0);
  }

  mbedtls_mpi r;
  mbedtls_mpi s;
  mbedtls_mpi_init(&r);
  mbedtls_mpi_init(&s);
  if (result == 0) {
    result = mbedtls_ecdsa_sign_det_ext(
      &group, &r, &s, &privateScalar, digest, sizeof(digest),
      MBEDTLS_MD_SHA256, deterministicTestRng, nullptr);
  }
  if (result == 0 && !writeFixedWidth(&r, espSignature)) {
    result = -1;
  }
  if (result == 0 && !writeFixedWidth(&s, espSignature + kCoordinateSize)) {
    result = -1;
  }
  mbedtls_mpi_free(&r);
  mbedtls_mpi_free(&s);

  if (result != 0) {
    Serial.print("TEST_VECTOR_INITIALIZATION=FAIL (Mbed TLS error ");
    Serial.print(result);
    Serial.println(")");
    return;
  }

  testReady = true;
  Serial.println("TEST_VECTOR_INITIALIZATION=PASS");
  Serial.print("MESSAGE_UTF8=");
  Serial.println(kMessage);
  Serial.print("SHA256_HEX=");
  printHex(digest, sizeof(digest));
  Serial.println();
  Serial.print("PUBLIC_KEY_SEC1_UNCOMPRESSED_HEX=");
  printHex(publicKey, sizeof(publicKey));
  Serial.println();
  Serial.print("ESP32_SIGNATURE_RAW_R_THEN_S_HEX=");
  printHex(espSignature, sizeof(espSignature));
  Serial.println();
  Serial.println("Paste the public key and signature into P256-Interop-Test.html.");
  Serial.println("Send PUBKEY:<130 hex characters> first, then SIGNATURE:<128 hex characters>.");
  Serial.println("TEST_KEY_IS_PUBLIC_AND_TEST_ONLY; NEVER USE FOR PRODUCTION.");
}

}  // namespace

void setup() {
  Serial.begin(115200);
  delay(500);
  mbedtls_ecp_group_init(&group);
  mbedtls_mpi_init(&privateScalar);
  mbedtls_ecp_point_init(&publicPoint);
  mbedtls_ecp_point_init(&browserPublicPoint);
  initializeTestVector();
}

void loop() {
  readSerialInput();
  delay(1);
}
