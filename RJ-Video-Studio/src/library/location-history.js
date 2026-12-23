import {
  exportLocationHistoryToCsv,
  exportMarkersToCsv,
  fetchLocationHistory,
  fetchMarkersHistory,
  getDateFilterRange,
  unlockMarkers,
  lockMarkers,
  getMarkersAuthStatus
} from './supabase-cloud.js';

export {
  exportLocationHistoryToCsv,
  exportMarkersToCsv,
  fetchLocationHistory,
  fetchMarkersHistory,
  getDateFilterRange,
  unlockMarkers,
  lockMarkers,
  getMarkersAuthStatus
};

export function formatCoordinates(lat, lon) {
  if (lat === null || lat === undefined || lon === null || lon === undefined) {
    return '—';
  }
  const latNum = Number(lat);
  const lonNum = Number(lon);
  if (Number.isNaN(latNum) || Number.isNaN(lonNum)) {
    return '—';
  }
  const latHemi = latNum >= 0 ? 'N' : 'S';
  const lonHemi = lonNum >= 0 ? 'E' : 'W';
  return `${Math.abs(latNum).toFixed(5)}° ${latHemi}, ${Math.abs(lonNum).toFixed(5)}° ${lonHemi}`;
}

export function formatAltitude(alt) {
  if (alt === null || alt === undefined) return '—';
  const num = Number(alt);
  if (Number.isNaN(num)) return '—';
  return `${num.toFixed(1)} m`;
}

/**
 * Formats an ISO UTC timestamp into Indian Standard Time (IST) in Asia/Kolkata timezone.
 * Format: "23 Nov 2026, 10:30 PM"
 */
export function formatIstTimestamp(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';

  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  }).format(d).replace(/\b(am|pm)\b/i, (m) => m.toUpperCase());
}

/**
 * Preserved for backwards compatibility with tests and callers;
 * formats using Indian Standard Time (IST).
 */
export function formatUtcTimestamp(iso) {
  return formatIstTimestamp(iso);
}

export function formatRelativeTime(iso, now = Date.now()) {
  if (!iso) return '—';
  const d = new Date(iso);
  const timeMs = d.getTime();
  if (Number.isNaN(timeMs)) return '—';

  const diffSec = Math.floor((now - timeMs) / 1000);
  if (diffSec < 0) return 'Just now';
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', month: 'short', day: 'numeric' });
}

export function extractRouteCoordinates(records) {
  if (!Array.isArray(records) || records.length === 0) return [];
  const sorted = [...records].sort((a, b) => new Date(a.recorded_at).getTime() - new Date(b.recorded_at).getTime());
  return sorted
    .filter((r) => typeof r.latitude === 'number' && typeof r.longitude === 'number' && !Number.isNaN(r.latitude) && !Number.isNaN(r.longitude))
    .map((r) => [r.latitude, r.longitude]);
}

export function getLatestLocation(records) {
  if (!Array.isArray(records) || records.length === 0) return null;
  return [...records].sort((a, b) => new Date(b.recorded_at).getTime() - new Date(a.recorded_at).getTime())[0];
}

/**
 * Renders markers, polyline route, and popups onto a Leaflet map.
 * LeafletLib can be injected for testing in non-browser environments.
 */
export function renderMapLayers(mapInstance, records, leafletLib, layerGroup) {
  if (!mapInstance || !leafletLib) return { markerCount: 0, hasPolyline: false, latest: null };

  if (layerGroup && typeof layerGroup.clearLayers === 'function') {
    layerGroup.clearLayers();
  }

  const validRecords = Array.isArray(records)
    ? records.filter((r) => typeof r.latitude === 'number' && typeof r.longitude === 'number' && !Number.isNaN(r.latitude) && !Number.isNaN(r.longitude))
    : [];

  if (validRecords.length === 0) {
    if (typeof mapInstance.setView === 'function') {
      mapInstance.setView([20.0, 77.0], 4);
    }
    return { markerCount: 0, hasPolyline: false, latest: null };
  }

  const sorted = [...validRecords].sort((a, b) => new Date(a.recorded_at).getTime() - new Date(b.recorded_at).getTime());
  const latlngs = sorted.map((r) => [r.latitude, r.longitude]);
  const latest = sorted[sorted.length - 1];

  let polyline = null;
  if (typeof leafletLib.polyline === 'function') {
    const polylineOpts = {
      color: '#1a73e8',
      weight: 4.5,
      opacity: 0.95,
      lineJoin: 'round',
      lineCap: 'round'
    };
    if (typeof mapInstance.getPane === 'function' && mapInstance.getPane('routePolylinePane')) {
      polylineOpts.pane = 'routePolylinePane';
    }
    polyline = leafletLib.polyline(latlngs, polylineOpts);
    if (layerGroup) layerGroup.addLayer(polyline);
    else if (typeof polyline.addTo === 'function') polyline.addTo(mapInstance);
  }

  // Waypoints (route fixes)
  const waypointCount = sorted.length;
  for (let i = 0; i < waypointCount; i++) {
    const r = sorted[i];
    const isLatest = i === waypointCount - 1;
    const isStart = i === 0 && waypointCount > 1;

    const popupContent = `
      <div style="font-family: inherit; font-size: 11px; line-height: 1.5; color: #1e293b;">
        <strong style="color: ${isLatest ? '#ea4335' : (isStart ? '#16a34a' : '#1a73e8')}; font-size: 12px; display: block; margin-bottom: 4px;">
          ${isLatest ? '📍 Latest RJ Location' : (isStart ? '🏁 Route Start' : '⏱ Route Fix')}
        </strong>
        <div><strong>Time (IST):</strong> ${formatIstTimestamp(r.recorded_at)}</div>
        <div><strong>Coords:</strong> ${formatCoordinates(r.latitude, r.longitude)}</div>
        <div><strong>Altitude:</strong> ${formatAltitude(r.altitude)}</div>
        <div><strong>Satellites:</strong> ${r.satellites ?? 0}</div>
      </div>
    `;

    if (isLatest && typeof leafletLib.marker === 'function') {
      const markerOptions = {};
      if (typeof mapInstance.getPane === 'function' && mapInstance.getPane('routeMarkersPane')) {
        markerOptions.pane = 'routeMarkersPane';
      }
      if (typeof leafletLib.divIcon === 'function') {
        markerOptions.icon = leafletLib.divIcon({
          className: 'rj-latest-pin-wrapper',
          html: `
            <div class="rj-latest-pin-container" title="Latest RJ Location">
              <div class="rj-beacon-pulse"></div>
              <svg class="rj-latest-pin-svg" viewBox="0 0 28 36" width="28" height="36" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M14 0C6.268 0 0 6.268 0 14c0 10.5 14 22 14 22s14-11.5 14-22c0-7.732-6.268-14-14-14z" fill="#EA4335"/>
                <circle cx="14" cy="14" r="5" fill="#FFFFFF"/>
              </svg>
            </div>
          `,
          iconSize: [28, 36],
          iconAnchor: [14, 36],
          popupAnchor: [0, -34]
        });
      }
      const marker = leafletLib.marker([r.latitude, r.longitude], markerOptions);
      if (typeof marker.bindPopup === 'function') {
        marker.bindPopup(popupContent);
      }
      if (layerGroup) layerGroup.addLayer(marker);
      else if (typeof marker.addTo === 'function') marker.addTo(mapInstance);

      if (typeof marker.openPopup === 'function') {
        marker.openPopup();
      }
    } else if (typeof leafletLib.circleMarker === 'function') {
      const circleOptions = isStart
        ? {
            radius: 6,
            color: '#ffffff',
            weight: 2,
            fillColor: '#16a34a',
            fillOpacity: 1
          }
        : {
            radius: 4,
            color: '#ffffff',
            weight: 2,
            fillColor: '#1a73e8',
            fillOpacity: 0.95
          };
      if (typeof mapInstance.getPane === 'function' && mapInstance.getPane('routeMarkersPane')) {
        circleOptions.pane = 'routeMarkersPane';
      }
      const circle = leafletLib.circleMarker([r.latitude, r.longitude], circleOptions);
      if (typeof circle.bindPopup === 'function') {
        circle.bindPopup(popupContent);
      }
      if (layerGroup) layerGroup.addLayer(circle);
      else if (typeof circle.addTo === 'function') circle.addTo(mapInstance);
    }
  }

  if (polyline && typeof polyline.getBounds === 'function' && typeof mapInstance.fitBounds === 'function') {
    const bounds = polyline.getBounds();
    if (bounds) {
      mapInstance.fitBounds(bounds, { padding: [40, 40], maxZoom: 18 });
    }
  } else if (typeof mapInstance.setView === 'function' && latest) {
    mapInstance.setView([latest.latitude, latest.longitude], 17);
  }

  return { markerCount: sorted.length, hasPolyline: Boolean(polyline), latest };
}

export function triggerCsvDownload(records, filterKey = 'all') {
  const csvText = exportLocationHistoryToCsv(records);
  const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const dateStr = new Date().toISOString().slice(0, 10);
  const filename = `rj_markers_${filterKey}_${dateStr}.csv`;

  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
