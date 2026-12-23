import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CELEBRATION_NAME_MAX_LENGTH,
  DISPLAY_MESSAGE_MAX_LENGTH,
  createCelebration,
  deleteCelebration,
  deleteDisplayMessage,
  fetchCelebrations,
  fetchDisplayMessage,
  fetchOwnerDevices,
  formatCelebrationDate,
  formatDisplaySupabaseError,
  publishDisplayMessage,
  setDisplayMessageEnabled,
  toggleCelebrationEnabled,
  updateCelebration,
  validateCelebrationDate,
  validateCelebrationInput,
  validateDisplayMessageInput
} from './display-controls.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');

function createMockSupabase({
  user = { id: 'owner-1', email: 'owner@example.com' },
  devices = [
    { device_id: 'RJ-DEV-A', user_id: 'owner-1', status: 'online', last_seen_at: '2026-12-10T10:00:00Z', registered_at: '2026-01-01T00:00:00Z' },
    { device_id: 'RJ-DEV-B', user_id: 'owner-1', status: 'offline', last_seen_at: '2026-12-09T10:00:00Z', registered_at: '2026-02-01T00:00:00Z' }
  ],
  celebrations = [],
  messages = [],
  forcedErrors = {}
} = {}) {
  let nextCelebrationId = celebrations.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0) + 1;
  const db = {
    rj_devices: devices.map((d) => ({ ...d })),
    rj_device_celebrations: celebrations.map((c) => ({ ...c })),
    rj_device_messages: messages.map((m) => ({ ...m }))
  };

  function checkForcedError(table, op) {
    const key = `${table}:${op}`;
    if (forcedErrors[key]) return forcedErrors[key];
    if (forcedErrors[table]) return forcedErrors[table];
    return null;
  }

  function isOwnedDevice(deviceId, authUserId) {
    return db.rj_devices.some((d) => d.device_id === deviceId && d.user_id === authUserId);
  }

  function buildQuery(table) {
    const state = {
      op: 'select',
      filters: [],
      orders: [],
      payload: null,
      upsertOpts: null
    };

    const execute = async () => {
      const forced = checkForcedError(table, state.op);
      if (forced) return { data: null, error: forced };

      const authUserId = user?.id || null;
      const matchRow = (row) => state.filters.every(([col, val]) => row[col] === val);

      if (state.op === 'select') {
        let rows = db[table].filter((row) => matchRow(row));
        if (table !== 'rj_devices') {
          rows = rows.filter((row) => row.user_id === authUserId && isOwnedDevice(row.device_id, authUserId));
        } else {
          rows = rows.filter((row) => row.user_id === authUserId);
        }
        if (state.orders.length > 0) {
          rows = [...rows].sort((a, b) => {
            for (const { col, ascending } of state.orders) {
              const av = a[col];
              const bv = b[col];
              if (av < bv) return ascending ? -1 : 1;
              if (av > bv) return ascending ? 1 : -1;
            }
            return 0;
          });
        }
        return { data: rows.map((r) => ({ ...r })), error: null };
      }

      if (state.op === 'insert') {
        const row = { ...state.payload };
        if (!authUserId || row.user_id !== authUserId || !isOwnedDevice(row.device_id, authUserId)) {
          return { data: null, error: { code: '42501', message: 'new row violates row-level security policy' } };
        }
        if (table === 'rj_device_celebrations') {
          const created = {
            id: nextCelebrationId++,
            ...row,
            created_at: '2026-12-10T12:00:00Z',
            updated_at: '2026-12-10T12:00:00Z'
          };
          db.rj_device_celebrations.push(created);
          return { data: [{ ...created }], error: null };
        }
        return { data: [], error: null };
      }

      if (state.op === 'update') {
        const updated = [];
        for (const row of db[table]) {
          if (!matchRow(row)) continue;
          if (row.user_id !== authUserId || !isOwnedDevice(row.device_id, authUserId)) {
            return { data: null, error: { code: '42501', message: 'permission denied for table' } };
          }
          Object.assign(row, state.payload, { updated_at: '2026-12-10T12:30:00Z' });
          updated.push({ ...row });
        }
        return { data: updated, error: null };
      }

      if (state.op === 'upsert') {
        const row = { ...state.payload };
        if (!authUserId || row.user_id !== authUserId || !isOwnedDevice(row.device_id, authUserId)) {
          return { data: null, error: { code: '42501', message: 'new row violates row-level security policy' } };
        }
        if (table === 'rj_device_messages') {
          const existing = db.rj_device_messages.find((m) => m.device_id === row.device_id);
          if (existing) {
            if (existing.user_id !== authUserId) {
              return { data: null, error: { code: '42501', message: 'new row violates row-level security policy' } };
            }
            Object.assign(existing, row, { updated_at: '2026-12-10T12:45:00Z' });
            return { data: [{ ...existing }], error: null };
          }
          const created = { ...row, updated_at: '2026-12-10T12:45:00Z' };
          db.rj_device_messages.push(created);
          return { data: [{ ...created }], error: null };
        }
        return { data: [], error: null };
      }

      if (state.op === 'delete') {
        const remaining = [];
        let deletedCount = 0;
        for (const row of db[table]) {
          if (matchRow(row)) {
            if (row.user_id !== authUserId || !isOwnedDevice(row.device_id, authUserId)) {
              return { data: null, error: { code: '42501', message: 'permission denied for table' } };
            }
            deletedCount++;
          } else {
            remaining.push(row);
          }
        }
        db[table] = remaining;
        return { data: null, count: deletedCount, error: null };
      }

      return { data: null, error: null };
    };

    const builder = {
      select() { return builder; },
      insert(payload) { state.op = 'insert'; state.payload = payload; return builder; },
      update(payload) { state.op = 'update'; state.payload = payload; return builder; },
      upsert(payload, opts) { state.op = 'upsert'; state.payload = payload; state.upsertOpts = opts; return builder; },
      delete() { state.op = 'delete'; return builder; },
      eq(col, val) { state.filters.push([col, val]); return builder; },
      order(col, { ascending = true } = {}) { state.orders.push({ col, ascending }); return builder; },
      async single() {
        const res = await execute();
        if (res.error) return res;
        const rows = Array.isArray(res.data) ? res.data : [];
        if (rows.length !== 1) {
          return { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } };
        }
        return { data: rows[0], error: null };
      },
      async maybeSingle() {
        const res = await execute();
        if (res.error) return res;
        const rows = Array.isArray(res.data) ? res.data : [];
        if (rows.length > 1) {
          return { data: null, error: { code: 'PGRST116', message: 'Multiple rows returned' } };
        }
        return { data: rows[0] || null, error: null };
      },
      then(resolve, reject) {
        return execute().then(resolve, reject);
      }
    };

    return builder;
  }

  return {
    db,
    auth: {
      async getUser() {
        return { data: { user }, error: null };
      },
      async getSession() {
        return { data: { session: user ? { user } : null }, error: null };
      }
    },
    from(table) {
      return buildQuery(table);
    }
  };
}

describe('RJ Phase 2 Portal UI — Validation & Date Handling', () => {
  it('enforces celebration name limit (<= 40), valid types, and recurrence values', () => {
    const valid = validateCelebrationInput({
      device_id: 'RJ-DEV-A',
      name: '  Diwali Lights  ',
      celebration_date: '2026-11-08',
      celebration_type: 'festival',
      repeat_yearly: true,
      enabled: true
    });
    assert.deepEqual(valid, {
      device_id: 'RJ-DEV-A',
      name: 'Diwali Lights',
      celebration_date: '2026-11-08',
      celebration_type: 'festival',
      repeat_yearly: true,
      enabled: true
    });

    assert.throws(() => validateCelebrationInput({
      device_id: 'RJ-DEV-A',
      name: '',
      celebration_date: '2026-11-08',
      celebration_type: 'festival'
    }), /Enter a celebration name/);

    assert.throws(() => validateCelebrationInput({
      device_id: 'RJ-DEV-A',
      name: 'x'.repeat(CELEBRATION_NAME_MAX_LENGTH + 1),
      celebration_date: '2026-11-08',
      celebration_type: 'custom'
    }), /40 characters or fewer/);

    assert.throws(() => validateCelebrationInput({
      device_id: 'RJ-DEV-A',
      name: 'Valid Name',
      celebration_date: '2026-11-08',
      celebration_type: 'invalid_type'
    }), /valid celebration type/);
  });

  it('preserves Feb 29 leap-day celebrations and rejects non-leap Feb 29 without silent mutation', () => {
    const leapCheck = validateCelebrationDate('2024-02-29');
    assert.equal(leapCheck.valid, true);
    assert.equal(leapCheck.value, '2024-02-29');
    assert.equal(formatCelebrationDate('2024-02-29', true), '29 Feb · Every year');
    assert.equal(formatCelebrationDate('2024-02-29', false), '29 Feb 2024 · One-time');

    const nonLeapCheck = validateCelebrationDate('2026-02-29');
    assert.equal(nonLeapCheck.valid, false);
    assert.match(nonLeapCheck.error, /leap year/i);
    assert.throws(() => validateCelebrationInput({
      device_id: 'RJ-DEV-A',
      name: 'Leap Birthday',
      celebration_date: '2026-02-29',
      celebration_type: 'birthday'
    }), /leap year/i);
  });

  it('enforces display message 240-character limit and non-empty rule when enabled', () => {
    const maxAllowed = 'A'.repeat(DISPLAY_MESSAGE_MAX_LENGTH);
    const ok = validateDisplayMessageInput({
      device_id: 'RJ-DEV-A',
      message_text: maxAllowed,
      enabled: true
    });
    assert.equal(ok.message_text.length, 240);

    assert.throws(() => validateDisplayMessageInput({
      device_id: 'RJ-DEV-A',
      message_text: 'A'.repeat(DISPLAY_MESSAGE_MAX_LENGTH + 1),
      enabled: true
    }), /240 characters or fewer/);

    assert.throws(() => validateDisplayMessageInput({
      device_id: 'RJ-DEV-A',
      message_text: '   \n  ',
      enabled: true
    }), /before publishing/);
  });
});

describe('RJ Phase 2 Portal UI — Celebrations CRUD & Device Switching', () => {
  it('creates, edits, toggles enable/disable, and deletes annual & one-time celebrations per device', async () => {
    const client = createMockSupabase();
    const devices = await fetchOwnerDevices(client);
    assert.deepEqual(devices.map((d) => d.device_id), ['RJ-DEV-A', 'RJ-DEV-B']);

    const annualBirthday = await createCelebration(client, {
      device_id: 'RJ-DEV-A',
      name: 'Leap Birthday',
      celebration_date: '2024-02-29',
      celebration_type: 'birthday',
      repeat_yearly: true,
      enabled: true
    });
    assert.equal(annualBirthday.celebration_date, '2024-02-29');
    assert.equal(annualBirthday.repeat_yearly, true);

    const oneTimeEvent = await createCelebration(client, {
      device_id: 'RJ-DEV-A',
      name: 'Launch Day',
      celebration_date: '2026-12-25',
      celebration_type: 'custom',
      repeat_yearly: false,
      enabled: true
    });
    assert.equal(oneTimeEvent.repeat_yearly, false);

    // Add a celebration on RJ-DEV-B and verify device isolation when switching
    await createCelebration(client, {
      device_id: 'RJ-DEV-B',
      name: 'Office Anniversary',
      celebration_date: '2025-07-01',
      celebration_type: 'anniversary',
      repeat_yearly: true,
      enabled: true
    });

    const devAList = await fetchCelebrations(client, 'RJ-DEV-A');
    assert.equal(devAList.length, 2);
    assert.deepEqual(devAList.map((c) => c.name), ['Leap Birthday', 'Launch Day']);

    const devBList = await fetchCelebrations(client, 'RJ-DEV-B');
    assert.equal(devBList.length, 1);
    assert.equal(devBList[0].name, 'Office Anniversary');

    // Edit celebration
    const edited = await updateCelebration(client, oneTimeEvent.id, 'RJ-DEV-A', {
      name: 'Winter Launch',
      celebration_date: '2026-12-31',
      celebration_type: 'festival',
      repeat_yearly: false,
      enabled: true
    });
    assert.equal(edited.name, 'Winter Launch');
    assert.equal(edited.celebration_date, '2026-12-31');
    assert.equal(edited.celebration_type, 'festival');

    // Disable then enable
    const disabled = await toggleCelebrationEnabled(client, annualBirthday.id, 'RJ-DEV-A', false);
    assert.equal(disabled.enabled, false);
    const reenabled = await toggleCelebrationEnabled(client, annualBirthday.id, 'RJ-DEV-A', true);
    assert.equal(reenabled.enabled, true);

    // Delete
    const deleted = await deleteCelebration(client, edited.id, 'RJ-DEV-A');
    assert.equal(deleted.deleted, true);
    const remainingDevA = await fetchCelebrations(client, 'RJ-DEV-A');
    assert.equal(remainingDevA.length, 1);
    assert.equal(remainingDevA[0].name, 'Leap Birthday');

    // Regression: Anniversary ("Happy Test"), Festival, Custom, and Birthday create & delete symmetrically
    for (const [type, name] of [
      ['anniversary', 'Happy Test'],
      ['birthday', 'Test Birthday'],
      ['festival', 'Test Festival'],
      ['custom', 'Test Custom']
    ]) {
      const created = await createCelebration(client, {
        device_id: 'RJ-DEV-B',
        name,
        celebration_date: '2026-12-11',
        celebration_type: type,
        repeat_yearly: true,
        enabled: true
      });
      assert.equal(created.celebration_type, type);
      assert.ok((await fetchCelebrations(client, 'RJ-DEV-B')).some((r) => r.id === created.id && r.name === name));
      await deleteCelebration(client, created.id, 'RJ-DEV-B');
      assert.ok(!(await fetchCelebrations(client, 'RJ-DEV-B')).some((r) => r.id === created.id));
    }
  });
});

describe('RJ Phase 2 Portal UI — Display Messages & Multi-Device Ownership', () => {
  it('handles empty state, publish, update, disable (preserving text), re-enable, and separate per-device messages', async () => {
    const client = createMockSupabase();

    // Empty state initially
    assert.equal(await fetchDisplayMessage(client, 'RJ-DEV-A'), null);

    // Publish message on RJ-DEV-A
    const pubA = await publishDisplayMessage(client, {
      device_id: 'RJ-DEV-A',
      message_text: 'Desk RJ: Back at 4 PM'
    });
    assert.equal(pubA.device_id, 'RJ-DEV-A');
    assert.equal(pubA.enabled, true);
    assert.equal(pubA.message_text, 'Desk RJ: Back at 4 PM');

    // Same owner maintains a separate message on RJ-DEV-B
    const pubB = await publishDisplayMessage(client, {
      device_id: 'RJ-DEV-B',
      message_text: 'Living Room RJ: Dinner at 8'
    });
    assert.equal(pubB.device_id, 'RJ-DEV-B');
    assert.equal(pubB.message_text, 'Living Room RJ: Dinner at 8');

    // Verify Device A stays isolated
    const readA = await fetchDisplayMessage(client, 'RJ-DEV-A');
    assert.equal(readA.message_text, 'Desk RJ: Back at 4 PM');

    // Update Device A message
    const updatedA = await publishDisplayMessage(client, {
      device_id: 'RJ-DEV-A',
      message_text: 'Desk RJ: In a meeting until 5 PM'
    });
    assert.equal(updatedA.message_text, 'Desk RJ: In a meeting until 5 PM');
    assert.equal(updatedA.enabled, true);

    // Disabling must preserve message_text
    const disabledA = await setDisplayMessageEnabled(client, {
      device_id: 'RJ-DEV-A',
      enabled: false
    });
    assert.equal(disabledA.enabled, false);
    assert.equal(disabledA.message_text, 'Desk RJ: In a meeting until 5 PM');

    // Re-enabling without rewriting restores enabled: true with saved text intact
    const reenabledA = await setDisplayMessageEnabled(client, {
      device_id: 'RJ-DEV-A',
      enabled: true
    });
    assert.equal(reenabledA.enabled, true);
    assert.equal(reenabledA.message_text, 'Desk RJ: In a meeting until 5 PM');

    // Cannot disable when no message exists on a fresh device
    const emptyClient = createMockSupabase({
      devices: [{ device_id: 'RJ-DEV-C', user_id: 'owner-1', status: 'online' }]
    });
    await assert.rejects(
      () => setDisplayMessageEnabled(emptyClient, { device_id: 'RJ-DEV-C', enabled: false }),
      /No saved message exists/
    );

    // Deleting Device A message removes only Device A's row while preserving Device B's message
    const deletedA = await deleteDisplayMessage(client, 'RJ-DEV-A');
    assert.deepEqual(deletedA, { deleted: true, device_id: 'RJ-DEV-A' });
    assert.equal(await fetchDisplayMessage(client, 'RJ-DEV-A'), null);
    assert.equal((await fetchDisplayMessage(client, 'RJ-DEV-B'))?.message_text, 'Living Room RJ: Dinner at 8');

    await assert.rejects(() => deleteDisplayMessage(client, ''), /Select a registered RJ device/);
  });
});

describe('RJ Phase 2 Portal UI — Auth, Empty & RLS Error Handling + Security Contracts', () => {
  it('handles signed-out state, empty devices, RLS 42501, FK 23503, and missing table 42P01 gracefully', async () => {
    const signedOutClient = createMockSupabase({ user: null });
    await assert.rejects(() => fetchOwnerDevices(signedOutClient), /Sign in/);

    const noDeviceClient = createMockSupabase({ devices: [] });
    assert.deepEqual(await fetchOwnerDevices(noDeviceClient), []);
    await assert.rejects(
      () => publishDisplayMessage(noDeviceClient, { device_id: 'FOREIGN-DEV', message_text: 'Blocked' }),
      /Permission denied/
    );

    const missingTableClient = createMockSupabase({
      forcedErrors: { rj_device_celebrations: { code: '42P01', message: 'relation does not exist' } }
    });
    await assert.rejects(() => fetchCelebrations(missingTableClient, 'RJ-DEV-A'), /migration has not been applied/i);

    assert.match(formatDisplaySupabaseError({ code: '42501', message: 'RLS violation' }, 'save'), /Permission denied/);
    assert.match(formatDisplaySupabaseError({ code: '23503', message: 'foreign key violation' }, 'save'), /not registered/);
  });

  it('keeps portal tabs, UI controls, character limits, and security boundaries intact', () => {
    const mainSource = fs.readFileSync(path.join(ROOT_DIR, 'src/main.js'), 'utf8');
    const styleSource = fs.readFileSync(path.join(ROOT_DIR, 'src/style.css'), 'utf8');
    const helperSource = fs.readFileSync(path.join(ROOT_DIR, 'src/library/display-controls.js'), 'utf8');

    // Existing workspace tabs remain preserved alongside the new tabs
    for (const tabId of [
      'library-tab-computer',
      'library-tab-cloud',
      'library-tab-device',
      'library-tab-markers',
      'library-tab-talk-audio',
      'library-tab-celebrations',
      'library-tab-display-message'
    ]) {
      assert.ok(mainSource.includes(`id="${tabId}"`), `Missing library tab #${tabId}`);
    }

    // Required interactive elements and limits
    assert.ok(mainSource.includes('id="celebrations-device-select"'));
    assert.ok(mainSource.includes('id="celebration-name-input"'));
    assert.ok(mainSource.includes('maxlength="40"'));
    assert.ok(mainSource.includes('id="celebration-type-select"'));
    assert.ok(mainSource.includes('id="celebration-date-input"'));
    assert.ok(mainSource.includes('id="celebration-recurrence-select"'));
    assert.ok(mainSource.includes('id="celebration-enabled-input"'));
    assert.ok(mainSource.includes('Confirm delete'));
    assert.ok(mainSource.includes('id="display-message-device-select"'));
    assert.ok(mainSource.includes('id="display-message-textarea"'));
    assert.ok(mainSource.includes('maxlength="240"'));
    assert.ok(mainSource.includes('id="display-message-counter"'));
    assert.ok(mainSource.includes('id="display-message-toggle-btn"'));
    assert.ok(mainSource.includes('id="display-message-delete-btn"'));
    assert.ok(mainSource.includes('id="display-message-delete-confirm"'));
    assert.ok(mainSource.includes('id="display-message-confirm-delete-btn"'));
    assert.ok(mainSource.includes('id="display-message-cancel-delete-btn"'));
    assert.ok(mainSource.includes('deleteDisplayMessage('));
    assert.ok(mainSource.includes('id="display-message-publish-btn"'));

    // CSS includes workspace and mobile rules
    assert.ok(styleSource.includes('.display-workspace'));
    assert.ok(styleSource.includes('.celebration-card'));
    assert.ok(styleSource.includes('.display-textarea'));
    assert.ok(styleSource.includes('.display-message-text-box'));

    // Strict browser security boundaries
    for (const source of [mainSource, helperSource]) {
      assert.doesNotMatch(source, /service_role|SUPABASE_SERVICE_ROLE/i);
      assert.doesNotMatch(source, /device-display-sync/);
      assert.doesNotMatch(source, /device_token_hash|device_token/);
    }
  });
});
