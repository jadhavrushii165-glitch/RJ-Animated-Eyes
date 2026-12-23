#ifndef _OLEDPARTIALUPDATER_H
#define _OLEDPARTIALUPDATER_H

#include <stddef.h>
#include <stdint.h>

/**
 * Coordinates of a pixel-aligned bounding box (inclusive edges).
 */
struct OledPixelRect {
  int16_t x0 = 0;
  int16_t y0 = 0;
  int16_t x1 = -1;
  int16_t y1 = -1;
  bool valid = false;
};

/**
 * U8g2 8x8 tile-aligned sub-region compatible with updateDisplayArea(tx, ty, tw, th).
 */
struct OledTileRect {
  uint8_t tx = 0;
  uint8_t ty = 0;
  uint8_t tw = 0;
  uint8_t th = 0;

  bool isEmpty() const {
    return tw == 0 || th == 0;
  }

  bool isWithinDisplay(uint8_t maxCols = 16, uint8_t maxRows = 8) const {
    if (tw == 0 || th == 0) return false;
    return static_cast<uint16_t>(tx) + tw <= maxCols &&
           static_cast<uint16_t>(ty) + th <= maxRows;
  }

  bool operator==(const OledTileRect& other) const {
    return tx == other.tx && ty == other.ty && tw == other.tw && th == other.th;
  }
};

/**
 * Minimal eye geometry inputs matching EyeDrawer::Draw() for host-testable bounds calculation.
 */
struct EyeBoundsInput {
  int16_t centerX = 0;
  int16_t centerY = 0;
  int16_t offsetX = 0;
  int16_t offsetY = 0;
  int16_t width = 0;
  int16_t height = 0;
  float slopeTop = 0.0f;
  float slopeBottom = 0.0f;
  int16_t radiusTop = 0;
  int16_t radiusBottom = 0;
};

/**
 * Compute clipped screen-space pixel bounds for one rendered eye (including rounded corners and slopes).
 */
OledPixelRect ComputeEyePixelBounds(const EyeBoundsInput& eye);

/**
 * Convert an inclusive pixel rectangle to validated 8x8 U8g2 tile coordinates.
 */
OledTileRect PixelsToOledTileRect(const OledPixelRect& px);

/**
 * Return the smallest tile rectangle containing both `a` and `b` (handling empty rects cleanly).
 */
OledTileRect UnionOledTileRect(const OledTileRect& a, const OledTileRect& b);

/**
 * Stateful 128x64 SH1106 framebuffer diff planner.
 *
 * Compares the newly drawn U8g2 vertical_top_lsb 1024-byte buffer against the last
 * frame flushed to the OLED controller so cleared previous-frame pixels are always
 * included in dirty tiles, identical frames skip I2C transfer completely, and
 * heavily modified frames fall back to a single full-screen sendBuffer().
 */
class OledPartialUpdater {
public:
  static constexpr uint16_t SCREEN_WIDTH = 128;
  static constexpr uint16_t SCREEN_HEIGHT = 64;
  static constexpr uint8_t TILE_SIZE = 8;
  static constexpr uint8_t TILE_COLS = 16;
  static constexpr uint8_t TILE_ROWS = 8;
  static constexpr size_t FRAME_BYTES = 1024;
  static constexpr uint16_t FULL_SEND_WIRE_BYTES = 1192;
  static constexpr uint16_t PARTIAL_FALLBACK_WIRE_BYTES = 1050;

  enum class Action : uint8_t {
    SkipNoChange = 0,
    PartialRects,
    FullBuffer
  };

  struct UpdatePlan {
    static constexpr uint8_t MAX_RECTS = 24;
    Action action = Action::FullBuffer;
    OledTileRect rects[MAX_RECTS] = {};
    uint8_t rectCount = 0;
    uint16_t dirtyTileCount = 0;
    uint16_t estimatedWireBytes = 0;
  };

  OledPartialUpdater();

  void Invalidate();
  bool IsSynced() const { return synced_; }

  /**
   * Compute dirty tile regions (or skip/full fallback) for `currBuffer` (1024 bytes).
   * Does not mutate `lastSentBuffer_` until CommitSentFrame() is called after I2C flush.
   */
  UpdatePlan PlanNextFrame(const uint8_t* currBuffer) const;

  /**
   * Record `currBuffer` as currently resident on the physical OLED after transfer completes.
   */
  void CommitSentFrame(const uint8_t* currBuffer);

  /**
   * Estimate I2C wire bytes (SH1106 fast_i2c 24-byte chunking + per-page cmd overhead).
   */
  static uint16_t EstimateTileRectWireBytes(const OledTileRect& rect);

private:
  uint8_t lastSentBuffer_[FRAME_BYTES] = {};
  bool synced_ = false;
};

#endif
