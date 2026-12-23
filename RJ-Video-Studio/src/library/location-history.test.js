import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchLocationHistory,
  exportLocationHistoryToCsv,
  getDateFilterRange
} from './supabase-cloud.js';
import {
  formatCoordinates,
  formatAltitude,
  formatIstTimestamp,
  formatUtcTimestamp,
  formatRelativeTime,
  extractRouteCoordinates,
  getLatestLocation,
  renderMapLayers
} from './location-history.js';

const MOCK_RECORDS = [
  {
    id: 1,
    device_id: 'RJ-Device-01',
    recorded_at: '2026-11-23T03:39:28Z',
    latitude: 19.90591,
    longitude: 75.35287,
    altitude: 615.0,
    satellites: 6
  },
  {
    id: 2,
    device_id: 'RJ-Device-01',
    recorded_at: '2026-11-23T03:40:28Z',
    latitude: 19.90589,
    longitude: 75.35285,
    altitude: 615.6,
    satellites: 6
  },
  {
    id: 3,
    device_id: 'RJ-Device-01',
    recorded_at: '2026-11-23T03:41:28Z',
    latitude: 19.90590,
    longitude: 75.35281,
    altitude: 618.3,
    satellites: 7
  }
];

function createMockSupabaseClient(options = {}) {
  const {
    deviceResult = { data: { device_id: 'RJ-Device-01', status: 'active' }, error: null },
    locationsResult = { data: MOCK_RECORDS, error: null },
    locationsError = null,
    locationsHandler = null
  } = options;

  const calls = {
    fromCalls: [],
    selectCalls: [],
    eqFilters: {},
    gteFilters: {},
    lteFilters: {},
    orders: [],
    limits: []
  };

  return {
    calls,
    from: (table) => {
      calls.fromCalls.push(table);

      if (table === 'rj_devices') {
        return {
          select: (cols) => {
            calls.selectCalls.push({ table, cols });
            return {
              maybeSingle: async () => deviceResult
            };
          }
        };
      }

      if (table === 'rj_device_locations') {
        const queryChain = {
          select: (cols) => {
            calls.selectCalls.push({ table, cols });
            return queryChain;
          },
          eq: (col, val) => {
            calls.eqFilters[col] = val;
            return queryChain;
          },
          order: (col, opts) => {
            calls.orders.push({ col, opts });
            return queryChain;
          },
          gte: (col, val) => {
            calls.gteFilters[col] = val;
            return queryChain;
          },
          lte: (col, val) => {
            calls.lteFilters[col] = val;
            return queryChain;
          },
          limit: (n) => {
            calls.limits.push(n);
            return queryChain;
          },
          then: (resolve) => {
            if (locationsError) {
              return resolve({ data: null, error: locationsError });
            }
            if (typeof locationsHandler === 'function') {
              return resolve(locationsHandler(calls));
            }
            return resolve(locationsResult);
          }
        };
        return queryChain;
      }

      throw new Error(`Unexpected table: ${table}`);
    }
  };
}

function createMockLeaflet() {
  const layers = [];
  return {
    layers,
    polyline: (latlngs, options) => {
      const p = {
        type: 'polyline',
        latlngs,
        options,
        getBounds: () => ({
          getNorthEast: () => ({ lat: 19.90591, lng: 75.35287 }),
          getSouthWest: () => ({ lat: 19.90589, lng: 75.35281 })
        }),
        addTo: (map) => map.addLayer(p)
      };
      return p;
    },
    circleMarker: (latlng, options) => {
      const c = {
        type: 'circleMarker',
        latlng,
        options,
        popupContent: null,
        bindPopup: (content) => { c.popupContent = content; return c; },
        addTo: (map) => map.addLayer(c)
      };
      return c;
    },
    marker: (latlng, options) => {
      const m = {
        type: 'marker',
        latlng,
        options,
        popupContent: null,
        popupOpened: false,
        bindPopup: (content) => { m.popupContent = content; return m; },
        openPopup: () => { m.popupOpened = true; return m; },
        addTo: (map) => map.addLayer(m)
      };
      return m;
    }
  };
}

function createMockMap() {
  return {
    addedLayers: [],
    currentView: null,
    fittedBounds: null,
    addLayer(layer) {
      this.addedLayers.push(layer);
    },
    removeLayer(layer) {
      this.addedLayers = this.addedLayers.filter((l) => l !== layer);
    },
    setView(center, zoom) {
      this.currentView = { center, zoom };
    },
    fitBounds(bounds, opts) {
      this.fittedBounds = { bounds, opts };
    }
  };
}

function createMockLayerGroup() {
  const group = {
    layers: [],
    addLayer(layer) {
      group.layers.push(layer);
    },
    clearLayers() {
      group.layers.length = 0;
    }
  };
  return group;
}

// ============================================================================
// 1. Fetching Location History & Query Structure
// ============================================================================
test('fetchLocationHistory: successfully queries rj_device_locations with sensible defaults', async () => {
  const mockClient = createMockSupabaseClient();
  const records = await fetchLocationHistory({
    client: mockClient,
    deviceId: 'RJ-Device-01'
  });

  assert.equal(records.length, 3);
  assert.equal(records[0].latitude, 19.90591);
  assert.equal(mockClient.calls.eqFilters.device_id, 'RJ-Device-01');
  assert.equal(mockClient.calls.orders[0].col, 'recorded_at');
  // Verifies database is queried descending so applying the limit captures the latest records
  assert.equal(mockClient.calls.orders[0].opts.ascending, false);
  assert.equal(mockClient.calls.limits[0], 500);
});

test('fetchLocationHistory: queries >500 records in database, retains the latest 500 records, and returns them chronologically', async () => {
  // Generate 700 mock records from T0 to T699
  const baseTime = new Date('2026-11-20T00:00:00Z').getTime();
  const all700Records = Array.from({ length: 700 }, (_, i) => ({
    id: i + 1,
    device_id: 'RJ-Device-01',
    recorded_at: new Date(baseTime + i * 60 * 1000).toISOString(),
    latitude: 19.90000 + i * 0.0001,
    longitude: 75.30000 + i * 0.0001,
    altitude: 600.0 + (i % 20),
    satellites: 6 + (i % 4)
  }));

  // Simulate PostgreSQL executing:
  // SELECT * FROM rj_device_locations WHERE device_id = 'RJ-Device-01' ORDER BY recorded_at DESC LIMIT 500
  const mockClient = createMockSupabaseClient({
    locationsHandler: (calls) => {
      assert.equal(calls.orders[0].col, 'recorded_at');
      assert.equal(calls.orders[0].opts.ascending, false); // Ensures database queries latest first
      assert.equal(calls.limits[0], 500);

      // Database sorts descending and slices top 500 (records 699 down to 200)
      const sortedDesc = [...all700Records].sort(
        (a, b) => new Date(b.recorded_at).getTime() - new Date(a.recorded_at).getTime()
      );
      const latest500FromDb = sortedDesc.slice(0, 500);
      return { data: latest500FromDb, error: null };
    }
  });

  const records = await fetchLocationHistory({
    client: mockClient,
    deviceId: 'RJ-Device-01'
  });

  // 1. Verify exactly 500 records are retained
  assert.equal(records.length, 500);

  // 2. Verify the oldest 200 records (id 1..200) were excluded
  assert.equal(records.some((r) => r.id <= 200), false);

  // 3. Verify the newest records (e.g. id 700) are included
  assert.equal(records.some((r) => r.id === 700), true);

  // 4. Verify the returned records are presented in chronological order (earliest to latest)
  assert.equal(records[0].id, 201);
  assert.equal(records[499].id, 700);
  for (let i = 1; i < records.length; i++) {
    const prev = new Date(records[i - 1].recorded_at).getTime();
    const curr = new Date(records[i].recorded_at).getTime();
    assert.ok(curr > prev, `Expected chronological order at index ${i}`);
  }

  // 5. Verify getLatestLocation picks the genuinely latest record (id 700)
  const latestLoc = getLatestLocation(records);
  assert.equal(latestLoc.id, 700);
  assert.equal(latestLoc.recorded_at, all700Records[699].recorded_at);

  // 6. Verify renderMapLayers highlights id 700 as the latest marker
  const mockLeaflet = createMockLeaflet();
  const mockMap = createMockMap();
  const mockLayerGroup = createMockLayerGroup();
  const mapResult = renderMapLayers(mockMap, records, mockLeaflet, mockLayerGroup);
  assert.equal(mapResult.latest.id, 700);
  assert.equal(mapResult.markerCount, 500);

  // 7. Verify CSV export contains 500 rows in chronological order ending with record 700
  const csv = exportLocationHistoryToCsv(records);
  const csvLines = csv.trim().split('\n');
  assert.equal(csvLines.length, 501); // 1 header + 500 data rows
  assert.match(csvLines[1], new RegExp(all700Records[200].recorded_at)); // earliest of the 500
  assert.match(csvLines[500], new RegExp(all700Records[699].recorded_at)); // newest of the 500
});

// ============================================================================
// 2. Owner & Device Filtering
// ============================================================================
test('fetchLocationHistory: derives registered device automatically when deviceId is omitted', async () => {
  const mockClient = createMockSupabaseClient({
    deviceResult: { data: { device_id: 'Owner-RJ-Device-1', status: 'active' }, error: null }
  });

  const records = await fetchLocationHistory({ client: mockClient });

  assert.equal(records.length, 3);
  assert.equal(mockClient.calls.fromCalls.includes('rj_devices'), true);
  assert.equal(mockClient.calls.eqFilters.device_id, 'Owner-RJ-Device-1');
});

test('fetchLocationHistory: returns empty array when user has no registered device', async () => {
  const mockClient = createMockSupabaseClient({
    deviceResult: { data: null, error: null }
  });

  const records = await fetchLocationHistory({ client: mockClient });
  assert.deepEqual(records, []);
  assert.equal(mockClient.calls.fromCalls.includes('rj_device_locations'), false);
});

// ============================================================================
// 3. Date-Range Filtering
// ============================================================================
test('getDateFilterRange: calculates correct date ranges for today, 24h, 7d, and all', () => {
  const fixedNow = new Date('2026-11-23T12:00:00Z');

  // Today
  const today = getDateFilterRange('today', fixedNow);
  assert.equal(today.startDate.startsWith('2026-11-23T00:00:00'), true);
  assert.equal(today.endDate, null);

  // Past 24 hours
  const past24h = getDateFilterRange('24h', fixedNow);
  assert.equal(past24h.startDate, '2026-11-22T12:00:00.000Z');
  assert.equal(past24h.endDate, null);

  // Past 7 days
  const past7d = getDateFilterRange('7d', fixedNow);
  assert.equal(past7d.startDate, '2026-11-16T12:00:00.000Z');
  assert.equal(past7d.endDate, null);

  // All time
  const all = getDateFilterRange('all', fixedNow);
  assert.equal(all.startDate, null);
  assert.equal(all.endDate, null);
});

test('fetchLocationHistory: applies gte and lte filters when date bounds are supplied', async () => {
  const mockClient = createMockSupabaseClient();
  const start = '2026-11-23T00:00:00Z';
  const end = '2026-11-23T23:59:59Z';

  await fetchLocationHistory({
    client: mockClient,
    deviceId: 'RJ-Device-01',
    startDate: start,
    endDate: end
  });

  assert.equal(mockClient.calls.gteFilters.recorded_at, start);
  assert.equal(mockClient.calls.lteFilters.recorded_at, end);
});

// ============================================================================
// 4. Empty Results & Data Helpers
// ============================================================================
test('fetchLocationHistory: handles empty query results gracefully', async () => {
  const mockClient = createMockSupabaseClient({
    locationsResult: { data: [], error: null }
  });

  const records = await fetchLocationHistory({ client: mockClient, deviceId: 'RJ-Device-01' });
  assert.deepEqual(records, []);
  assert.equal(getLatestLocation([]), null);
  assert.deepEqual(extractRouteCoordinates([]), []);
  assert.equal(formatCoordinates(null, null), '—');
  assert.equal(formatAltitude(null), '—');
  assert.equal(formatUtcTimestamp(null), '—');
});

// ============================================================================
// 5. Database Errors
// ============================================================================
test('fetchLocationHistory: throws descriptive error on database failure', async () => {
  const mockClient = createMockSupabaseClient({
    locationsError: { message: 'connection pool timeout', code: '08006' }
  });

  await assert.rejects(
    () => fetchLocationHistory({ client: mockClient, deviceId: 'RJ-Device-01' }),
    /could not load location history: connection pool timeout/i
  );
});

// ============================================================================
// 6. Handling a Missing Location Table Gracefully
// ============================================================================
test('fetchLocationHistory: gracefully returns empty array when rj_device_locations table is missing (42P01)', async () => {
  const mockClient = createMockSupabaseClient({
    locationsError: {
      message: 'relation "public.rj_device_locations" does not exist',
      code: '42P01'
    }
  });

  const records = await fetchLocationHistory({ client: mockClient, deviceId: 'RJ-Device-01' });
  assert.deepEqual(records, []);
});

// ============================================================================
// 7. CSV Export Correctness
// ============================================================================
test('exportLocationHistoryToCsv: exports valid CSV with expected header and format', () => {
  const csv = exportLocationHistoryToCsv(MOCK_RECORDS);
  const lines = csv.trim().split('\n');

  assert.equal(lines[0], 'timestamp,latitude,longitude,altitude,satellites');
  assert.equal(lines.length, 4);
  assert.equal(lines[1], '2026-11-23T03:39:28Z,19.90591,75.35287,615.0,6');
  assert.equal(lines[2], '2026-11-23T03:40:28Z,19.90589,75.35285,615.6,6');
  assert.equal(lines[3], '2026-11-23T03:41:28Z,19.90590,75.35281,618.3,7');
});

test('exportLocationHistoryToCsv: handles empty array and missing altitude/satellites correctly', () => {
  const emptyCsv = exportLocationHistoryToCsv([]);
  assert.equal(emptyCsv, 'timestamp,latitude,longitude,altitude,satellites\n');

  const partialRecord = [{
    recorded_at: '2026-11-23T05:00:00Z',
    latitude: -12.04637,
    longitude: -77.04279,
    altitude: null,
    satellites: null
  }];
  const partialCsv = exportLocationHistoryToCsv(partialRecord);
  const lines = partialCsv.trim().split('\n');
  assert.equal(lines[1], '2026-11-23T05:00:00Z,-12.04637,-77.04279,,0');
});

// ============================================================================
// 8. Map Rendering with Valid and Empty Data
// ============================================================================
test('renderMapLayers: renders polyline route, waypoints, and highlights latest point with valid data', () => {
  const mockLeaflet = createMockLeaflet();
  const mockMap = createMockMap();
  const mockLayerGroup = createMockLayerGroup();

  const result = renderMapLayers(mockMap, MOCK_RECORDS, mockLeaflet, mockLayerGroup);

  assert.equal(result.markerCount, 3);
  assert.equal(result.hasPolyline, true);
  assert.equal(result.latest.recorded_at, '2026-11-23T03:41:28Z');

  // Verify layers added to layerGroup: 1 polyline + 2 waypoints (circleMarkers) + 1 latest (marker) = 4
  assert.equal(mockLayerGroup.layers.length, 4);

  const polylineLayer = mockLayerGroup.layers.find((l) => l.type === 'polyline');
  assert.ok(polylineLayer);
  assert.equal(polylineLayer.latlngs.length, 3);

  const latestMarker = mockLayerGroup.layers.find((l) => l.type === 'marker');
  assert.ok(latestMarker);
  assert.equal(latestMarker.popupOpened, true);
  assert.match(latestMarker.popupContent, /Latest RJ Location/);

  // Verify fitBounds was called
  assert.ok(mockMap.fittedBounds);
});

test('renderMapLayers: resets map view and clears layers safely when records are empty', () => {
  const mockLeaflet = createMockLeaflet();
  const mockMap = createMockMap();
  const mockLayerGroup = createMockLayerGroup();

  // Populate mock with dummy layer first
  mockLayerGroup.addLayer({ type: 'dummy' });
  assert.equal(mockLayerGroup.layers.length, 1);

  const result = renderMapLayers(mockMap, [], mockLeaflet, mockLayerGroup);

  assert.equal(result.markerCount, 0);
  assert.equal(result.hasPolyline, false);
  assert.equal(result.latest, null);
  assert.equal(mockLayerGroup.layers.length, 0);
  assert.ok(mockMap.currentView);
});

// ============================================================================
// 9. Coordinate and Time Format Helpers
// ============================================================================
test('formatCoordinates: formats latitude and longitude with correct cardinal directions', () => {
  assert.equal(formatCoordinates(19.90591, 75.35287), '19.90591° N, 75.35287° E');
  assert.equal(formatCoordinates(-33.86882, 151.20930), '33.86882° S, 151.20930° E');
  assert.equal(formatCoordinates(40.71278, -74.00594), '40.71278° N, 74.00594° W');
  assert.equal(formatCoordinates(0.0, 0.0), '0.00000° N, 0.00000° E');
});

test('formatRelativeTime: formats intervals from seconds to days accurately', () => {
  const base = new Date('2026-11-23T12:00:00Z').getTime();

  assert.equal(formatRelativeTime('2026-11-23T11:59:45Z', base), 'Just now');
  assert.equal(formatRelativeTime('2026-11-23T11:55:00Z', base), '5m ago');
  assert.equal(formatRelativeTime('2026-11-23T09:00:00Z', base), '3h ago');
  assert.equal(formatRelativeTime('2026-11-21T12:00:00Z', base), '2d ago');
});

test('formatIstTimestamp: formats ISO UTC timestamp into Asia/Kolkata IST with AM/PM', () => {
  assert.equal(formatIstTimestamp('2026-11-23T17:00:00Z'), '23 Nov 2026, 10:30 PM');
  assert.equal(formatIstTimestamp('2026-11-23T03:39:28Z'), '23 Nov 2026, 9:09 AM');
  assert.equal(formatIstTimestamp(null), '—');
  assert.equal(formatIstTimestamp('invalid-date'), '—');
});
