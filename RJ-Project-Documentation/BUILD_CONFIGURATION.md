# RJ Firmware Build Configuration

## Target

- Board: ESP32 Dev Module, classic ESP32 (ESP32-D0WD-V3)
- Canonical Arduino FQBN: `esp32:esp32:esp32` (Espressif package, ESP32 architecture, ESP32 Dev Module board)
- Flash: 4 MB
- PSRAM: Disabled
- Arduino-ESP32: 3.3.12
- Bundled ESP-IDF: 5.5.5
- Firmware sketch: `RJ_Animated_Eyes.ino` at the repository root
- Build dependency: U8g2 2.36.19 is installed in the current Arduino sketchbook. The repository does not pin this library version.

The FQBN supplied as `esp32:esp32` omits the board identifier. Arduino CLI uses the three-part FQBN above for the generic ESP32 Dev Module.

## Partition table

The repository-owned table is [`../partitions.csv`](../partitions.csv). Arduino-ESP32 3.3.12 copies a `partitions.csv` found beside the sketch into the build directory, with sketch-source priority over the selected built-in partition scheme. Compile the root sketch directory so this source-level table is selected.

| Name | Offset | Size | Purpose |
|---|---:|---:|---|
| `nvs` | `0x9000` | `0x8000` (32 KiB) | Non-volatile settings and credentials |
| `nvs_keys` | `0x11000` | `0x1000` (4 KiB) | Reserved partition for NVS encryption keys |
| `otadata` | `0x12000` | `0x2000` (8 KiB) | OTA slot selection metadata |
| `ota_0` | `0x20000` | `0x140000` (1,310,720 bytes) | First OTA firmware slot |
| `ota_1` | `0x160000` | `0x140000` (1,310,720 bytes) | Second OTA firmware slot |
| `spiffs` | `0x2A0000` | `0x150000` (1.3125 MiB) | Internal SPIFFS filesystem |
| `coredump` | `0x3F0000` | `0x10000` (64 KiB) | Core dump storage |

The app binary must be no larger than **1,310,720 bytes** to fit either OTA slot. USB/serial recovery is required and acceptable; this table has no factory recovery image.

**Security warning:** The `nvs_keys` partition and its `encrypted` flag do not enable NVS encryption. This build configuration does not claim that NVS encryption, flash encryption, or Secure Boot is enabled. Do not treat credentials as encrypted unless the required SDK configuration and device provisioning have been separately reviewed and performed.

## Local build

The repository directory name differs from the main `.ino` filename, so stage only the firmware source files into a matching sketch directory under the system temporary directory. From the repository root in PowerShell:

```powershell
$stage = Join-Path $env:TEMP "RJ-Stage6-Step1\RJ_Animated_Eyes"
$build = Join-Path $env:TEMP "RJ-Stage6-Step1\build"
New-Item -ItemType Directory -Force -Path $stage, $build | Out-Null
Get-ChildItem -File | Where-Object { $_.Extension -in ".ino", ".cpp", ".c", ".h", ".hpp" } |
  Copy-Item -Destination $stage
Copy-Item partitions.csv -Destination $stage
& "$env:LOCALAPPDATA\Programs\Arduino IDE\resources\app\lib\backend\resources\arduino-cli.exe" compile --fqbn esp32:esp32:esp32 --build-path $build --verbose $stage
```

This is a local compile only. Do not append an upload command. The source-level `partitions.csv` is copied into the generated build directory by the Arduino core's sketch-source-priority hook, overriding the selected built-in table. The generic ESP32 Dev Module defaults to 4 MB flash and disabled PSRAM in the stated core version.

## Verified local build results (2026-11-12)

- **Build: SUCCESS.** Arduino CLI used `esp32:esp32` core 3.3.12 and FQBN `esp32:esp32:esp32`.
- The verbose log showed the staged sketch's `partitions.csv` copied to the build directory after the built-in and variant CSV hooks. The staged, repository, and generated build CSV files had identical SHA-256 hashes.
- The generated `RJ_Animated_Eyes.ino.partitions.bin` was decoded with the installed `gen_esp32part.py --flash-size 4MB` parser. All seven entries, offsets, sizes, and flags matched the approved table; `nvs_keys` retained the `encrypted` flag.
- Both parsed OTA slots are 1,310,720 bytes (`0x140000`) each.
- The actual application image `RJ_Animated_Eyes.ino.bin` was **312,192 bytes**, below the OTA maximum of **1,310,720 bytes** by 998,528 bytes. Arduino's compile summary reported 312,039 bytes of program storage; the explicit `.bin` file measurement is the application-image size check.
- This confirms a local build and partition-table generation only. No firmware was uploaded and no hardware was accessed.

## Verify the selected and generated partition table

The Arduino core's source-level partition-table copy hook copies the staged `partitions.csv` into the build directory. Compare that file with the repository CSV; the verified build confirmed they match. The build also generates `*.partitions.bin`.

The installed parser can independently validate and render the generated binary. For example, with the installed package path set in PowerShell:

```powershell
$parser = "$env:LOCALAPPDATA\Arduino15\packages\esp32\hardware\esp32\3.3.12\tools\gen_esp32part.py"
python $parser --flash-size 4MB "$env:TEMP\RJ-Stage6-Step1\build\RJ_Animated_Eyes.ino.partitions.bin" "$env:TEMP\RJ-Stage6-Step1\decoded-partitions.csv"
```

Inspect the rendered CSV for each name, offset, size, and the `encrypted` flag on `nvs_keys`. In particular, confirm both OTA entries are exactly `0x140000` bytes. The compile output/build directory may use a sketch-name-specific generated filename; use the actual filename if it differs.

## Verify application size

Inspect the generated `RJ_Animated_Eyes.ino.bin` application image and compare its exact file length in bytes against `1,310,720`; it must not exceed the OTA slot size. Do not use the combined flash image or bootloader size for this comparison. The verified image is 312,192 bytes. Keep a margin for future features and build variations.

## Recovery

The approved recovery method is USB/serial flashing with the ESP32 ROM download mode. There is no factory image in the partition table. Any future partition-table transition can invalidate the interpretation of existing flash contents; use a deliberate, authorized recovery procedure rather than assuming old NVS or filesystem data remains compatible.
