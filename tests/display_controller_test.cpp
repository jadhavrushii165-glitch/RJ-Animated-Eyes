#include <cassert>
#include <cstdio>
#include <cstring>
#include <string>

#include "../RJ_Animated_Eyes/DisplayController.h"

using namespace rj_display;

namespace {

static DisplaySyncPayload makeBasePayload() {
  DisplaySyncPayload p{};
  p.hasServerTime = true;
  snprintf(p.serverTimeIso, sizeof(p.serverTimeIso), "2026-12-10T10:00:00Z");
  return p;
}

static CelebrationItem makeCelebration(
  uint32_t id,
  const char* name,
  const char* isoDate,
  CelebrationType type,
  bool repeatYearly,
  bool enabled = true
) {
  CelebrationItem c{};
  c.id = id;
  c.type = type;
  c.repeatYearly = repeatYearly;
  c.enabled = enabled;
  sanitizeAsciiText(name, c.name, sizeof(c.name));
  assert(parseIsoDate(isoDate, c.date));
  return c;
}

static void testIstTimeConversionAndAsciiSanitization() {
  CalendarDate date{};
  uint8_t h = 0, m = 0, s = 0;

  // 2026-12-10T18:29:59Z -> 2026-12-10 23:59:59 IST
  assert(epochToIstDateTime(1796927399LL, date, h, m, s));
  assert(date.year == 2026 && date.month == 12 && date.day == 10);
  assert(h == 23 && m == 59 && s == 59);

  // 2026-12-10T18:30:00Z -> 2026-12-11 00:00:00 IST (rollover to next IST day)
  assert(epochToIstDateTime(1796927400LL, date, h, m, s));
  assert(date.year == 2026 && date.month == 12 && date.day == 11);
  assert(h == 0 && m == 0 && s == 0);

  // 2024-02-29T12:00:00Z (1709208000) -> leap day preserved in IST (17:30:00)
  assert(epochToIstDateTime(1709208000LL, date, h, m, s));
  assert(date.year == 2024 && date.month == 2 && date.day == 29);
  assert(h == 17 && m == 30 && s == 0);

  // Non-ASCII & control-character sanitization
  char clean[64];
  sanitizeAsciiText("  Hello\r\n\t\xF0\x9F\x8E\x89  World!  ", clean, sizeof(clean));
  assert(strcmp(clean, "Hello World!") == 0);

  WrappedLines wrapped{};
  wrapTextLines("Team meeting at 4:30 PM in Room B please bring the OLED prototype!", 21, wrapped);
  assert(wrapped.count >= 3);
  for (uint8_t i = 0; i < wrapped.count; ++i) {
    assert(strlen(wrapped.lines[i]) <= 21);
  }

  // Adversarial 40-char celebration names wrap into <= 3 lines at both 20 and 21 cols
  // without dropping characters (rendered completely by 5x8 compact fallback).
  const char* longNames[2] = {
    "AAA BBBBBBBBBBBBBBBBBB CCCCCCCCCCCCCCCCC",
    "AAAAAAAAAA BBBBBBBBBB CCCCCCCCCC DDDDDDD"
  };
  for (int idx = 0; idx < 2; ++idx) {
    WrappedLines w20{}, w21{};
    wrapTextLines(longNames[idx], 20, w20);
    wrapTextLines(longNames[idx], OLED_WRAP_MAX_COLS, w21);
    assert(w20.count >= 1 && w20.count <= 3);
    assert(w21.count >= 1 && w21.count <= 3);
    std::string rebuilt;
    for (uint8_t r = 0; r < w21.count; ++r) {
      if (r > 0) rebuilt += ' ';
      rebuilt += w21.lines[r];
    }
    assert(rebuilt == longNames[idx]);
  }

  std::printf("[PASS] IST date conversion, leap-day, ASCII sanitization & wrapping\n");
}

static void testSafeJsonParsingAndNvsBounds() {
  const char* validJson =
    "{"
    "  \"ok\": true,"
    "  \"device_id\": \"rj-living-room\","
    "  \"server_time_iso\": \"2026-12-10T10:15:00Z\","
    "  \"extra_ignored\": { \"nested\": [1, 2, true, null, \"x\"] },"
    "  \"message\": {"
    "    \"enabled\": true,"
    "    \"text\": \"Happy\\nHolidays!\\u0020See\\u2764 you at 7 PM\","
    "    \"updated_at\": \"2026-12-10T10:14:00Z\""
    "  },"
    "  \"celebrations\": ["
    "    { \"id\": 12, \"name\": \"Mom Birthday\", \"date\": \"1990-12-10\", \"type\": \"birthday\", \"enabled\": true, \"repeat_yearly\": true },"
    "    { \"id\": 99, \"name\": \"Disabled\", \"date\": \"2026-12-10\", \"type\": \"custom\", \"enabled\": false, \"repeat_yearly\": false },"
    "    { \"id\": 15, \"name\": \"Bad Date\", \"date\": \"2026-02-29\", \"type\": \"festival\", \"enabled\": true, \"repeat_yearly\": true },"
    "    { \"id\": 18, \"name\": \"Launch\", \"date\": \"2026-12-10\", \"type\": \"custom\", \"enabled\": true, \"repeat_yearly\": false }"
    "  ]"
    "}";

  DisplaySyncPayload parsed{};
  assert(parseDisplaySyncJson(validJson, strlen(validJson), parsed));
  assert(parsed.hasServerTime);
  assert(strcmp(parsed.serverTimeIso, "2026-12-10T10:15:00Z") == 0);
  assert(parsed.message.enabled);
  assert(strcmp(parsed.message.text, "Happy Holidays! See you at 7 PM") == 0);
  assert(strcmp(parsed.message.updatedAt, "2026-12-10T10:14:00Z") == 0);
  assert(parsed.celebrationCount == 2);
  assert(parsed.celebrations[0].id == 12);
  assert(parsed.celebrations[0].type == CelebrationType::Birthday);
  assert(parsed.celebrations[0].repeatYearly == true);
  assert(parsed.celebrations[1].id == 18);
  assert(parsed.celebrations[1].type == CelebrationType::Custom);
  assert(parsed.celebrations[1].repeatYearly == false);

  // Disabled message drops text safely
  const char* disabledMsgJson =
    "{\"ok\":true,\"message\":{\"enabled\":false,\"text\":\"Hidden\",\"updated_at\":null},\"celebrations\":[]}";
  assert(parseDisplaySyncJson(disabledMsgJson, strlen(disabledMsgJson), parsed));
  assert(!parsed.message.enabled);
  assert(parsed.message.text[0] == '\0');
  assert(parsed.celebrationCount == 0);

  // Enforce max 20 celebrations bound and malformed/oversized rejections
  std::string bigCelebrations = "{\"ok\":true,\"message\":{\"enabled\":false,\"text\":\"\",\"updated_at\":null},\"celebrations\":[";
  for (int i = 1; i <= 25; ++i) {
    if (i > 1) bigCelebrations += ",";
    bigCelebrations += "{\"id\":" + std::to_string(i) + ",\"name\":\"Ev" + std::to_string(i) +
                       "\",\"date\":\"2026-12-10\",\"type\":\"festival\",\"enabled\":true,\"repeat_yearly\":true}";
  }
  bigCelebrations += "]}";
  assert(bigCelebrations.size() <= MAX_DISPLAY_SYNC_RESPONSE_BYTES);
  assert(parseDisplaySyncJson(bigCelebrations.c_str(), bigCelebrations.size(), parsed));
  assert(parsed.celebrationCount == MAX_CELEBRATIONS);

  const char* badJson = "{\"ok\":false}";
  assert(!parseDisplaySyncJson(badJson, strlen(badJson), parsed));
  const char* truncatedJson = "{\"ok\":true,\"message\":{\"enabled\":true";
  assert(!parseDisplaySyncJson(truncatedJson, strlen(truncatedJson), parsed));
  std::string overMax(MAX_DISPLAY_SYNC_RESPONSE_BYTES + 1, ' ');
  assert(!parseDisplaySyncJson(overMax.c_str(), overMax.size(), parsed));

  // Bounded NVS structs & corruption rejection
  DisplayNvsCache corruptCache{};
  corruptCache.magic = 0xDEADBEEFUL;
  DisplayController ctl;
  ctl.loadFromNvs(corruptCache, nullptr);
  assert(ctl.totalCelebrationCount() == 0);
  assert(!ctl.message().enabled);

  std::printf("[PASS] Safe JSON parsing & bounded NVS validation\n");
}

static void testAnnualAndOneTimeMatchingAndAllDayPersistence() {
  DisplayController ctl;
  DisplaySyncPayload p = makeBasePayload();
  p.celebrationCount = 3;
  p.celebrations[0] = makeCelebration(1, "Mom Birthday", "1990-12-10", CelebrationType::Birthday, true);
  p.celebrations[1] = makeCelebration(2, "Exact Launch", "2026-12-10", CelebrationType::Custom, false);
  p.celebrations[2] = makeCelebration(3, "Past One-Time", "2025-12-10", CelebrationType::Custom, false);

  const CalendarDate dec10{2026, 12, 10};
  const CalendarDate dec10NextYear{2027, 12, 10};
  const CalendarDate dec11{2026, 12, 11};
  const int64_t epochDec10 = 1796890000LL;

  ctl.applySyncPayload(p, true, dec10, epochDec10, 1000);
  assert(ctl.matchingCelebrationCount() == 2); // Mom Birthday + Exact Launch
  assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);

  // Must NOT auto-dismiss after 15s, 2m, or hours while date remains 2026-12-10
  ctl.update(true, dec10, epochDec10 + 16, 17000);
  assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);
  ctl.update(true, dec10, epochDec10 + 7200, 7201000);
  assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);

  // Deterministic rotation cycles between both matching celebrations without losing either
  uint8_t idx0 = 99, idx1 = 99;
  const CelebrationItem* first = ctl.activeCelebration(1000, &idx0);
  const CelebrationItem* second = ctl.activeCelebration(1000 + CELEBRATION_ROTATE_MS, &idx1);
  assert(first != nullptr && second != nullptr);
  assert(first->id == 1 && idx0 == 0);
  assert(second->id == 2 && idx1 == 1);

  // Date rolls over -> neither matches on Dec 11
  ctl.update(true, dec11, epochDec10 + 86400, 10000000);
  assert(ctl.matchingCelebrationCount() == 0);
  assert(ctl.resolveForegroundMode() == ForegroundMode::Eyes);

  // Next year Dec 10 -> annual matches again, one-time does NOT
  ctl.update(true, dec10NextYear, epochDec10 + 365LL * 86400LL, 20000000);
  assert(ctl.matchingCelebrationCount() == 1);
  assert(ctl.activeCelebration(20000000)->id == 1);

  // Leap-day annual matches Feb 29 2024 and Feb 29 2028, NOT Feb 28 2026
  DisplaySyncPayload leapP = makeBasePayload();
  leapP.celebrationCount = 1;
  leapP.celebrations[0] = makeCelebration(7, "Leap Day", "2024-02-29", CelebrationType::Birthday, true);
  ctl.applySyncPayload(leapP, true, {2026, 2, 28}, 1772250000LL, 30000000);
  assert(ctl.matchingCelebrationCount() == 0);
  ctl.update(true, {2028, 2, 29}, 1835430000LL, 30001000);
  assert(ctl.matchingCelebrationCount() == 1);

  std::printf("[PASS] Annual & one-time matching, multi-event rotation, leap-day & rollover\n");
}

static void testTripleTapFiveMinuteDismissalAndRebootPersistence() {
  DisplayController ctl;
  DisplaySyncPayload p = makeBasePayload();
  p.celebrationCount = 1;
  p.celebrations[0] = makeCelebration(5, "Festival Day", "2026-12-10", CelebrationType::Festival, true);

  const CalendarDate today{2026, 12, 10};
  const int64_t t0Epoch = 1796890000LL;
  uint32_t now = 1000;

  ctl.applySyncPayload(p, true, today, t0Epoch, now);
  assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);

  // Single tap -> ignored
  assert(!ctl.handleCelebrationShortTap(now + 100, true, today, t0Epoch));
  assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);

  // Double tap then pause > 700ms -> reset cleanly, NEVER dismisses
  ctl.handleCelebrationShortTap(now + 1000, true, today, t0Epoch + 1);
  assert(!ctl.handleCelebrationShortTap(now + 1250, true, today, t0Epoch + 1));
  ctl.update(true, today, t0Epoch + 2, now + 2100);
  assert(ctl.pendingTapCount() == 0);
  assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);

  // Three quick taps -> triggers 5-minute dismissal!
  assert(!ctl.handleCelebrationShortTap(now + 3000, true, today, t0Epoch + 3));
  assert(!ctl.handleCelebrationShortTap(now + 3250, true, today, t0Epoch + 3));
  assert(ctl.handleCelebrationShortTap(now + 3500, true, today, t0Epoch + 4));
  assert(ctl.isDismissedActive());
  assert(ctl.resolveForegroundMode() == ForegroundMode::Eyes);

  // Export NVS cache + dismissal record to simulate ESP32 restart 60s later
  DisplayNvsCache savedCache{};
  DismissalNvsRecord savedDismiss{};
  ctl.exportNvsCache(savedCache);
  ctl.exportDismissalRecord(savedDismiss);

  // Reboot A: 60s elapsed while powered off (same date Dec 10) -> must stay dismissed for remaining 240s!
  DisplayController rebootCtl;
  rebootCtl.loadFromNvs(savedCache, &savedDismiss);
  // Before NTP finishes: safe pre-time state
  rebootCtl.update(false, CalendarDate{}, 0, 500);
  assert(rebootCtl.resolveForegroundMode() == ForegroundMode::Eyes);

  // NTP syncs at t0Epoch + 64 (240s remaining out of 300s)
  const bool dirtyDuringCooldown = rebootCtl.update(true, today, t0Epoch + 64, 5000);
  assert(!dirtyDuringCooldown);
  assert(rebootCtl.isDismissedActive());
  assert(rebootCtl.resolveForegroundMode() == ForegroundMode::Eyes);

  // At 239s after reboot (total 299s): still dismissed
  rebootCtl.update(true, today, t0Epoch + 303, 5000 + 239000UL);
  assert(rebootCtl.isDismissedActive());
  assert(rebootCtl.resolveForegroundMode() == ForegroundMode::Eyes);

  // At 240s after reboot (total 300s = 5 min): celebration resumes automatically!
  const bool dirtyAtResume = rebootCtl.update(true, today, t0Epoch + 304, 5000 + 240000UL);
  assert(dirtyAtResume);
  assert(!rebootCtl.isDismissedActive());
  assert(rebootCtl.resolveForegroundMode() == ForegroundMode::Celebration);

  // Reboot B: if rebooted on next annual occurrence (date changed), old dismissal clears immediately
  DisplayController nextDayCtl;
  nextDayCtl.loadFromNvs(savedCache, &savedDismiss);
  assert(nextDayCtl.update(true, {2027, 12, 10}, t0Epoch + 365LL * 86400LL, 4000));
  assert(!nextDayCtl.isDismissedActive());
  assert(nextDayCtl.resolveForegroundMode() == ForegroundMode::Celebration);

  std::printf("[PASS] Triple-tap recognition, single/double rejection, 5-min resume & restart survival\n");
}

static void testPortalMessageInterruptCooldownAndDisableBehavior() {
  DisplayController ctl;
  const CalendarDate today{2026, 12, 10};
  const int64_t t0Epoch = 1796890000LL;

  DisplaySyncPayload p = makeBasePayload();
  p.celebrationCount = 1;
  p.celebrations[0] = makeCelebration(10, "Anniversary", "2020-12-10", CelebrationType::Anniversary, true);
  p.message.enabled = false;
  p.message.text[0] = '\0';

  ctl.applySyncPayload(p, true, today, t0Epoch, 1000);
  assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);

  // New enabled portal message while celebration is active -> 1-min interrupt
  DisplaySyncPayload msg1 = p;
  msg1.message.enabled = true;
  snprintf(msg1.message.text, sizeof(msg1.message.text), "Dinner at 8 PM!");
  snprintf(msg1.message.updatedAt, sizeof(msg1.message.updatedAt), "2026-12-10T11:00:00Z");
  ctl.applySyncPayload(msg1, true, today, t0Epoch + 10, 11000);
  assert(ctl.isInterruptActive());
  assert(ctl.resolveForegroundMode() == ForegroundMode::MessageInterrupt);
  assert(ctl.resolveScreenPriority(false) == ScreenPriorityTarget::MessageInterrupt);

  // 30s later: poll returns IDENTICAL message -> must NOT restart the 1-minute timer!
  ctl.update(true, today, t0Epoch + 40, 41000);
  ctl.applySyncPayload(msg1, true, today, t0Epoch + 40, 41000);
  assert(ctl.interruptRemainingMs(41000) == 30000);

  // At 60s (11000 + 60000 = 71000): 1-min interrupt finishes -> celebration resumes!
  ctl.update(true, today, t0Epoch + 70, 71000);
  assert(!ctl.isInterruptActive());
  assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);

  // Now poll unchanged enabled message at t=130s -> must NOT interrupt again!
  ctl.applySyncPayload(msg1, true, today, t0Epoch + 130, 131000);
  assert(!ctl.isInterruptActive());
  assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);

  // Triple-tap dismisses celebration -> drops to PortalMessage (or Eyes if disabled).
  // Wait: while celebration is in 5-min dismissal, PortalMessage is Priority 4? Let's verify:
  // If msg1 is still enabled while celebration is dismissed, what happens when a NEW updated msg arrives?
  assert(!ctl.handleCelebrationShortTap(140000, true, today, t0Epoch + 140));
  assert(!ctl.handleCelebrationShortTap(140200, true, today, t0Epoch + 140));
  assert(ctl.handleCelebrationShortTap(140400, true, today, t0Epoch + 140));
  assert(ctl.isDismissedActive());

  // New/updated message arrives DURING 5-minute dismissal cooldown!
  DisplaySyncPayload msg2 = p;
  msg2.message.enabled = true;
  snprintf(msg2.message.text, sizeof(msg2.message.text), "Pick up cake on the way!");
  snprintf(msg2.message.updatedAt, sizeof(msg2.message.updatedAt), "2026-12-10T11:05:00Z");
  ctl.applySyncPayload(msg2, true, today, t0Epoch + 160, 160000);
  assert(ctl.isInterruptActive());
  assert(ctl.resolveForegroundMode() == ForegroundMode::MessageInterrupt);

  // After 1 minute (160000 + 60000 = 220000): celebration MUST resume!
  ctl.update(true, today, t0Epoch + 220, 220000);
  assert(!ctl.isInterruptActive());
  assert(!ctl.isDismissedActive());
  assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);

  // Disabled message stops displaying and NEVER interrupts a celebration
  DisplaySyncPayload disabledMsg = p;
  disabledMsg.message.enabled = false;
  snprintf(disabledMsg.message.updatedAt, sizeof(disabledMsg.message.updatedAt), "2026-12-10T11:10:00Z");
  ctl.applySyncPayload(disabledMsg, true, today, t0Epoch + 280, 280000);
  assert(!ctl.isInterruptActive());
  assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);

  // When NO celebration matches today, enabled message remains continuously (Priority 4)
  DisplaySyncPayload msgOnly = makeBasePayload();
  msgOnly.celebrationCount = 0;
  msgOnly.message.enabled = true;
  snprintf(msgOnly.message.text, sizeof(msgOnly.message.text), "Working until 7 PM");
  snprintf(msgOnly.message.updatedAt, sizeof(msgOnly.message.updatedAt), "2026-12-11T09:00:00Z");
  ctl.applySyncPayload(msgOnly, true, {2026, 12, 11}, t0Epoch + 86400, 400000);
  assert(!ctl.isInterruptActive());
  assert(ctl.resolveForegroundMode() == ForegroundMode::PortalMessage);
  ctl.update(true, {2026, 12, 11}, t0Epoch + 90000, 4000000);
  assert(ctl.resolveForegroundMode() == ForegroundMode::PortalMessage);

  // Interactive screen takes priority 1 above MessageInterrupt / Celebration / PortalMessage;
  // exiting interactive restores the lower-priority display cleanly.
  assert(ctl.resolveScreenPriority(true) == ScreenPriorityTarget::InteractiveScreen);
  assert(ctl.resolveScreenPriority(false) == ScreenPriorityTarget::PortalMessage);

  // Disabling stops continuous message and restores Normal Eyes (Priority 5)
  msgOnly.message.enabled = false;
  msgOnly.message.text[0] = '\0';
  ctl.applySyncPayload(msgOnly, true, {2026, 12, 11}, t0Epoch + 90100, 4100000);
  assert(ctl.resolveForegroundMode() == ForegroundMode::Eyes);
  assert(ctl.resolveScreenPriority(false) == ScreenPriorityTarget::NormalEyes);

  std::printf("[PASS] Portal message 1-min interrupt, cooldown override, disable & screen priority\n");
}

static void testSyncSnapshotDeletionsAndEmptyResponses() {
  DisplayController ctl;
  const CalendarDate today{2026, 12, 11};
  const int64_t t0Epoch = 1796976400LL;

  // Seed two celebrations matching today
  DisplaySyncPayload seed = makeBasePayload();
  seed.celebrationCount = 2;
  seed.celebrations[0] = makeCelebration(10, "Morning Fest", "2026-12-11", CelebrationType::Festival, false);
  seed.celebrations[1] = makeCelebration(20, "Evening Gala", "2020-12-11", CelebrationType::Custom, true);
  ctl.applySyncPayload(seed, true, today, t0Epoch, 1000);
  assert(ctl.totalCelebrationCount() == 2);
  assert(ctl.matchingCelebrationCount() == 2);
  assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);
  const CelebrationItem* active = ctl.activeCelebration(1000);
  assert(active != nullptr && active->id == 10);

  // Deleting id=10 from server removes it immediately on the same day without waiting for midnight
  DisplaySyncPayload partialDelete = makeBasePayload();
  partialDelete.celebrationCount = 1;
  partialDelete.celebrations[0] = seed.celebrations[1];
  ctl.applySyncPayload(partialDelete, true, today, t0Epoch + 90, 91000);
  assert(ctl.totalCelebrationCount() == 1);
  assert(ctl.matchingCelebrationCount() == 1);
  active = ctl.activeCelebration(91000);
  assert(active != nullptr && active->id == 20);

  // Dismiss remaining celebration id=20, then delete it cleanly from server (empty celebrations response)
  assert(!ctl.handleCelebrationShortTap(92000, true, today, t0Epoch + 91));
  assert(!ctl.handleCelebrationShortTap(92200, true, today, t0Epoch + 91));
  assert(ctl.handleCelebrationShortTap(92400, true, today, t0Epoch + 91));
  assert(ctl.isDismissedActive());

  const char* emptyCelebJson = R"({"ok":true,"server_time_iso":"2026-12-11T10:03:00Z","message":{"enabled":false,"text":"","updated_at":null},"celebrations":[]})";
  DisplaySyncPayload emptySnap{};
  assert(parseDisplaySyncJson(emptyCelebJson, strlen(emptyCelebJson), emptySnap));
  const bool dismissClearedDirty = ctl.applySyncPayload(emptySnap, true, today, t0Epoch + 180, 181000);
  assert(dismissClearedDirty);
  assert(ctl.totalCelebrationCount() == 0);
  assert(ctl.matchingCelebrationCount() == 0);
  assert(!ctl.isDismissedActive());
  assert(ctl.resolveForegroundMode() == ForegroundMode::Eyes);

  DisplayNvsCache emptyNvs{};
  ctl.exportNvsCache(emptyNvs);
  assert(emptyNvs.celebrationCount == 0);

  // Newly added same-day celebration after deleting the dismissed one displays immediately
  DisplaySyncPayload replacementCeleb = makeBasePayload();
  replacementCeleb.celebrationCount = 1;
  replacementCeleb.celebrations[0] = makeCelebration(30, "Fresh Event", "2026-12-11", CelebrationType::Birthday, false);
  ctl.applySyncPayload(replacementCeleb, true, today, t0Epoch + 270, 271000);
  assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);

  // Clear celebrations back to Eyes, then publish enabled message and test absent/deleted/disabled/empty responses
  ctl.applySyncPayload(emptySnap, true, today, t0Epoch + 360, 361000);

  const char* activeMsgJson = R"({"ok":true,"server_time_iso":"2026-12-11T10:06:00Z","message":{"enabled":true,"text":"Dinner at 8 PM","updated_at":"2026-12-11T10:05:50Z"},"celebrations":[]})";
  DisplaySyncPayload activeMsgPayload{};
  assert(parseDisplaySyncJson(activeMsgJson, strlen(activeMsgJson), activeMsgPayload));
  ctl.applySyncPayload(activeMsgPayload, true, today, t0Epoch + 450, 451000);
  assert(ctl.message().enabled);
  assert(strcmp(ctl.message().text, "Dinner at 8 PM") == 0);
  assert(ctl.resolveForegroundMode() == ForegroundMode::PortalMessage);

  // 1) Message absent from server payload clears cached message & returns to Eyes
  const char* absentMsgJson = R"({"ok":true,"server_time_iso":"2026-12-11T10:07:30Z","celebrations":[]})";
  DisplaySyncPayload absentMsgPayload{};
  assert(parseDisplaySyncJson(absentMsgJson, strlen(absentMsgJson), absentMsgPayload));
  ctl.applySyncPayload(absentMsgPayload, true, today, t0Epoch + 540, 541000);
  assert(!ctl.message().enabled);
  assert(ctl.message().text[0] == '\0');
  assert(ctl.message().updatedAt[0] == '\0');
  assert(ctl.resolveForegroundMode() == ForegroundMode::Eyes);
  ctl.exportNvsCache(emptyNvs);
  assert(!emptyNvs.message.enabled);
  assert(emptyNvs.message.text[0] == '\0');
  assert(emptyNvs.message.updatedAt[0] == '\0');

  // 2) Re-enable then disable (even if server payload still retains disabled text/updated_at) -> clears OLED cache
  ctl.applySyncPayload(activeMsgPayload, true, today, t0Epoch + 630, 631000);
  assert(ctl.resolveForegroundMode() == ForegroundMode::PortalMessage);
  const char* disabledWithTextJson = R"({"ok":true,"server_time_iso":"2026-12-11T10:12:00Z","message":{"enabled":false,"text":"Dinner at 8 PM","updated_at":"2026-12-11T10:11:50Z"},"celebrations":[]})";
  DisplaySyncPayload disabledWithText{};
  assert(parseDisplaySyncJson(disabledWithTextJson, strlen(disabledWithTextJson), disabledWithText));
  ctl.applySyncPayload(disabledWithText, true, today, t0Epoch + 720, 721000);
  assert(!ctl.message().enabled);
  assert(ctl.message().text[0] == '\0');
  assert(ctl.message().updatedAt[0] == '\0');
  assert(ctl.resolveForegroundMode() == ForegroundMode::Eyes);

  // 3) Re-enable then receive whitespace-only text -> clears OLED cache & returns to Eyes
  ctl.applySyncPayload(activeMsgPayload, true, today, t0Epoch + 810, 811000);
  assert(ctl.resolveForegroundMode() == ForegroundMode::PortalMessage);
  const char* blankMsgJson = R"({"ok":true,"server_time_iso":"2026-12-11T10:15:00Z","message":{"enabled":true,"text":"   \t\n ","updated_at":"2026-12-11T10:14:50Z"},"celebrations":[]})";
  DisplaySyncPayload blankMsgPayload{};
  assert(parseDisplaySyncJson(blankMsgJson, strlen(blankMsgJson), blankMsgPayload));
  ctl.applySyncPayload(blankMsgPayload, true, today, t0Epoch + 900, 901000);
  assert(!ctl.message().enabled);
  assert(ctl.message().text[0] == '\0');
  assert(ctl.resolveForegroundMode() == ForegroundMode::Eyes);

  std::printf("[PASS] Sync snapshot deletions, empty responses, stale dismissal & message clearing\n");
}

static uint16_t stubBoldMeasureWidth(CelebrationFontTier tier, const char* text, void*) {
  if (!text) return 0;
  uint16_t total = 0;
  for (const unsigned char* p = reinterpret_cast<const unsigned char*>(text); *p != '\0'; ++p) {
    const unsigned char c = *p;
    if (tier == CelebrationFontTier::Fixed6x13B) {
      total += 6;
    } else if (tier == CelebrationFontTier::HelvB12) {
      if (c == 'i' || c == 'l' || c == '!' || c == '.') total += 4;
      else if (c == ' ') total += 4;
      else if (c == 'W' || c == 'M') total += 11;
      else total += 8;
    } else if (tier == CelebrationFontTier::HelvB10) {
      if (c == 'i' || c == 'l' || c == '!' || c == '.') total += 3;
      else if (c == ' ') total += 3;
      else if (c == 'W' || c == 'M') total += 9;
      else total += 7;
    } else {
      if (c == 'i' || c == 'l' || c == '!' || c == '.') total += 3;
      else if (c == ' ') total += 3;
      else if (c == 'W' || c == 'M') total += 8;
      else total += 6;
    }
  }
  return total;
}

static void testCelebrationBoldLayoutAndSafeMargins() {
  // 1) Short name chooses largest bold font (HelvB12) on 1 centered line
  const CelebrationTextLayout shortLayout = planCelebrationTextLayout("Diwali", stubBoldMeasureWidth, nullptr);
  assert(shortLayout.fontTier == CelebrationFontTier::HelvB12);
  assert(shortLayout.lineCount == 1);
  assert(strcmp(shortLayout.lines[0], "Diwali") == 0);
  assert(!shortLayout.truncated);
  assert(shortLayout.lineX[0] >= 35 && shortLayout.lineX[0] <= 50);
  assert(shortLayout.lineBaselineY[0] >= 32 && shortLayout.lineBaselineY[0] <= 40);
  assert(shortLayout.safeTextBox.isValid());
  assert(shortLayout.safeTextBox.x0 >= 30 && shortLayout.safeTextBox.x1 <= 98);

  // 2) Medium two-word celebration wraps cleanly on 2 bold lines
  const CelebrationTextLayout medLayout = planCelebrationTextLayout("Rohan's Birthday Party", stubBoldMeasureWidth, nullptr);
  assert(medLayout.fontTier == CelebrationFontTier::HelvB12 || medLayout.fontTier == CelebrationFontTier::HelvB10);
  assert(medLayout.lineCount == 2);
  assert(!medLayout.truncated);
  assert(medLayout.lineBaselineY[0] < medLayout.lineBaselineY[1]);
  assert(medLayout.lineBaselineY[1] <= 50);

  // 3) Full 40-char names wrap into <=3 lines in bold without dropping characters
  const char* longNames[3] = {
    "Happy Anniversary Mom and Dad Forever!!",
    "AAA BBBBBBBBBBBBBBBBBB CCCCCCCCCCCCCCCCC",
    "WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW"
  };
  for (int i = 0; i < 3; ++i) {
    const CelebrationTextLayout l = planCelebrationTextLayout(longNames[i], stubBoldMeasureWidth, nullptr);
    assert(l.lineCount >= 1 && l.lineCount <= CELEBRATION_MAX_DISPLAY_LINES);
    assert(!l.truncated);
    assert(l.safeTextBox.isValid());
    assert(l.safeTextBox.y1 < OLED_SCREEN_HEIGHT);
    std::string rebuilt;
    for (uint8_t r = 0; r < l.lineCount; ++r) {
      assert(l.lineX[r] >= 2);
      assert(l.lineX[r] + l.lineWidths[r] <= OLED_SCREEN_WIDTH);
      assert(l.lineBaselineY[r] >= 12 && l.lineBaselineY[r] <= 58);
      if (r > 0 && i < 2) rebuilt += ' ';
      rebuilt += l.lines[r];
    }
    assert(rebuilt == longNames[i]);
  }

  std::printf("[PASS] Bold celebration text layout, wrapping, centering & 40-char safety\n");
}

static void testCelebrationFireworksAnimationTimingPatternsAndRollover() {
  FireworkAnimator fw;
  assert(!fw.isActive());

  const CelebrationTextLayout shortLayout = planCelebrationTextLayout("Diwali", stubBoldMeasureWidth, nullptr);
  const CelebrationTextLayout wideLayout = planCelebrationTextLayout(
    "WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW",
    stubBoldMeasureWidth,
    nullptr
  );

  // Inactive screen: tick(false) stays inactive and produces zero spark points
  assert(!fw.tick(1000, false));
  FireworkFramePoints pts{};
  fw.computeFramePoints(1000, shortLayout.safeTextBox, pts);
  assert(pts.phase == FireworkPhase::Inactive);
  assert(pts.pointCount == 0);

  // Activate at t = 1000 ms -> cycle 0 Launch -> Burst -> Fade -> Idle
  assert(fw.tick(1000, true));
  assert(fw.isActive());
  fw.computeFramePoints(1000, shortLayout.safeTextBox, pts);
  assert(pts.phase == FireworkPhase::Launch);
  assert(pts.cycleIndex == 0);
  assert(pts.pointCount >= 1);
  fw.markRendered(1000);

  // Sub-frame intervals inside same 100 ms bucket should skip redundant draws
  assert(!fw.tick(1050, true));
  assert(fw.tick(1100, true));
  fw.markRendered(1100);

  // Burst starts at +500 ms (t = 1500) and expands through +1300 ms
  assert(fw.tick(1500, true));
  fw.computeFramePoints(1500, shortLayout.safeTextBox, pts);
  assert(pts.phase == FireworkPhase::Burst);
  assert(pts.pointCount >= 5);
  fw.markRendered(1500);

  fw.computeFramePoints(1800, shortLayout.safeTextBox, pts);
  assert(pts.phase == FireworkPhase::Burst);
  uint8_t midBurstPoints = pts.pointCount;
  assert(midBurstPoints >= 6);

  // Fade thins out sparks before Idle clears cleanly at +1800 ms
  fw.computeFramePoints(2500, shortLayout.safeTextBox, pts);
  assert(pts.phase == FireworkPhase::Fade);
  assert(pts.pointCount >= 2 && pts.pointCount < midBurstPoints);

  assert(fw.tick(2800, true));
  fw.computeFramePoints(2800, shortLayout.safeTextBox, pts);
  assert(pts.phase == FireworkPhase::Idle);
  assert(pts.pointCount == 0);
  fw.markRendered(2800);

  // Remaining idle window skips unnecessary redraws until next 3s firework triggers
  assert(!fw.tick(2950, true));
  assert(!fw.tick(3500, true));

  // Cycle across all 6 slots (every 3000 ms): verify pattern alternation & textSafeBox protection
  bool seenPatterns[4] = {};
  for (uint8_t slot = 0; slot < FIREWORK_PRESET_COUNT; ++slot) {
    const uint32_t sampleTime = 1000UL + static_cast<uint32_t>(slot) * FIREWORK_CYCLE_MS + 800UL;
    assert(fw.tick(sampleTime, true));
    fw.markRendered(sampleTime);
    seenPatterns[static_cast<uint8_t>(fw.patternForCycle(fw.cycleIndex()))] = true;

    // Check against BOTH short text box AND widest 40-char text box
    const CelebrationTextLayout* layouts[2] = { &shortLayout, &wideLayout };
    for (int lIdx = 0; lIdx < 2; ++lIdx) {
      fw.computeFramePoints(sampleTime, layouts[lIdx]->safeTextBox, pts);
      assert(pts.slotIndex == slot);
      assert(pts.phase == FireworkPhase::Burst);
      assert(pts.pointCount > 0);
      for (uint8_t p = 0; p < pts.pointCount; ++p) {
        assert(pts.points[p].x >= 0 && pts.points[p].x < OLED_SCREEN_WIDTH);
        assert(pts.points[p].y >= 0 && pts.points[p].y < OLED_SCREEN_HEIGHT);
        assert(!layouts[lIdx]->safeTextBox.contains(pts.points[p].x, pts.points[p].y));
      }
    }
  }
  for (int p = 0; p < 4; ++p) {
    assert(seenPatterns[p]);
  }

  // Test millis() uint32_t wraparound safety near 0xFFFFFFFF
  fw.start(0xFFFFF800UL);
  assert(fw.tick(0x00000100UL, true)); // 2304 ms elapsed across 32-bit wrap -> Idle step
  fw.markRendered(0x00000100UL);
  assert(fw.tick(0x00000600UL, true)); // 3584 ms elapsed -> cycleIndex wraps cleanly to 1
  assert(fw.cycleIndex() == 1);
  fw.computeFramePoints(0x00000600UL, shortLayout.safeTextBox, pts);
  assert(pts.cycleIndex == 1);
  assert(pts.phase == FireworkPhase::Burst);

  // Deactivating resets animation immediately
  assert(!fw.tick(0x00000700UL, false));
  assert(!fw.isActive());

  std::printf("[PASS] Fireworks phase progression, 3s cadence, pattern alternation, text guard & rollover\n");
}

static void testDeletedCelebrationRegressionAllTypesAndMultiEvent() {
  const CalendarDate today{2026, 12, 11};
  const int64_t t0Epoch = 1796976400LL;

  // 1) Exact bug-report reproduction: Anniversary / "Happy Test" created, displayed, deleted -> must clear completely
  {
    DisplayController ctl;
    FireworkAnimator fw;
    const CelebrationTextLayout happyLayout = planCelebrationTextLayout("Happy Test", stubBoldMeasureWidth, nullptr);

    const char* createAnnivJson = R"({"ok":true,"device_id":"RJ-Device-01","server_time_iso":"2026-12-11T12:00:00.000Z","message":{"enabled":false,"text":"","updated_at":null},"celebrations":[{"id":77,"name":"Happy Test","date":"2020-12-11","type":"anniversary","enabled":true,"repeat_yearly":true}]})";
    DisplaySyncPayload pCreate{};
    assert(parseDisplaySyncJson(createAnnivJson, strlen(createAnnivJson), pCreate));
    assert(pCreate.celebrationCount == 1);
    assert(pCreate.celebrations[0].type == CelebrationType::Anniversary);

    ctl.applySyncPayload(pCreate, true, today, t0Epoch, 1000);
    assert(ctl.totalCelebrationCount() == 1);
    assert(ctl.matchingCelebrationCount() == 1);
    assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);
    const CelebrationItem* active = ctl.activeCelebration(1000);
    assert(active != nullptr && active->id == 77 && strcmp(active->name, "Happy Test") == 0);
    assert(fw.tick(1000, ctl.resolveForegroundMode() == ForegroundMode::Celebration));
    assert(fw.isActive());

    // Delete Anniversary from portal -> next sync response omits it
    const char* afterDeleteJson = R"({"ok":true,"device_id":"RJ-Device-01","server_time_iso":"2026-12-11T12:01:30.000Z","message":{"enabled":false,"text":"","updated_at":null},"celebrations":[]})";
    DisplaySyncPayload pDelete{};
    assert(parseDisplaySyncJson(afterDeleteJson, strlen(afterDeleteJson), pDelete));
    assert(pDelete.celebrationCount == 0);

    ctl.applySyncPayload(pDelete, true, today, t0Epoch + 90, 91000);
    assert(ctl.totalCelebrationCount() == 0);
    assert(ctl.matchingCelebrationCount() == 0);
    assert(ctl.activeCelebration(91000) == nullptr);
    assert(ctl.resolveForegroundMode() == ForegroundMode::Eyes);
    assert(ctl.resolveScreenPriority(false) == ScreenPriorityTarget::NormalEyes);

    // Fireworks stop cleanly once celebration mode exits
    assert(!fw.tick(91100, ctl.resolveForegroundMode() == ForegroundMode::Celebration));
    assert(!fw.isActive());
    FireworkFramePoints pts{};
    fw.computeFramePoints(91100, happyLayout.safeTextBox, pts);
    assert(pts.phase == FireworkPhase::Inactive);
    assert(pts.pointCount == 0);

    // NVS cache reflects deleted celebration cleanly even across a reboot
    DisplayNvsCache nvs{};
    ctl.exportNvsCache(nvs);
    assert(nvs.celebrationCount == 0);
    assert(nvs.celebrations[0].id == 0 && nvs.celebrations[0].name[0] == '\0');
    DisplayController rebooted;
    rebooted.loadFromNvs(nvs, nullptr);
    rebooted.update(true, today, t0Epoch + 100, 1000);
    assert(rebooted.totalCelebrationCount() == 0);
    assert(rebooted.resolveForegroundMode() == ForegroundMode::Eyes);
  }

  // 2) Repeat identically across ALL 4 types (anniversary, birthday, festival, custom) & both recurrences -> fallback to PortalMessage & Eyes
  const char* types[4] = { "anniversary", "birthday", "festival", "custom" };
  for (int ti = 0; ti < 4; ++ti) {
    for (int repeatIdx = 0; repeatIdx < 2; ++repeatIdx) {
      const bool repeatYearly = (repeatIdx == 0);
      const char* isoDate = repeatYearly ? "2022-12-11" : "2026-12-11";
      char createJson[512];
      snprintf(
        createJson,
        sizeof(createJson),
        "{\"ok\":true,\"server_time_iso\":\"2026-12-11T12:00:00Z\",\"message\":{\"enabled\":true,\"text\":\"Standby msg\",\"updated_at\":\"2026-12-11T11:50:00Z\"},\"celebrations\":[{\"id\":%d,\"name\":\"Event %s\",\"date\":\"%s\",\"type\":\"%s\",\"enabled\":true,\"repeat_yearly\":%s}]}",
        100 + ti * 10 + repeatIdx,
        types[ti],
        isoDate,
        types[ti],
        repeatYearly ? "true" : "false"
      );

      DisplayController ctl;
      DisplaySyncPayload pSeed{};
      assert(parseDisplaySyncJson(createJson, strlen(createJson), pSeed));
      ctl.applySyncPayload(pSeed, true, today, t0Epoch, 1000);
      assert(ctl.resolveForegroundMode() == ForegroundMode::MessageInterrupt);
      ctl.update(true, today, t0Epoch + 65, 66000);
      assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);

      // Delete celebration while enabled portal message exists -> must fall back to PortalMessage
      const char* deleteWithMsgJson = R"({"ok":true,"server_time_iso":"2026-12-11T12:01:30Z","message":{"enabled":true,"text":"Standby msg","updated_at":"2026-12-11T11:50:00Z"},"celebrations":[]})";
      DisplaySyncPayload pDelWithMsg{};
      assert(parseDisplaySyncJson(deleteWithMsgJson, strlen(deleteWithMsgJson), pDelWithMsg));
      ctl.applySyncPayload(pDelWithMsg, true, today, t0Epoch + 155, 156000);
      assert(ctl.totalCelebrationCount() == 0);
      assert(ctl.matchingCelebrationCount() == 0);
      assert(ctl.resolveForegroundMode() == ForegroundMode::PortalMessage);
      assert(ctl.resolveScreenPriority(false) == ScreenPriorityTarget::PortalMessage);

      // Disable message -> returns cleanly to Normal Eyes
      const char* deleteNoMsgJson = R"({"ok":true,"server_time_iso":"2026-12-11T12:03:00Z","message":{"enabled":false,"text":"","updated_at":null},"celebrations":[]})";
      DisplaySyncPayload pDelNoMsg{};
      assert(parseDisplaySyncJson(deleteNoMsgJson, strlen(deleteNoMsgJson), pDelNoMsg));
      ctl.applySyncPayload(pDelNoMsg, true, today, t0Epoch + 245, 246000);
      assert(ctl.resolveForegroundMode() == ForegroundMode::Eyes);
    }
  }

  // 3) Multiple matching celebrations: delete Anniversary while Birthday remains, then delete Birthday
  {
    DisplayController ctl;
    FireworkAnimator fw;
    DisplaySyncPayload two = makeBasePayload();
    two.celebrationCount = 2;
    two.celebrations[0] = makeCelebration(51, "Happy Test", "2020-12-11", CelebrationType::Anniversary, true);
    two.celebrations[1] = makeCelebration(52, "Aarav Birthday", "2026-12-11", CelebrationType::Birthday, false);
    ctl.applySyncPayload(two, true, today, t0Epoch, 1000);
    assert(ctl.matchingCelebrationCount() == 2);
    assert(ctl.activeCelebration(1000)->id == 51);
    assert(fw.tick(1000, true));

    // Delete Anniversary (51), leaving Birthday (52) active
    DisplaySyncPayload oneLeft = makeBasePayload();
    oneLeft.celebrationCount = 1;
    oneLeft.celebrations[0] = two.celebrations[1];
    ctl.applySyncPayload(oneLeft, true, today, t0Epoch + 90, 91000);
    assert(ctl.totalCelebrationCount() == 1);
    assert(ctl.matchingCelebrationCount() == 1);
    assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);
    assert(ctl.activeCelebration(91000)->id == 52);
    assert(strcmp(ctl.activeCelebration(91000)->name, "Aarav Birthday") == 0);
    assert(fw.isActive());

    // Delete last remaining Birthday (52) -> fireworks stop and return to Eyes
    DisplaySyncPayload emptySnap = makeBasePayload();
    emptySnap.celebrationCount = 0;
    ctl.applySyncPayload(emptySnap, true, today, t0Epoch + 180, 181000);
    assert(ctl.totalCelebrationCount() == 0);
    assert(ctl.matchingCelebrationCount() == 0);
    assert(ctl.resolveForegroundMode() == ForegroundMode::Eyes);
    assert(!fw.tick(181100, ctl.resolveForegroundMode() == ForegroundMode::Celebration));
    assert(!fw.isActive());
  }

  std::printf("[PASS] Deleted celebration regression (Anniversary/Happy Test, all types, multi-event & fireworks stop)\n");
}

static void testDisablePortalMessageCompleteRegressionFlow() {
  const CalendarDate today{2026, 12, 11};
  const int64_t t0Epoch = 1796976400LL;

  // Scenarios 1, 2, 3, 5, 6, 7 (no celebration active -> Eyes fallback & NVS reboot safety)
  {
    DisplayController ctl;
    const char* pubJson = R"({"ok":true,"device_id":"RJ-Device-01","server_time_iso":"2026-12-11T13:31:00Z","message":{"enabled":true,"text":"Lunch break!","updated_at":"2026-12-11T13:30:55Z"},"celebrations":[]})";
    DisplaySyncPayload pPub{};
    assert(parseDisplaySyncJson(pubJson, strlen(pubJson), pPub));
    ctl.applySyncPayload(pPub, true, today, t0Epoch, 1000);

    // 1) Enabled message -> displayed
    assert(ctl.message().enabled);
    assert(strcmp(ctl.message().text, "Lunch break!") == 0);
    assert(ctl.resolveForegroundMode() == ForegroundMode::PortalMessage);
    assert(ctl.resolveScreenPriority(false) == ScreenPriorityTarget::PortalMessage);
    assert(ctl.resolveScreenPriority(true) == ScreenPriorityTarget::InteractiveScreen);

    // 7) Failed sync (rejected payload / network error skipped) -> cached message stays unchanged
    DisplaySyncPayload failedParse{};
    assert(!parseDisplaySyncJson("{\"ok\":false}", 12, failedParse));
    assert(ctl.message().enabled);
    assert(strcmp(ctl.message().text, "Lunch break!") == 0);
    assert(ctl.resolveForegroundMode() == ForegroundMode::PortalMessage);

    // 2 & 5) Disabled by portal -> next successful sync reports enabled=false -> clears text, flag, updated_at & returns to Eyes
    const char* disabledJson = R"({"ok":true,"device_id":"RJ-Device-01","server_time_iso":"2026-12-11T13:33:15Z","message":{"enabled":false,"text":"","updated_at":"2026-12-11T13:33:12Z"},"celebrations":[]})";
    DisplaySyncPayload pDisabled{};
    assert(parseDisplaySyncJson(disabledJson, strlen(disabledJson), pDisabled));
    assert(!pDisabled.message.enabled);
    assert(pDisabled.message.text[0] == '\0');
    assert(pDisabled.message.updatedAt[0] == '\0');

    ctl.applySyncPayload(pDisabled, true, today, t0Epoch + 90, 91000);
    assert(!ctl.message().enabled);
    assert(ctl.message().text[0] == '\0');
    assert(ctl.message().updatedAt[0] == '\0');
    assert(!ctl.isInterruptActive());
    assert(ctl.resolveForegroundMode() == ForegroundMode::Eyes);
    assert(ctl.resolveScreenPriority(false) == ScreenPriorityTarget::NormalEyes);

    // 3) Disabled message persisted to NVS -> reboot -> old message does not reappear
    DisplayNvsCache nvs{};
    ctl.exportNvsCache(nvs);
    assert(!nvs.message.enabled);
    assert(nvs.message.text[0] == '\0');
    assert(nvs.message.updatedAt[0] == '\0');

    DisplayController rebooted;
    rebooted.loadFromNvs(nvs, nullptr);
    rebooted.update(true, today, t0Epoch + 120, 500);
    assert(!rebooted.message().enabled);
    assert(rebooted.message().text[0] == '\0');
    assert(rebooted.resolveForegroundMode() == ForegroundMode::Eyes);

    // 6) New message published after disabling previous message -> new message displays
    const char* repubJson = R"({"ok":true,"device_id":"RJ-Device-01","server_time_iso":"2026-12-11T13:35:00Z","message":{"enabled":true,"text":"Back at desk","updated_at":"2026-12-11T13:34:50Z"},"celebrations":[]})";
    DisplaySyncPayload pRepub{};
    assert(parseDisplaySyncJson(repubJson, strlen(repubJson), pRepub));
    rebooted.applySyncPayload(pRepub, true, today, t0Epoch + 210, 90500);
    assert(rebooted.message().enabled);
    assert(strcmp(rebooted.message().text, "Back at desk") == 0);
    assert(rebooted.resolveForegroundMode() == ForegroundMode::PortalMessage);
  }

  // Scenario 4 & dismissal preservation: Disabled message while celebration is active -> celebration resumes cleanly
  {
    DisplayController ctl;
    const char* celebAndMsgJson = R"({"ok":true,"device_id":"RJ-Device-01","server_time_iso":"2026-12-11T13:40:00Z","message":{"enabled":true,"text":"Quick update","updated_at":"2026-12-11T13:39:55Z"},"celebrations":[{"id":9,"name":"Festival Day","date":"2026-12-11","type":"festival","enabled":true,"repeat_yearly":false}]})";
    DisplaySyncPayload pBoth{};
    assert(parseDisplaySyncJson(celebAndMsgJson, strlen(celebAndMsgJson), pBoth));
    ctl.applySyncPayload(pBoth, true, today, t0Epoch, 1000);
    assert(ctl.isInterruptActive());
    assert(ctl.resolveForegroundMode() == ForegroundMode::MessageInterrupt);

    // Disable message during 1-minute interrupt -> celebration resumes immediately
    const char* celebDisableMsgJson = R"({"ok":true,"device_id":"RJ-Device-01","server_time_iso":"2026-12-11T13:41:30Z","message":{"enabled":false,"text":"","updated_at":"2026-12-11T13:41:20Z"},"celebrations":[{"id":9,"name":"Festival Day","date":"2026-12-11","type":"festival","enabled":true,"repeat_yearly":false}]})";
    DisplaySyncPayload pCelebOnly{};
    assert(parseDisplaySyncJson(celebDisableMsgJson, strlen(celebDisableMsgJson), pCelebOnly));
    ctl.applySyncPayload(pCelebOnly, true, today, t0Epoch + 30, 31000);
    assert(!ctl.message().enabled);
    assert(!ctl.isInterruptActive());
    assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);

    // Also verify 5-minute dismissal cooldown is preserved if interrupt message is disabled before cooldown ends
    assert(!ctl.handleCelebrationShortTap(40000, true, today, t0Epoch + 40));
    assert(!ctl.handleCelebrationShortTap(40200, true, today, t0Epoch + 40));
    assert(ctl.handleCelebrationShortTap(40400, true, today, t0Epoch + 40));
    assert(ctl.isDismissedActive());

    const char* interruptDuringDismissJson = R"({"ok":true,"device_id":"RJ-Device-01","server_time_iso":"2026-12-11T13:42:00Z","message":{"enabled":true,"text":"Another note","updated_at":"2026-12-11T13:41:55Z"},"celebrations":[{"id":9,"name":"Festival Day","date":"2026-12-11","type":"festival","enabled":true,"repeat_yearly":false}]})";
    DisplaySyncPayload pInterrupt{};
    assert(parseDisplaySyncJson(interruptDuringDismissJson, strlen(interruptDuringDismissJson), pInterrupt));
    ctl.applySyncPayload(pInterrupt, true, today, t0Epoch + 50, 50000);
    assert(ctl.resolveForegroundMode() == ForegroundMode::MessageInterrupt);

    ctl.applySyncPayload(pCelebOnly, true, today, t0Epoch + 65, 65000);
    assert(!ctl.message().enabled);
    assert(!ctl.isInterruptActive());
    assert(ctl.isDismissedActive());
    assert(ctl.resolveForegroundMode() == ForegroundMode::Eyes);

    // When 5-minute cooldown expires at 40400 + 300000 = 340400, celebration resumes automatically
    ctl.update(true, today, t0Epoch + 340, 340400);
    assert(!ctl.isDismissedActive());
    assert(ctl.resolveForegroundMode() == ForegroundMode::Celebration);
  }

  std::printf("[PASS] Disable portal message complete regression flow (all 7 scenarios)\n");
}

} // namespace

int main() {
  testIstTimeConversionAndAsciiSanitization();
  testSafeJsonParsingAndNvsBounds();
  testAnnualAndOneTimeMatchingAndAllDayPersistence();
  testTripleTapFiveMinuteDismissalAndRebootPersistence();
  testPortalMessageInterruptCooldownAndDisableBehavior();
  testSyncSnapshotDeletionsAndEmptyResponses();
  testCelebrationBoldLayoutAndSafeMargins();
  testCelebrationFireworksAnimationTimingPatternsAndRollover();
  testDeletedCelebrationRegressionAllTypesAndMultiEvent();
  testDisablePortalMessageCompleteRegressionFlow();
  std::printf("ALL_DISPLAY_CONTROLLER_TESTS_PASSED (10 suites)\n");
  return 0;
}
