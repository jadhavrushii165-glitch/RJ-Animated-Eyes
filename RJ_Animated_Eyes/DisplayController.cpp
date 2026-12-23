#include "DisplayController.h"

#include <cstring>
#include <cstdio>

namespace rj_display {

bool CalendarDate::isValid() const {
  if (year < 1970 || year > 9999 || month < 1 || month > 12) {
    return false;
  }
  static const uint8_t DAYS_IN_MONTH[12] = {
    31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31
  };
  uint8_t maxDay = DAYS_IN_MONTH[month - 1];
  if (month == 2 && isLeapYear(year)) {
    maxDay = 29;
  }
  return day >= 1 && day <= maxDay;
}

bool isLeapYear(uint16_t year) {
  return (year % 4U == 0U && year % 100U != 0U) || (year % 400U == 0U);
}

void sanitizeAsciiText(const char* src, char* dst, size_t dstSize) {
  if (dst == nullptr || dstSize == 0) return;
  if (src == nullptr) {
    dst[0] = '\0';
    return;
  }

  size_t outIdx = 0;
  bool lastWasSpace = true; // suppresses leading whitespace
  const size_t maxOut = dstSize - 1;

  for (size_t i = 0; src[i] != '\0' && outIdx < maxOut; ++i) {
    const unsigned char c = static_cast<unsigned char>(src[i]);
    if (c == '\r' || c == '\n' || c == '\t' || c == ' ') {
      if (!lastWasSpace && outIdx < maxOut) {
        dst[outIdx++] = ' ';
        lastWasSpace = true;
      }
      continue;
    }
    if (c < 0x20 || c > 0x7E) {
      continue;
    }
    dst[outIdx++] = static_cast<char>(c);
    lastWasSpace = false;
  }

  while (outIdx > 0 && dst[outIdx - 1] == ' ') {
    --outIdx;
  }
  dst[outIdx] = '\0';
}

static bool parseTwoDigits(const char* p, uint8_t& out) {
  if (p[0] < '0' || p[0] > '9' || p[1] < '0' || p[1] > '9') return false;
  out = static_cast<uint8_t>((p[0] - '0') * 10 + (p[1] - '0'));
  return true;
}

static bool parseFourDigits(const char* p, uint16_t& out) {
  uint32_t acc = 0;
  for (int i = 0; i < 4; ++i) {
    if (p[i] < '0' || p[i] > '9') return false;
    acc = (acc * 10U) + static_cast<uint32_t>(p[i] - '0');
  }
  out = static_cast<uint16_t>(acc);
  return true;
}

bool parseIsoDate(const char* dateStr, CalendarDate& outDate) {
  if (dateStr == nullptr) return false;
  if (strlen(dateStr) != 10) return false;
  if (dateStr[4] != '-' || dateStr[7] != '-') return false;

  CalendarDate parsed{};
  if (!parseFourDigits(dateStr, parsed.year) ||
      !parseTwoDigits(dateStr + 5, parsed.month) ||
      !parseTwoDigits(dateStr + 8, parsed.day)) {
    return false;
  }
  if (!parsed.isValid()) return false;
  outDate = parsed;
  return true;
}

bool parseCelebrationType(const char* typeStr, CelebrationType& outType) {
  if (typeStr == nullptr) return false;
  if (strcmp(typeStr, "birthday") == 0) {
    outType = CelebrationType::Birthday;
    return true;
  }
  if (strcmp(typeStr, "anniversary") == 0) {
    outType = CelebrationType::Anniversary;
    return true;
  }
  if (strcmp(typeStr, "festival") == 0) {
    outType = CelebrationType::Festival;
    return true;
  }
  if (strcmp(typeStr, "custom") == 0) {
    outType = CelebrationType::Custom;
    return true;
  }
  return false;
}

const char* celebrationTypeLabel(CelebrationType type) {
  switch (type) {
    case CelebrationType::Birthday:    return "Birthday";
    case CelebrationType::Anniversary: return "Anniversary";
    case CelebrationType::Festival:    return "Festival";
    case CelebrationType::Custom:      return "Custom";
  }
  return "Custom";
}

bool doesCelebrationMatchDate(const CelebrationItem& item, const CalendarDate& today) {
  if (!item.enabled || !item.date.isValid() || !today.isValid()) {
    return false;
  }
  if (item.name[0] == '\0') {
    return false;
  }
  if (item.repeatYearly) {
    return item.date.month == today.month && item.date.day == today.day;
  }
  return item.date == today;
}

bool epochToIstDateTime(
  int64_t epochSec,
  CalendarDate& outDate,
  uint8_t& outHour,
  uint8_t& outMin,
  uint8_t& outSec
) {
  const int64_t shifted = epochSec + IST_OFFSET_SECONDS;
  int64_t days = shifted / 86400LL;
  int64_t rem = shifted % 86400LL;
  if (rem < 0) {
    rem += 86400LL;
    days -= 1;
  }

  outHour = static_cast<uint8_t>(rem / 3600LL);
  rem %= 3600LL;
  outMin = static_cast<uint8_t>(rem / 60LL);
  outSec = static_cast<uint8_t>(rem % 60LL);

  // Howard Hinnant civil-from-days conversion (exact Gregorian leap rules).
  const int64_t z = days + 719468LL;
  const int64_t era = (z >= 0 ? z : (z - 146096LL)) / 146097LL;
  const uint64_t doe = static_cast<uint64_t>(z - era * 146097LL);
  const uint64_t yoe = (doe - doe / 1460ULL + doe / 36524ULL - doe / 146096ULL) / 365ULL;
  int64_t y = static_cast<int64_t>(yoe) + era * 400LL;
  const uint64_t doy = doe - (365ULL * yoe + yoe / 4ULL - yoe / 100ULL);
  const uint64_t mp = (5ULL * doy + 2ULL) / 153ULL;
  const uint64_t d = doy - (153ULL * mp + 2ULL) / 5ULL + 1ULL;
  const uint64_t m = mp + (mp < 10ULL ? 3ULL : static_cast<uint64_t>(-9));
  y += (m <= 2ULL) ? 1LL : 0LL;

  if (y < 0 || y > 9999) {
    return false;
  }

  outDate.year = static_cast<uint16_t>(y);
  outDate.month = static_cast<uint8_t>(m);
  outDate.day = static_cast<uint8_t>(d);
  return outDate.isValid();
}

void formatIstDateShort(const CalendarDate& date, char* out, size_t outSize) {
  if (out == nullptr || outSize == 0) return;
  if (!date.isValid()) {
    snprintf(out, outSize, "-- --- ----");
    return;
  }
  static const char* const MONTHS[12] = {
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
  };
  snprintf(out, outSize, "%02u %s %04u",
           static_cast<unsigned int>(date.day),
           MONTHS[date.month - 1],
           static_cast<unsigned int>(date.year));
}

void wrapTextLines(const char* text, uint8_t maxCols, WrappedLines& out) {
  out.count = 0;
  if (text == nullptr || maxCols == 0) return;

  const uint8_t cappedCols = (maxCols > OLED_WRAP_MAX_COLS) ? OLED_WRAP_MAX_COLS : maxCols;
  const char* p = text;

  while (*p != '\0' && out.count < OLED_MAX_WRAPPED_LINES) {
    while (*p == ' ') ++p;
    if (*p == '\0') break;

    size_t len = strlen(p);
    if (len <= cappedCols) {
      memcpy(out.lines[out.count], p, len);
      out.lines[out.count][len] = '\0';
      out.count++;
      break;
    }

    size_t splitAt = cappedCols;
    while (splitAt > 0 && p[splitAt] != ' ') {
      --splitAt;
    }
    if (splitAt == 0) {
      // Single long token wider than line: hard break cleanly within cappedCols
      splitAt = cappedCols;
    }

    size_t lineLen = splitAt;
    while (lineLen > 0 && p[lineLen - 1] == ' ') {
      --lineLen;
    }
    memcpy(out.lines[out.count], p, lineLen);
    out.lines[out.count][lineLen] = '\0';
    out.count++;

    p += splitAt;
    while (*p == ' ') ++p;
  }
}

namespace {

// Strict, zero-heap single-pass JSON cursor for device-display-sync payloads.
class JsonCursor {
public:
  JsonCursor(const char* buf, size_t len) : _buf(buf), _len(len), _pos(0) {}

  void skipWs() {
    while (_pos < _len) {
      const char c = _buf[_pos];
      if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
        ++_pos;
      } else {
        break;
      }
    }
  }

  bool eof() const { return _pos >= _len; }
  char peek() const { return (_pos < _len) ? _buf[_pos] : '\0'; }

  bool expect(char ch) {
    skipWs();
    if (_pos < _len && _buf[_pos] == ch) {
      ++_pos;
      return true;
    }
    return false;
  }

  static int hexVal(char ch) {
    if (ch >= '0' && ch <= '9') return ch - '0';
    if (ch >= 'a' && ch <= 'f') return ch - 'a' + 10;
    if (ch >= 'A' && ch <= 'F') return ch - 'A' + 10;
    return -1;
  }

  bool readString(char* out, size_t outSize) {
    skipWs();
    if (_pos >= _len || _buf[_pos] != '"') return false;
    ++_pos;

    size_t wi = 0;
    const size_t maxWrite = (out != nullptr && outSize > 0) ? (outSize - 1) : 0;

    while (_pos < _len) {
      const char ch = _buf[_pos++];
      if (ch == '"') {
        if (out != nullptr && outSize > 0) {
          out[wi] = '\0';
        }
        return true;
      }
      if (static_cast<unsigned char>(ch) < 0x20) {
        return false; // unescaped control character invalid in JSON string
      }
      char decoded = ch;
      if (ch == '\\') {
        if (_pos >= _len) return false;
        const char esc = _buf[_pos++];
        switch (esc) {
          case '"':  decoded = '"'; break;
          case '\\': decoded = '\\'; break;
          case '/':  decoded = '/'; break;
          case 'b':  decoded = ' '; break;
          case 'f':  decoded = ' '; break;
          case 'n':  decoded = ' '; break;
          case 'r':  decoded = ' '; break;
          case 't':  decoded = ' '; break;
          case 'u': {
            if (_pos + 4 > _len) return false;
            int h0 = hexVal(_buf[_pos]);
            int h1 = hexVal(_buf[_pos + 1]);
            int h2 = hexVal(_buf[_pos + 2]);
            int h3 = hexVal(_buf[_pos + 3]);
            if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0) return false;
            _pos += 4;
            const uint16_t code = static_cast<uint16_t>((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
            decoded = (code >= 0x20 && code <= 0x7E) ? static_cast<char>(code) : ' ';
            break;
          }
          default:
            return false;
        }
      }
      if (out != nullptr && wi < maxWrite) {
        out[wi++] = decoded;
      }
    }
    return false;
  }

  bool readBool(bool& out) {
    skipWs();
    if (_pos + 4 <= _len && memcmp(_buf + _pos, "true", 4) == 0) {
      _pos += 4;
      out = true;
      return true;
    }
    if (_pos + 5 <= _len && memcmp(_buf + _pos, "false", 5) == 0) {
      _pos += 5;
      out = false;
      return true;
    }
    return false;
  }

  bool readNull() {
    skipWs();
    if (_pos + 4 <= _len && memcmp(_buf + _pos, "null", 4) == 0) {
      _pos += 4;
      return true;
    }
    return false;
  }

  bool readUint32(uint32_t& out) {
    skipWs();
    if (_pos >= _len || _buf[_pos] < '0' || _buf[_pos] > '9') return false;
    uint64_t val = 0;
    while (_pos < _len && _buf[_pos] >= '0' && _buf[_pos] <= '9') {
      val = val * 10ULL + static_cast<uint64_t>(_buf[_pos] - '0');
      if (val > 0xFFFFFFFFULL) val = 0xFFFFFFFFULL;
      ++_pos;
    }
    out = static_cast<uint32_t>(val);
    return true;
  }

  bool skipNumber() {
    skipWs();
    if (_pos < _len && _buf[_pos] == '-') ++_pos;
    if (_pos >= _len || _buf[_pos] < '0' || _buf[_pos] > '9') return false;
    while (_pos < _len && _buf[_pos] >= '0' && _buf[_pos] <= '9') ++_pos;
    if (_pos < _len && _buf[_pos] == '.') {
      ++_pos;
      if (_pos >= _len || _buf[_pos] < '0' || _buf[_pos] > '9') return false;
      while (_pos < _len && _buf[_pos] >= '0' && _buf[_pos] <= '9') ++_pos;
    }
    if (_pos < _len && (_buf[_pos] == 'e' || _buf[_pos] == 'E')) {
      ++_pos;
      if (_pos < _len && (_buf[_pos] == '+' || _buf[_pos] == '-')) ++_pos;
      if (_pos >= _len || _buf[_pos] < '0' || _buf[_pos] > '9') return false;
      while (_pos < _len && _buf[_pos] >= '0' && _buf[_pos] <= '9') ++_pos;
    }
    return true;
  }

  bool skipValue(uint8_t depth = 0) {
    if (depth > 8) return false;
    skipWs();
    if (_pos >= _len) return false;

    const char c = _buf[_pos];
    if (c == '"') {
      return readString(nullptr, 0);
    }
    if (c == 't' || c == 'f') {
      bool dummy = false;
      return readBool(dummy);
    }
    if (c == 'n') {
      return readNull();
    }
    if (c == '-' || (c >= '0' && c <= '9')) {
      return skipNumber();
    }
    if (c == '{') {
      ++_pos;
      skipWs();
      if (peek() == '}') {
        ++_pos;
        return true;
      }
      while (true) {
        if (!readString(nullptr, 0)) return false;
        if (!expect(':')) return false;
        if (!skipValue(depth + 1)) return false;
        skipWs();
        if (peek() == ',') {
          ++_pos;
          continue;
        }
        if (peek() == '}') {
          ++_pos;
          return true;
        }
        return false;
      }
    }
    if (c == '[') {
      ++_pos;
      skipWs();
      if (peek() == ']') {
        ++_pos;
        return true;
      }
      while (true) {
        if (!skipValue(depth + 1)) return false;
        skipWs();
        if (peek() == ',') {
          ++_pos;
          continue;
        }
        if (peek() == ']') {
          ++_pos;
          return true;
        }
        return false;
      }
    }
    return false;
  }

private:
  const char* _buf;
  size_t _len;
  size_t _pos;
};

static bool parseMessageObject(JsonCursor& cur, PortalMessageData& outMsg) {
  if (!cur.expect('{')) return false;
  outMsg = PortalMessageData{};

  char rawText[MAX_PORTAL_MESSAGE_LEN + 32] = {};
  bool enabledFlag = false;

  cur.skipWs();
  if (cur.peek() == '}') {
    cur.expect('}');
    return true;
  }

  char key[32];
  while (true) {
    if (!cur.readString(key, sizeof(key))) return false;
    if (!cur.expect(':')) return false;
    cur.skipWs();

    if (strcmp(key, "enabled") == 0) {
      bool b = false;
      if (cur.readBool(b)) {
        enabledFlag = b;
      } else if (!cur.skipValue(1)) {
        return false;
      }
    } else if (strcmp(key, "text") == 0) {
      if (cur.peek() == 'n') {
        if (!cur.readNull()) return false;
        rawText[0] = '\0';
      } else if (!cur.readString(rawText, sizeof(rawText))) {
        return false;
      }
    } else if (strcmp(key, "updated_at") == 0) {
      if (cur.peek() == 'n') {
        if (!cur.readNull()) return false;
        outMsg.updatedAt[0] = '\0';
      } else if (!cur.readString(outMsg.updatedAt, sizeof(outMsg.updatedAt))) {
        return false;
      }
      sanitizeAsciiText(outMsg.updatedAt, outMsg.updatedAt, sizeof(outMsg.updatedAt));
    } else {
      if (!cur.skipValue(1)) return false;
    }

    cur.skipWs();
    if (cur.peek() == ',') {
      cur.expect(',');
      continue;
    }
    if (cur.peek() == '}') {
      cur.expect('}');
      break;
    }
    return false;
  }

  sanitizeAsciiText(rawText, outMsg.text, sizeof(outMsg.text));
  outMsg.enabled = enabledFlag && (outMsg.text[0] != '\0');
  if (!outMsg.enabled) {
    outMsg.text[0] = '\0';
    outMsg.updatedAt[0] = '\0';
  }
  return true;
}

static bool parseCelebrationObject(JsonCursor& cur, CelebrationItem& outItem, bool& outValidItem) {
  if (!cur.expect('{')) return false;
  outItem = CelebrationItem{};
  outValidItem = false;

  char rawName[MAX_CELEBRATION_NAME_LEN + 32] = {};
  char rawDate[16] = {};
  char rawType[16] = {};
  bool hasId = false;
  bool enabledFlag = false;
  bool repeatFlag = false;

  cur.skipWs();
  if (cur.peek() == '}') {
    cur.expect('}');
    return true;
  }

  char key[32];
  while (true) {
    if (!cur.readString(key, sizeof(key))) return false;
    if (!cur.expect(':')) return false;
    cur.skipWs();

    if (strcmp(key, "id") == 0) {
      if (cur.peek() == '"') {
        char idStr[16] = {};
        if (!cur.readString(idStr, sizeof(idStr))) return false;
        uint32_t parsed = 0;
        bool okDigits = idStr[0] != '\0';
        for (size_t i = 0; idStr[i] != '\0'; ++i) {
          if (idStr[i] < '0' || idStr[i] > '9') { okDigits = false; break; }
          parsed = parsed * 10U + static_cast<uint32_t>(idStr[i] - '0');
        }
        if (okDigits && parsed > 0) {
          outItem.id = parsed;
          hasId = true;
        }
      } else {
        uint32_t idVal = 0;
        if (cur.readUint32(idVal)) {
          if (idVal > 0) {
            outItem.id = idVal;
            hasId = true;
          }
        } else if (!cur.skipValue(2)) {
          return false;
        }
      }
    } else if (strcmp(key, "name") == 0) {
      if (cur.peek() == 'n') {
        if (!cur.readNull()) return false;
        rawName[0] = '\0';
      } else if (!cur.readString(rawName, sizeof(rawName))) {
        return false;
      }
    } else if (strcmp(key, "date") == 0) {
      if (cur.peek() == 'n') {
        if (!cur.readNull()) return false;
        rawDate[0] = '\0';
      } else if (!cur.readString(rawDate, sizeof(rawDate))) {
        return false;
      }
    } else if (strcmp(key, "type") == 0) {
      if (cur.peek() == 'n') {
        if (!cur.readNull()) return false;
        rawType[0] = '\0';
      } else if (!cur.readString(rawType, sizeof(rawType))) {
        return false;
      }
    } else if (strcmp(key, "enabled") == 0) {
      bool b = false;
      if (cur.readBool(b)) {
        enabledFlag = b;
      } else if (!cur.skipValue(2)) {
        return false;
      }
    } else if (strcmp(key, "repeat_yearly") == 0) {
      bool b = false;
      if (cur.readBool(b)) {
        repeatFlag = b;
      } else if (!cur.skipValue(2)) {
        return false;
      }
    } else {
      if (!cur.skipValue(2)) return false;
    }

    cur.skipWs();
    if (cur.peek() == ',') {
      cur.expect(',');
      continue;
    }
    if (cur.peek() == '}') {
      cur.expect('}');
      break;
    }
    return false;
  }

  sanitizeAsciiText(rawName, outItem.name, sizeof(outItem.name));
  CalendarDate parsedDate{};
  CelebrationType parsedType = CelebrationType::Custom;

  if (enabledFlag &&
      hasId &&
      outItem.name[0] != '\0' &&
      parseIsoDate(rawDate, parsedDate) &&
      parseCelebrationType(rawType, parsedType)) {
    outItem.date = parsedDate;
    outItem.type = parsedType;
    outItem.enabled = true;
    outItem.repeatYearly = repeatFlag;
    outValidItem = true;
  }
  return true;
}

} // namespace

bool parseDisplaySyncJson(const char* json, size_t len, DisplaySyncPayload& out) {
  out = DisplaySyncPayload{};
  if (json == nullptr || len == 0 || len > MAX_DISPLAY_SYNC_RESPONSE_BYTES) {
    return false;
  }

  JsonCursor cur(json, len);
  if (!cur.expect('{')) return false;

  bool seenOk = false;
  bool okValue = false;

  cur.skipWs();
  if (cur.peek() == '}') {
    return false;
  }

  char key[32];
  while (true) {
    if (!cur.readString(key, sizeof(key))) return false;
    if (!cur.expect(':')) return false;
    cur.skipWs();

    if (strcmp(key, "ok") == 0) {
      if (!cur.readBool(okValue)) return false;
      seenOk = true;
    } else if (strcmp(key, "server_time_iso") == 0) {
      if (cur.peek() == 'n') {
        if (!cur.readNull()) return false;
        out.hasServerTime = false;
        out.serverTimeIso[0] = '\0';
      } else {
        if (!cur.readString(out.serverTimeIso, sizeof(out.serverTimeIso))) return false;
        sanitizeAsciiText(out.serverTimeIso, out.serverTimeIso, sizeof(out.serverTimeIso));
        out.hasServerTime = (out.serverTimeIso[0] != '\0');
      }
    } else if (strcmp(key, "message") == 0) {
      if (cur.peek() == 'n') {
        if (!cur.readNull()) return false;
        out.message = PortalMessageData{};
      } else {
        if (!parseMessageObject(cur, out.message)) return false;
      }
    } else if (strcmp(key, "celebrations") == 0) {
      if (!cur.expect('[')) return false;
      cur.skipWs();
      if (cur.peek() == ']') {
        cur.expect(']');
      } else {
        while (true) {
          CelebrationItem item{};
          bool validItem = false;
          if (!parseCelebrationObject(cur, item, validItem)) return false;
          if (validItem && out.celebrationCount < MAX_CELEBRATIONS) {
            out.celebrations[out.celebrationCount++] = item;
          }
          cur.skipWs();
          if (cur.peek() == ',') {
            cur.expect(',');
            continue;
          }
          if (cur.peek() == ']') {
            cur.expect(']');
            break;
          }
          return false;
        }
      }
    } else {
      if (!cur.skipValue(1)) return false;
    }

    cur.skipWs();
    if (cur.peek() == ',') {
      cur.expect(',');
      continue;
    }
    if (cur.peek() == '}') {
      cur.expect('}');
      break;
    }
    return false;
  }

  cur.skipWs();
  if (!cur.eof()) return false;
  return seenOk && okValue;
}

void TripleTapDetector::reset() {
  _tapCount = 0;
  _lastTapAtMs = 0;
}

void TripleTapDetector::tick(uint32_t nowMs) {
  if (_tapCount > 0 && (uint32_t)(nowMs - _lastTapAtMs) > TRIPLE_TAP_MAX_GAP_MS) {
    _tapCount = 0;
  }
}

bool TripleTapDetector::registerShortTap(uint32_t nowMs) {
  if (_tapCount == 0 || (uint32_t)(nowMs - _lastTapAtMs) > TRIPLE_TAP_MAX_GAP_MS) {
    _tapCount = 1;
    _lastTapAtMs = nowMs;
    return false;
  }

  _tapCount++;
  _lastTapAtMs = nowMs;
  if (_tapCount >= 3) {
    _tapCount = 0;
    return true;
  }
  return false;
}

void DisplayController::reset() {
  _message = PortalMessageData{};
  _hasBaselineMessage = false;
  _celebrationCount = 0;
  memset(_celebrations, 0, sizeof(_celebrations));
  _matchingCount = 0;
  memset(_matchingIndices, 0, sizeof(_matchingIndices));
  _lastEvaluatedDate = CalendarDate{};
  _hasEvaluatedDate = false;
  _celebrationShownAtMs = 0;
  _dismissedActive = false;
  _dismissRestoredPending = false;
  _dismissedDate = CalendarDate{};
  _dismissedAtMs = 0;
  _dismissedDurationMs = CELEBRATION_DISMISS_MS;
  _dismissedUntilEpoch = 0;
  _interruptActive = false;
  _interruptFromCooldown = false;
  _interruptStartedAtMs = 0;
  _tripleTap.reset();
}

bool DisplayController::isValidNvsCache(const DisplayNvsCache& cache) const {
  if (cache.magic != DISPLAY_CACHE_MAGIC || cache.version != DISPLAY_CACHE_VERSION) {
    return false;
  }
  if (cache.celebrationCount > MAX_CELEBRATIONS) {
    return false;
  }
  return true;
}

bool DisplayController::isValidDismissalRecord(const DismissalNvsRecord& rec) const {
  if (rec.magic != DISMISS_RECORD_MAGIC || rec.version != DISMISS_RECORD_VERSION) {
    return false;
  }
  if (rec.active == 0) {
    return true;
  }
  return rec.date.isValid();
}

void DisplayController::loadFromNvs(const DisplayNvsCache& cache, const DismissalNvsRecord* dismissRecord) {
  reset();
  if (isValidNvsCache(cache)) {
    sanitizeAsciiText(cache.message.text, _message.text, sizeof(_message.text));
    sanitizeAsciiText(cache.message.updatedAt, _message.updatedAt, sizeof(_message.updatedAt));
    _message.enabled = cache.message.enabled && (_message.text[0] != '\0');
    if (!_message.enabled) {
      _message.text[0] = '\0';
      _message.updatedAt[0] = '\0';
    }
    _hasBaselineMessage = true;

    for (uint8_t i = 0; i < cache.celebrationCount && _celebrationCount < MAX_CELEBRATIONS; ++i) {
      CelebrationItem item = cache.celebrations[i];
      item.name[MAX_CELEBRATION_NAME_LEN] = '\0';
      sanitizeAsciiText(item.name, item.name, sizeof(item.name));
      if (item.enabled && item.id > 0 && item.name[0] != '\0' && item.date.isValid()) {
        _celebrations[_celebrationCount++] = item;
      }
    }
  }

  if (dismissRecord != nullptr && isValidDismissalRecord(*dismissRecord) && dismissRecord->active != 0) {
    _dismissedActive = true;
    _dismissRestoredPending = true;
    _dismissedDate = dismissRecord->date;
    _dismissedUntilEpoch = dismissRecord->dismissedUntilEpoch;
    _dismissedAtMs = 0;
    _dismissedDurationMs = CELEBRATION_DISMISS_MS;
  }
}

void DisplayController::exportNvsCache(DisplayNvsCache& outCache) const {
  memset(&outCache, 0, sizeof(outCache));
  outCache.magic = DISPLAY_CACHE_MAGIC;
  outCache.version = DISPLAY_CACHE_VERSION;
  outCache.message = _message;
  outCache.celebrationCount = _celebrationCount;
  for (uint8_t i = 0; i < _celebrationCount; ++i) {
    outCache.celebrations[i] = _celebrations[i];
  }
}

void DisplayController::exportDismissalRecord(DismissalNvsRecord& outRecord) const {
  memset(&outRecord, 0, sizeof(outRecord));
  outRecord.magic = DISMISS_RECORD_MAGIC;
  outRecord.version = DISMISS_RECORD_VERSION;
  outRecord.active = _dismissedActive ? 1 : 0;
  if (_dismissedActive) {
    outRecord.date = _dismissedDate;
    outRecord.dismissedUntilEpoch = _dismissedUntilEpoch;
  }
}

bool DisplayController::reconcileRestoredDismissal(CalendarDate todayIst, int64_t epochSec, uint32_t nowMs) {
  if (!_dismissRestoredPending || !todayIst.isValid()) {
    return false;
  }
  _dismissRestoredPending = false;

  if (!_dismissedActive || _dismissedDate != todayIst) {
    _dismissedActive = false;
    _dismissedDate = CalendarDate{};
    _dismissedUntilEpoch = 0;
    return true;
  }

  if (_dismissedUntilEpoch > 0 && epochSec >= VALID_EPOCH_THRESHOLD) {
    if (epochSec >= _dismissedUntilEpoch) {
      _dismissedActive = false;
      _dismissedDate = CalendarDate{};
      _dismissedUntilEpoch = 0;
      return true;
    }
    int64_t remSec = _dismissedUntilEpoch - epochSec;
    if (remSec > static_cast<int64_t>(CELEBRATION_DISMISS_MS / 1000UL)) {
      remSec = static_cast<int64_t>(CELEBRATION_DISMISS_MS / 1000UL);
    }
    _dismissedAtMs = nowMs;
    _dismissedDurationMs = static_cast<uint32_t>(remSec) * 1000UL;
    return false;
  }

  _dismissedAtMs = nowMs;
  _dismissedDurationMs = CELEBRATION_DISMISS_MS;
  return false;
}

void DisplayController::recomputeMatching(CalendarDate todayIst, bool hasValidTime, uint32_t nowMs) {
  const uint8_t prevMatchingCount = _matchingCount;
  const bool dateChanged = (!_hasEvaluatedDate || _lastEvaluatedDate != todayIst);

  _matchingCount = 0;
  if (!hasValidTime || !todayIst.isValid()) {
    _hasEvaluatedDate = false;
    return;
  }

  for (uint8_t i = 0; i < _celebrationCount; ++i) {
    if (doesCelebrationMatchDate(_celebrations[i], todayIst)) {
      _matchingIndices[_matchingCount++] = i;
    }
  }

  if (dateChanged || (prevMatchingCount == 0 && _matchingCount > 0)) {
    _celebrationShownAtMs = nowMs;
  }
  _lastEvaluatedDate = todayIst;
  _hasEvaluatedDate = true;
}

bool DisplayController::applySyncPayload(
  const DisplaySyncPayload& payload,
  bool hasValidTime,
  CalendarDate todayIst,
  int64_t epochSec,
  uint32_t nowMs
) {
  bool dismissDirty = update(hasValidTime, todayIst, epochSec, nowMs);

  PortalMessageData incoming{};
  sanitizeAsciiText(payload.message.text, incoming.text, sizeof(incoming.text));
  sanitizeAsciiText(payload.message.updatedAt, incoming.updatedAt, sizeof(incoming.updatedAt));
  incoming.enabled = payload.message.enabled && (incoming.text[0] != '\0');
  if (!incoming.enabled) {
    incoming.text[0] = '\0';
    incoming.updatedAt[0] = '\0';
  }

  bool isNewOrUpdatedEnabled = false;
  if (incoming.enabled) {
    if (!_hasBaselineMessage) {
      isNewOrUpdatedEnabled = true;
    } else if (!_message.enabled) {
      isNewOrUpdatedEnabled = true;
    } else if (strcmp(_message.text, incoming.text) != 0) {
      isNewOrUpdatedEnabled = true;
    } else if (incoming.updatedAt[0] != '\0' && strcmp(_message.updatedAt, incoming.updatedAt) != 0) {
      isNewOrUpdatedEnabled = true;
    }
  }

  uint32_t prevMatchIds[MAX_CELEBRATIONS] = {};
  const uint8_t prevMatchCount = _matchingCount;
  for (uint8_t i = 0; i < prevMatchCount; ++i) {
    prevMatchIds[i] = _celebrations[_matchingIndices[i]].id;
  }

  // Update stored celebrations cleanly within bounded capacity.
  _celebrationCount = 0;
  for (uint8_t i = 0; i < payload.celebrationCount && _celebrationCount < MAX_CELEBRATIONS; ++i) {
    CelebrationItem item = payload.celebrations[i];
    sanitizeAsciiText(item.name, item.name, sizeof(item.name));
    if (item.enabled && item.id > 0 && item.name[0] != '\0' && item.date.isValid()) {
      _celebrations[_celebrationCount++] = item;
    }
  }
  if (_celebrationCount < MAX_CELEBRATIONS) {
    memset(&_celebrations[_celebrationCount], 0, (MAX_CELEBRATIONS - _celebrationCount) * sizeof(CelebrationItem));
  }
  // Keep deterministic ascending order by id without dropping any item.
  for (uint8_t i = 1; i < _celebrationCount; ++i) {
    CelebrationItem keyItem = _celebrations[i];
    int j = static_cast<int>(i) - 1;
    while (j >= 0 && _celebrations[j].id > keyItem.id) {
      _celebrations[j + 1] = _celebrations[j];
      --j;
    }
    _celebrations[j + 1] = keyItem;
  }

  recomputeMatching(todayIst, hasValidTime, nowMs);
  if (_matchingCount < MAX_CELEBRATIONS) {
    memset(&_matchingIndices[_matchingCount], 0, (MAX_CELEBRATIONS - _matchingCount) * sizeof(uint8_t));
  }

  if (_matchingCount > 0) {
    bool matchingSetChanged = (_matchingCount != prevMatchCount);
    if (!matchingSetChanged) {
      for (uint8_t i = 0; i < _matchingCount; ++i) {
        if (_celebrations[_matchingIndices[i]].id != prevMatchIds[i]) {
          matchingSetChanged = true;
          break;
        }
      }
    }
    if (matchingSetChanged) {
      _celebrationShownAtMs = nowMs;
    }
  }

  // If the server snapshot removed every celebration (or every celebration for today),
  // clear any active/restored dismissal state so deleted celebrations leave no stale state.
  if ((_celebrationCount == 0 || (hasValidTime && todayIst.isValid() && _matchingCount == 0)) &&
      (_dismissedActive || _dismissRestoredPending)) {
    _dismissedActive = false;
    _dismissRestoredPending = false;
    _dismissedDate = CalendarDate{};
    _dismissedUntilEpoch = 0;
    _tripleTap.reset();
    dismissDirty = true;
  }

  _message = incoming;
  _hasBaselineMessage = true;

  if (!_message.enabled) {
    _interruptActive = false;
    _interruptFromCooldown = false;
    _interruptStartedAtMs = 0;
    return dismissDirty;
  }

  if (isNewOrUpdatedEnabled && _matchingCount > 0) {
    _interruptActive = true;
    _interruptStartedAtMs = nowMs;
    _interruptFromCooldown = _dismissedActive;
  } else if (_matchingCount == 0) {
    // No celebration active: enabled message displays continuously in Priority 4.
    _interruptActive = false;
    _interruptFromCooldown = false;
  }

  return dismissDirty;
}

bool DisplayController::update(
  bool hasValidTime,
  CalendarDate todayIst,
  int64_t epochSec,
  uint32_t nowMs
) {
  _tripleTap.tick(nowMs);
  bool dismissDirty = false;

  if (!hasValidTime || !todayIst.isValid()) {
    _matchingCount = 0;
    _hasEvaluatedDate = false;
    if (_interruptActive && (uint32_t)(nowMs - _interruptStartedAtMs) >= MESSAGE_INTERRUPT_MS) {
      _interruptActive = false;
      _interruptFromCooldown = false;
    }
    return false;
  }

  if (reconcileRestoredDismissal(todayIst, epochSec, nowMs)) {
    dismissDirty = true;
  }

  if (_dismissedActive && _dismissedDate != todayIst) {
    _dismissedActive = false;
    _dismissedDate = CalendarDate{};
    _dismissedUntilEpoch = 0;
    _tripleTap.reset();
    dismissDirty = true;
  }

  if (_dismissedActive && (uint32_t)(nowMs - _dismissedAtMs) >= _dismissedDurationMs) {
    _dismissedActive = false;
    _dismissedDate = CalendarDate{};
    _dismissedUntilEpoch = 0;
    dismissDirty = true;
  }

  recomputeMatching(todayIst, true, nowMs);

  if (_interruptActive) {
    if (!_message.enabled || _message.text[0] == '\0') {
      _interruptActive = false;
      _interruptFromCooldown = false;
    } else if ((uint32_t)(nowMs - _interruptStartedAtMs) >= MESSAGE_INTERRUPT_MS) {
      _interruptActive = false;
      if (_interruptFromCooldown && _matchingCount > 0) {
        _dismissedActive = false;
        _dismissedDate = CalendarDate{};
        _dismissedUntilEpoch = 0;
        dismissDirty = true;
      }
      _interruptFromCooldown = false;
    } else if (_matchingCount == 0) {
      // If celebration ended (midnight rollover), drop interrupt cleanly to Priority 4 message.
      _interruptActive = false;
      _interruptFromCooldown = false;
    }
  }

  return dismissDirty;
}

bool DisplayController::handleCelebrationShortTap(
  uint32_t nowMs,
  bool hasValidTime,
  CalendarDate todayIst,
  int64_t epochSec
) {
  if (_matchingCount == 0 || _dismissedActive || _interruptActive || !hasValidTime || !todayIst.isValid()) {
    _tripleTap.reset();
    return false;
  }

  if (!_tripleTap.registerShortTap(nowMs)) {
    return false;
  }

  _dismissedActive = true;
  _dismissRestoredPending = false;
  _dismissedDate = todayIst;
  _dismissedAtMs = nowMs;
  _dismissedDurationMs = CELEBRATION_DISMISS_MS;
  _dismissedUntilEpoch = (epochSec >= VALID_EPOCH_THRESHOLD)
    ? (epochSec + static_cast<int64_t>(CELEBRATION_DISMISS_MS / 1000UL))
    : 0;
  return true;
}

void DisplayController::resetTripleTap() {
  _tripleTap.reset();
}

ForegroundMode DisplayController::resolveForegroundMode() const {
  if (_interruptActive && _message.enabled && _message.text[0] != '\0') {
    return ForegroundMode::MessageInterrupt;
  }
  if (_matchingCount > 0 && !_dismissedActive) {
    return ForegroundMode::Celebration;
  }
  if (_message.enabled && _message.text[0] != '\0') {
    return ForegroundMode::PortalMessage;
  }
  return ForegroundMode::Eyes;
}

ScreenPriorityTarget DisplayController::resolveScreenPriority(bool interactiveScreenActive) const {
  if (interactiveScreenActive) {
    return ScreenPriorityTarget::InteractiveScreen;
  }
  switch (resolveForegroundMode()) {
    case ForegroundMode::MessageInterrupt: return ScreenPriorityTarget::MessageInterrupt;
    case ForegroundMode::Celebration:      return ScreenPriorityTarget::Celebration;
    case ForegroundMode::PortalMessage:    return ScreenPriorityTarget::PortalMessage;
    case ForegroundMode::Eyes:             return ScreenPriorityTarget::NormalEyes;
  }
  return ScreenPriorityTarget::NormalEyes;
}

const CelebrationItem* DisplayController::activeCelebration(uint32_t nowMs, uint8_t* outIndex) const {
  if (_matchingCount == 0) {
    if (outIndex != nullptr) *outIndex = 0;
    return nullptr;
  }
  uint8_t slot = 0;
  if (_matchingCount > 1) {
    const uint32_t elapsed = static_cast<uint32_t>(nowMs - _celebrationShownAtMs);
    slot = static_cast<uint8_t>((elapsed / CELEBRATION_ROTATE_MS) % _matchingCount);
  }
  if (outIndex != nullptr) {
    *outIndex = slot;
  }
  return &_celebrations[_matchingIndices[slot]];
}

uint32_t DisplayController::interruptRemainingMs(uint32_t nowMs) const {
  if (!_interruptActive) return 0;
  const uint32_t elapsed = static_cast<uint32_t>(nowMs - _interruptStartedAtMs);
  return (elapsed >= MESSAGE_INTERRUPT_MS) ? 0 : (MESSAGE_INTERRUPT_MS - elapsed);
}

uint32_t DisplayController::dismissalRemainingMs(uint32_t nowMs) const {
  if (!_dismissedActive) return 0;
  const uint32_t elapsed = static_cast<uint32_t>(nowMs - _dismissedAtMs);
  return (elapsed >= _dismissedDurationMs) ? 0 : (_dismissedDurationMs - elapsed);
}

namespace {

struct TierMetrics {
  CelebrationFontTier tier;
  uint16_t maxWidthPx;
  uint8_t maxLines;
  int16_t ascent;
  int16_t descentAbs;
  int16_t lineStep;
};

static constexpr TierMetrics kCelebrationTiers[] = {
  { CelebrationFontTier::HelvB12,    104, 2, 12, 3, 15 },
  { CelebrationFontTier::HelvB10,    108, 2, 11, 3, 13 },
  { CelebrationFontTier::HelvB08,    112, 3,  8, 2, 11 },
  { CelebrationFontTier::Fixed6x13B, 120, 3, 10, 2, 12 }
};

uint16_t fallbackMeasureWidth(CelebrationFontTier tier, const char* text, void*) {
  if (!text) return 0;
  const size_t len = strlen(text);
  switch (tier) {
    case CelebrationFontTier::HelvB12:    return static_cast<uint16_t>(len * 8U);
    case CelebrationFontTier::HelvB10:    return static_cast<uint16_t>(len * 7U);
    case CelebrationFontTier::HelvB08:    return static_cast<uint16_t>(len * 6U);
    case CelebrationFontTier::Fixed6x13B: return static_cast<uint16_t>(len * 6U);
  }
  return static_cast<uint16_t>(len * 6U);
}

void appendEllipsisPixelBounded(
  char* line,
  size_t lineBufSize,
  CelebrationFontTier tier,
  uint16_t maxWidthPx,
  CelebrationMeasureWidthFn measureFn,
  void* measureCtx
) {
  if (!line || lineBufSize < 4) return;
  size_t len = strlen(line);
  while (true) {
    if (len + 3 < lineBufSize) {
      char cand[MAX_CELEBRATION_NAME_LEN + 1];
      memcpy(cand, line, len);
      cand[len] = '.';
      cand[len + 1] = '.';
      cand[len + 2] = '.';
      cand[len + 3] = '\0';
      if (measureFn(tier, cand, measureCtx) <= maxWidthPx || len == 0) {
        memcpy(line, cand, len + 4);
        return;
      }
    }
    if (len == 0) break;
    --len;
  }
}

bool wrapTextByMeasuredWidth(
  const char* text,
  const TierMetrics& metrics,
  CelebrationMeasureWidthFn measureFn,
  void* measureCtx,
  char outLines[CELEBRATION_MAX_DISPLAY_LINES][MAX_CELEBRATION_NAME_LEN + 1],
  uint16_t outWidths[CELEBRATION_MAX_DISPLAY_LINES],
  uint8_t& outLineCount,
  bool& outTruncated
) {
  outLineCount = 0;
  outTruncated = false;
  if (!text || text[0] == '\0') return true;

  const char* p = text;
  while (*p != '\0') {
    while (*p == ' ') ++p;
    if (*p == '\0') break;

    if (outLineCount >= metrics.maxLines) {
      outTruncated = true;
      return false;
    }

    char lineBuf[MAX_CELEBRATION_NAME_LEN + 1] = {};
    size_t lineLen = 0;

    while (*p != '\0') {
      while (*p == ' ') ++p;
      if (*p == '\0') break;

      const char* wordStart = p;
      while (*p != '\0' && *p != ' ') ++p;
      const size_t wordLen = static_cast<size_t>(p - wordStart);

      char cand[MAX_CELEBRATION_NAME_LEN + 1] = {};
      if (lineLen > 0) {
        memcpy(cand, lineBuf, lineLen);
        cand[lineLen] = ' ';
        const size_t copyLen = (lineLen + 1 + wordLen <= MAX_CELEBRATION_NAME_LEN)
          ? wordLen
          : (MAX_CELEBRATION_NAME_LEN - lineLen - 1);
        memcpy(cand + lineLen + 1, wordStart, copyLen);
        cand[lineLen + 1 + copyLen] = '\0';
      } else {
        const size_t copyLen = (wordLen <= MAX_CELEBRATION_NAME_LEN) ? wordLen : MAX_CELEBRATION_NAME_LEN;
        memcpy(cand, wordStart, copyLen);
        cand[copyLen] = '\0';
      }

      if (measureFn(metrics.tier, cand, measureCtx) <= metrics.maxWidthPx) {
        lineLen = strlen(cand);
        memcpy(lineBuf, cand, lineLen + 1);
        continue;
      }

      if (lineLen > 0) {
        // Rewind to retry this word on the next line.
        p = wordStart;
        break;
      }

      // Single word exceeds maxWidthPx: split cleanly inside the word without infinite loop.
      size_t fitLen = wordLen;
      if (fitLen > MAX_CELEBRATION_NAME_LEN) fitLen = MAX_CELEBRATION_NAME_LEN;
      while (fitLen > 1) {
        memcpy(cand, wordStart, fitLen);
        cand[fitLen] = '\0';
        if (measureFn(metrics.tier, cand, measureCtx) <= metrics.maxWidthPx) {
          break;
        }
        --fitLen;
      }
      if (fitLen == 0) fitLen = 1;
      memcpy(lineBuf, wordStart, fitLen);
      lineBuf[fitLen] = '\0';
      lineLen = fitLen;
      p = wordStart + fitLen;
      break;
    }

    if (lineLen == 0) break;
    memcpy(outLines[outLineCount], lineBuf, lineLen + 1);
    outWidths[outLineCount] = measureFn(metrics.tier, lineBuf, measureCtx);
    outLineCount++;
  }

  return true;
}

inline int16_t clampInt16(int32_t v, int16_t lo, int16_t hi) {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return static_cast<int16_t>(v);
}

void addUniqueFireworkPoint(
  FireworkFramePoints& frame,
  int16_t x,
  int16_t y,
  const PixelRect& textSafeBox
) {
  if (x < 0 || x >= static_cast<int16_t>(OLED_SCREEN_WIDTH) ||
      y < 0 || y >= static_cast<int16_t>(OLED_SCREEN_HEIGHT)) {
    return;
  }
  if (textSafeBox.contains(x, y)) {
    return;
  }
  for (uint8_t i = 0; i < frame.pointCount; ++i) {
    if (frame.points[i].x == x && frame.points[i].y == y) {
      return;
    }
  }
  if (frame.pointCount < FIREWORK_MAX_POINTS) {
    frame.points[frame.pointCount++] = FireworkPoint{x, y};
  }
}

struct FireworkSlot {
  int16_t launchX;
  int16_t launchY;
  int16_t burstX;
  int16_t burstY;
  int16_t maxRadius;
  FireworkPattern pattern;
};

static constexpr FireworkSlot kDefaultSlots[FIREWORK_PRESET_COUNT] = {
  { 123, 63, 114, 10, 10, FireworkPattern::Starburst8 },     // Top-Right corner
  {   4, 63,  13, 10, 10, FireworkPattern::Crossette },      // Top-Left corner
  {   5, 63,  15, 53,  9, FireworkPattern::RingCracker },    // Bottom-Left corner
  { 122, 63, 112, 53,  9, FireworkPattern::WillowCascade },  // Bottom-Right corner
  {   5, 63,  14, 26, 10, FireworkPattern::RingCracker },    // Mid-Left (or High Top-Left)
  { 122, 63, 113, 26, 10, FireworkPattern::Starburst8 }      // Mid-Right (or High Top-Right)
};

// Fixed-point (scale = 1000) unit ray vectors for 8-ray & 12-ray starbursts.
static constexpr int16_t kDir8X[8]  = { 1000,  707,    0, -707, -1000, -707,     0,  707 };
static constexpr int16_t kDir8Y[8]  = {    0,  707, 1000,  707,     0, -707, -1000, -707 };
static constexpr int16_t kDir12X[12] = { 1000, 866, 500, 0, -500, -866, -1000, -866, -500,    0,  500,  866 };
static constexpr int16_t kDir12Y[12] = {    0, 500, 866, 1000, 866, 500,    0, -500, -866, -1000, -866, -500 };

int16_t scaleRayCoord(int16_t unit1000, int16_t radius) {
  const int32_t prod = static_cast<int32_t>(unit1000) * radius;
  return static_cast<int16_t>((prod >= 0) ? ((prod + 500) / 1000) : ((prod - 500) / 1000));
}

} // namespace

CelebrationTextLayout planCelebrationTextLayout(
  const char* rawName,
  CelebrationMeasureWidthFn measureWidthFn,
  void* measureCtx
) {
  CelebrationTextLayout layout{};
  CelebrationMeasureWidthFn fn = measureWidthFn ? measureWidthFn : fallbackMeasureWidth;

  char clean[MAX_CELEBRATION_NAME_LEN + 1] = {};
  sanitizeAsciiText(rawName ? rawName : "", clean, sizeof(clean));
  if (clean[0] == '\0') {
    snprintf(clean, sizeof(clean), "Celebration");
  }

  size_t chosenTierIdx = sizeof(kCelebrationTiers) / sizeof(kCelebrationTiers[0]) - 1;
  bool fitsCompletely = false;
  for (size_t i = 0; i < sizeof(kCelebrationTiers) / sizeof(kCelebrationTiers[0]); ++i) {
    char candLines[CELEBRATION_MAX_DISPLAY_LINES][MAX_CELEBRATION_NAME_LEN + 1] = {};
    uint16_t candWidths[CELEBRATION_MAX_DISPLAY_LINES] = {};
    uint8_t candCount = 0;
    bool candTrunc = false;
    if (wrapTextByMeasuredWidth(
          clean, kCelebrationTiers[i], fn, measureCtx,
          candLines, candWidths, candCount, candTrunc)) {
      chosenTierIdx = i;
      layout.fontTier = kCelebrationTiers[i].tier;
      layout.lineCount = candCount;
      for (uint8_t r = 0; r < candCount; ++r) {
        memcpy(layout.lines[r], candLines[r], MAX_CELEBRATION_NAME_LEN + 1);
        layout.lineWidths[r] = candWidths[r];
      }
      layout.truncated = false;
      fitsCompletely = true;
      break;
    }
  }

  const TierMetrics& chosen = kCelebrationTiers[chosenTierIdx];
  if (!fitsCompletely) {
    bool candTrunc = false;
    wrapTextByMeasuredWidth(
      clean, chosen, fn, measureCtx,
      layout.lines, layout.lineWidths, layout.lineCount, candTrunc
    );
    if (layout.lineCount == 0) {
      layout.lineCount = 1;
      snprintf(layout.lines[0], sizeof(layout.lines[0]), "%s", clean);
    }
    if (candTrunc && layout.lineCount > 0) {
      const uint8_t last = static_cast<uint8_t>(layout.lineCount - 1);
      appendEllipsisPixelBounded(layout.lines[last], sizeof(layout.lines[last]), chosen.tier, chosen.maxWidthPx, fn, measureCtx);
    }
    for (uint8_t r = 0; r < layout.lineCount; ++r) {
      layout.lineWidths[r] = fn(chosen.tier, layout.lines[r], measureCtx);
    }
    layout.fontTier = chosen.tier;
    layout.truncated = true;
  }

  const int16_t blockHeight = static_cast<int16_t>(
    chosen.ascent + static_cast<int16_t>(layout.lineCount - 1) * chosen.lineStep + chosen.descentAbs
  );
  int16_t topY = static_cast<int16_t>((static_cast<int16_t>(OLED_SCREEN_HEIGHT) - blockHeight) / 2);
  if (topY < 2) topY = 2;

  int16_t minX = static_cast<int16_t>(OLED_SCREEN_WIDTH);
  int16_t maxX = -1;
  for (uint8_t r = 0; r < layout.lineCount; ++r) {
    int32_t x = (static_cast<int32_t>(OLED_SCREEN_WIDTH) - static_cast<int32_t>(layout.lineWidths[r])) / 2;
    if (x < 2) x = 2;
    layout.lineX[r] = static_cast<int16_t>(x);
    layout.lineBaselineY[r] = static_cast<int16_t>(topY + chosen.ascent + static_cast<int16_t>(r) * chosen.lineStep);
    if (layout.lineX[r] < minX) minX = layout.lineX[r];
    const int16_t right = static_cast<int16_t>(layout.lineX[r] + static_cast<int16_t>(layout.lineWidths[r]) - 1);
    if (right > maxX) maxX = right;
  }

  if (maxX >= minX) {
    static constexpr int16_t SAFE_PAD_X = 4;
    static constexpr int16_t SAFE_PAD_Y = 3;
    layout.safeTextBox.x0 = clampInt16(minX - SAFE_PAD_X, 0, static_cast<int16_t>(OLED_SCREEN_WIDTH - 1));
    layout.safeTextBox.x1 = clampInt16(maxX + SAFE_PAD_X, 0, static_cast<int16_t>(OLED_SCREEN_WIDTH - 1));
    layout.safeTextBox.y0 = clampInt16(topY - SAFE_PAD_Y, 0, static_cast<int16_t>(OLED_SCREEN_HEIGHT - 1));
    layout.safeTextBox.y1 = clampInt16(topY + blockHeight - 1 + SAFE_PAD_Y, 0, static_cast<int16_t>(OLED_SCREEN_HEIGHT - 1));
  }

  return layout;
}

void FireworkAnimator::reset() {
  _active = false;
  _cycleStartMs = 0;
  _cycleIndex = 0;
  _hasRendered = false;
  _lastRenderedCycle = 0;
  _lastRenderedStep = 0;
  _lastRenderedAtMs = 0;
}

void FireworkAnimator::start(uint32_t nowMs) {
  _active = true;
  _cycleStartMs = nowMs;
  _cycleIndex = 0;
  _hasRendered = false;
  _lastRenderedCycle = 0;
  _lastRenderedStep = 0;
  _lastRenderedAtMs = nowMs;
}

FireworkPhase FireworkAnimator::phaseForElapsedMs(uint16_t elapsedMs) const {
  if (!_active) return FireworkPhase::Inactive;
  if (elapsedMs < FIREWORK_LAUNCH_MS) return FireworkPhase::Launch;
  if (elapsedMs < FIREWORK_BURST_END_MS) return FireworkPhase::Burst;
  if (elapsedMs < FIREWORK_FADE_END_MS) return FireworkPhase::Fade;
  return FireworkPhase::Idle;
}

FireworkPattern FireworkAnimator::patternForCycle(uint32_t cycleIdx) const {
  return kDefaultSlots[cycleIdx % FIREWORK_PRESET_COUNT].pattern;
}

void FireworkAnimator::normalizeElapsed(uint32_t nowMs, uint32_t& outCycleIdx, uint16_t& outElapsedMs) const {
  const uint32_t delta = static_cast<uint32_t>(nowMs - _cycleStartMs);
  const uint32_t advance = delta / FIREWORK_CYCLE_MS;
  outCycleIdx = _cycleIndex + advance;
  outElapsedMs = static_cast<uint16_t>(delta % FIREWORK_CYCLE_MS);
}

uint16_t FireworkAnimator::currentCycleElapsedMs(uint32_t nowMs) const {
  if (!_active) return 0;
  uint32_t cycleIdx = 0;
  uint16_t elapsed = 0;
  normalizeElapsed(nowMs, cycleIdx, elapsed);
  return elapsed;
}

bool FireworkAnimator::tick(uint32_t nowMs, bool celebrationActive) {
  if (!celebrationActive) {
    reset();
    return false;
  }
  if (!_active) {
    start(nowMs);
    return true;
  }

  const uint32_t delta = static_cast<uint32_t>(nowMs - _cycleStartMs);
  if (delta >= FIREWORK_CYCLE_MS) {
    const uint32_t advance = delta / FIREWORK_CYCLE_MS;
    _cycleIndex += advance;
    _cycleStartMs = static_cast<uint32_t>(_cycleStartMs + advance * FIREWORK_CYCLE_MS);
  }

  const uint16_t elapsedMs = static_cast<uint16_t>(static_cast<uint32_t>(nowMs - _cycleStartMs));
  uint8_t rawStep = static_cast<uint8_t>(elapsedMs / FIREWORK_FRAME_INTERVAL_MS);
  if (rawStep > FIREWORK_IDLE_STEP) rawStep = FIREWORK_IDLE_STEP;

  if (!_hasRendered) {
    return true;
  }
  if (_cycleIndex == _lastRenderedCycle && rawStep == _lastRenderedStep) {
    return false;
  }
  if (_cycleIndex == _lastRenderedCycle &&
      static_cast<uint32_t>(nowMs - _lastRenderedAtMs) < FIREWORK_FRAME_INTERVAL_MS) {
    return false;
  }
  return true;
}

void FireworkAnimator::markRendered(uint32_t nowMs) {
  if (!_active) return;
  uint32_t cycleIdx = 0;
  uint16_t elapsedMs = 0;
  normalizeElapsed(nowMs, cycleIdx, elapsedMs);
  uint8_t rawStep = static_cast<uint8_t>(elapsedMs / FIREWORK_FRAME_INTERVAL_MS);
  if (rawStep > FIREWORK_IDLE_STEP) rawStep = FIREWORK_IDLE_STEP;

  _hasRendered = true;
  _lastRenderedCycle = cycleIdx;
  _lastRenderedStep = rawStep;
  _lastRenderedAtMs = nowMs;
}

void FireworkAnimator::computeFramePoints(
  uint32_t nowMs,
  const PixelRect& textSafeBox,
  FireworkFramePoints& out
) const {
  out = FireworkFramePoints{};
  if (!_active) {
    out.phase = FireworkPhase::Inactive;
    return;
  }

  uint32_t cycleIdx = 0;
  uint16_t elapsedMs = 0;
  normalizeElapsed(nowMs, cycleIdx, elapsedMs);

  const uint8_t slotIdx = static_cast<uint8_t>(cycleIdx % FIREWORK_PRESET_COUNT);
  FireworkSlot slot = kDefaultSlots[slotIdx];

  // If text occupies mid-side margins (long names), move side slots smoothly into open upper sky.
  if (slotIdx == 4 && textSafeBox.isValid() && textSafeBox.x0 < 25) {
    slot.launchX = 2;
    slot.launchY = 16;
    slot.burstX = 34;
    slot.burstY = 7;
    slot.maxRadius = 7;
  } else if (slotIdx == 5 && textSafeBox.isValid() && textSafeBox.x1 > 102) {
    slot.launchX = 125;
    slot.launchY = 16;
    slot.burstX = 93;
    slot.burstY = 7;
    slot.maxRadius = 7;
  }

  out.cycleIndex = cycleIdx;
  out.cycleElapsedMs = elapsedMs;
  out.slotIndex = slotIdx;
  out.pattern = slot.pattern;
  out.phase = phaseForElapsedMs(elapsedMs);

  if (out.phase == FireworkPhase::Idle) {
    return;
  }

  const uint8_t step = static_cast<uint8_t>(elapsedMs / FIREWORK_FRAME_INTERVAL_MS);

  if (out.phase == FireworkPhase::Launch) {
    const int16_t prog = static_cast<int16_t>(step + 1); // 1..5
    const int16_t rx = static_cast<int16_t>(slot.launchX + ((slot.burstX - slot.launchX) * prog) / 5);
    const int16_t ry = static_cast<int16_t>(slot.launchY + ((slot.burstY - slot.launchY) * prog) / 5);
    addUniqueFireworkPoint(out, rx, ry, textSafeBox);
    if (prog >= 2) {
      const int16_t prevX = static_cast<int16_t>(slot.launchX + ((slot.burstX - slot.launchX) * (prog - 1)) / 5);
      const int16_t prevY = static_cast<int16_t>(slot.launchY + ((slot.burstY - slot.launchY) * (prog - 1)) / 5);
      const int16_t midX = static_cast<int16_t>((rx + prevX) / 2);
      const int16_t midY = static_cast<int16_t>((ry + prevY) / 2);
      addUniqueFireworkPoint(out, midX, midY, textSafeBox);
      addUniqueFireworkPoint(out, prevX, prevY, textSafeBox);
    }
    return;
  }

  if (out.phase == FireworkPhase::Burst) {
    const int16_t b = static_cast<int16_t>(step - 5); // 0..8
    if (b == 0) {
      addUniqueFireworkPoint(out, slot.burstX, slot.burstY, textSafeBox);
      addUniqueFireworkPoint(out, slot.burstX - 1, slot.burstY, textSafeBox);
      addUniqueFireworkPoint(out, slot.burstX + 1, slot.burstY, textSafeBox);
      addUniqueFireworkPoint(out, slot.burstX, slot.burstY - 1, textSafeBox);
      addUniqueFireworkPoint(out, slot.burstX, slot.burstY + 1, textSafeBox);
      addUniqueFireworkPoint(out, slot.burstX - 2, slot.burstY - 2, textSafeBox);
      addUniqueFireworkPoint(out, slot.burstX + 2, slot.burstY - 2, textSafeBox);
      addUniqueFireworkPoint(out, slot.burstX - 2, slot.burstY + 2, textSafeBox);
      addUniqueFireworkPoint(out, slot.burstX + 2, slot.burstY + 2, textSafeBox);
      return;
    }

    const int16_t radius = static_cast<int16_t>(2 + ((slot.maxRadius - 2) * b) / 8);
    const int16_t innerRadius = static_cast<int16_t>((b >= 5) ? (radius * 2 / 3) : (radius / 2));

    switch (slot.pattern) {
      case FireworkPattern::Starburst8:
        for (uint8_t i = 0; i < 8; ++i) {
          addUniqueFireworkPoint(
            out,
            static_cast<int16_t>(slot.burstX + scaleRayCoord(kDir8X[i], radius)),
            static_cast<int16_t>(slot.burstY + scaleRayCoord(kDir8Y[i], radius)),
            textSafeBox
          );
          if (b <= 6) {
            addUniqueFireworkPoint(
              out,
              static_cast<int16_t>(slot.burstX + scaleRayCoord(kDir8X[i], innerRadius)),
              static_cast<int16_t>(slot.burstY + scaleRayCoord(kDir8Y[i], innerRadius)),
              textSafeBox
            );
          }
        }
        break;

      case FireworkPattern::Crossette: {
        const int16_t split = static_cast<int16_t>((b >= 3) ? (b - 2) : 0);
        for (uint8_t d = 0; d < 4; ++d) {
          const int16_t dx = scaleRayCoord(kDir8X[d * 2], radius);
          const int16_t dy = scaleRayCoord(kDir8Y[d * 2], radius);
          const int16_t tipX = static_cast<int16_t>(slot.burstX + dx);
          const int16_t tipY = static_cast<int16_t>(slot.burstY + dy);
          if (split == 0) {
            addUniqueFireworkPoint(out, tipX, tipY, textSafeBox);
          } else {
            const int16_t px = (dx == 0) ? (split > 3 ? 3 : split) : 0;
            const int16_t py = (dy == 0) ? (split > 3 ? 3 : split) : 0;
            addUniqueFireworkPoint(out, static_cast<int16_t>(tipX + px), static_cast<int16_t>(tipY + py), textSafeBox);
            addUniqueFireworkPoint(out, static_cast<int16_t>(tipX - px), static_cast<int16_t>(tipY - py), textSafeBox);
          }
          if (b <= 4) {
            addUniqueFireworkPoint(
              out,
              static_cast<int16_t>(slot.burstX + scaleRayCoord(kDir8X[d * 2], innerRadius)),
              static_cast<int16_t>(slot.burstY + scaleRayCoord(kDir8Y[d * 2], innerRadius)),
              textSafeBox
            );
          }
        }
        break;
      }

      case FireworkPattern::RingCracker:
        for (uint8_t i = 0; i < 12; ++i) {
          addUniqueFireworkPoint(
            out,
            static_cast<int16_t>(slot.burstX + scaleRayCoord(kDir12X[i], radius)),
            static_cast<int16_t>(slot.burstY + scaleRayCoord(kDir12Y[i], radius)),
            textSafeBox
          );
          if (b <= 4 && (i % 3 == 0)) {
            addUniqueFireworkPoint(
              out,
              static_cast<int16_t>(slot.burstX + scaleRayCoord(kDir12X[i], innerRadius)),
              static_cast<int16_t>(slot.burstY + scaleRayCoord(kDir12Y[i], innerRadius)),
              textSafeBox
            );
          }
        }
        break;

      case FireworkPattern::WillowCascade: {
        const int16_t droop = static_cast<int16_t>((b * b) / 14);
        const int16_t prevDroop = static_cast<int16_t>(((b - 1) * (b - 1)) / 14);
        for (uint8_t i = 0; i < 8; ++i) {
          addUniqueFireworkPoint(
            out,
            static_cast<int16_t>(slot.burstX + scaleRayCoord(kDir8X[i], radius)),
            static_cast<int16_t>(slot.burstY - 1 + scaleRayCoord(kDir8Y[i], radius) + droop),
            textSafeBox
          );
          if (b <= 6) {
            addUniqueFireworkPoint(
              out,
              static_cast<int16_t>(slot.burstX + scaleRayCoord(kDir8X[i], innerRadius)),
              static_cast<int16_t>(slot.burstY - 1 + scaleRayCoord(kDir8Y[i], innerRadius) + prevDroop),
              textSafeBox
            );
          }
        }
        break;
      }
    }
    return;
  }

  // Fade phase: steps 14..17 (f = 0..3) progressively thin out and drop embers cleanly.
  const int16_t f = static_cast<int16_t>(step - 14);
  const int16_t fadeR = static_cast<int16_t>(slot.maxRadius + (f > 1 ? 1 : 0));
  const int16_t driftY = static_cast<int16_t>((slot.pattern == FireworkPattern::WillowCascade) ? (4 + f) : (1 + f));

  if (slot.pattern == FireworkPattern::RingCracker) {
    const uint8_t stride = (f <= 1) ? 2 : ((f == 2) ? 3 : 4);
    for (uint8_t i = static_cast<uint8_t>(f & 1); i < 12; i = static_cast<uint8_t>(i + stride)) {
      addUniqueFireworkPoint(
        out,
        static_cast<int16_t>(slot.burstX + scaleRayCoord(kDir12X[i], fadeR)),
        static_cast<int16_t>(slot.burstY + scaleRayCoord(kDir12Y[i], fadeR) + driftY),
        textSafeBox
      );
    }
  } else {
    const uint8_t stride = (f == 0) ? 1 : ((f == 1) ? 2 : ((f == 2) ? 3 : 4));
    for (uint8_t i = static_cast<uint8_t>(f & 1); i < 8; i = static_cast<uint8_t>(i + stride)) {
      addUniqueFireworkPoint(
        out,
        static_cast<int16_t>(slot.burstX + scaleRayCoord(kDir8X[i], fadeR)),
        static_cast<int16_t>(slot.burstY + scaleRayCoord(kDir8Y[i], fadeR) + driftY),
        textSafeBox
      );
    }
  }
}

} // namespace rj_display
