#include <cassert>
#include <cstdio>
#include <cstring>
#include <vector>

#include "OledPartialUpdater.h"

namespace {

// Helper to draw an axis-aligned pixel box into a U8g2 128x64 vertical_top_lsb 1024-byte buffer.
static void setPixel(uint8_t buf[1024], int x, int y, bool on = true) {
  if (x < 0 || x >= 128 || y < 0 || y >= 64) return;
  const size_t idx = static_cast<size_t>(y / 8) * 128U + static_cast<size_t>(x);
  const uint8_t bit = static_cast<uint8_t>(1U << (y & 7));
  if (on) {
    buf[idx] |= bit;
  } else {
    buf[idx] &= static_cast<uint8_t>(~bit);
  }
}

static void drawRect(uint8_t buf[1024], int x0, int y0, int x1, int y1) {
  for (int y = y0; y <= y1; ++y) {
    for (int x = x0; x <= x1; ++x) {
      setPixel(buf, x, y, true);
    }
  }
}

// Simulate SH1106 controller GDDRAM receiving updateDisplayArea(tx, ty, tw, th) or sendBuffer().
struct MockSh1106Display {
  uint8_t gddram[1024] = {};
  uint32_t fullTransfers = 0;
  uint32_t partialCalls = 0;
  uint32_t skippedFrames = 0;
  uint64_t totalWireBytes = 0;

  void writeArbitraryMenuText(const uint8_t pattern) {
    memset(gddram, pattern, sizeof(gddram));
  }

  void applyPlan(const OledPartialUpdater::UpdatePlan& plan, const uint8_t currBuf[1024]) {
    if (plan.action == OledPartialUpdater::Action::SkipNoChange) {
      assert(plan.rectCount == 0);
      assert(plan.estimatedWireBytes == 0);
      skippedFrames++;
      return;
    }

    if (plan.action == OledPartialUpdater::Action::FullBuffer) {
      memcpy(gddram, currBuf, 1024);
      fullTransfers++;
      totalWireBytes += OledPartialUpdater::FULL_SEND_WIRE_BYTES;
      return;
    }

    assert(plan.rectCount > 0);
    for (uint8_t i = 0; i < plan.rectCount; ++i) {
      const OledTileRect& r = plan.rects[i];
      assert(r.isWithinDisplay(16, 8));
      for (uint8_t row = 0; row < r.th; ++row) {
        const uint8_t page = static_cast<uint8_t>(r.ty + row);
        const size_t offset = static_cast<size_t>(page) * 128U + static_cast<size_t>(r.tx) * 8U;
        const size_t bytes = static_cast<size_t>(r.tw) * 8U;
        memcpy(gddram + offset, currBuf + offset, bytes);
      }
      partialCalls++;
    }
    totalWireBytes += plan.estimatedWireBytes;
  }
};

static void testEyePixelAndTileBounds() {
  // Normal 40x40 centered LeftEye at (40, 32)
  EyeBoundsInput normalLeft;
  normalLeft.centerX = 40;
  normalLeft.centerY = 32;
  normalLeft.width = 40;
  normalLeft.height = 40;
  normalLeft.radiusTop = 8;
  normalLeft.radiusBottom = 8;

  const OledPixelRect pxL = ComputeEyePixelBounds(normalLeft);
  assert(pxL.valid);
  assert(pxL.x0 == 19 && pxL.x1 == 61);
  assert(pxL.y0 == 11 && pxL.y1 == 53);

  const OledTileRect tileL = PixelsToOledTileRect(pxL);
  // x: 19/8=2 .. 61/8=7 -> tx=2, tw=6; y: 11/8=1 .. 53/8=6 -> ty=1, th=6
  assert(tileL.isWithinDisplay(16, 8));
  assert(tileL.tx == 2 && tileL.tw == 6 && tileL.ty == 1 && tileL.th == 6);

  // Moved right +16px (e.g. saccade) -> old U new union must span both
  EyeBoundsInput movedLeft = normalLeft;
  movedLeft.offsetX = 16;
  const OledTileRect tileLMoved = PixelsToOledTileRect(ComputeEyePixelBounds(movedLeft));
  assert(tileLMoved.tx == 4 && tileLMoved.tw == 6);
  const OledTileRect unionL = UnionOledTileRect(tileL, tileLMoved);
  assert(unionL.tx == 2 && unionL.tw == 8 && unionL.ty == 1 && unionL.th == 6);

  // Blink wide case (BlinkWidth=60, BlinkHeight=2) clipped near boundaries when offset left
  EyeBoundsInput blinkOffLeft;
  blinkOffLeft.centerX = 40;
  blinkOffLeft.centerY = 32;
  blinkOffLeft.offsetX = -15;
  blinkOffLeft.width = 60;
  blinkOffLeft.height = 2;
  const OledPixelRect pxClip = ComputeEyePixelBounds(blinkOffLeft);
  assert(pxClip.valid);
  assert(pxClip.x0 == 0);
  assert(pxClip.x1 == 56);
  const OledTileRect tileClip = PixelsToOledTileRect(pxClip);
  assert(tileClip.tx == 0 && tileClip.tw == 8 && tileClip.isWithinDisplay(16, 8));

  // Completely offscreen eye -> empty invalid bounds (zero width/height tile rect)
  EyeBoundsInput offscreen = normalLeft;
  offscreen.offsetX = 200;
  const OledPixelRect pxOff = ComputeEyePixelBounds(offscreen);
  assert(!pxOff.valid);
  const OledTileRect tileOff = PixelsToOledTileRect(pxOff);
  assert(tileOff.isEmpty());
  assert(UnionOledTileRect(tileOff, tileL) == tileL);
  assert(UnionOledTileRect(tileL, tileOff) == tileL);

  // Sloped Furious eye stays strictly clipped within display bounds
  EyeBoundsInput furious;
  furious.centerX = 88;
  furious.centerY = 32;
  furious.offsetX = 15;
  furious.offsetY = -20;
  furious.width = 40;
  furious.height = 30;
  furious.slopeTop = 0.4f;
  furious.radiusTop = 2;
  furious.radiusBottom = 8;
  const OledPixelRect pxFurious = ComputeEyePixelBounds(furious);
  assert(pxFurious.valid && pxFurious.x0 >= 0 && pxFurious.y0 >= 0 && pxFurious.x1 <= 127 && pxFurious.y1 <= 63);
  const OledTileRect tileFurious = PixelsToOledTileRect(pxFurious);
  assert(tileFurious.isWithinDisplay(16, 8));

  std::printf("[PASS] eye pixel bounds, clipping, tile conversion & old/new union\n");
}

static void testInitialFullUnchangedSkipAndClearedPixels() {
  OledPartialUpdater updater;
  MockSh1106Display disp;
  uint8_t frame[1024] = {};

  // Frame 1: Initial unsynced state must use FullBuffer even if frame is blank or partial
  drawRect(frame, 20, 12, 59, 51);  // Left eye (tx=2..7, ty=1..6)
  drawRect(frame, 68, 12, 107, 51); // Right eye (tx=8..13, ty=1..6)
  assert(!updater.IsSynced());
  auto p1 = updater.PlanNextFrame(frame);
  assert(p1.action == OledPartialUpdater::Action::FullBuffer);
  disp.applyPlan(p1, frame);
  updater.CommitSentFrame(frame);
  assert(updater.IsSynced());
  assert(memcmp(disp.gddram, frame, 1024) == 0);

  // Frame 2: Identical buffer must be skipped (0 bytes)
  auto p2 = updater.PlanNextFrame(frame);
  assert(p2.action == OledPartialUpdater::Action::SkipNoChange);
  assert(p2.dirtyTileCount == 0);
  assert(p2.estimatedWireBytes == 0);
  disp.applyPlan(p2, frame);
  assert(disp.skippedFrames == 1);

  // Frame 3: Shift eyes right by 8 px; ensure old pixels at x=20..27 & x=68..75 are CLEARED cleanly
  uint8_t frameMoved[1024] = {};
  drawRect(frameMoved, 28, 12, 62, 51);  // Left shifted right (old left edge x=20..27 cleared!)
  drawRect(frameMoved, 76, 12, 115, 51); // Right shifted right (old left edge x=68..75 cleared, x=108..115 drawn!)

  auto p3 = updater.PlanNextFrame(frameMoved);
  assert(p3.action == OledPartialUpdater::Action::PartialRects);
  assert(p3.estimatedWireBytes < OledPartialUpdater::FULL_SEND_WIRE_BYTES);
  disp.applyPlan(p3, frameMoved);
  updater.CommitSentFrame(frameMoved);

  // Critical stale-pixel assertion: mock SH1106 hardware GDDRAM must equal frameMoved bit-for-bit!
  assert(memcmp(disp.gddram, frameMoved, 1024) == 0);

  // Verify old left column x=20 (tx=2) is strictly 0 everywhere
  for (uint8_t ty = 0; ty < 8; ++ty) {
    assert(disp.gddram[ty * 128 + 20] == 0);
  }

  std::printf("[PASS] initial full sync, unchanged skip & cleared-pixel correctness\n");
}

static void testSeparatedEyesGapCoalescingAndEdgeTiles() {
  OledPartialUpdater updater;
  MockSh1106Display disp;
  uint8_t frameA[1024] = {};
  drawRect(frameA, 24, 12, 55, 51);  // Left eye tx=3..6 (4 tiles; gap at tx=7..9!)
  drawRect(frameA, 80, 12, 111, 51); // Right eye tx=10..13 (4 tiles)
  disp.applyPlan(updater.PlanNextFrame(frameA), frameA);
  updater.CommitSentFrame(frameA);

  // Shrink both eyes at top & bottom rows by 4 pixels cleanly (gap between Left and Right is 3 tiles -> keep split!)
  uint8_t frameB[1024] = {};
  drawRect(frameB, 24, 16, 55, 47);
  drawRect(frameB, 80, 16, 111, 47);

  auto plan = updater.PlanNextFrame(frameB);
  assert(plan.action == OledPartialUpdater::Action::PartialRects);
  // Center solid rows ty=2..5 did NOT change, and gap tiles tx=7..9 did NOT change!
  assert(plan.dirtyTileCount == 16); // Left 4 tiles + Right 4 tiles on top ty=1 and bottom ty=6 = 16 tiles!
  assert(plan.rectCount == 4);       // 2 separated horizontal segments x 2 non-adjacent rows (ty=1, ty=6)
  assert((plan.rects[0] == OledTileRect{3, 1, 4, 1}));
  assert((plan.rects[1] == OledTileRect{10, 1, 4, 1}));
  assert((plan.rects[2] == OledTileRect{3, 6, 4, 1}));
  assert((plan.rects[3] == OledTileRect{10, 6, 4, 1}));
  disp.applyPlan(plan, frameB);
  updater.CommitSentFrame(frameB);
  assert(memcmp(disp.gddram, frameB, 1024) == 0);

  // Test 1-tile clean gap bridging (`tx=2` and `tx=4` dirty on same row -> coalesced into single `tx=2, tw=3`)
  uint8_t frameC[1024] = {};
  memcpy(frameC, frameB, 1024);
  setPixel(frameC, 16, 0, true); // tx=2, ty=0
  setPixel(frameC, 32, 0, true); // tx=4, ty=0 (gap tx=3 is 1 tile -> should merge)
  auto planGap1 = updater.PlanNextFrame(frameC);
  assert(planGap1.action == OledPartialUpdater::Action::PartialRects);
  assert(planGap1.rectCount == 1);
  assert(planGap1.rects[0].tx == 2 && planGap1.rects[0].ty == 0 && planGap1.rects[0].tw == 3);
  disp.applyPlan(planGap1, frameC);
  updater.CommitSentFrame(frameC);
  assert(memcmp(disp.gddram, frameC, 1024) == 0);

  // Test multi-row vertical merge (`th > 1`) when consecutive rows share exact (tx, tw)
  uint8_t frameVert[1024] = {};
  memcpy(frameVert, frameC, 1024);
  setPixel(frameVert, 8, 8, true);   // tx=1, ty=1
  setPixel(frameVert, 8, 16, true);  // tx=1, ty=2
  setPixel(frameVert, 8, 24, true);  // tx=1, ty=3
  auto planVert = updater.PlanNextFrame(frameVert);
  assert(planVert.action == OledPartialUpdater::Action::PartialRects);
  assert(planVert.rectCount == 1);
  assert((planVert.rects[0] == OledTileRect{1, 1, 1, 3}));
  disp.applyPlan(planVert, frameVert);
  updater.CommitSentFrame(frameVert);
  assert(memcmp(disp.gddram, frameVert, 1024) == 0);

  // Edge boundary tiles tx=0, ty=0 and tx=15, ty=7
  uint8_t frameEdge[1024] = {};
  memcpy(frameEdge, frameVert, 1024);
  setPixel(frameEdge, 0, 0, true);
  setPixel(frameEdge, 127, 63, true);
  auto planEdge = updater.PlanNextFrame(frameEdge);
  assert(planEdge.action == OledPartialUpdater::Action::PartialRects);
  disp.applyPlan(planEdge, frameEdge);
  updater.CommitSentFrame(frameEdge);
  assert(memcmp(disp.gddram, frameEdge, 1024) == 0);

  std::printf("[PASS] separated eye splits, 1-tile gap bridging, edge tiles & bit-exact GDDRAM\n");
}

static void testFullBufferFallbackAndInvalidation() {
  OledPartialUpdater updater;
  MockSh1106Display disp;
  uint8_t base[1024] = {};
  disp.applyPlan(updater.PlanNextFrame(base), base);
  updater.CommitSentFrame(base);

  // Heavy screen-wide change -> must fall back to a single FullBuffer transfer cleanly
  uint8_t noisy[1024] = {};
  memset(noisy, 0xAA, sizeof(noisy));
  auto planHeavy = updater.PlanNextFrame(noisy);
  assert(planHeavy.action == OledPartialUpdater::Action::FullBuffer);
  assert(planHeavy.rectCount == 1);
  disp.applyPlan(planHeavy, noisy);
  updater.CommitSentFrame(noisy);
  assert(memcmp(disp.gddram, noisy, 1024) == 0);

  // Simulate Menu / CloudSync / Video writing directly over OLED hardware outside Face, calling Invalidate()
  disp.writeArbitraryMenuText(0x55);
  updater.Invalidate();
  assert(!updater.IsSynced());

  // Next Face frame MUST perform FullBuffer even if buffer matches old eye buffer, wiping menu text!
  uint8_t eyeFrame[1024] = {};
  drawRect(eyeFrame, 20, 12, 59, 51);
  drawRect(eyeFrame, 68, 12, 107, 51);
  auto planRecover = updater.PlanNextFrame(eyeFrame);
  assert(planRecover.action == OledPartialUpdater::Action::FullBuffer);
  disp.applyPlan(planRecover, eyeFrame);
  updater.CommitSentFrame(eyeFrame);
  assert(memcmp(disp.gddram, eyeFrame, 1024) == 0);

  // If Face itself draws identical frame as pre-menu, Commit followed by identical frame skips again
  auto planAfter = updater.PlanNextFrame(eyeFrame);
  assert(planAfter.action == OledPartialUpdater::Action::SkipNoChange);

  std::printf("[PASS] heavy-change full fallback & menu/video transition invalidation\n");
}

static void testRealisticEyeAnimationTimeline() {
  OledPartialUpdater updater;
  MockSh1106Display disp;

  // Simulate realistic 30-frame sequence:
  // Frame 0: Normal initial eyes (full flush)
  // Frames 1..9: Idle breathing / micro-pause (half identical, half small height delta)
  // Frames 10..19: Blink close + open
  // Frames 20..29: Left/Right gaze saccade
  const int baseLeftX0 = 20, baseRightX0 = 68;
  uint32_t baselineFullWireBytes = 0;

  for (int f = 0; f < 30; ++f) {
    uint8_t buf[1024] = {};
    int h = 40;
    int w = 40;
    int dx = 0;
    if (f >= 1 && f <= 9) {
      // Slow breathing step only every 3rd frame
      h = (f < 4) ? 40 : (f < 7 ? 38 : 40);
    } else if (f >= 10 && f <= 19) {
      // Blink closing (10..14) then opening (15..19)
      const int step = (f <= 14) ? (f - 10) : (19 - f);
      h = 40 - step * 8;
      w = 40 + step * 4;
    } else if (f >= 20 && f <= 29) {
      const int step = (f <= 24) ? (f - 20) : (29 - f);
      dx = step * 3;
    }

    const int y0 = 32 - h / 2;
    const int y1 = y0 + h - 1;
    const int lx0 = baseLeftX0 + dx - (w - 40) / 2;
    const int rx0 = baseRightX0 + dx - (w - 40) / 2;
    drawRect(buf, lx0, y0, lx0 + w - 1, y1);
    drawRect(buf, rx0, y0, rx0 + w - 1, y1);

    auto plan = updater.PlanNextFrame(buf);
    disp.applyPlan(plan, buf);
    updater.CommitSentFrame(buf);
    assert(memcmp(disp.gddram, buf, 1024) == 0);
    baselineFullWireBytes += OledPartialUpdater::FULL_SEND_WIRE_BYTES;
  }

  std::printf("[INFO] 30-frame sim: baseline=%u B, actual=%lu B (full=%u, partialCalls=%u, skipped=%u)\n",
              baselineFullWireBytes,
              static_cast<unsigned long>(disp.totalWireBytes),
              disp.fullTransfers,
              disp.partialCalls,
              disp.skippedFrames);
  assert(disp.fullTransfers == 1);
  assert(disp.skippedFrames >= 5);
  assert(disp.totalWireBytes < baselineFullWireBytes / 3);
  std::printf("[PASS] 30-frame eye animation & blink simulation bit-exact\n");
}

} // namespace

int main() {
  testEyePixelAndTileBounds();
  testInitialFullUnchangedSkipAndClearedPixels();
  testSeparatedEyesGapCoalescingAndEdgeTiles();
  testFullBufferFallbackAndInvalidation();
  testRealisticEyeAnimationTimeline();
  std::printf("ALL_OLED_PARTIAL_UPDATER_TESTS_PASSED (5 suites)\n");
  return 0;
}
