#include "OledPartialUpdater.h"

#include <string.h>

namespace {

inline int32_t min32(int32_t a, int32_t b) {
  return (a < b) ? a : b;
}

inline int32_t max32(int32_t a, int32_t b) {
  return (a > b) ? a : b;
}

} // namespace

OledPixelRect ComputeEyePixelBounds(const EyeBoundsInput& eye) {
  OledPixelRect empty;
  if (eye.width <= 0 || eye.height <= 0) {
    return empty;
  }

  const int32_t deltaYTop = static_cast<int32_t>(eye.height * eye.slopeTop / 2.0);
  const int32_t deltaYBottom = static_cast<int32_t>(eye.height * eye.slopeBottom / 2.0);
  const int32_t totalHeight = eye.height + deltaYTop - deltaYBottom;

  int32_t rTop = (eye.radiusTop > 0) ? eye.radiusTop : 0;
  int32_t rBot = (eye.radiusBottom > 0) ? eye.radiusBottom : 0;

  if (rBot > 0 && rTop > 0 && (totalHeight - 1) < (rBot + rTop) && (rBot + rTop) > 0) {
    const int32_t sumR = rBot + rTop;
    rTop = static_cast<int32_t>(static_cast<float>(rTop) * (totalHeight - 1) / sumR);
    rBot = static_cast<int32_t>(static_cast<float>(rBot) * (totalHeight - 1) / sumR);
    if (rTop < 0) rTop = 0;
    if (rBot < 0) rBot = 0;
  }

  const int32_t tlcy = eye.centerY + eye.offsetY - eye.height / 2 + rTop - deltaYTop;
  const int32_t tlcx = eye.centerX + eye.offsetX - eye.width / 2 + rTop;
  const int32_t trcy = eye.centerY + eye.offsetY - eye.height / 2 + rTop + deltaYTop;
  const int32_t trcx = eye.centerX + eye.offsetX + eye.width / 2 - rTop;
  const int32_t blcy = eye.centerY + eye.offsetY + eye.height / 2 - rBot - deltaYBottom;
  const int32_t blcx = eye.centerX + eye.offsetX - eye.width / 2 + rBot;
  const int32_t brcy = eye.centerY + eye.offsetY + eye.height / 2 - rBot + deltaYBottom;
  const int32_t brcx = eye.centerX + eye.offsetX + eye.width / 2 - rBot;

  // Add a 1-pixel safety margin around sloped triangles and corner ellipses.
  const int32_t rawMinX = min32(tlcx - rTop, blcx - rBot) - 1;
  const int32_t rawMaxX = max32(trcx + rTop, brcx + rBot) + 1;
  const int32_t rawMinY = min32(tlcy - rTop, trcy - rTop) - 1;
  const int32_t rawMaxY = max32(blcy + rBot, brcy + rBot) + 1;

  const int32_t x0 = max32(0, rawMinX);
  const int32_t y0 = max32(0, rawMinY);
  const int32_t x1 = min32(static_cast<int32_t>(OledPartialUpdater::SCREEN_WIDTH) - 1, rawMaxX);
  const int32_t y1 = min32(static_cast<int32_t>(OledPartialUpdater::SCREEN_HEIGHT) - 1, rawMaxY);

  if (x0 > x1 || y0 > y1) {
    return empty;
  }

  OledPixelRect rect;
  rect.x0 = static_cast<int16_t>(x0);
  rect.y0 = static_cast<int16_t>(y0);
  rect.x1 = static_cast<int16_t>(x1);
  rect.y1 = static_cast<int16_t>(y1);
  rect.valid = true;
  return rect;
}

OledTileRect PixelsToOledTileRect(const OledPixelRect& px) {
  if (!px.valid || px.x0 > px.x1 || px.y0 > px.y1) {
    return OledTileRect{};
  }
  const int32_t x0 = max32(0, px.x0);
  const int32_t y0 = max32(0, px.y0);
  const int32_t x1 = min32(static_cast<int32_t>(OledPartialUpdater::SCREEN_WIDTH) - 1, px.x1);
  const int32_t y1 = min32(static_cast<int32_t>(OledPartialUpdater::SCREEN_HEIGHT) - 1, px.y1);
  if (x0 > x1 || y0 > y1) {
    return OledTileRect{};
  }

  const uint8_t tx = static_cast<uint8_t>(x0 / OledPartialUpdater::TILE_SIZE);
  const uint8_t ty = static_cast<uint8_t>(y0 / OledPartialUpdater::TILE_SIZE);
  const uint8_t txEnd = static_cast<uint8_t>(x1 / OledPartialUpdater::TILE_SIZE);
  const uint8_t tyEnd = static_cast<uint8_t>(y1 / OledPartialUpdater::TILE_SIZE);

  OledTileRect tile;
  tile.tx = tx;
  tile.ty = ty;
  tile.tw = static_cast<uint8_t>(txEnd - tx + 1);
  tile.th = static_cast<uint8_t>(tyEnd - ty + 1);
  return tile;
}

OledTileRect UnionOledTileRect(const OledTileRect& a, const OledTileRect& b) {
  if (a.isEmpty()) return b;
  if (b.isEmpty()) return a;

  const uint8_t tx0 = (a.tx < b.tx) ? a.tx : b.tx;
  const uint8_t ty0 = (a.ty < b.ty) ? a.ty : b.ty;
  const uint8_t aRight = static_cast<uint8_t>(a.tx + a.tw);
  const uint8_t bRight = static_cast<uint8_t>(b.tx + b.tw);
  const uint8_t tx1 = (aRight > bRight) ? aRight : bRight;
  const uint8_t aBot = static_cast<uint8_t>(a.ty + a.th);
  const uint8_t bBot = static_cast<uint8_t>(b.ty + b.th);
  const uint8_t ty1 = (aBot > bBot) ? aBot : bBot;

  OledTileRect out;
  out.tx = tx0;
  out.ty = ty0;
  out.tw = static_cast<uint8_t>(tx1 - tx0);
  out.th = static_cast<uint8_t>(ty1 - ty0);
  return out;
}

OledPartialUpdater::OledPartialUpdater() {
  memset(lastSentBuffer_, 0, sizeof(lastSentBuffer_));
  synced_ = false;
}

void OledPartialUpdater::Invalidate() {
  synced_ = false;
}

void OledPartialUpdater::CommitSentFrame(const uint8_t* currBuffer) {
  if (!currBuffer) return;
  memcpy(lastSentBuffer_, currBuffer, FRAME_BYTES);
  synced_ = true;
}

uint16_t OledPartialUpdater::EstimateTileRectWireBytes(const OledTileRect& rect) {
  if (!rect.isWithinDisplay(TILE_COLS, TILE_ROWS)) {
    return 0;
  }
  const uint16_t dataBytesPerRow = static_cast<uint16_t>(rect.tw) * TILE_SIZE;
  // u8x8_cad_ssd13xx_fast_i2c chunks SEND_DATA into <=24-byte I2C packets, each adding 2 bytes (addr + 0x40),
  // preceded by 9 overhead bytes for page/column setup per tile row.
  const uint16_t dataPacketsPerRow = static_cast<uint16_t>((dataBytesPerRow + 23U) / 24U);
  const uint16_t perRowWireBytes = 9U + dataBytesPerRow + (dataPacketsPerRow * 2U);
  return static_cast<uint16_t>(rect.th) * perRowWireBytes;
}

OledPartialUpdater::UpdatePlan OledPartialUpdater::PlanNextFrame(const uint8_t* currBuffer) const {
  UpdatePlan plan;
  if (!currBuffer || !synced_) {
    plan.action = Action::FullBuffer;
    plan.rectCount = 1;
    plan.rects[0] = OledTileRect{0, 0, TILE_COLS, TILE_ROWS};
    plan.dirtyTileCount = TILE_COLS * TILE_ROWS;
    plan.estimatedWireBytes = FULL_SEND_WIRE_BYTES;
    return plan;
  }

  uint16_t rowMask[TILE_ROWS] = {};
  uint16_t dirtyTiles = 0;

  for (uint8_t ty = 0; ty < TILE_ROWS; ++ty) {
    const size_t rowOffset = static_cast<size_t>(ty) * SCREEN_WIDTH;
    uint16_t mask = 0;
    for (uint8_t tx = 0; tx < TILE_COLS; ++tx) {
      const size_t tileOffset = rowOffset + static_cast<size_t>(tx) * TILE_SIZE;
      if (memcmp(currBuffer + tileOffset, lastSentBuffer_ + tileOffset, TILE_SIZE) != 0) {
        mask |= static_cast<uint16_t>(1U << tx);
        dirtyTiles++;
      }
    }
    rowMask[ty] = mask;
  }

  plan.dirtyTileCount = dirtyTiles;
  if (dirtyTiles == 0) {
    plan.action = Action::SkipNoChange;
    plan.rectCount = 0;
    plan.estimatedWireBytes = 0;
    return plan;
  }

  // Convert dirty masks per row into horizontal runs (bridging single-tile clean gaps because
  // an 8-byte bridged tile costs fewer wire bytes than starting a new SH1106 column setup),
  // and coalesce adjacent rows sharing identical (tx, tw) runs.
  OledTileRect rowRuns[TILE_ROWS][TILE_COLS] = {};
  uint8_t rowRunCount[TILE_ROWS] = {};

  for (uint8_t ty = 0; ty < TILE_ROWS; ++ty) {
    uint16_t mask = rowMask[ty];
    if (mask == 0) continue;

    // Bridge 1-tile clean gaps (`1 0 1` -> `1 1 1`) to avoid extra page/col overhead.
    mask |= static_cast<uint16_t>((mask & (mask >> 2)) << 1);

    uint8_t tx = 0;
    while (tx < TILE_COLS) {
      if ((mask & static_cast<uint16_t>(1U << tx)) == 0) {
        tx++;
        continue;
      }
      const uint8_t startTx = tx;
      while (tx < TILE_COLS && (mask & static_cast<uint16_t>(1U << tx)) != 0) {
        tx++;
      }
      rowRuns[ty][rowRunCount[ty]++] =
        OledTileRect{startTx, ty, static_cast<uint8_t>(tx - startTx), 1};
    }
  }

  bool used[TILE_ROWS][TILE_COLS] = {};
  uint16_t totalWire = 0;

  for (uint8_t ty = 0; ty < TILE_ROWS; ++ty) {
    for (uint8_t r = 0; r < rowRunCount[ty]; ++r) {
      if (used[ty][r]) continue;
      OledTileRect rect = rowRuns[ty][r];
      used[ty][r] = true;

      for (uint8_t nextTy = static_cast<uint8_t>(ty + 1); nextTy < TILE_ROWS; ++nextTy) {
        bool mergedNextRow = false;
        for (uint8_t nr = 0; nr < rowRunCount[nextTy]; ++nr) {
          if (!used[nextTy][nr] &&
              rowRuns[nextTy][nr].tx == rect.tx &&
              rowRuns[nextTy][nr].tw == rect.tw) {
            used[nextTy][nr] = true;
            rect.th++;
            mergedNextRow = true;
            break;
          }
        }
        if (!mergedNextRow) break;
      }

      if (plan.rectCount >= UpdatePlan::MAX_RECTS) {
        plan.action = Action::FullBuffer;
        plan.rectCount = 1;
        plan.rects[0] = OledTileRect{0, 0, TILE_COLS, TILE_ROWS};
        plan.estimatedWireBytes = FULL_SEND_WIRE_BYTES;
        return plan;
      }

      totalWire = static_cast<uint16_t>(totalWire + EstimateTileRectWireBytes(rect));
      plan.rects[plan.rectCount++] = rect;
    }
  }

  if (totalWire >= PARTIAL_FALLBACK_WIRE_BYTES) {
    plan.action = Action::FullBuffer;
    plan.rectCount = 1;
    plan.rects[0] = OledTileRect{0, 0, TILE_COLS, TILE_ROWS};
    plan.estimatedWireBytes = FULL_SEND_WIRE_BYTES;
    return plan;
  }

  plan.action = Action::PartialRects;
  plan.estimatedWireBytes = totalWire;
  return plan;
}
