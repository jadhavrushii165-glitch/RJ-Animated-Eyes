#include <Arduino.h>
#include <WiFi.h>

#include "esp_partition.h"
#include "mbedtls/bignum.h"
#include "mbedtls/ctr_drbg.h"
#include "mbedtls/ecp.h"
#include "mbedtls/ecdsa.h"
#include "mbedtls/entropy.h"
#include "mbedtls/platform_util.h"
#include "mbedtls/sha256.h"
#include "nvs.h"
#include "nvs_flash.h"

#include <cstring>

namespace {

constexpr char kMessage[] = "RJ Stage 6 P-256 identity feasibility test v1";
constexpr char kNamespace[] = "stage6_test";
constexpr char kBlobKey[] = "test_identity";
constexpr size_t kCoordinateSize = 32;
constexpr size_t kPublicKeySize = 64;
constexpr size_t kUuidSize = 16;

struct TestIdentityBlob {
  uint32_t version;
  unsigned char privateScalar[kCoordinateSize];
  unsigned char uuid[kUuidSize];
};

static_assert(sizeof(TestIdentityBlob) == 52, "Unexpected test identity layout");

#if defined(CONFIG_NVS_ENCRYPTION) && defined(CONFIG_SECURE_FLASH_ENC_ENABLED) && \
    defined(RJ_STAGE6_TEST_PROVISIONING_APPROVED) && \
    RJ_STAGE6_TEST_PROVISIONING_APPROVED
volatile bool gSecureNvsTestGate = true;
#else
volatile bool gSecureNvsTestGate = false;
#endif

void printHex(const unsigned char *bytes, size_t length) {
  static const char hex[] = "0123456789ABCDEF";
  for (size_t i = 0; i < length; ++i) {
    Serial.write(hex[bytes[i] >> 4]);
    Serial.write(hex[bytes[i] & 0x0F]);
  }
}

void printUuid(const unsigned char uuid[kUuidSize]) {
  for (size_t i = 0; i < kUuidSize; ++i) {
    if (i == 4 || i == 6 || i == 8 || i == 10) {
      Serial.write('-');
    }
    printHex(&uuid[i], 1);
  }
}

void printError(const char *operation, int result) {
  Serial.printf("%s=FAIL (0x%08X)\n", operation, static_cast<unsigned int>(result));
}

bool runEncryptedNvsPersistenceTest(const mbedtls_mpi *privateScalar,
                                    const unsigned char uuid[kUuidSize]) {
  if (!gSecureNvsTestGate) {
    Serial.println(
      "SECURE_NVS=UNAVAILABLE (NVS/flash encryption build flags or explicit provisioning gate absent)");
    return false;
  }

  const esp_partition_t *keyPartition = esp_partition_find_first(
    ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_NVS_KEYS, "nvs_keys");
  if (keyPartition == nullptr || !keyPartition->encrypted) {
    Serial.println("SECURE_NVS=UNAVAILABLE (encrypted nvs_keys partition not found)");
    return false;
  }

  nvs_sec_cfg_t securityConfig{};
  esp_err_t err = nvs_flash_read_security_cfg(keyPartition, &securityConfig);
  if (err != ESP_OK) {
    printError("NVS_KEY_READ", err);
    Serial.println("SECURE_NVS=UNAVAILABLE (existing keys not readable; no keys generated)");
    mbedtls_platform_zeroize(&securityConfig, sizeof(securityConfig));
    return false;
  }

  err = nvs_flash_secure_init_partition("nvs", &securityConfig);
  mbedtls_platform_zeroize(&securityConfig, sizeof(securityConfig));
  if (err != ESP_OK) {
    printError("NVS_SECURE_INIT", err);
    Serial.println("SECURE_NVS=UNAVAILABLE (no plaintext fallback)");
    return false;
  }

  TestIdentityBlob toWrite{};
  TestIdentityBlob readBack{};
  toWrite.version = 1;
  std::memcpy(toWrite.uuid, uuid, kUuidSize);

  int result = mbedtls_mpi_write_binary(
    privateScalar, toWrite.privateScalar, kCoordinateSize);
  if (result != 0) {
    printError("TEST_PRIVATE_KEY_EXPORT", result);
    mbedtls_platform_zeroize(&toWrite, sizeof(toWrite));
    const esp_err_t deinitErr = nvs_flash_deinit_partition("nvs");
    if (deinitErr != ESP_OK) {
      printError("NVS_DEINIT", deinitErr);
    }
    return false;
  }

  nvs_handle_t handle = 0;
  err = nvs_open_from_partition("nvs", kNamespace, NVS_READWRITE, &handle);
  if (err != ESP_OK) {
    printError("NVS_OPEN", err);
    mbedtls_platform_zeroize(&toWrite, sizeof(toWrite));
    const esp_err_t deinitErr = nvs_flash_deinit_partition("nvs");
    if (deinitErr != ESP_OK) {
      printError("NVS_DEINIT", deinitErr);
    }
    return false;
  }

  err = nvs_set_blob(handle, kBlobKey, &toWrite, sizeof(toWrite));
  if (err == ESP_OK) {
    err = nvs_commit(handle);
  }
  if (err == ESP_OK) {
    size_t readBackLength = sizeof(readBack);
    err = nvs_get_blob(handle, kBlobKey, &readBack, &readBackLength);
    if (err == ESP_OK && readBackLength != sizeof(readBack)) {
      err = ESP_ERR_INVALID_SIZE;
    }
  }

  const bool matches = err == ESP_OK &&
                       std::memcmp(&toWrite, &readBack, sizeof(toWrite)) == 0;
  nvs_close(handle);
  mbedtls_platform_zeroize(&toWrite, sizeof(toWrite));
  mbedtls_platform_zeroize(&readBack, sizeof(readBack));
  const esp_err_t deinitErr = nvs_flash_deinit_partition("nvs");

  if (err != ESP_OK) {
    printError("NVS_READBACK", err);
  }
  if (deinitErr != ESP_OK) {
    printError("NVS_DEINIT", deinitErr);
  }
  if (err == ESP_OK && !matches) {
    Serial.println("NVS_READBACK=FAIL (identity mismatch)");
  }
  if (err != ESP_OK || deinitErr != ESP_OK || !matches) return false;

  Serial.println("SECURE_NVS_TEST=PASS (test-only identity read back)");
  return true;
}

bool runP256Test(mbedtls_ecp_group *group, mbedtls_mpi *privateScalar,
                 mbedtls_ecp_point *publicPoint, unsigned char uuid[kUuidSize]) {
  mbedtls_entropy_context entropy;
  mbedtls_ctr_drbg_context drbg;
  mbedtls_ecp_group_init(group);
  mbedtls_mpi_init(privateScalar);
  mbedtls_ecp_point_init(publicPoint);
  mbedtls_entropy_init(&entropy);
  mbedtls_ctr_drbg_init(&drbg);

  unsigned char sec1PublicKey[kPublicKeySize + 1]{};
  unsigned char publicKey[kPublicKeySize]{};
  unsigned char digest[32]{};
  unsigned char uuidBytes[kUuidSize]{};
  mbedtls_mpi r;
  mbedtls_mpi s;
  mbedtls_mpi_init(&r);
  mbedtls_mpi_init(&s);

  int result = mbedtls_ctr_drbg_seed(
    &drbg, mbedtls_entropy_func, &entropy,
    reinterpret_cast<const unsigned char *>("RJ Stage 6 identity test"), 24);
  if (result == 0) {
    result = mbedtls_ecp_group_load(group, MBEDTLS_ECP_DP_SECP256R1);
  }
  if (result == 0) {
    result = mbedtls_ecp_gen_keypair(
      group, privateScalar, publicPoint, mbedtls_ctr_drbg_random, &drbg);
  }
  if (result == 0) {
    result = mbedtls_ecp_check_pubkey(group, publicPoint);
  }
  size_t sec1Length = 0;
  if (result == 0) {
    result = mbedtls_ecp_point_write_binary(
      group, publicPoint, MBEDTLS_ECP_PF_UNCOMPRESSED, &sec1Length,
      sec1PublicKey, sizeof(sec1PublicKey));
  }
  if (result == 0 && (sec1Length != sizeof(sec1PublicKey) || sec1PublicKey[0] != 0x04)) {
    result = MBEDTLS_ERR_ECP_BAD_INPUT_DATA;
  }
  if (result == 0) {
    std::memcpy(publicKey, sec1PublicKey + 1, sizeof(publicKey));
  }
  if (result == 0) {
    result = mbedtls_sha256(
      reinterpret_cast<const unsigned char *>(kMessage),
      sizeof(kMessage) - 1, digest, 0);
  }
  if (result == 0) {
    result = mbedtls_ecdsa_sign(
      group, &r, &s, privateScalar, digest, sizeof(digest),
      mbedtls_ctr_drbg_random, &drbg);
  }
  if (result == 0) {
    result = mbedtls_ecdsa_verify(
      group, digest, sizeof(digest), publicPoint, &r, &s);
  }
  if (result == 0) {
    result = mbedtls_ctr_drbg_random(&drbg, uuidBytes, sizeof(uuidBytes));
  }

  if (result == 0) {
    uuidBytes[6] = static_cast<unsigned char>((uuidBytes[6] & 0x0F) | 0x40);
    uuidBytes[8] = static_cast<unsigned char>((uuidBytes[8] & 0x3F) | 0x80);
    std::memcpy(uuid, uuidBytes, sizeof(uuidBytes));
    Serial.println("P256_GENERATE_VALIDATE_SIGN_VERIFY=PASS");
    Serial.print("TEST_PUBLIC_KEY_XY=");
    printHex(publicKey, sizeof(publicKey));
    Serial.println();
    Serial.print("TEST_DEVICE_UUID_V4=");
    printUuid(uuid);
    Serial.println();
    Serial.println("PUBLIC_DEVICE_ID_LABEL=RJ-Device-01 (example; not an authenticator)");
  } else {
    printError("P256_ENTROPY_KEY_OR_SIGNATURE", result);
  }

  mbedtls_mpi_free(&r);
  mbedtls_mpi_free(&s);
  mbedtls_platform_zeroize(sec1PublicKey, sizeof(sec1PublicKey));
  mbedtls_platform_zeroize(publicKey, sizeof(publicKey));
  mbedtls_platform_zeroize(digest, sizeof(digest));
  mbedtls_platform_zeroize(uuidBytes, sizeof(uuidBytes));
  mbedtls_ctr_drbg_free(&drbg);
  mbedtls_entropy_free(&entropy);
  return result == 0;
}

}  // namespace

void setup() {
  Serial.begin(115200);
  delay(250);
  Serial.println("RJ Stage 6 P-256/NVS FEASIBILITY TEST ONLY");
  Serial.println("No production identity or credentials are used.");

  WiFi.persistent(false);
  if (!WiFi.mode(WIFI_STA)) {
    Serial.println("WIFI_RADIO_START=FAIL");
    return;
  }
  Serial.println("WIFI_RADIO_START=PASS (station mode; no network credentials)");
  delay(250);

  mbedtls_ecp_group group;
  mbedtls_mpi privateScalar;
  mbedtls_ecp_point publicPoint;
  unsigned char testUuid[kUuidSize]{};
  const bool testReady = runP256Test(&group, &privateScalar, &publicPoint, testUuid);
  if (testReady) {
    runEncryptedNvsPersistenceTest(&privateScalar, testUuid);
  }

#if defined(CONFIG_NVS_ENCRYPTION) && defined(CONFIG_SECURE_FLASH_ENC_ENABLED)
  Serial.println("SECURE_NVS_BUILD=CONFIGURED");
#else
  Serial.println(
    "SECURE_NVS_BUILD=UNAVAILABLE (CONFIG_NVS_ENCRYPTION / CONFIG_SECURE_FLASH_ENC_ENABLED absent)");
#endif
  mbedtls_ecp_group_free(&group);
  mbedtls_mpi_free(&privateScalar);
  mbedtls_ecp_point_free(&publicPoint);
  mbedtls_platform_zeroize(testUuid, sizeof(testUuid));
}

void loop() {}
