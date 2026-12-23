import './style.css';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import markerIcon2x from 'leaflet/dist/images/marker-icon-2x.png';
import markerIcon from 'leaflet/dist/images/marker-icon.png';
import markerShadow from 'leaflet/dist/images/marker-shadow.png';

delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconUrl: markerIcon,
  iconRetinaUrl: markerIcon2x,
  shadowUrl: markerShadow
});

import {
  computeContainRect,
  createConversionSettings,
  createMonoWorkspace,
  normalizeConversionSettings,
  resampleRgbaLanczosContain,
  resetConversionSettings,
  selectConversionProfile,
  snapshotConversionSettings,
  toMonoProcessorOptions
} from './converter/monochrome.js';
import { ditherAndPack, encodeRgbFrames, formatBytes, makeOutputName, RJV1, validateRJV1 } from './converter/rjv1.js';
import { decodeRgbFramesWithFFmpeg, inspectVideoWithFFmpeg } from './converter/ffmpeg.js';
import { deleteComputerVideo, listComputerVideos, renameComputerVideo, saveComputerVideo } from './library/rjv-library.js';
import {
  deleteCloudVideo,
  downloadCloudThumbnail,
  downloadCloudVideo,
  exportLocationHistoryToCsv,
  fetchLocationHistory,
  getDateFilterRange,
  getDeviceOnlineStatus,
  getRegisteredDevice,
  getSupabaseClient,
  isSupabaseConfigured,
  listCloudVideos,
  registerCloudAccount,
  renameCloudVideo,
  requestDeviceClaim,
  signInCloudAccount,
  signOutCloudAccount,
  unlockMarkers,
  lockMarkers,
  getMarkersAuthStatus,
  uploadCloudVideo
} from './library/supabase-cloud.js';
import {
  formatCoordinates,
  formatAltitude,
  formatIstTimestamp,
  formatUtcTimestamp,
  formatRelativeTime,
  renderMapLayers,
  triggerCsvDownload,
  getLatestLocation
} from './library/location-history.js';
import {
  fetchAudioRecordings,
  getAudioSignedUrl,
  renderAudioCard,
  groupRecordingsByDate,
  renderAudioDayGroup,
  deleteAudioRecording
} from './library/audio-recordings.js';
import {
  checkDeviceConnection,
  fetchDeviceStorage,
  listDeviceVideos,
  renderRjvFirstFrame,
  downloadDeviceVideoToComputer,
  renameDeviceVideo,
  deleteDeviceVideo
} from './library/rj-device-library.js';
import {
  CELEBRATION_NAME_MAX_LENGTH,
  CELEBRATION_TYPE_LABELS,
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
  validateCelebrationInput,
  validateDisplayMessageInput
} from './library/display-controls.js';
import {
  convertJpegFileToXbm,
  createDefaultPhotoConversionSettings,
  deleteDevicePhoto,
  downloadDevicePhotoXbm,
  fetchDevicePhotos,
  isValidJpegFile,
  MAX_DEVICE_PHOTOS,
  PHOTO_HEIGHT,
  PHOTO_WIDTH,
  PHOTO_XBM_BYTES,
  renderXbmToCanvas,
  sanitizePhotoTitle,
  uploadDevicePhoto
} from './library/photo-gallery.js';

const app = document.querySelector('#app');

app.innerHTML = `
  <header class="topbar">
    <a class="brand" href="#" aria-label="RJ Video Studio home">
      <span class="brand-mark">RJ</span>
      <span><strong>RJ Video Studio</strong><small>OLED video converter</small></span>
    </a>
    <nav class="topbar-nav" aria-label="Main navigation">
      <a class="topbar-nav-link" href="#workspace-converter">Converter</a>
      <a class="topbar-nav-link" href="#workspace-library">Library</a>
    </nav>
    <span class="version-pill">RJV1 · 128 × 64</span>
  </header>

  <main class="shell">
    <section class="intro">
      <div>
        <p class="eyebrow">CREATE FOR YOUR RJ</p>
        <h1>Turn a video into<br /><span>an RJ moment.</span></h1>
        <p class="intro-copy">Convert a short video into a compact monochrome animation for the RJ OLED display.</p>
      </div>
      <div class="intro-device" aria-hidden="true">
        <div class="device-screen"><span class="eye eye-left"></span><span class="eye eye-right"></span><span class="mouth"></span></div>
        <span class="device-caption">RJ · 128 × 64</span>
      </div>
    </section>

    <section class="workspace">
      <div class="section-heading">
        <div><p class="eyebrow">01 / SOURCE VIDEO</p><h2>Choose your video</h2></div>
        <span class="subtle">Processed locally in this browser</span>
      </div>
      <label class="dropzone" id="dropzone" for="video-file">
        <input id="video-file" type="file" accept="video/*,.mp4,.mov,.webm,.m4v,.avi" />
        <span class="upload-icon">↑</span>
        <strong>Drop a video here or <u>browse files</u></strong>
        <span class="subtle">Choose a video your browser can play · Maximum output duration 60 seconds</span>
      </label>
      <div class="source-details hidden" id="source-details">
        <div class="file-icon">▶</div>
        <div class="file-meta"><strong id="file-name">video.mp4</strong><span id="file-info">Loading video…</span></div>
        <button class="text-button" id="remove-video" type="button">Remove</button>
      </div>
    </section>

    <section class="workspace">
      <div class="section-heading">
        <div><p class="eyebrow">02 / OUTPUT SETTINGS</p><h2>Set your conversion</h2></div>
      </div>
      <div class="settings-grid">
        <label class="setting-card">
          <span class="setting-label">Frame rate</span>
          <select id="fps">
            <option value="1">1 FPS · Smooth storage</option>
            <option value="2">2 FPS</option>
            <option value="5" selected>5 FPS · Recommended</option>
            <option value="10">10 FPS · More motion</option>
          </select>
          <small>Maximum 10 frames per second</small>
        </label>
        <div class="setting-card">
          <span class="setting-label">Display size</span>
          <strong class="setting-value">128 × 64 px</strong>
          <small>Monochrome · 1 bit per pixel</small>
        </div>
        <div class="setting-card">
          <span class="setting-label">Fit mode</span>
          <strong class="setting-value">Contain</strong>
          <small>Keep full frame, add black bars</small>
        </div>
        <div class="setting-card">
          <span class="setting-label">Audio</span>
          <strong class="setting-value">Removed</strong>
          <small>RJV1 stores video frames only</small>
        </div>
      </div>
      <div class="mono-settings-section" id="mono-settings-section">
        <div class="mono-settings-header">
          <span class="setting-label">Monochrome clarity &amp; tuning</span>
          <button class="mono-reset-button" id="mono-reset" type="button">Reset defaults</button>
        </div>
        <div class="mono-controls-grid">
          <label class="setting-card mono-profile-card">
            <span class="setting-label">Profile</span>
            <select id="mono-profile">
              <option value="balanced" selected>Balanced</option>
              <option value="text">Text</option>
              <option value="high_contrast">High Contrast</option>
              <option value="photo">Photo</option>
            </select>
            <small>Select edge &amp; tone preset</small>
          </label>
          <label class="setting-card mono-slider-card">
            <span class="mono-slider-top">
              <span class="setting-label">Brightness</span>
              <strong class="mono-readout" id="mono-brightness-value">0</strong>
            </span>
            <input class="mono-slider" id="mono-brightness" type="range" min="-60" max="60" step="2" value="0" />
            <small>Lift shadows or dim highlights</small>
          </label>
          <label class="setting-card mono-slider-card">
            <span class="mono-slider-top">
              <span class="setting-label">Contrast</span>
              <strong class="mono-readout" id="mono-contrast-value">0%</strong>
            </span>
            <input class="mono-slider" id="mono-contrast" type="range" min="-50" max="50" step="5" value="0" />
            <small>Adjust foreground separation</small>
          </label>
          <label class="setting-card mono-slider-card">
            <span class="mono-slider-top">
              <span class="setting-label">Sharpness</span>
              <strong class="mono-readout" id="mono-sharpness-value">0%</strong>
            </span>
            <input class="mono-slider" id="mono-sharpness" type="range" min="-50" max="80" step="5" value="0" />
            <small>Enhance thin text strokes</small>
          </label>
          <label class="setting-card mono-slider-card">
            <span class="mono-slider-top">
              <span class="setting-label">Dither strength</span>
              <strong class="mono-readout" id="mono-dither-value">85%</strong>
            </span>
            <input class="mono-slider" id="mono-dither" type="range" min="0" max="100" step="1" value="85" />
            <small>0% crisp text · higher smooths tones</small>
          </label>
        </div>
      </div>
    </section>

    <section class="workspace preview-workspace">
      <div class="section-heading">
        <div><p class="eyebrow">03 / PREVIEW</p><h2>Original vs RJ display</h2></div>
        <span class="subtle">Synchronized at the selected FPS</span>
      </div>
      <div class="preview-grid">
        <div class="preview-panel">
          <div class="preview-label">ORIGINAL VIDEO</div>
          <div class="original-frame" id="original-frame"><span>Select a video to preview</span></div>
        </div>
        <div class="preview-panel">
          <div class="preview-label">RJ OLED · 128 × 64</div>
          <div class="oled-frame"><canvas id="oled-preview" width="128" height="64"></canvas></div>
        </div>
      </div>
      <div class="preview-controls" role="group" aria-label="Video preview controls">
        <button class="preview-control" id="preview-play" type="button" disabled>Play</button>
        <button class="preview-control" id="preview-restart" type="button" disabled>Restart</button>
        <button class="preview-control" id="preview-previous" type="button" disabled>Previous Frame</button>
        <button class="preview-control" id="preview-next" type="button" disabled>Next Frame</button>
      </div>
      <p class="preview-note" id="preview-note">The OLED preview will appear after you choose a video.</p>
    </section>

    <section class="workspace">
      <div class="section-heading">
        <div><p class="eyebrow">04 / EXPORT</p><h2>Build your RJV file</h2></div>
      </div>
      <div class="export-row">
        <div><span class="setting-label">Estimated output size</span><strong class="estimate" id="estimate">—</strong><small id="estimate-detail">Choose a video to calculate</small></div>
        <button class="primary-button" id="convert" type="button" disabled>Convert to .rjv <span>→</span></button>
      </div>
      <div class="progress-wrap hidden" id="progress-wrap">
        <div class="progress-top"><span id="progress-label">Preparing video…</span><strong id="progress-value">0%</strong></div>
        <div class="progress-track"><div id="progress-bar"></div></div>
      </div>
      <div class="result hidden" id="result">
        <div class="result-check">✓</div>
        <div class="result-copy"><strong id="result-name">video.rjv</strong><span id="result-info">Conversion complete</span></div>
        <button class="download-button" id="download" type="button">Download .rjv</button>
      </div>
      <p class="privacy-note">Your source video is processed on your device. This prototype does not upload videos to a server.</p>
      <p class="error-message hidden" id="error-message" role="alert"></p>
    </section>

    <section class="workspace library-workspace">
      <div class="section-heading">
        <div><p class="eyebrow">05 / LIBRARY</p><h2>Your video library</h2></div>
        <span class="subtle">Computer videos are saved in this browser</span>
      </div>
      <div class="library-tabs" role="tablist" aria-label="Video storage">
        <button class="library-tab active" id="library-tab-computer" type="button" role="tab" aria-selected="true" aria-controls="library-computer" data-library-tab="computer">Computer</button>
        <button class="library-tab" id="library-tab-cloud" type="button" role="tab" aria-selected="false" aria-controls="library-cloud" data-library-tab="cloud">Cloud</button>
        <button class="library-tab" id="library-tab-device" type="button" role="tab" aria-selected="false" aria-controls="library-device" data-library-tab="device">RJ microSD</button>
        <button class="library-tab" id="library-tab-markers" type="button" role="tab" aria-selected="false" aria-controls="library-markers" data-library-tab="markers">Markers</button>
        <button class="library-tab" id="library-tab-talk-audio" type="button" role="tab" aria-selected="false" aria-controls="library-talk-audio" data-library-tab="talk-audio">Talk Recordings</button>
        <button class="library-tab" id="library-tab-celebrations" type="button" role="tab" aria-selected="false" aria-controls="library-celebrations" data-library-tab="celebrations">Celebrations</button>
        <button class="library-tab" id="library-tab-display-message" type="button" role="tab" aria-selected="false" aria-controls="library-display-message" data-library-tab="display-message">Display Message</button>
        <button class="library-tab" id="library-tab-photo-gallery" type="button" role="tab" aria-selected="false" aria-controls="library-photo-gallery" data-library-tab="photo-gallery">Photo Gallery</button>
      </div>
      <div id="library-computer" class="library-panel" role="tabpanel" aria-labelledby="library-tab-computer">
        <p class="library-status" id="library-status" role="status" aria-live="polite">Loading saved videos…</p>
        <p class="library-empty hidden" id="library-empty">Converted RJV files saved on this computer will appear here.</p>
        <div class="library-list" id="library-list"></div>
      </div>
      <div id="library-cloud" class="library-panel hidden" role="tabpanel" aria-labelledby="library-tab-cloud">
        <p class="library-status" id="cloud-status" role="status" aria-live="polite"></p>
        <input id="cloud-thumbnail-source" class="hidden" type="file" accept="video/*,.mp4,.mov,.webm,.m4v,.avi" />
        <div id="cloud-auth-unconfigured" class="library-future hidden">
          <strong>Supabase configuration is required</strong>
          <span>Copy RJ-Video-Studio/.env.example to .env.local, set your Supabase project URL and publishable/anon key, apply the cloud library migration, then restart Vite.</span>
        </div>
        <div id="cloud-signed-out" class="cloud-auth">
          <form id="cloud-auth-form">
            <label class="cloud-field"><span>Account email</span><input id="cloud-email" type="email" autocomplete="email" required /></label>
            <label class="cloud-field"><span>Password (8–32 letters and numbers)</span><input id="cloud-password" type="password" autocomplete="current-password" minlength="8" maxlength="32" pattern="[A-Za-z0-9]{8,32}" required /></label>
            <label class="cloud-field hidden" id="cloud-password-confirm-field"><span>Confirm password</span><input id="cloud-password-confirm" type="password" autocomplete="new-password" minlength="8" maxlength="32" pattern="[A-Za-z0-9]{8,32}" /></label>
            <div class="cloud-auth-actions">
              <button class="library-action library-action-primary" id="cloud-auth-submit" type="submit">Sign in</button>
              <button class="library-action" id="cloud-auth-toggle" type="button">Create account</button>
            </div>
          </form>
        </div>
        <div id="cloud-signed-in" class="hidden">
          <div class="cloud-account-row"><span>Signed in as <strong id="cloud-account-email"></strong></span><button class="library-action" id="cloud-signout" type="button">Sign out</button></div>
          <div id="cloud-device-unregistered" class="cloud-device-registration">
            <div class="cloud-device-info-header">
              <strong>Secure physical RJ device pairing is coming</strong>
              <button class="library-action" id="claim-open-btn" type="button">Register RJ</button>
            </div>
            <span>Request a 15-minute setup secret to pair your physical RJ device.</span>
            <form id="claim-device-form" class="claim-device-form hidden" autocomplete="off">
              <label class="cloud-field">
                <span>RJ Factory MAC Address</span>
                <input id="claim-mac" type="text" placeholder="02:00:00:00:00:0A" maxlength="17" required />
              </label>
              <label class="cloud-field">
                <span>Device ID</span>
                <input id="claim-device-id" type="text" value="Bokya-10" maxlength="64" required />
              </label>
              <div class="cloud-auth-actions">
                <button class="library-action library-action-primary" id="claim-submit-btn" type="submit">Generate Setup Secret</button>
                <button class="library-action" id="claim-cancel-btn" type="button">Cancel</button>
              </div>
              <p class="claim-message hidden" id="claim-message" role="status" aria-live="polite"></p>
            </form>
            <div id="claim-secret-card" class="claim-secret-card hidden" role="region" aria-label="Device Setup Secret">
              <p class="claim-secret-instructions">
                Enter this 32-character one-time secret on your RJ's setup page (<code>http://192.168.4.1</code>). This secret expires in <strong>15 minutes</strong> and will not be displayed again.
              </p>
              <div class="claim-secret-box">
                <code id="claim-secret-display" class="claim-secret-display"></code>
                <button class="library-action" id="claim-copy-btn" type="button" aria-label="Copy secret to clipboard">Copy</button>
              </div>
              <p class="claim-secret-expiry" id="claim-secret-expiry"></p>
            </div>
          </div>
          <p class="cloud-registered-device hidden" id="cloud-registered-device"></p>
          <div id="cloud-library-content" class="hidden">
            <div class="cloud-library-heading">
              <strong>Cloud videos</strong>
              <button class="library-action" id="cloud-refresh" type="button">Refresh</button>
            </div>
            <p class="library-empty hidden" id="cloud-empty">Your private Cloud library is empty.</p>
            <div class="library-list" id="cloud-list"></div>
          </div>
        </div>
      </div>
      <div id="library-device" class="library-panel hidden" role="tabpanel" aria-labelledby="library-tab-device">
        <div class="device-connection-card">
          <div class="device-connection-header">
            <div>
              <span class="setting-label">RJ DEVICE CONNECTION</span>
              <div class="device-connection-identity">
                <strong id="device-id-display">RJ Device</strong>
                <span class="device-connection-badge badge-offline" id="device-connection-badge">Detecting…</span>
              </div>
            </div>
            <div class="device-connection-actions">
              <button class="library-action" id="device-refresh-btn" type="button">Refresh</button>
              <button class="library-action" id="device-reconnect-btn" type="button">Reconnect</button>
            </div>
          </div>
          <p class="device-connection-details" id="device-connection-details">Checking RJ device connection…</p>
        </div>

        <div class="device-storage-card" id="device-storage-card">
          <div class="device-storage-header">
            <div>
              <span class="setting-label">RJ MICROSD STORAGE</span>
              <strong id="device-storage-summary">15.2 GB Total · SDHC/SDXC</strong>
            </div>
            <span class="device-storage-percent" id="device-storage-percent">0.0% used</span>
          </div>
          <div class="device-storage-bar" role="progressbar" aria-valuenow="0" aria-valuemin="0" aria-valuemax="100">
            <div class="device-storage-bar-fill" id="device-storage-bar-fill" style="width: 0.1%"></div>
          </div>
          <div class="device-storage-metrics">
            <div class="device-storage-metric">
              <span>Total Capacity</span>
              <strong id="device-storage-total">15.20 GB</strong>
            </div>
            <div class="device-storage-metric">
              <span>Used Space</span>
              <strong id="device-storage-used">1.41 MB</strong>
            </div>
            <div class="device-storage-metric">
              <span>Free Space</span>
              <strong id="device-storage-free">15.19 GB</strong>
            </div>
            <div class="device-storage-metric">
              <span>Card Status</span>
              <strong id="device-storage-status">Mounted</strong>
            </div>
          </div>
        </div>

        <div class="device-inventory-heading">
          <strong>Videos on RJ microSD</strong>
          <span class="subtle" id="device-inventory-count">Loading videos…</span>
        </div>
        <p class="library-status" id="device-status" role="status" aria-live="polite"></p>
        <p class="library-empty hidden" id="device-empty">No videos found on the RJ microSD card.</p>
        <div class="library-list" id="device-list"></div>
      </div>

      <div id="library-markers" class="library-panel hidden markers-workspace location-workspace" role="tabpanel" aria-labelledby="library-tab-markers">
        <div class="markers-panel-header">
          <div>
            <span class="setting-label">RJ MARKERS &amp; GPS ROUTE</span>
            <div class="markers-identity-row">
              <strong id="markers-header-title">Location History</strong>
              <span class="subtle" id="location-device-badge">RJ Device</span>
            </div>
          </div>
          <div class="location-heading-actions">
            <button class="library-action hidden" id="markers-lock-btn" type="button" title="Lock Markers section">Lock</button>
            <button class="library-action" id="location-refresh-btn" type="button">Refresh</button>
            <button class="library-action library-action-primary" id="location-export-btn" type="button">Export CSV</button>
          </div>
        </div>

        <div id="location-unauthenticated" class="location-empty-notice hidden">
          <strong>Cloud account required</strong>
          <span>Sign in or create an account in the Cloud tab to view your RJ device's GPS markers.</span>
        </div>

        <div id="markers-auth-card" class="markers-auth-card hidden">
          <div class="markers-auth-shield">🔒</div>
          <div class="markers-auth-title">
            <h3>Protected Section: Markers</h3>
            <p class="subtle">Enter your owner password to view historical RJ markers and route data.</p>
          </div>
          <form id="markers-auth-form" class="markers-auth-form">
            <div class="markers-input-row">
              <input
                type="password"
                id="markers-password-input"
                class="markers-password-input"
                placeholder="Enter Markers password"
                autocomplete="current-password"
                required
              />
              <button class="library-action library-action-primary" id="markers-unlock-btn" type="submit">Unlock</button>
            </div>
            <div id="markers-auth-error" class="markers-auth-error hidden" role="alert"></div>
          </form>
        </div>

        <div id="location-content" class="location-content hidden">
          <div class="location-summary-card" id="location-summary-card">
            <div class="location-summary-header">
              <div>
                <span class="setting-label">LATEST RECORDED LOCATION</span>
                <strong id="location-latest-coords">—</strong>
              </div>
              <span class="device-connection-badge badge-offline" id="location-latest-badge">No Fix</span>
            </div>
            <div class="location-summary-metrics">
              <div class="location-metric">
                <span>Timestamp (IST)</span>
                <strong id="location-latest-time">—</strong>
              </div>
              <div class="location-metric">
                <span>Altitude</span>
                <strong id="location-latest-altitude">—</strong>
              </div>
              <div class="location-metric">
                <span>Satellites</span>
                <strong id="location-latest-satellites">—</strong>
              </div>
              <div class="location-metric">
                <span>Recorded</span>
                <strong id="location-latest-relative">—</strong>
              </div>
            </div>
          </div>

          <div class="location-filter-bar" role="toolbar" aria-label="Date range filters">
            <span class="location-filter-label">Filter:</span>
            <div class="location-filters" id="location-filters">
              <button class="location-tab active" data-filter="today" type="button">Today</button>
              <button class="location-tab" data-filter="24h" type="button">Past 24 Hours</button>
              <button class="location-tab" data-filter="7d" type="button">Past 7 Days</button>
              <button class="location-tab" data-filter="all" type="button">All Time</button>
            </div>
            <span class="location-record-count" id="location-record-count">0 records</span>
          </div>

          <div class="location-map-wrapper">
            <div id="rj-location-map" class="location-map"></div>
            <div id="location-map-overlay" class="location-map-overlay hidden">
              <span id="location-map-overlay-text">Loading location data…</span>
            </div>
          </div>

          <div class="location-table-card">
            <div class="location-table-header">
              <strong>Recorded Route Points</strong>
              <span class="subtle" id="location-table-subtitle">Chronological GPS markers</span>
            </div>
            <div class="location-table-scroll">
              <table class="location-table" id="location-table">
                <thead>
                  <tr>
                    <th>Timestamp (IST)</th>
                    <th>Latitude</th>
                    <th>Longitude</th>
                    <th>Altitude</th>
                    <th>Satellites</th>
                  </tr>
                </thead>
                <tbody id="location-table-body">
                  <tr><td colspan="5" class="location-table-empty">No markers recorded for the selected time range.</td></tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>

      <div id="library-talk-audio" class="library-panel hidden audio-workspace" role="tabpanel" aria-labelledby="library-tab-talk-audio">
        <div class="audio-panel-header">
          <div>
            <span class="setting-label">RJ MANUAL TALK RECORDINGS</span>
            <div class="audio-identity-row">
              <strong id="talk-audio-header-title">Talk Recordings</strong>
              <span class="subtle" id="talk-audio-device-badge">RJ Device</span>
            </div>
          </div>
          <div class="audio-heading-actions">
            <button class="library-action" id="talk-audio-refresh-btn" type="button">Refresh</button>
          </div>
        </div>
        <p class="library-status" id="talk-audio-status" role="status" aria-live="polite"></p>
        <p class="library-empty hidden" id="talk-audio-empty">No manual talk recordings found.</p>
        <div class="audio-list" id="talk-audio-list"></div>
      </div>

      <div id="library-celebrations" class="library-panel hidden display-workspace" role="tabpanel" aria-labelledby="library-tab-celebrations">
        <div class="display-panel-header">
          <div class="display-panel-title-wrap">
            <span class="setting-label">RJ DATE CELEBRATIONS</span>
            <strong>Date Celebrations</strong>
            <small>Annual dates match month and day every year; one-time dates match only that calendar date.</small>
          </div>
          <div class="display-panel-controls">
            <label class="display-device-field">
              <span>Registered RJ device</span>
              <select class="display-select" id="celebrations-device-select" aria-label="Registered RJ device for celebrations"></select>
            </label>
            <button class="library-action" id="celebrations-refresh-btn" type="button">Refresh</button>
          </div>
        </div>
        <div class="display-empty-notice hidden" id="celebrations-auth-notice">
          <strong id="celebrations-auth-title">Sign in required</strong>
          <span id="celebrations-auth-desc">Sign in on the Cloud tab to view and manage celebrations for your registered RJ devices.</span>
        </div>
        <div id="celebrations-content" class="hidden">
          <p class="display-feedback hidden" id="celebrations-feedback" role="status" aria-live="polite"></p>
          <div class="celebrations-toolbar">
            <span class="celebrations-count" id="celebrations-count">0 celebrations</span>
            <button class="library-action library-action-primary" id="celebrations-add-btn" type="button">Add celebration</button>
          </div>
          <form id="celebrations-form" class="celebrations-form-card hidden" novalidate>
            <div class="celebrations-form-heading">
              <strong id="celebrations-form-title">Add celebration</strong>
              <button class="library-action" id="celebrations-cancel-btn" type="button">Cancel</button>
            </div>
            <div class="celebrations-form-grid">
              <label class="display-field display-field-full">
                <div class="display-field-meta">
                  <span>Celebration name</span>
                  <span class="display-field-counter" id="celebration-name-counter">0 / 40</span>
                </div>
                <input class="display-input" id="celebration-name-input" type="text" maxlength="40" placeholder="e.g. Mom's Birthday" required>
              </label>
              <label class="display-field">
                <span>Type</span>
                <select class="display-select" id="celebration-type-select">
                  <option value="birthday">Birthday</option>
                  <option value="anniversary">Anniversary</option>
                  <option value="festival">Festival</option>
                  <option value="custom">Custom</option>
                </select>
              </label>
              <label class="display-field">
                <span>Date</span>
                <input class="display-input" id="celebration-date-input" type="date" required>
              </label>
              <label class="display-field">
                <span>Recurrence</span>
                <select class="display-select" id="celebration-recurrence-select">
                  <option value="annual">Every year</option>
                  <option value="once">One-time</option>
                </select>
              </label>
              <div class="display-field">
                <span>Display status</span>
                <label class="celebrations-toggle-row">
                  <input id="celebration-enabled-input" type="checkbox" checked>
                  <span>Enabled on RJ display</span>
                </label>
              </div>
            </div>
            <p class="display-message-help">February 29 dates are preserved as February 29 for leap years.</p>
            <div class="display-form-actions">
              <button class="library-action library-action-primary" id="celebrations-save-btn" type="submit">Save celebration</button>
            </div>
          </form>
          <p class="library-status" id="celebrations-status" role="status" aria-live="polite"></p>
          <div class="display-empty-notice hidden" id="celebrations-empty">
            <strong>No celebrations saved for this device</strong>
            <span>Click "Add celebration" to add a birthday, anniversary, festival, or custom date.</span>
          </div>
          <div class="celebrations-list" id="celebrations-list"></div>
        </div>
      </div>

      <div id="library-display-message" class="library-panel hidden display-workspace" role="tabpanel" aria-labelledby="library-tab-display-message">
        <div class="display-panel-header">
          <div class="display-panel-title-wrap">
            <span class="setting-label">RJ PORTAL DISPLAY MESSAGE</span>
            <strong>Display Message</strong>
            <small>Maintain one saved OLED message per RJ device. Published text remains on RJ until disabled or replaced.</small>
          </div>
          <div class="display-panel-controls">
            <label class="display-device-field">
              <span>Registered RJ device</span>
              <select class="display-select" id="display-message-device-select" aria-label="Registered RJ device for display message"></select>
            </label>
            <button class="library-action" id="display-message-refresh-btn" type="button">Refresh</button>
          </div>
        </div>
        <div class="display-empty-notice hidden" id="display-message-auth-notice">
          <strong id="display-message-auth-title">Sign in required</strong>
          <span id="display-message-auth-desc">Sign in on the Cloud tab to publish or manage display messages for your registered RJ devices.</span>
        </div>
        <div id="display-message-content" class="hidden">
          <p class="display-feedback hidden" id="display-message-feedback" role="status" aria-live="polite"></p>
          <p class="library-status" id="display-message-status" role="status" aria-live="polite"></p>
          <div class="display-message-grid">
            <div class="display-card">
              <div class="display-message-saved-header">
                <div>
                  <span class="setting-label">SAVED DEVICE MESSAGE</span>
                  <strong id="display-message-device-heading">RJ Device</strong>
                </div>
                <span class="display-badge display-badge-disabled" id="display-message-status-badge">Not set</span>
              </div>
              <div class="display-empty-notice hidden" id="display-message-empty">
                <strong>No display message saved for this device</strong>
                <span>Write a message below and click Publish message to display it on RJ's OLED.</span>
              </div>
              <div id="display-message-saved-wrap" class="hidden">
                <p class="display-message-text-box" id="display-message-saved-text"></p>
                <div class="display-message-saved-header" style="margin-bottom:0;margin-top:10px">
                  <span class="display-message-updated" id="display-message-updated-at"></span>
                  <div class="celebration-card-actions" id="display-message-actions">
                    <button class="library-action" id="display-message-toggle-btn" type="button">Disable message</button>
                    <button class="library-action library-action-danger" id="display-message-delete-btn" type="button">Delete message</button>
                  </div>
                </div>
                <div class="celebration-delete-confirm hidden" id="display-message-delete-confirm" style="margin-top:10px;justify-content:flex-end">
                  <span>Delete this display message?</span>
                  <button class="library-action library-action-danger" id="display-message-confirm-delete-btn" type="button">Confirm delete</button>
                  <button class="library-action" id="display-message-cancel-delete-btn" type="button">Cancel</button>
                </div>
              </div>
            </div>
            <form id="display-message-form" class="display-card" novalidate>
              <label class="display-field">
                <div class="display-field-meta">
                  <span>Message text</span>
                  <span class="display-field-counter" id="display-message-counter">0 / 240</span>
                </div>
                <textarea class="display-textarea" id="display-message-textarea" rows="4" maxlength="240" placeholder="Type a message to display full-screen on RJ's OLED..."></textarea>
              </label>
              <p class="display-message-help">Maximum 240 characters. Disabling preserves your saved text so you can re-enable it later.</p>
              <div class="display-form-actions">
                <button class="library-action library-action-primary" id="display-message-publish-btn" type="submit">Publish message</button>
              </div>
            </form>
          </div>
        </div>
      </div>

      <div id="library-photo-gallery" class="library-panel hidden display-workspace" role="tabpanel" aria-labelledby="library-tab-photo-gallery">
        <div class="display-panel-header">
          <div class="display-panel-title-wrap">
            <span class="setting-label">RJ PHOTO GALLERY</span>
            <strong>Photo Gallery</strong>
            <small>Upload JPG/JPEG images, preview 128 × 64 monochrome XBM output, and sync up to 30 photos to your RJ microSD card.</small>
          </div>
          <div class="display-panel-controls">
            <label class="display-device-field">
              <span>Registered RJ device</span>
              <select class="display-select" id="photo-gallery-device-select" aria-label="Registered RJ device for photo gallery"></select>
            </label>
            <button class="library-action" id="photo-gallery-refresh-btn" type="button">Refresh</button>
          </div>
        </div>
        <div class="display-empty-notice hidden" id="photo-gallery-auth-notice">
          <strong id="photo-gallery-auth-title">Sign in required</strong>
          <span id="photo-gallery-auth-desc">Sign in on the Cloud tab to upload and manage photos for your registered RJ devices.</span>
        </div>
        <div id="photo-gallery-content" class="hidden">
          <p class="display-feedback hidden" id="photo-gallery-feedback" role="status" aria-live="polite"></p>
          <div class="display-card">
            <div class="celebrations-toolbar">
              <div>
                <strong>Upload JPG / JPEG Photos</strong>
                <span class="display-message-help" style="display:block;margin:2px 0 0">Converted directly in this browser to 1,024-byte 128 × 64 XBM · Default preset: Photo</span>
              </div>
              <label class="library-action library-action-primary photo-file-trigger" for="photo-gallery-files">
                Choose JPG / JPEG
                <input id="photo-gallery-files" class="hidden" type="file" accept="image/jpeg,.jpg,.jpeg" multiple />
              </label>
            </div>
            <div class="mono-settings-section" id="photo-mono-settings-section">
              <div class="mono-settings-header">
                <span class="setting-label">Photo monochrome tuning</span>
                <button class="mono-reset-button" id="photo-mono-reset" type="button">Reset Photo Defaults</button>
              </div>
              <div class="mono-controls-grid">
                <label class="setting-card mono-profile-card">
                  <span class="setting-label">Profile</span>
                  <select id="photo-mono-profile">
                    <option value="photo" selected>Photo</option>
                    <option value="balanced">Balanced</option>
                    <option value="text">Text</option>
                    <option value="high_contrast">High Contrast</option>
                  </select>
                  <small>Default: Photo dithering</small>
                </label>
                <label class="setting-card mono-slider-card">
                  <span class="mono-slider-top">
                    <span class="setting-label">Brightness</span>
                    <strong class="mono-readout" id="photo-mono-brightness-value">0</strong>
                  </span>
                  <input class="mono-slider" id="photo-mono-brightness" type="range" min="-60" max="60" step="2" value="0" />
                  <small>Lift shadows or dim highlights</small>
                </label>
                <label class="setting-card mono-slider-card">
                  <span class="mono-slider-top">
                    <span class="setting-label">Contrast</span>
                    <strong class="mono-readout" id="photo-mono-contrast-value">0%</strong>
                  </span>
                  <input class="mono-slider" id="photo-mono-contrast" type="range" min="-50" max="50" step="5" value="0" />
                  <small>Adjust tonal separation</small>
                </label>
                <label class="setting-card mono-slider-card">
                  <span class="mono-slider-top">
                    <span class="setting-label">Sharpness</span>
                    <strong class="mono-readout" id="photo-mono-sharpness-value">0%</strong>
                  </span>
                  <input class="mono-slider" id="photo-mono-sharpness" type="range" min="-50" max="80" step="5" value="0" />
                  <small>Crisp outlines and detail</small>
                </label>
                <label class="setting-card mono-slider-card">
                  <span class="mono-slider-top">
                    <span class="setting-label">Dither strength</span>
                    <strong class="mono-readout" id="photo-mono-dither-value">94%</strong>
                  </span>
                  <input class="mono-slider" id="photo-mono-dither" type="range" min="0" max="100" step="1" value="94" />
                  <small>Smooth photo shading</small>
                </label>
              </div>
            </div>
            <div id="photo-gallery-staged-wrap" class="hidden">
              <div class="celebrations-toolbar" style="margin-top:12px">
                <span class="celebrations-count" id="photo-gallery-staged-count">0 photos staged</span>
                <div class="celebration-card-actions">
                  <button class="library-action" id="photo-gallery-clear-btn" type="button">Clear selection</button>
                  <button class="library-action library-action-primary" id="photo-gallery-upload-btn" type="button">Upload to Cloud</button>
                </div>
              </div>
              <div class="photo-staged-list" id="photo-gallery-staged-list"></div>
            </div>
          </div>
          <div class="celebrations-toolbar">
            <span class="celebrations-count" id="photo-gallery-count">0 / 30 cloud photos</span>
          </div>
          <p class="library-status" id="photo-gallery-status" role="status" aria-live="polite"></p>
          <div class="display-empty-notice hidden" id="photo-gallery-empty">
            <strong>No photos synced for this device yet</strong>
            <span>Choose one or more JPG/JPEG images above, review their 128 × 64 OLED previews, and upload them to sync automatically to RJ.</span>
          </div>
          <div class="photo-gallery-list" id="photo-gallery-list"></div>
        </div>
      </div>
    </section>

    <footer><span>RJ Video Studio <span class="dot">·</span> Early development build</span><span>Made for RJ OLED · RJV1</span></footer>
  </main>
  <video id="decoder" muted playsinline preload="metadata" class="hidden"></video>
  <dialog class="library-preview-dialog" id="library-preview">
    <div class="library-preview-heading">
      <div><span class="setting-label" id="library-preview-location">COMPUTER LIBRARY PREVIEW</span><strong id="library-preview-name">video.rjv</strong></div>
      <button class="library-action" id="library-preview-close" type="button">Close</button>
    </div>
    <div class="library-preview-screen"><canvas id="library-preview-canvas" width="128" height="64"></canvas></div>
    <p class="library-preview-position" id="library-preview-position">Frame 1</p>
    <div class="library-preview-controls">
      <button class="library-action" id="library-preview-play" type="button">Play</button>
      <button class="library-action" id="library-preview-restart" type="button">Restart</button>
    </div>
  </dialog>
`;

const $ = (selector) => document.querySelector(selector);
const input = $('#video-file');
const decoder = $('#decoder');
const originalFrame = $('#original-frame');
const oledCanvas = $('#oled-preview');
const oledContext = oledCanvas.getContext('2d', { willReadFrequently: true });
const previewMonoWorkspace = createMonoWorkspace(RJV1.WIDTH, RJV1.HEIGHT);
let previewWorkCanvas = null;
let previewWorkContext = null;
let previewMipCanvas = null;
let previewMipContext = null;
let previewLanczosTemp = null;
let previewResampledRgba = null;
let previewOutputImageData = null;
let conversionSettings = createConversionSettings();
const fpsSelect = $('#fps');
const monoProfileSelect = $('#mono-profile');
const monoBrightnessInput = $('#mono-brightness');
const monoContrastInput = $('#mono-contrast');
const monoSharpnessInput = $('#mono-sharpness');
const monoDitherInput = $('#mono-dither');
const monoResetButton = $('#mono-reset');
let sourceFile = null;
let sourceUrl = null;
let outputBlob = null;
let outputName = '';
let sourceDuration = 0;
let ffmpegSource = null;
let previewUrl = null;
let previewFrameIndex = 0;
let previewFps = Number(fpsSelect.value);
let previewPlaying = false;
let playbackTimer = null;
let playbackGeneration = 0;
let computerVideos = [];
let libraryPreview = null;
let libraryPreviewFrame = 0;
let libraryPreviewTimer = null;
let cloudVideos = [];
let cloudUser = null;
let cloudAuthMode = 'signin';
let cloudOriginalThumbnails = new Map();
let cloudThumbnailUrls = new Set();
let deviceVideos = [];
let deviceConnection = { mode: 'offline', isOnline: false, label: 'Offline', details: '', deviceId: '' };
let deviceStorage = null;
let deviceThumbnailUrls = new Set();
let ownerDisplayDevices = [];
let ownerDisplayDevicesLoaded = false;
let selectedCelebrationDeviceId = '';
let celebrationsItems = [];
let editingCelebrationId = null;
let deletingCelebrationId = null;
let celebrationsBusy = false;
let celebrationsLoadSeq = 0;
let selectedMessageDeviceId = '';
let currentDisplayMessage = null;
let deletingDisplayMessage = false;
let displayMessageBusy = false;
let displayMessageLoadSeq = 0;
let selectedPhotoDeviceId = '';
let photoGalleryItems = [];
let stagedPhotos = [];
let deletingPhotoId = null;
let photoGalleryBusy = false;
let photoGalleryLoadSeq = 0;
let photoConversionSettings = createDefaultPhotoConversionSettings();
const photoConversionWorkspace = createMonoWorkspace(PHOTO_WIDTH, PHOTO_HEIGHT);
const photoXbmCache = new Map();

const previewPlayButton = $('#preview-play');
const previewRestartButton = $('#preview-restart');
const previewPreviousButton = $('#preview-previous');
const previewNextButton = $('#preview-next');

function setError(message) {
  $('#error-message').textContent = message;
  $('#error-message').classList.remove('hidden');
}

function getErrorDetails(error, fallback) {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error !== null && error !== undefined) {
    try {
      return JSON.stringify(error) || String(error);
    } catch {
      return String(error);
    }
  }
  return fallback;
}

function clearError() {
  $('#error-message').textContent = '';
  $('#error-message').classList.add('hidden');
}

function setLibraryStatus(message, isError = false) {
  const status = $('#library-status');
  status.textContent = message;
  status.classList.toggle('error', isError);
}

function createMetadataItem(label, value, className = '') {
  const item = document.createElement('div');
  item.className = `library-metadata-item ${className}`.trim();
  const name = document.createElement('span');
  name.textContent = label;
  const detail = document.createElement('strong');
  detail.textContent = value;
  item.append(name, detail);
  return item;
}

function downloadLibraryVideo(video) {
  const url = URL.createObjectURL(video.blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = video.name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderComputerLibrary() {
  const list = $('#library-list');
  list.replaceChildren();
  $('#library-empty').classList.toggle('hidden', computerVideos.length > 0);
  for (const video of computerVideos) {
    const card = document.createElement('article');
    card.className = 'library-card';

    const heading = document.createElement('div');
    heading.className = 'library-card-heading';
    const title = document.createElement('h3');
    title.textContent = video.name;
    heading.append(title);

    const metadata = document.createElement('div');
    metadata.className = 'library-metadata';
    metadata.append(
      createMetadataItem('Duration', `${(video.durationMs / 1000).toFixed(1)} sec`),
      createMetadataItem('FPS', String(video.fps)),
      createMetadataItem('Resolution', `${video.width} × ${video.height}`),
      createMetadataItem('File size', formatBytes(video.fileSize)),
      createMetadataItem('Video ID', video.videoId, 'library-video-id')
    );

    const actions = document.createElement('div');
    actions.className = 'library-actions';
    const action = (label, callback, className = '') => {
      const button = document.createElement('button');
      button.className = `library-action ${className}`.trim();
      button.type = 'button';
      button.textContent = label;
      button.addEventListener('click', callback);
      actions.append(button);
    };
    action('Preview', () => openLibraryPreview(video), 'library-action-primary');
    action('Download', () => downloadLibraryVideo(video));
    action('Rename', () => renameLibraryEntry(video));
    action('Delete', () => deleteLibraryEntry(video), 'library-action-danger');
    const uploadButton = document.createElement('button');
    uploadButton.className = 'library-action';
    uploadButton.type = 'button';
    uploadButton.textContent = 'Upload to Cloud';
    uploadButton.disabled = !cloudUser;
    uploadButton.title = cloudOriginalThumbnails.has(video.videoId)
      ? 'Upload this RJV and its original-frame thumbnail to your Cloud library.'
      : 'Select the original source video to generate its Cloud thumbnail.';
    uploadButton.addEventListener('click', () => uploadComputerVideo(video));
    actions.append(uploadButton);
    const details = document.createElement('div');
    details.className = 'library-extra-details hidden';
    details.append(
      createMetadataItem('Frames', String(video.frameCount)),
      createMetadataItem('Frame size', `${video.frameSize} bytes`),
      createMetadataItem('Saved', formatIstTimestamp(video.createdAt)),
      createMetadataItem('Storage', 'This browser · IndexedDB')
    );
    action('View Details', () => {
      const expanded = details.classList.toggle('hidden');
      const button = actions.querySelector('[data-details-action]');
      if (button) button.textContent = expanded ? 'View Details' : 'Hide Details';
    });
    actions.lastElementChild.dataset.detailsAction = 'true';
    card.append(heading, metadata, actions, details);
    list.append(card);
  }
}

async function refreshComputerLibrary() {
  try {
    computerVideos = await listComputerVideos();
    renderComputerLibrary();
    setLibraryStatus(computerVideos.length
      ? `${computerVideos.length} saved video${computerVideos.length === 1 ? '' : 's'} on this computer.`
      : 'Computer library is ready. Converted .rjv files are saved here.');
  } catch (error) {
    console.error('[RJ Video Studio] Could not load Computer library', error);
    setLibraryStatus(getErrorDetails(error, 'Could not load the Computer library.'), true);
  }
}

async function renameLibraryEntry(video) {
  const requestedName = window.prompt('Rename this RJV video:', video.name.replace(/\.rjv$/i, ''));
  if (requestedName === null) return;
  try {
    await renameComputerVideo(video.id, requestedName);
    await refreshComputerLibrary();
  } catch (error) {
    console.error('[RJ Video Studio] Could not rename library video', error);
    setLibraryStatus(getErrorDetails(error, 'Could not rename this video.'), true);
  }
}

async function deleteLibraryEntry(video) {
  if (!window.confirm(`Permanently delete "${video.name}" from this computer?`)) return;
  try {
    await deleteComputerVideo(video.id);
    await refreshComputerLibrary();
  } catch (error) {
    console.error('[RJ Video Studio] Could not delete library video', error);
    setLibraryStatus(getErrorDetails(error, 'Could not delete this video.'), true);
  }
}

function drawLibraryPreviewFrame() {
  if (!libraryPreview) return;
  const { bytes, metadata } = libraryPreview;
  const frameOffset = metadata.headerSize + libraryPreviewFrame * metadata.frameSize;
  const context = $('#library-preview-canvas').getContext('2d');
  const image = context.createImageData(metadata.width, metadata.height);
  for (let pixel = 0; pixel < metadata.width * metadata.height; pixel++) {
    const packed = bytes[frameOffset + (pixel >> 3)];
    const value = packed & (1 << (7 - (pixel & 7))) ? 255 : 0;
    const offset = pixel * 4;
    image.data[offset] = image.data[offset + 1] = image.data[offset + 2] = value;
    image.data[offset + 3] = 255;
  }
  context.putImageData(image, 0, 0);
  $('#library-preview-position').textContent = `Frame ${libraryPreviewFrame + 1} of ${metadata.frameCount} · ${metadata.fps} FPS`;
}

function stopLibraryPreview() {
  clearInterval(libraryPreviewTimer);
  libraryPreviewTimer = null;
  $('#library-preview-play').textContent = 'Play';
}

function playLibraryPreview() {
  if (!libraryPreview) return;
  if (libraryPreviewTimer) {
    stopLibraryPreview();
    return;
  }
  if (libraryPreviewFrame >= libraryPreview.metadata.frameCount - 1) libraryPreviewFrame = 0;
  $('#library-preview-play').textContent = 'Pause';
  libraryPreviewTimer = setInterval(() => {
    if (libraryPreviewFrame >= libraryPreview.metadata.frameCount - 1) {
      stopLibraryPreview();
      return;
    }
    libraryPreviewFrame++;
    drawLibraryPreviewFrame();
  }, 1000 / libraryPreview.metadata.fps);
  drawLibraryPreviewFrame();
}

async function openLibraryPreview(video) {
  try {
    const bytes = new Uint8Array(await video.blob.arrayBuffer());
    openRjvPreview(bytes, video.name, 'COMPUTER LIBRARY PREVIEW');
  } catch (error) {
    console.error('[RJ Video Studio] Could not preview library video', error);
    setLibraryStatus(getErrorDetails(error, 'Could not preview this RJV file.'), true);
  }
}

function openRjvPreview(bytes, name, location) {
  const metadata = validateRJV1(bytes);
  if (!metadata.valid) throw new Error(`The saved RJV file failed validation: ${metadata.error}`);
  libraryPreview = { bytes, metadata };
  libraryPreviewFrame = 0;
  $('#library-preview-name').textContent = name;
  $('#library-preview-location').textContent = location;
  stopLibraryPreview();
  drawLibraryPreviewFrame();
  $('#library-preview').showModal();
}

function setCloudStatus(message, isError = false) {
  const status = $('#cloud-status');
  status.textContent = message;
  status.classList.toggle('error', isError);
}

function clearCloudThumbnailUrls() {
  for (const url of cloudThumbnailUrls) URL.revokeObjectURL(url);
  cloudThumbnailUrls.clear();
}

function renderCloudLibrary() {
  clearCloudThumbnailUrls();
  const list = $('#cloud-list');
  list.replaceChildren();
  $('#cloud-empty').classList.toggle('hidden', cloudVideos.length > 0);
  for (const video of cloudVideos) {
    const card = document.createElement('article');
    card.className = 'library-card cloud-library-card';
    const image = document.createElement('img');
    image.className = 'cloud-thumbnail';
    image.alt = `First-frame thumbnail for ${video.filename}`;
    image.src = '';
    const heading = document.createElement('div');
    heading.className = 'library-card-heading';
    const title = document.createElement('h3');
    title.textContent = video.filename;
    heading.append(title);
    const metadata = document.createElement('div');
    metadata.className = 'library-metadata';
    metadata.append(
      createMetadataItem('Duration', `${(video.duration_ms / 1000).toFixed(1)} sec`),
      createMetadataItem('FPS', String(video.fps)),
      createMetadataItem('Resolution', `${video.width} × ${video.height}`),
      createMetadataItem('File size', formatBytes(video.file_size)),
      createMetadataItem('Video ID', video.video_id, 'library-video-id')
    );
    const actions = document.createElement('div');
    actions.className = 'library-actions';
    const action = (label, callback, className = '') => {
      const button = document.createElement('button');
      button.className = `library-action ${className}`.trim();
      button.type = 'button';
      button.textContent = label;
      button.addEventListener('click', callback);
      actions.append(button);
    };
    action('Preview', () => previewCloudVideo(video), 'library-action-primary');
    action('Download', () => downloadCloudVideoToComputer(video));
    action('Rename', () => renameCloudLibraryVideo(video));
    action('Delete', () => deleteCloudLibraryVideo(video), 'library-action-danger');
    card.append(image, heading, metadata, actions);
    list.append(card);
    loadCloudThumbnail(video, image);
  }
}

async function loadCloudThumbnail(video, image) {
  if (!video.thumbnail_path) {
    image.alt = 'Cloud thumbnail unavailable';
    image.classList.add('thumbnail-unavailable');
    return;
  }
  try {
    const thumbnail = await downloadCloudThumbnail(video);
    const url = URL.createObjectURL(thumbnail);
    cloudThumbnailUrls.add(url);
    if (image.isConnected) image.src = url;
    else {
      URL.revokeObjectURL(url);
      cloudThumbnailUrls.delete(url);
    }
  } catch (error) {
    console.error(`[RJ Video Studio] Could not load Cloud thumbnail for ${video.video_id}`, error);
    image.alt = 'Cloud thumbnail unavailable';
    image.classList.add('thumbnail-unavailable');
  }
}

async function refreshCloudLibrary() {
  if (!cloudUser) return;
  setCloudStatus('Loading your private Cloud library…');
  try {
    cloudVideos = await listCloudVideos();
    renderCloudLibrary();
    setCloudStatus(cloudVideos.length
      ? `${cloudVideos.length} video${cloudVideos.length === 1 ? '' : 's'} in your Cloud library.`
      : 'Your private Cloud library is ready.');
  } catch (error) {
    console.error('[RJ Video Studio] Could not load Cloud library', error);
    setCloudStatus(getErrorDetails(error, 'Could not load Cloud videos.'), true);
  }
}

let devicePollingTimer = null;

function stopDevicePolling() {
  if (devicePollingTimer) {
    clearInterval(devicePollingTimer);
    devicePollingTimer = null;
  }
}

function startDevicePolling(user) {
  stopDevicePolling();
  if (!user) return;
  devicePollingTimer = setInterval(() => {
    const cloudPanel = $('#library-cloud');
    const isCloudActive = cloudPanel && !cloudPanel.classList.contains('hidden');
    if (cloudUser && cloudUser.id === user.id && isCloudActive) {
      void refreshCloudDeviceStatus(cloudUser);
    } else if (!cloudUser) {
      stopDevicePolling();
    }
  }, 30000);
}

function renderDeviceStatus(device, registeredEl) {
  const info = getDeviceOnlineStatus(device);
  registeredEl.innerHTML = '';

  const idSpan = document.createElement('span');
  idSpan.className = 'device-status-item';
  idSpan.textContent = `RJ Device: ${info.deviceId}`;

  const dot1 = document.createElement('span');
  dot1.className = 'dot';
  dot1.textContent = '·';

  const badge = document.createElement('span');
  badge.className = `device-status-badge device-status-${info.status}`;
  badge.textContent = `● ${info.label}`;

  const dot2 = document.createElement('span');
  dot2.className = 'dot';
  dot2.textContent = '·';

  const lastSeenSpan = document.createElement('span');
  lastSeenSpan.className = 'device-last-seen';
  lastSeenSpan.textContent = `Last seen: ${info.lastSeenFormatted}`;
  if (device.last_seen_at) {
    const parsedDate = new Date(device.last_seen_at);
    if (!Number.isNaN(parsedDate.getTime())) {
      lastSeenSpan.title = `${formatIstTimestamp(device.last_seen_at)} (IST)`;
    }
  }

  registeredEl.append(idSpan, dot1, badge, dot2, lastSeenSpan);
  const locBadge = $('#location-device-badge');
  if (locBadge && info.deviceId) {
    locBadge.textContent = info.deviceId;
  }
}

async function refreshCloudDeviceStatus(user) {
  const unregistered = $('#cloud-device-unregistered');
  const registered = $('#cloud-registered-device');

  if (!registered.textContent) {
    registered.textContent = 'Checking RJ device status…';
    registered.classList.remove('hidden');
    unregistered.classList.add('hidden');
  }

  try {
    const device = await getRegisteredDevice();
    if (cloudUser?.id !== user.id) return;
    if (!device) {
      registered.innerHTML = '';
      registered.classList.add('hidden');
      unregistered.classList.remove('hidden');
      return;
    }

    unregistered.classList.add('hidden');
    renderDeviceStatus(device, registered);
    registered.classList.remove('hidden');
  } catch (error) {
    console.error('[RJ Video Studio] Could not check Cloud device status', error);
    if (cloudUser?.id === user.id) {
      const details = error?.message ? `: ${error.message}` : '';
      registered.textContent = `RJ device status is unavailable. Cloud Library access is unaffected.${details}`;
      registered.classList.remove('hidden');
    }
  }
}

function resetClaimUI() {
  const secretDisplay = $('#claim-secret-display');
  if (secretDisplay) secretDisplay.textContent = '';
  $('#claim-secret-card')?.classList.add('hidden');
  $('#claim-device-form')?.classList.add('hidden');
  const claimMessage = $('#claim-message');
  if (claimMessage) {
    claimMessage.textContent = '';
    claimMessage.classList.add('hidden');
    claimMessage.classList.remove('error');
  }
}

async function refreshCloudAccount(user) {
  cloudUser = user;
  cloudVideos = [];
  renderCloudLibrary();
  renderComputerLibrary();
  $('#cloud-signed-out').classList.toggle('hidden', Boolean(user));
  $('#cloud-signed-in').classList.toggle('hidden', !user);
  if (!user) {
    stopDevicePolling();
    const registered = $('#cloud-registered-device');
    if (registered) {
      registered.innerHTML = '';
      registered.classList.add('hidden');
    }
    const unregistered = $('#cloud-device-unregistered');
    if (unregistered) unregistered.classList.add('hidden');
    resetClaimUI();
    setCloudStatus(isSupabaseConfigured() ? 'Sign in or create an account to use Cloud.' : '');
    $('#location-unauthenticated')?.classList.remove('hidden');
    $('#markers-auth-card')?.classList.add('hidden');
    $('#location-content')?.classList.add('hidden');
    $('#markers-lock-btn')?.classList.add('hidden');
    return;
  }
  $('#cloud-account-email').textContent = user.email || 'Signed-in account';
  $('#cloud-device-unregistered').classList.add('hidden');
  $('#cloud-registered-device').classList.add('hidden');
  $('#cloud-library-content').classList.remove('hidden');
  $('#location-unauthenticated')?.classList.add('hidden');
  renderComputerLibrary();
  startDevicePolling(user);
  void refreshCloudDeviceStatus(user);
  await refreshCloudLibrary();
  void checkAndRefreshMarkers();
  void syncDisplaySectionsForAuthState(user);
}

async function initializeCloud() {
  if (!isSupabaseConfigured()) {
    $('#cloud-auth-unconfigured').classList.remove('hidden');
    $('#cloud-signed-out').classList.add('hidden');
    $('#cloud-status').textContent = '';
    return;
  }
  $('#cloud-auth-unconfigured').classList.add('hidden');
  try {
    const supabase = getSupabaseClient();
    supabase.auth.onAuthStateChange((_event, session) => {
      queueMicrotask(() => refreshCloudAccount(session?.user || null));
    });
    const { data, error } = await supabase.auth.getSession();
    if (error) throw new Error(`Could not restore Cloud login: ${error.message}`);
    await refreshCloudAccount(data.session?.user || null);
  } catch (error) {
    console.error('[RJ Video Studio] Could not initialize Supabase Cloud', error);
    setCloudStatus(getErrorDetails(error, 'Could not initialize Supabase Cloud.'), true);
  }
}

function setCloudAuthMode(mode) {
  cloudAuthMode = mode;
  const registering = mode === 'register';
  $('#cloud-password').autocomplete = registering ? 'new-password' : 'current-password';
  $('#cloud-password-confirm-field').classList.toggle('hidden', !registering);
  $('#cloud-password-confirm').required = registering;
  $('#cloud-auth-submit').textContent = registering ? 'Create account' : 'Sign in';
  $('#cloud-auth-toggle').textContent = registering ? 'Back to sign in' : 'Create account';
}

async function requestOriginalThumbnail(video) {
  const availableThumbnail = cloudOriginalThumbnails.get(video.videoId);
  if (availableThumbnail) return availableThumbnail;
  const approved = window.confirm('Select the original source video for this RJV so its first frame can be stored as the separate Cloud thumbnail. The thumbnail is not saved locally.');
  if (!approved) throw new Error('Cloud upload cancelled because the original video was not selected.');
  const file = await new Promise((resolve, reject) => {
    const picker = $('#cloud-thumbnail-source');
    picker.value = '';
    const onChange = () => {
      picker.removeEventListener('change', onChange);
      picker.removeEventListener('cancel', onCancel);
      if (picker.files?.[0]) resolve(picker.files[0]);
      else reject(new Error('No original source video was selected.'));
    };
    const onCancel = () => {
      picker.removeEventListener('change', onChange);
      picker.removeEventListener('cancel', onCancel);
      reject(new Error('No original source video was selected.'));
    };
    picker.addEventListener('change', onChange, { once: true });
    picker.addEventListener('cancel', onCancel, { once: true });
    picker.click();
  });
  let inspected;
  try {
    inspected = await inspectVideoWithFFmpeg(file);
    const thumbnail = await fetch(inspected.previewUrl).then((response) => {
      if (!response.ok) throw new Error(`Could not read the generated Cloud thumbnail (HTTP ${response.status}).`);
      return response.blob();
    });
    cloudOriginalThumbnails.set(video.videoId, thumbnail);
    return thumbnail;
  } finally {
    if (inspected?.previewUrl) URL.revokeObjectURL(inspected.previewUrl);
  }
}

function requireCloudOwner(action) {
  if (cloudUser) return true;
  showLibraryTab('cloud');
  setCloudStatus(`Sign in to ${action} Cloud videos.`, true);
  return false;
}

async function uploadComputerVideo(video) {
  if (!requireCloudOwner('upload')) return;
  setCloudStatus(`Preparing ${video.name} for Cloud upload…`);
  try {
    const thumbnail = await requestOriginalThumbnail(video);
    await uploadCloudVideo({
      blob: video.blob,
      filename: video.name,
      metadata: {
        videoId: video.videoId,
        durationMs: video.durationMs,
        fps: video.fps,
        width: video.width,
        height: video.height,
        fileSize: video.fileSize,
        frameCount: video.frameCount,
        frameSize: video.frameSize
      },
      thumbnail
    });
    await refreshCloudLibrary();
    setCloudStatus(`${video.name} was uploaded to your Cloud library.`);
  } catch (error) {
    console.error('[RJ Video Studio] Cloud upload failed', error);
    setCloudStatus(getErrorDetails(error, 'Could not upload this video to Cloud.'), true);
  }
}

async function previewCloudVideo(video) {
  if (!requireCloudOwner('preview')) return;
  try {
    const blob = await downloadCloudVideo(video);
    openRjvPreview(new Uint8Array(await blob.arrayBuffer()), video.filename, 'CLOUD LIBRARY PREVIEW');
  } catch (error) {
    console.error('[RJ Video Studio] Could not preview Cloud video', error);
    setCloudStatus(getErrorDetails(error, 'Could not preview this Cloud video.'), true);
  }
}

async function downloadCloudVideoToComputer(video) {
  if (!requireCloudOwner('download')) return;
  try {
    const blob = await downloadCloudVideo(video);
    downloadLibraryVideo({ blob, name: video.filename });
  } catch (error) {
    console.error('[RJ Video Studio] Could not download Cloud video', error);
    setCloudStatus(getErrorDetails(error, 'Could not download this Cloud video.'), true);
  }
}

async function renameCloudLibraryVideo(video) {
  if (!requireCloudOwner('rename')) return;
  const requestedName = window.prompt('Rename this Cloud RJV video:', video.filename.replace(/\.rjv$/i, ''));
  if (requestedName === null) return;
  try {
    await renameCloudVideo(video, requestedName);
    await refreshCloudLibrary();
  } catch (error) {
    console.error('[RJ Video Studio] Could not rename Cloud video', error);
    setCloudStatus(getErrorDetails(error, 'Could not rename this Cloud video.'), true);
  }
}

async function deleteCloudLibraryVideo(video) {
  if (!requireCloudOwner('delete')) return;
  if (!window.confirm(`Permanently delete "${video.filename}" and its Cloud thumbnail?`)) return;
  try {
    await deleteCloudVideo(video);
    await refreshCloudLibrary();
  } catch (error) {
    console.error('[RJ Video Studio] Could not delete Cloud video', error);
    setCloudStatus(getErrorDetails(error, 'Could not delete this Cloud video.'), true);
  }
}

function setDeviceStatus(message, isError = false) {
  const statusEl = $('#device-status');
  if (!statusEl) return;
  statusEl.textContent = message;
  statusEl.classList.toggle('error', isError);
}

function clearDeviceThumbnailUrls() {
  for (const url of deviceThumbnailUrls) URL.revokeObjectURL(url);
  deviceThumbnailUrls.clear();
}

function renderDeviceLibrary() {
  clearDeviceThumbnailUrls();
  const list = $('#device-list');
  if (!list) return;
  list.replaceChildren();
  $('#device-empty').classList.toggle('hidden', deviceVideos.length > 0);
  if (!deviceConnection.isOnline) {
    $('#device-empty').textContent = 'RJ Device is offline or unreachable. Connect to RJ directly via local Wi-Fi or ensure RJ is connected to the Internet.';
    $('#device-inventory-count').textContent = 'Unavailable';
  } else {
    $('#device-empty').textContent = 'No videos found on the RJ microSD card.';
    $('#device-inventory-count').textContent = deviceVideos.length
      ? `${deviceVideos.length} video${deviceVideos.length === 1 ? '' : 's'}`
      : 'No videos';
  }

  for (const video of deviceVideos) {
    const card = document.createElement('article');
    card.className = 'library-card cloud-library-card';

    const image = document.createElement('img');
    image.className = 'device-thumbnail';
    image.alt = `First-frame preview for ${video.filename}`;
    image.src = '';

    const heading = document.createElement('div');
    heading.className = 'library-card-heading';
    const title = document.createElement('h3');
    title.textContent = video.filename;
    heading.append(title);

    const isPlaying = video.isPlaying || (deviceConnection.playingVideoId && video.video_id === deviceConnection.playingVideoId);
    if (isPlaying) {
      const playingBadge = document.createElement('span');
      playingBadge.className = 'badge-playing';
      playingBadge.textContent = '▶ Playing on RJ';
      heading.append(playingBadge);
    }

    const metadata = document.createElement('div');
    metadata.className = 'library-metadata';
    metadata.append(
      createMetadataItem('Duration', `${(video.duration_ms / 1000).toFixed(1)} sec`),
      createMetadataItem('FPS', String(video.fps)),
      createMetadataItem('Resolution', `${video.width || 128} × ${video.height || 64}`),
      createMetadataItem('File size', formatBytes(video.file_size)),
      createMetadataItem('Storage', 'RJ microSD')
    );

    const actions = document.createElement('div');
    actions.className = 'library-actions';
    const action = (label, callback, className = '', disabled = false) => {
      const button = document.createElement('button');
      button.className = `library-action ${className}`.trim();
      button.type = 'button';
      button.textContent = label;
      button.disabled = disabled;
      button.addEventListener('click', callback);
      actions.append(button);
      return button;
    };

    action('Preview', () => previewDeviceVideo(video), 'library-action-primary');
    action('Download to Computer', () => downloadDeviceVideo(video));
    action('Rename', () => renameDeviceEntry(video));
    
    const deleteBtn = action(
      isPlaying ? 'Protected (Playing)' : 'Delete',
      () => deleteDeviceEntry(video),
      'library-action-danger',
      isPlaying
    );
    if (isPlaying) {
      deleteBtn.title = 'This video is currently playing on RJ and cannot be deleted.';
    }

    card.append(image, heading, metadata, actions);
    list.append(card);
    void loadDeviceThumbnail(video, image);
  }
}

async function loadDeviceThumbnail(video, image) {
  try {
    if (video.thumbnail_path) {
      const thumbBlob = await downloadCloudThumbnail(video);
      const url = URL.createObjectURL(thumbBlob);
      deviceThumbnailUrls.add(url);
      image.src = url;
      return;
    }

    let rjvBlob;
    if (video.video_path) {
      rjvBlob = await downloadCloudVideo(video);
    } else if (deviceConnection.mode === 'local') {
      const resp = await fetch(`http://192.168.4.1/api/device/video?name=${encodeURIComponent(video.filename)}`);
      if (resp.ok) rjvBlob = await resp.blob();
    }

    if (rjvBlob) {
      const bytes = new Uint8Array(await rjvBlob.arrayBuffer());
      const dataUrl = renderRjvFirstFrame(bytes);
      if (dataUrl) {
        image.src = dataUrl;
        return;
      }
    }

    image.alt = 'Thumbnail unavailable';
    image.classList.add('thumbnail-unavailable');
  } catch (err) {
    console.warn(`[RJ Video Studio] Could not load thumbnail for ${video.filename}:`, err);
    image.alt = 'Thumbnail unavailable';
    image.classList.add('thumbnail-unavailable');
  }
}

async function refreshDeviceConnection() {
  try {
    deviceConnection = await checkDeviceConnection();
    const idEl = $('#device-id-display');
    if (idEl) idEl.textContent = deviceConnection.deviceId || 'RJ Device';
    
    const badge = $('#device-connection-badge');
    if (badge) {
      badge.className = 'device-connection-badge';
      if (deviceConnection.mode === 'local') {
        badge.classList.add('badge-local');
      } else if (deviceConnection.mode === 'cloud') {
        badge.classList.add('badge-cloud');
      } else {
        badge.classList.add('badge-offline');
      }
      badge.textContent = deviceConnection.label;
    }

    const detailsEl = $('#device-connection-details');
    if (detailsEl) detailsEl.textContent = deviceConnection.details;
  } catch (err) {
    console.error('[RJ Video Studio] Failed to check device connection', err);
    deviceConnection = { mode: 'offline', isOnline: false, label: 'Offline', details: err.message, deviceId: '' };
    const badge = $('#device-connection-badge');
    if (badge) {
      badge.className = 'device-connection-badge badge-offline';
      badge.textContent = 'Offline';
    }
    const detailsEl = $('#device-connection-details');
    if (detailsEl) detailsEl.textContent = 'Could not detect RJ device connection.';
  }
}

async function refreshDeviceStorage() {
  try {
    if (!deviceConnection.isOnline) {
      const summaryEl = $('#device-storage-summary');
      if (summaryEl) summaryEl.textContent = 'Unavailable · RJ Offline';
      const percentEl = $('#device-storage-percent');
      if (percentEl) percentEl.textContent = '--';
      const fillEl = $('#device-storage-bar-fill');
      if (fillEl) fillEl.style.width = '0%';
      const totalEl = $('#device-storage-total');
      if (totalEl) totalEl.textContent = 'Unavailable';
      const usedEl = $('#device-storage-used');
      if (usedEl) usedEl.textContent = 'Unavailable';
      const freeEl = $('#device-storage-free');
      if (freeEl) freeEl.textContent = 'Unavailable';
      const statusEl = $('#device-storage-status');
      if (statusEl) statusEl.textContent = 'Unreachable';
      return;
    }

    deviceStorage = await fetchDeviceStorage({
      mode: deviceConnection.mode,
      videos: deviceVideos
    });

    const summaryEl = $('#device-storage-summary');
    if (summaryEl) summaryEl.textContent = `${(deviceStorage.totalMB / 1024).toFixed(1)} GB Total · SDHC/SDXC`;
    const percentEl = $('#device-storage-percent');
    if (percentEl) percentEl.textContent = `${deviceStorage.usagePercent}% used`;
    const fillEl = $('#device-storage-bar-fill');
    if (fillEl) fillEl.style.width = `${Math.max(0.2, Math.min(100, deviceStorage.usagePercent))}%`;
    const totalEl = $('#device-storage-total');
    if (totalEl) totalEl.textContent = `${deviceStorage.totalMB.toFixed(2)} MB (${(deviceStorage.totalMB / 1024).toFixed(2)} GB)`;
    const usedEl = $('#device-storage-used');
    if (usedEl) usedEl.textContent = `${deviceStorage.usedMB.toFixed(2)} MB (${deviceStorage.formattedUsed})`;
    const freeEl = $('#device-storage-free');
    if (freeEl) freeEl.textContent = `${deviceStorage.freeMB.toFixed(2)} MB (${(deviceStorage.freeMB / 1024).toFixed(2)} GB)`;
    const statusEl = $('#device-storage-status');
    if (statusEl) statusEl.textContent = deviceConnection.sdMounted !== false ? 'Mounted' : 'Not Detected';
  } catch (err) {
    console.error('[RJ Video Studio] Failed to refresh device storage', err);
  }
}

async function refreshDeviceLibrary() {
  setDeviceStatus('Detecting RJ device and scanning microSD inventory…');
  await refreshDeviceConnection();

  try {
    if (deviceConnection.mode === 'local') {
      deviceVideos = await listDeviceVideos({ mode: 'local' });
    } else if (deviceConnection.mode === 'cloud') {
      if (!cloudVideos || cloudVideos.length === 0) {
        cloudVideos = await listCloudVideos();
      }
      deviceVideos = await listDeviceVideos({ mode: 'cloud', cloudVideos });
    } else {
      deviceVideos = [];
    }

    renderDeviceLibrary();
    await refreshDeviceStorage();

    if (deviceVideos.length > 0) {
      setDeviceStatus(`Loaded ${deviceVideos.length} video${deviceVideos.length === 1 ? '' : 's'} from RJ microSD.`);
    } else if (deviceConnection.isOnline) {
      setDeviceStatus('RJ microSD card is ready. No videos are currently stored on the card.');
    } else {
      setDeviceStatus('RJ device is currently offline. Connect RJ to power and Wi-Fi to synchronize videos.');
    }
  } catch (err) {
    console.error('[RJ Video Studio] Could not load RJ microSD library', err);
    setDeviceStatus(getErrorDetails(err, 'Could not load RJ microSD library.'), true);
  }
}

async function previewDeviceVideo(video) {
  try {
    let blob;
    if (deviceConnection.mode === 'local') {
      const resp = await fetch(`http://192.168.4.1/api/device/video?name=${encodeURIComponent(video.filename)}`);
      if (!resp.ok) throw new Error(`Could not load video from RJ device (HTTP ${resp.status})`);
      blob = await resp.blob();
    } else {
      blob = await downloadCloudVideo(video);
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    openRjvPreview(bytes, video.filename, 'RJ MICROSD PREVIEW');
  } catch (err) {
    console.error('[RJ Video Studio] Could not preview RJ microSD video', err);
    setDeviceStatus(getErrorDetails(err, 'Could not preview this RJ microSD video.'), true);
  }
}

async function downloadDeviceVideo(video) {
  try {
    setDeviceStatus(`Downloading ${video.filename} to Computer…`);
    const { blob } = await downloadDeviceVideoToComputer({
      video,
      mode: deviceConnection.mode
    });

    downloadLibraryVideo({ blob, name: video.filename });
    await refreshComputerLibrary();
    setDeviceStatus(`"${video.filename}" was downloaded and saved to your Computer library.`);
  } catch (err) {
    console.error('[RJ Video Studio] Could not download RJ microSD video to Computer', err);
    setDeviceStatus(getErrorDetails(err, 'Could not download video to Computer.'), true);
  }
}

async function renameDeviceEntry(video) {
  const currentBase = video.filename.replace(/\.rjv$/i, '');
  const requestedName = window.prompt('Rename this video on RJ microSD:', currentBase);
  if (!requestedName || requestedName.trim() === currentBase) return;

  try {
    setDeviceStatus(`Renaming ${video.filename} on RJ microSD…`);
    await renameDeviceVideo({
      video,
      newName: requestedName.trim(),
      mode: deviceConnection.mode
    });

    await refreshDeviceLibrary();
    setDeviceStatus(`Renamed video to "${requestedName.trim()}.rjv" (Video ID preserved).`);
  } catch (err) {
    console.error('[RJ Video Studio] Could not rename video on RJ microSD', err);
    setDeviceStatus(getErrorDetails(err, 'Could not rename video on RJ microSD.'), true);
  }
}

async function deleteDeviceEntry(video) {
  const isPlaying = video.isPlaying || (deviceConnection.playingVideoId && video.video_id === deviceConnection.playingVideoId);
  if (isPlaying) {
    window.alert(`"${video.filename}" is currently playing on RJ and cannot be deleted. Change or stop playback first.`);
    return;
  }

  const confirmed = window.confirm(
    `Delete "${video.filename}" from RJ microSD?\n\nThis will remove the video from the RJ device only. Any copies in your Computer or Cloud library will NOT be deleted.`
  );
  if (!confirmed) return;

  try {
    setDeviceStatus(`Deleting ${video.filename} from RJ microSD…`);
    await deleteDeviceVideo({
      video,
      mode: deviceConnection.mode,
      currentlyPlayingVideoId: deviceConnection.playingVideoId
    });

    deviceVideos = deviceVideos.filter((v) => v.filename !== video.filename);
    renderDeviceLibrary();
    await refreshDeviceStorage();
    setDeviceStatus(`"${video.filename}" was removed from RJ microSD. Cloud and Computer copies remain untouched.`);
  } catch (err) {
    console.error('[RJ Video Studio] Could not delete video from RJ microSD', err);
    setDeviceStatus(getErrorDetails(err, 'Could not delete video from RJ microSD.'), true);
  }
}

function showLibraryTab(tabName) {
  for (const tab of document.querySelectorAll('.library-tab')) {
    const selected = tab.dataset.libraryTab === tabName;
    tab.classList.toggle('active', selected);
    tab.setAttribute('aria-selected', String(selected));
  }
  for (const panel of document.querySelectorAll('.library-panel')) {
    panel.classList.toggle('hidden', panel.id !== `library-${tabName}`);
  }
  if (tabName === 'cloud' && cloudUser) refreshCloudLibrary();
  if (tabName === 'cloud' && cloudUser) {
    startDevicePolling(cloudUser);
    void refreshCloudDeviceStatus(cloudUser);
  } else {
    stopDevicePolling();
  }
  if (tabName === 'device') {
    void refreshDeviceLibrary();
  }
  if (tabName === 'markers') {
    void checkAndRefreshMarkers();
    setTimeout(() => {
      locationMap?.invalidateSize();
    }, 100);
  }
  if (tabName === 'talk-audio') {
    void loadAudioSection('talk');
  }
  if (tabName === 'celebrations') {
    void openDisplaySection('celebrations');
  }
  if (tabName === 'display-message') {
    void openDisplaySection('display-message');
  }
  if (tabName === 'photo-gallery') {
    void openDisplaySection('photo-gallery');
  }
}

const audioCollapsedState = { talk: new Set() };

async function loadAudioSection(type = 'talk') {
  const statusEl = $('#talk-audio-status');
  const emptyEl = $('#talk-audio-empty');
  const listEl = $('#talk-audio-list');
  const client = getSupabaseClient();

  if (!isSupabaseConfigured() || !client) {
    if (statusEl) statusEl.textContent = 'Supabase configuration required to view audio recordings.';
    if (listEl) listEl.innerHTML = '';
    if (emptyEl) emptyEl.classList.add('hidden');
    return;
  }

  if (statusEl) statusEl.textContent = 'Loading audio recordings…';
  if (emptyEl) emptyEl.classList.add('hidden');
  if (listEl) listEl.innerHTML = '';

  const { data: recordings, error } = await fetchAudioRecordings(client, type);
  if (error) {
    if (statusEl) statusEl.textContent = `Error loading recordings: ${error.message || 'unknown error'}`;
    return;
  }

  if (!recordings || recordings.length === 0) {
    if (statusEl) statusEl.textContent = '';
    if (emptyEl) emptyEl.classList.remove('hidden');
    return;
  }

  // Pre-fetch signed URLs for playback and download
  const signedUrlsMap = {};
  await Promise.all(recordings.map(async (rec) => {
    if (rec.file_path) {
      signedUrlsMap[rec.file_path] = await getAudioSignedUrl(client, rec.file_path);
    }
  }));

  const groups = groupRecordingsByDate(recordings);
  const collapsedSet = audioCollapsedState.talk;

  const groupsHtml = groups.map((group) => {
    const isCollapsed = collapsedSet.has(group.dateKey);
    return renderAudioDayGroup(group, signedUrlsMap, isCollapsed);
  }).join('\n');

  if (listEl) listEl.innerHTML = groupsHtml;
  if (statusEl) statusEl.textContent = '';

  // 1. Day group expand / collapse toggle handlers
  listEl.querySelectorAll('.audio-day-header').forEach((header) => {
    const toggleGroup = () => {
      const dateKey = header.dataset.dateKey;
      const groupEl = header.closest('.audio-day-group');
      const recordingsEl = groupEl?.querySelector('.audio-day-recordings');
      if (!groupEl || !recordingsEl) return;

      const isCollapsed = groupEl.classList.toggle('collapsed');
      recordingsEl.classList.toggle('hidden', isCollapsed);
      header.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true');

      if (isCollapsed) {
        collapsedSet.add(dateKey);
      } else {
        collapsedSet.delete(dateKey);
      }
    };

    header.addEventListener('click', toggleGroup);
    header.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleGroup();
      }
    });
  });

  // 2. Mutual-exclusion playback: pause others when an audio element plays
  listEl.querySelectorAll('audio').forEach((audio) => {
    audio.addEventListener('play', (e) => {
      listEl.querySelectorAll('audio').forEach((other) => {
        if (other !== e.target && !other.paused) {
          other.pause();
        }
      });
    });
  });

  // 3. Audio recording safe deletion handlers
  listEl.querySelectorAll('.audio-delete-btn').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const recId = btn.dataset.audioId;
      const filePath = btn.dataset.filePath;
      const filename = btn.dataset.filename || 'recording';

      const confirmed = window.confirm(
        `Permanently delete audio recording "${filename}" from Cloud?\n\nThis will remove the audio recording and its storage file. This action cannot be undone.`
      );
      if (!confirmed) return;

      btn.disabled = true;
      btn.textContent = 'Deleting…';
      if (statusEl) statusEl.textContent = `Deleting ${filename}…`;

      const result = await deleteAudioRecording(client, { id: recId, file_path: filePath });
      if (!result.success) {
        btn.disabled = false;
        btn.textContent = 'Delete';
        if (result.partialFailure) {
          if (statusEl) {
            statusEl.textContent = `Partial deletion: Storage file was removed, but database record could not be updated (${result.error?.message || ''}).`;
          }
        } else {
          if (statusEl) {
            statusEl.textContent = `Could not delete audio recording: ${result.error?.message || 'unknown error'}`;
          }
        }
        return;
      }

      if (statusEl) statusEl.textContent = `Recording "${filename}" deleted successfully.`;
      await loadAudioSection(type);
    });
  });
}

function updateEstimate() {
  if (!sourceFile || !sourceDuration) return;
  const fps = Number(fpsSelect.value);
  const duration = Math.min(sourceDuration, 60);
  const frames = Math.min(Math.ceil(duration * fps), 600);
  const size = 40 + frames * 1024;
  $('#estimate').textContent = formatBytes(size);
  $('#estimate-detail').textContent = `${frames} frames · ${duration.toFixed(1)} sec · ${fps} FPS${sourceDuration > 60 ? ' · first 60 seconds only' : ''}`;
}

function updatePreviewControls() {
  const enabled = Boolean(ffmpegSource && sourceDuration);
  previewPlayButton.disabled = !enabled;
  previewRestartButton.disabled = !enabled;
  previewPreviousButton.disabled = !enabled || previewFrameIndex <= 0;
  previewNextButton.disabled = !enabled || previewFrameIndex >= previewFrameCount() - 1;
  previewPlayButton.textContent = previewPlaying ? 'Pause' : 'Play';
  previewPlayButton.setAttribute('aria-label', previewPlaying ? 'Pause preview' : 'Play preview');
}

function stopPreviewPlayback() {
  previewPlaying = false;
  playbackGeneration++;
  clearTimeout(playbackTimer);
  playbackTimer = null;
  updatePreviewControls();
}

function previewFrameCount() {
  return Math.max(1, Math.ceil(sourceDuration * Number(fpsSelect.value)));
}

function waitForDecoderFrame() {
  if (decoder.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && decoder.videoWidth) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      decoder.removeEventListener('loadeddata', onLoaded);
      decoder.removeEventListener('error', onError);
    };
    const onLoaded = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error(decoder.error?.message || 'The browser could not decode the source video for preview.'));
    };
    decoder.addEventListener('loadeddata', onLoaded, { once: true });
    decoder.addEventListener('error', onError, { once: true });
    if (decoder.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && decoder.videoWidth) onLoaded();
  });
}

function seekDecoderTo(time) {
  if (Math.abs(decoder.currentTime - time) < 0.001) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      decoder.removeEventListener('seeked', onSeeked);
      decoder.removeEventListener('error', onError);
    };
    const onSeeked = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error(decoder.error?.message || 'The browser could not seek to the selected preview frame.'));
    };
    decoder.addEventListener('seeked', onSeeked, { once: true });
    decoder.addEventListener('error', onError, { once: true });
    decoder.currentTime = time;
  });
}

async function showPreviewFrame(index) {
  if (!ffmpegSource || !sourceDuration) return;
  previewFrameIndex = Math.max(0, Math.min(previewFrameCount() - 1, index));
  await waitForDecoderFrame();
  await seekDecoderTo(previewFrameIndex / previewFps);
  drawOledPreviewFromVideo();
  updatePreviewControls();
}

function scheduleNextPreviewFrame(delay = 1000 / Number(fpsSelect.value)) {
  clearTimeout(playbackTimer);
  if (!previewPlaying) return;
  const generation = playbackGeneration;
  const interval = 1000 / Number(fpsSelect.value);
  playbackTimer = setTimeout(async () => {
    if (!previewPlaying || generation !== playbackGeneration) return;
    const frameStartedAt = performance.now();
    const nextFrame = previewFrameIndex + 1;
    if (nextFrame >= previewFrameCount()) {
      stopPreviewPlayback();
      return;
    }
    try {
      await showPreviewFrame(nextFrame);
      if (!previewPlaying || generation !== playbackGeneration) return;
      scheduleNextPreviewFrame(Math.max(0, interval - (performance.now() - frameStartedAt)));
    } catch (error) {
      if (generation !== playbackGeneration) return;
      stopPreviewPlayback();
      console.error('[RJ Video Studio] Preview playback failed', error);
      setError(getErrorDetails(error, 'Could not play this video preview.'));
    }
  }, interval);
}

function formatSignedControlValue(value, unit = '') {
  if (value > 0) return `+${value}${unit}`;
  return `${value}${unit}`;
}

function syncMonoControlReadouts(settings, {
  profileSelect,
  brightnessInput,
  contrastInput,
  sharpnessInput,
  ditherInput,
  brightnessReadout,
  contrastReadout,
  sharpnessReadout,
  ditherReadout
}) {
  if (profileSelect) profileSelect.value = settings.profile;
  if (brightnessInput) brightnessInput.value = String(settings.brightness);
  if (contrastInput) contrastInput.value = String(settings.contrast);
  if (sharpnessInput) sharpnessInput.value = String(settings.sharpness);
  const ditherPercent = Math.round(settings.ditherStrength * 100);
  if (ditherInput) ditherInput.value = String(ditherPercent);

  if (brightnessReadout) brightnessReadout.textContent = formatSignedControlValue(settings.brightness);
  if (contrastReadout) contrastReadout.textContent = formatSignedControlValue(settings.contrast, '%');
  if (sharpnessReadout) sharpnessReadout.textContent = formatSignedControlValue(settings.sharpness, '%');
  if (ditherReadout) ditherReadout.textContent = `${ditherPercent}%`;
}

function bindMonoConversionControls(config) {
  const {
    profileSelect,
    brightnessInput,
    contrastInput,
    sharpnessInput,
    ditherInput,
    resetButton,
    defaultProfile = 'balanced',
    getSettings,
    setSettings,
    onUpdate
  } = config;

  const applyAndNotify = (next) => {
    setSettings(next);
    syncMonoControlReadouts(next, config);
    onUpdate();
  };

  profileSelect?.addEventListener('change', () => {
    applyAndNotify(selectConversionProfile(getSettings(), profileSelect.value));
  });
  brightnessInput?.addEventListener('input', () => {
    applyAndNotify(normalizeConversionSettings({ ...getSettings(), brightness: Number(brightnessInput.value) }));
  });
  contrastInput?.addEventListener('input', () => {
    applyAndNotify(normalizeConversionSettings({ ...getSettings(), contrast: Number(contrastInput.value) }));
  });
  sharpnessInput?.addEventListener('input', () => {
    applyAndNotify(normalizeConversionSettings({ ...getSettings(), sharpness: Number(sharpnessInput.value) }));
  });
  ditherInput?.addEventListener('input', () => {
    applyAndNotify(normalizeConversionSettings({ ...getSettings(), ditherStrength: Number(ditherInput.value) / 100 }));
  });
  resetButton?.addEventListener('click', () => {
    const reset = defaultProfile === 'balanced'
      ? resetConversionSettings()
      : createConversionSettings({ profile: defaultProfile });
    applyAndNotify(reset);
  });

  syncMonoControlReadouts(getSettings(), config);
}

function syncConversionControlsUI() {
  syncMonoControlReadouts(conversionSettings, {
    profileSelect: monoProfileSelect,
    brightnessInput: monoBrightnessInput,
    contrastInput: monoContrastInput,
    sharpnessInput: monoSharpnessInput,
    ditherInput: monoDitherInput,
    brightnessReadout: $('#mono-brightness-value'),
    contrastReadout: $('#mono-contrast-value'),
    sharpnessReadout: $('#mono-sharpness-value'),
    ditherReadout: $('#mono-dither-value')
  });
}

function refreshActiveOledPreview() {
  if (!ffmpegSource || !sourceDuration) return;
  if (!decoder.classList.contains('hidden') && decoder.videoWidth && decoder.videoHeight) {
    drawOledPreviewFromVideo();
    return;
  }
  const fallbackImage = originalFrame.querySelector('img');
  if (fallbackImage && fallbackImage.complete && fallbackImage.naturalWidth) {
    drawOledPreviewFromImage(fallbackImage);
  }
}

function renderMonoPixelsToPreview(pixels) {
  if (!previewOutputImageData) {
    previewOutputImageData = oledContext.createImageData(RJV1.WIDTH, RJV1.HEIGHT);
  }
  const output = previewOutputImageData;
  for (let i = 0; i < pixels.length; i++) {
    const value = pixels[i] ? 255 : 0;
    const p = i * 4;
    output.data[p] = output.data[p + 1] = output.data[p + 2] = value;
    output.data[p + 3] = 255;
  }
  oledContext.putImageData(output, 0, 0);
}

function captureCompactContainSource(source, sourceWidth, sourceHeight, drawRect) {
  const maxMidW = Math.min(sourceWidth, drawRect.width * 2);
  const maxMidH = Math.min(sourceHeight, drawRect.height * 2);
  if (!previewMipCanvas) {
    previewMipCanvas = document.createElement('canvas');
    previewMipContext = previewMipCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!previewMipContext) return null;

  let curW = sourceWidth;
  let curH = sourceHeight;
  if (curW > maxMidW * 2 && curH > maxMidH * 2) {
    let nextW = Math.max(maxMidW, Math.floor(curW / 2));
    let nextH = Math.max(maxMidH, Math.floor(curH / 2));
    previewMipCanvas.width = nextW;
    previewMipCanvas.height = nextH;
    previewMipContext.imageSmoothingEnabled = true;
    previewMipContext.imageSmoothingQuality = 'high';
    previewMipContext.drawImage(source, 0, 0, nextW, nextH);

    while (nextW > maxMidW * 2 && nextH > maxMidH * 2) {
      const halfW = Math.max(maxMidW, Math.floor(nextW / 2));
      const halfH = Math.max(maxMidH, Math.floor(nextH / 2));
      previewMipContext.drawImage(previewMipCanvas, 0, 0, nextW, nextH, 0, 0, halfW, halfH);
      nextW = halfW;
      nextH = halfH;
    }
    if (nextW !== maxMidW || nextH !== maxMidH) {
      previewMipContext.drawImage(previewMipCanvas, 0, 0, nextW, nextH, 0, 0, maxMidW, maxMidH);
    }
  } else {
    previewMipCanvas.width = maxMidW;
    previewMipCanvas.height = maxMidH;
    previewMipContext.imageSmoothingEnabled = true;
    previewMipContext.imageSmoothingQuality = 'high';
    previewMipContext.drawImage(source, 0, 0, maxMidW, maxMidH);
  }
  return {
    data: previewMipContext.getImageData(0, 0, maxMidW, maxMidH).data,
    width: maxMidW,
    height: maxMidH
  };
}

function renderOledPreview(source, sourceWidth, sourceHeight, contentRectOverride = null) {
  if (!sourceWidth || !sourceHeight) return;
  const monoOptions = toMonoProcessorOptions(conversionSettings);

  // Fallback FFmpeg 128x64 preview PNG needs 1:1 copy without re-scaling
  if (sourceWidth === RJV1.WIDTH && sourceHeight === RJV1.HEIGHT && contentRectOverride) {
    if (!previewWorkCanvas) {
      previewWorkCanvas = document.createElement('canvas');
      previewWorkCanvas.width = RJV1.WIDTH;
      previewWorkCanvas.height = RJV1.HEIGHT;
      previewWorkContext = previewWorkCanvas.getContext('2d', { willReadFrequently: true });
    }
    previewWorkContext.drawImage(source, 0, 0, RJV1.WIDTH, RJV1.HEIGHT);
    const { pixels } = ditherAndPack(
      previewWorkContext.getImageData(0, 0, RJV1.WIDTH, RJV1.HEIGHT),
      {
        ...monoOptions,
        contentRect: contentRectOverride,
        workspace: previewMonoWorkspace
      }
    );
    renderMonoPixelsToPreview(pixels);
    return;
  }

  const drawRect = computeContainRect(sourceWidth, sourceHeight, RJV1.WIDTH, RJV1.HEIGHT);
  const contentRect = contentRectOverride || drawRect;
  const captured = captureCompactContainSource(source, sourceWidth, sourceHeight, drawRect);
  if (!captured) return;

  const neededTemp = drawRect.width * captured.height * 3;
  if (!previewLanczosTemp || previewLanczosTemp.length < neededTemp) {
    previewLanczosTemp = new Float32Array(neededTemp);
  }
  if (!previewResampledRgba) {
    previewResampledRgba = new Uint8ClampedArray(RJV1.WIDTH * RJV1.HEIGHT * 4);
  }
  const resampled = resampleRgbaLanczosContain(
    captured.data,
    captured.width,
    captured.height,
    RJV1.WIDTH,
    RJV1.HEIGHT,
    {
      targetRect: drawRect,
      tempBuffer: previewLanczosTemp,
      outputBuffer: previewResampledRgba
    }
  );
  const { pixels } = ditherAndPack(
    { data: resampled.data, width: RJV1.WIDTH, height: RJV1.HEIGHT },
    {
      ...monoOptions,
      contentRect,
      workspace: previewMonoWorkspace
    }
  );
  renderMonoPixelsToPreview(pixels);
}

function drawOledPreviewFromVideo() {
  renderOledPreview(decoder, decoder.videoWidth, decoder.videoHeight);
}

async function loadFile(file) {
  clearError();
  if (!file) return;
  if (!file.type.startsWith('video/') && !/\.(mp4|mov|webm|m4v|avi|mkv|mpeg|mpg|3gp|ts|mts|m2ts|flv|wmv)$/i.test(file.name)) {
    setError('Please choose a video file.');
    return;
  }
  stopPreviewPlayback();
  updatePreviewControls();
  if (sourceUrl) URL.revokeObjectURL(sourceUrl);
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  sourceFile = file;
  outputBlob = null;
  ffmpegSource = null;
  sourceDuration = 0;
  previewFrameIndex = 0;
  previewFps = Number(fpsSelect.value);
  updatePreviewControls();
  decoder.classList.add('hidden');
  sourceUrl = URL.createObjectURL(file);
  decoder.src = sourceUrl;
  $('#source-details').classList.remove('hidden');
  $('#file-name').textContent = file.name;
  $('#file-info').textContent = formatBytes(file.size) + ' · Preparing FFmpeg…';
  $('#result').classList.add('hidden');
  $('#convert').disabled = true;
  $('#progress-wrap').classList.remove('hidden');
  $('#progress-label').textContent = 'Loading FFmpeg WebAssembly…';
  $('#progress-value').textContent = '—';
  $('#progress-bar').style.width = '0%';
  originalFrame.innerHTML = '<span>Loading local FFmpeg decoder…</span>';
  try {
    const inspected = await inspectVideoWithFFmpeg(file, (message) => { $('#progress-label').textContent = message; });
    if (sourceFile !== file) { URL.revokeObjectURL(inspected.previewUrl); return; }
    ffmpegSource = inspected;
    sourceDuration = inspected.duration;
    previewFps = Number(fpsSelect.value);
    previewUrl = inspected.previewUrl;
    $('#file-info').textContent = formatBytes(file.size) + ' · ' + sourceDuration.toFixed(1) + ' seconds';
    updateEstimate();
    decoder.poster = previewUrl;
    originalFrame.innerHTML = '';
    decoder.classList.remove('hidden');
    originalFrame.append(decoder);
    try {
      await showPreviewFrame(0);
      if (sourceFile !== file) return;
      $('#preview-note').textContent = `Both previews step together at ${fpsSelect.value} FPS.`;
      updatePreviewControls();
    } catch (error) {
      if (sourceFile !== file) return;
      decoder.classList.add('hidden');
      originalFrame.innerHTML = '';
      const preview = new Image();
      preview.src = previewUrl;
      preview.alt = 'First frame decoded by FFmpeg';
      preview.style.cssText = 'width:100%;height:100%;object-fit:contain';
      preview.addEventListener('load', () => drawOledPreviewFromImage(preview), { once: true });
      originalFrame.append(preview);
      $('#preview-note').textContent = `Video inspected by FFmpeg, but browser playback is unavailable: ${getErrorDetails(error, 'decoder error')}`;
      console.warn('[RJ Video Studio] Browser video preview is unavailable', error);
    }
    $('#progress-wrap').classList.add('hidden');
    $('#convert').disabled = false;
  } catch (error) {
    $('#progress-wrap').classList.add('hidden');
    originalFrame.innerHTML = '<span>Preview unavailable. See Export diagnostics below.</span>';
    console.error('[RJ Video Studio] Video inspection failed', error);
    setError(getErrorDetails(error, 'Could not decode this video with FFmpeg.'));
  }
}

function drawOledPreviewFromImage(image) {
  const contentRect = ffmpegSource?.width && ffmpegSource?.height
    ? computeContainRect(ffmpegSource.width, ffmpegSource.height, RJV1.WIDTH, RJV1.HEIGHT)
    : null;
  renderOledPreview(image, image.naturalWidth, image.naturalHeight, contentRect);
}

bindMonoConversionControls({
  profileSelect: monoProfileSelect,
  brightnessInput: monoBrightnessInput,
  contrastInput: monoContrastInput,
  sharpnessInput: monoSharpnessInput,
  ditherInput: monoDitherInput,
  resetButton: monoResetButton,
  brightnessReadout: $('#mono-brightness-value'),
  contrastReadout: $('#mono-contrast-value'),
  sharpnessReadout: $('#mono-sharpness-value'),
  ditherReadout: $('#mono-dither-value'),
  defaultProfile: 'balanced',
  getSettings: () => conversionSettings,
  setSettings: (next) => { conversionSettings = next; },
  onUpdate: () => refreshActiveOledPreview()
});

input.addEventListener('change', (event) => loadFile(event.target.files?.[0]));
fpsSelect.addEventListener('change', async () => {
  updateEstimate();
  if (!ffmpegSource) return;
  const wasPlaying = previewPlaying;
  stopPreviewPlayback();
  const oldFps = previewFps;
  const newFps = Number(fpsSelect.value);
  const nextIndex = Math.round(previewFrameIndex / oldFps * newFps);
  previewFps = newFps;
  try {
    await showPreviewFrame(nextIndex);
    $('#preview-note').textContent = `Both previews step together at ${newFps} FPS.`;
    if (wasPlaying) {
      previewPlaying = true;
      playbackGeneration++;
      updatePreviewControls();
      scheduleNextPreviewFrame();
    }
  } catch (error) {
    stopPreviewPlayback();
    console.error('[RJ Video Studio] Could not update preview frame rate', error);
    setError(getErrorDetails(error, 'Could not update preview frame rate.'));
  }
});
previewPlayButton.addEventListener('click', () => {
  if (!ffmpegSource) return;
  if (previewPlaying) {
    stopPreviewPlayback();
  } else {
    if (previewFrameIndex >= previewFrameCount() - 1) previewFrameIndex = 0;
    previewPlaying = true;
    updatePreviewControls();
    scheduleNextPreviewFrame();
  }
});
previewRestartButton.addEventListener('click', async () => {
  stopPreviewPlayback();
  try {
    await showPreviewFrame(0);
  } catch (error) {
    console.error('[RJ Video Studio] Could not restart preview', error);
    setError(getErrorDetails(error, 'Could not restart preview.'));
  }
});
previewPreviousButton.addEventListener('click', async () => {
  stopPreviewPlayback();
  try {
    await showPreviewFrame(previewFrameIndex - 1);
  } catch (error) {
    console.error('[RJ Video Studio] Could not show previous preview frame', error);
    setError(getErrorDetails(error, 'Could not show the previous preview frame.'));
  }
});
previewNextButton.addEventListener('click', async () => {
  stopPreviewPlayback();
  try {
    await showPreviewFrame(previewFrameIndex + 1);
  } catch (error) {
    console.error('[RJ Video Studio] Could not show next preview frame', error);
    setError(getErrorDetails(error, 'Could not show the next preview frame.'));
  }
});
$('#remove-video').addEventListener('click', () => {
  stopPreviewPlayback();
  sourceFile = null;
  outputBlob = null;
  sourceDuration = 0;
  ffmpegSource = null;
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  input.value = '';
  if (sourceUrl) URL.revokeObjectURL(sourceUrl);
  sourceUrl = null;
  decoder.removeAttribute('src');
  decoder.removeAttribute('poster');
  decoder.classList.add('hidden');
  decoder.load();
  $('#source-details').classList.add('hidden');
  $('#result').classList.add('hidden');
  $('#convert').disabled = true;
  $('#estimate').textContent = '—';
  $('#estimate-detail').textContent = 'Choose a video to calculate';
  originalFrame.innerHTML = '<span>Select a video to preview</span>';
  oledContext.clearRect(0, 0, 128, 64);
  if (previewMipCanvas) {
    previewMipCanvas.width = 0;
    previewMipCanvas.height = 0;
  }
  previewLanczosTemp = null;
  previewResampledRgba = null;
  previewMonoWorkspace.hasPrevFrame = false;
  $('#preview-note').textContent = 'The OLED preview will appear after you choose a video.';
  previewFrameIndex = 0;
  updatePreviewControls();
  clearError();
});

const dropzone = $('#dropzone');
dropzone.addEventListener('dragover', (event) => {
  event.preventDefault();
  dropzone.classList.add('dragging');
});
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragging'));
dropzone.addEventListener('drop', (event) => {
  event.preventDefault();
  dropzone.classList.remove('dragging');
  const file = event.dataTransfer.files?.[0];
  if (file) {
    const transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    loadFile(file);
  }
});

document.querySelectorAll('.library-tab').forEach((tab) => {
  tab.addEventListener('click', () => showLibraryTab(tab.dataset.libraryTab));
});
$('#cloud-auth-toggle').addEventListener('click', () => {
  setCloudAuthMode(cloudAuthMode === 'signin' ? 'register' : 'signin');
});
$('#cloud-auth-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const email = $('#cloud-email').value.trim();
  const password = $('#cloud-password').value;
  const submit = $('#cloud-auth-submit');
  submit.disabled = true;
  try {
    if (cloudAuthMode === 'register') {
      const data = await registerCloudAccount(email, password, $('#cloud-password-confirm').value);
      if (data.session) {
        setCloudStatus('Account created and signed in.');
      } else {
        setCloudStatus('Account created. Check your email to confirm the account, then sign in.');
      }
    } else {
      await signInCloudAccount(email, password);
      $('#cloud-auth-form').reset();
      setCloudStatus('Signed in. Loading your private Cloud library…');
    }
  } catch (error) {
    console.error('[RJ Video Studio] Cloud account authentication failed', error);
    setCloudStatus(getErrorDetails(error, 'Cloud account authentication failed.'), true);
  } finally {
    submit.disabled = false;
  }
});
$('#cloud-signout').addEventListener('click', async () => {
  try {
    await signOutCloudAccount();
    await refreshCloudAccount(null);
  } catch (error) {
    console.error('[RJ Video Studio] Cloud sign out failed', error);
    setCloudStatus(getErrorDetails(error, 'Could not sign out.'), true);
  }
});
$('#cloud-refresh').addEventListener('click', refreshCloudLibrary);
$('#device-refresh-btn')?.addEventListener('click', refreshDeviceLibrary);
$('#device-reconnect-btn')?.addEventListener('click', refreshDeviceLibrary);

const claimOpenBtn = $('#claim-open-btn');
const claimCancelBtn = $('#claim-cancel-btn');
const claimForm = $('#claim-device-form');
const claimCopyBtn = $('#claim-copy-btn');
const claimSubmitBtn = $('#claim-submit-btn');
const claimMessage = $('#claim-message');
const claimSecretCard = $('#claim-secret-card');
const claimSecretDisplay = $('#claim-secret-display');
const claimSecretExpiry = $('#claim-secret-expiry');

claimOpenBtn?.addEventListener('click', () => {
  if (!cloudUser) {
    setCloudStatus('Sign in before registering an RJ device.', true);
    return;
  }
  const isHidden = claimForm.classList.contains('hidden');
  if (isHidden) {
    claimForm.classList.remove('hidden');
    claimSecretCard.classList.add('hidden');
    claimSecretDisplay.textContent = '';
    claimMessage.classList.add('hidden');
    $('#claim-device-id').value = 'Bokya-10';
  } else {
    claimForm.classList.add('hidden');
  }
});

claimCancelBtn?.addEventListener('click', () => {
  claimForm.classList.add('hidden');
  claimMessage.classList.add('hidden');
});

claimForm?.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!cloudUser) {
    claimMessage.textContent = 'Sign in before registering an RJ device.';
    claimMessage.classList.remove('hidden');
    claimMessage.classList.add('error');
    return;
  }

  const mac = $('#claim-mac').value;
  const deviceId = $('#claim-device-id').value;

  claimSubmitBtn.disabled = true;
  claimSubmitBtn.textContent = 'Generating…';
  claimMessage.textContent = 'Requesting one-time setup secret…';
  claimMessage.classList.remove('hidden', 'error');

  try {
    const result = await requestDeviceClaim({ mac, deviceId });
    claimForm.classList.add('hidden');
    claimSecretCard.classList.remove('hidden');
    claimSecretDisplay.textContent = result.setup_secret;
    claimSecretExpiry.textContent = `Expires at: ${formatIstTimestamp(result.expires_at)} (IST)`;
    claimMessage.classList.add('hidden');
  } catch (error) {
    claimMessage.classList.remove('hidden');
    claimMessage.classList.add('error');
    claimMessage.textContent = getErrorDetails(error, 'Device registration failed.');
  } finally {
    claimSubmitBtn.disabled = false;
    claimSubmitBtn.textContent = 'Generate Setup Secret';
  }
});

claimCopyBtn?.addEventListener('click', async () => {
  const secret = claimSecretDisplay.textContent;
  if (!secret) return;
  try {
    await navigator.clipboard.writeText(secret);
    const originalText = claimCopyBtn.textContent;
    claimCopyBtn.textContent = 'Copied!';
    setTimeout(() => {
      claimCopyBtn.textContent = originalText;
    }, 2000);
  } catch (error) {
    console.warn('[RJ Video Studio] Copy to clipboard failed', error);
  }
});
$('#library-preview-close').addEventListener('click', () => $('#library-preview').close());
$('#library-preview').addEventListener('close', () => {
  stopLibraryPreview();
  libraryPreview = null;
});
$('#library-preview-play').addEventListener('click', playLibraryPreview);
$('#library-preview-restart').addEventListener('click', () => {
  stopLibraryPreview();
  libraryPreviewFrame = 0;
  drawLibraryPreviewFrame();
});
refreshComputerLibrary();
setCloudAuthMode('signin');
initializeCloud();

// --- Location History Controller ---
let locationMap = null;
let locationLayerGroup = null;
let locationRecords = [];
let currentLocationFilter = 'today';

function ensureLocationMap() {
  if (locationMap) return locationMap;
  const mapContainer = $('#rj-location-map');
  if (!mapContainer) return null;
  locationMap = L.map(mapContainer, {
    center: [19.9059, 75.3529],
    zoom: 14,
    zoomControl: true,
    maxZoom: 20
  });

  // Dedicated Panes for strict layer hierarchy
  // Base tiles: tilePane (z-index: 200)
  // Transparent labels & road references: mapLabelsPane (z-index: 350)
  // Route polyline: routePolylinePane (z-index: 450)
  // Route markers: routeMarkersPane (z-index: 620)
  if (!locationMap.getPane('mapLabelsPane')) {
    const labelsPane = locationMap.createPane('mapLabelsPane');
    labelsPane.style.zIndex = '350';
    labelsPane.style.pointerEvents = 'none';
  }
  if (!locationMap.getPane('routePolylinePane')) {
    const polylinePane = locationMap.createPane('routePolylinePane');
    polylinePane.style.zIndex = '450';
  }
  if (!locationMap.getPane('routeMarkersPane')) {
    const markersPane = locationMap.createPane('routeMarkersPane');
    markersPane.style.zIndex = '620';
  }

  // 1. Detailed Streets: OpenStreetMap standard tiles (high-detail streets, roads, buildings, place labels)
  const detailedStreetsLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 20,
    maxNativeZoom: 19,
    subdomains: 'abc',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors'
  });

  // 2. Satellite with Roads & Place Labels: Esri World Imagery + World Transportation + World Boundaries/Places
  const satelliteBase = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 20,
    maxNativeZoom: 19,
    attribution: 'Tiles &copy; Esri &mdash; Source: Esri, i-cubed, USDA, USGS, AEX, GeoEye, Getmapping, Aerogrid, IGN, IGP, UPR-EGP, and the GIS User Community'
  });
  const satelliteRoads = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 20,
    maxNativeZoom: 19,
    pane: 'mapLabelsPane',
    opacity: 0.95
  });
  const satelliteLabels = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 20,
    maxNativeZoom: 19,
    pane: 'mapLabelsPane',
    opacity: 1.0
  });
  const satelliteHybridLayer = L.layerGroup([satelliteBase, satelliteRoads, satelliteLabels]);

  // Default active base layer
  detailedStreetsLayer.addTo(locationMap);

  const baseMaps = {
    'Detailed Streets (OpenStreetMap)': detailedStreetsLayer,
    'Satellite Imagery': satelliteHybridLayer
  };
  L.control.layers(baseMaps, null, { position: 'topright', collapsed: false }).addTo(locationMap);
  L.control.scale({ imperial: false, metric: true, position: 'bottomleft' }).addTo(locationMap);

  locationLayerGroup = L.layerGroup().addTo(locationMap);
  return locationMap;
}

function renderLatestLocationSummaryUI(records) {
  const latest = getLatestLocation(records);
  const coordsEl = $('#location-latest-coords');
  const badgeEl = $('#location-latest-badge');
  const timeEl = $('#location-latest-time');
  const altEl = $('#location-latest-altitude');
  const satEl = $('#location-latest-satellites');
  const relEl = $('#location-latest-relative');

  if (!latest) {
    if (coordsEl) coordsEl.textContent = '—';
    if (badgeEl) {
      badgeEl.textContent = 'No Fix';
      badgeEl.className = 'device-connection-badge badge-offline';
    }
    if (timeEl) timeEl.textContent = '—';
    if (altEl) altEl.textContent = '—';
    if (satEl) satEl.textContent = '—';
    if (relEl) relEl.textContent = '—';
    return;
  }

  if (coordsEl) coordsEl.textContent = formatCoordinates(latest.latitude, latest.longitude);
  if (badgeEl) {
    badgeEl.textContent = 'GPS Fix';
    badgeEl.className = 'device-connection-badge badge-local';
  }
  if (timeEl) timeEl.textContent = formatIstTimestamp(latest.recorded_at);
  if (altEl) altEl.textContent = formatAltitude(latest.altitude);
  if (satEl) satEl.textContent = String(latest.satellites ?? 0);
  if (relEl) relEl.textContent = formatRelativeTime(latest.recorded_at);
}

function renderLocationTableUI(records) {
  const tbody = $('#location-table-body');
  if (!tbody) return;

  if (!records || records.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="location-table-empty">No location records found for the selected time range.</td></tr>';
    return;
  }

  // Present records in chronological order (earliest to latest)
  const sorted = [...records].sort((a, b) => new Date(a.recorded_at).getTime() - new Date(b.recorded_at).getTime());
  tbody.innerHTML = sorted.map((r, index) => `
    <tr data-record-index="${index}">
      <td><strong>${formatIstTimestamp(r.recorded_at)}</strong></td>
      <td>${Number(r.latitude).toFixed(5)}</td>
      <td>${Number(r.longitude).toFixed(5)}</td>
      <td>${formatAltitude(r.altitude)}</td>
      <td>${r.satellites ?? 0}</td>
    </tr>
  `).join('');

  tbody.querySelectorAll('tr[data-record-index]').forEach((tr) => {
    tr.addEventListener('click', () => {
      const idx = Number(tr.dataset.recordIndex);
      const rec = sorted[idx];
      if (rec && locationMap) {
        locationMap.setView([rec.latitude, rec.longitude], 18);
      }
    });
  });
}

async function refreshLocationHistory() {
  ensureLocationMap();

  if (!cloudUser) {
    $('#location-unauthenticated')?.classList.remove('hidden');
    $('#location-content')?.classList.add('hidden');
    return;
  }
  $('#location-unauthenticated')?.classList.add('hidden');
  $('#location-content')?.classList.remove('hidden');

  const overlay = $('#location-map-overlay');
  const overlayText = $('#location-map-overlay-text');
  if (overlay) {
    overlay.classList.remove('hidden');
    if (overlayText) overlayText.textContent = 'Loading location fixes…';
  }

  try {
    const { startDate, endDate } = getDateFilterRange(currentLocationFilter);
    locationRecords = await fetchLocationHistory({ startDate, endDate });

    renderLatestLocationSummaryUI(locationRecords);
    renderLocationTableUI(locationRecords);
    if (locationMap && locationLayerGroup) {
      renderMapLayers(locationMap, locationRecords, L, locationLayerGroup);
      setTimeout(() => {
        locationMap?.invalidateSize();
      }, 100);
    }
    const countEl = $('#location-record-count');
    if (countEl) countEl.textContent = `${locationRecords.length} record${locationRecords.length === 1 ? '' : 's'}`;
  } catch (err) {
    console.error('[RJ Video Studio] Could not load location history:', err);
    const countEl = $('#location-record-count');
    if (countEl) countEl.textContent = 'Error loading';
  } finally {
    if (overlay) overlay.classList.add('hidden');
  }
}

async function checkAndRefreshMarkers() {
  if (!cloudUser) {
    $('#location-unauthenticated')?.classList.remove('hidden');
    $('#markers-auth-card')?.classList.add('hidden');
    $('#location-content')?.classList.add('hidden');
    $('#markers-lock-btn')?.classList.add('hidden');
    return;
  }

  $('#location-unauthenticated')?.classList.add('hidden');

  try {
    const status = await getMarkersAuthStatus();
    if (status.locked_out) {
      $('#markers-auth-card')?.classList.remove('hidden');
      $('#location-content')?.classList.add('hidden');
      $('#markers-lock-btn')?.classList.add('hidden');
      const errEl = $('#markers-auth-error');
      if (errEl) {
        errEl.textContent = `Account locked due to failed attempts. Try again after ${status.locked_until ? formatIstTimestamp(status.locked_until) + ' (IST)' : '15 minutes'}.`;
        errEl.classList.remove('hidden');
      }
      return;
    }

    if (status.unlocked) {
      $('#markers-auth-card')?.classList.add('hidden');
      $('#location-content')?.classList.remove('hidden');
      $('#markers-lock-btn')?.classList.remove('hidden');
      const errEl = $('#markers-auth-error');
      if (errEl) errEl.classList.add('hidden');
      void refreshLocationHistory();
    } else {
      $('#markers-auth-card')?.classList.remove('hidden');
      $('#location-content')?.classList.add('hidden');
      $('#markers-lock-btn')?.classList.add('hidden');
    }
  } catch (err) {
    console.warn('[RJ Video Studio] Could not check markers auth status:', err);
    $('#markers-auth-card')?.classList.remove('hidden');
    $('#location-content')?.classList.add('hidden');
    $('#markers-lock-btn')?.classList.add('hidden');
  }
}

$('#markers-auth-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const inputEl = $('#markers-password-input');
  const btnEl = $('#markers-unlock-btn');
  const errEl = $('#markers-auth-error');
  const password = inputEl?.value;
  if (!password) return;

  if (errEl) errEl.classList.add('hidden');
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = 'Verifying…';
  }

  try {
    const res = await unlockMarkers(password);
    if (res?.ok) {
      if (inputEl) inputEl.value = '';
      $('#markers-auth-card')?.classList.add('hidden');
      $('#location-content')?.classList.remove('hidden');
      $('#markers-lock-btn')?.classList.remove('hidden');
      void refreshLocationHistory();
    } else {
      if (errEl) {
        let msg = 'Incorrect password.';
        if (res?.attempts_remaining !== undefined) {
          msg = `Incorrect password. ${res.attempts_remaining} attempt${res.attempts_remaining === 1 ? '' : 's'} remaining.`;
        }
        if (res?.error === 'TOO_MANY_FAILED_ATTEMPTS' || res?.error === 'LOCKED_OUT') {
          msg = `Account locked for 15 minutes due to failed attempts.`;
        }
        errEl.textContent = msg;
        errEl.classList.remove('hidden');
      }
    }
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message || 'Verification failed. Please try again.';
      errEl.classList.remove('hidden');
    }
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = 'Unlock';
    }
  }
});

$('#markers-lock-btn')?.addEventListener('click', async () => {
  const btn = $('#markers-lock-btn');
  if (btn) btn.disabled = true;
  try {
    await lockMarkers();
  } catch (err) {
    console.warn('[RJ Video Studio] Lock failed:', err);
  } finally {
    if (btn) btn.disabled = false;
    $('#markers-lock-btn')?.classList.add('hidden');
    $('#location-content')?.classList.add('hidden');
    $('#markers-auth-card')?.classList.remove('hidden');
    const inputEl = $('#markers-password-input');
    if (inputEl) inputEl.value = '';
    const errEl = $('#markers-auth-error');
    if (errEl) errEl.classList.add('hidden');
  }
});

$('#location-filters')?.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-filter]');
  if (!btn) return;
  $('#location-filters').querySelectorAll('.location-tab').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  currentLocationFilter = btn.dataset.filter;
  void refreshLocationHistory();
});

$('#location-refresh-btn')?.addEventListener('click', () => {
  void refreshLocationHistory();
});

$('#location-export-btn')?.addEventListener('click', () => {
  triggerCsvDownload(locationRecords, currentLocationFilter);
});

$('#talk-audio-refresh-btn')?.addEventListener('click', () => {
  void loadAudioSection('talk');
});

function resolveDisplayActionError(error, action) {
  if (error instanceof Error && error.message && !error.code) {
    return error.message;
  }
  return formatDisplaySupabaseError(error, action);
}

function setDisplayFeedback(targetId, message = '', isError = false) {
  const el = $(targetId);
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.className = 'display-feedback hidden';
    return;
  }
  el.textContent = message;
  el.className = `display-feedback ${isError ? 'error' : 'success'}`;
}

function updateCelebrationNameCounter() {
  const inputEl = $('#celebration-name-input');
  const counterEl = $('#celebration-name-counter');
  if (!inputEl || !counterEl) return;
  const len = inputEl.value.length;
  counterEl.textContent = `${len} / ${CELEBRATION_NAME_MAX_LENGTH}`;
  counterEl.classList.toggle('over-limit', len > CELEBRATION_NAME_MAX_LENGTH);
}

function updateDisplayMessageCounter() {
  const textareaEl = $('#display-message-textarea');
  const counterEl = $('#display-message-counter');
  if (!textareaEl || !counterEl) return;
  const len = textareaEl.value.length;
  counterEl.textContent = `${len} / ${DISPLAY_MESSAGE_MAX_LENGTH}`;
  counterEl.classList.toggle('over-limit', len > DISPLAY_MESSAGE_MAX_LENGTH);
}

function syncDisplayNoticeState(panelPrefix, title, description, showContent) {
  const notice = $(`#${panelPrefix}-auth-notice`);
  const titleEl = $(`#${panelPrefix}-auth-title`);
  const descEl = $(`#${panelPrefix}-auth-desc`);
  const contentEl = $(`#${panelPrefix}-content`);
  if (titleEl && title) titleEl.textContent = title;
  if (descEl && description) descEl.textContent = description;
  notice?.classList.toggle('hidden', showContent);
  contentEl?.classList.toggle('hidden', !showContent);
}

function populateDeviceSelector(selectId, devices, currentSelectedId) {
  const select = $(selectId);
  if (!select) return '';
  select.replaceChildren();
  for (const dev of devices) {
    const option = document.createElement('option');
    option.value = dev.device_id;
    option.textContent = dev.status ? `${dev.device_id} (${dev.status})` : dev.device_id;
    select.append(option);
  }
  const hasCurrent = devices.some((d) => d.device_id === currentSelectedId);
  const nextId = hasCurrent ? currentSelectedId : (devices[0]?.device_id || '');
  select.value = nextId;
  select.disabled = devices.length === 0;
  return nextId;
}

function applyDisplayAvailability(section) {
  const prefixMap = {
    celebrations: 'celebrations',
    'display-message': 'display-message',
    'photo-gallery': 'photo-gallery'
  };
  const prefix = prefixMap[section] || 'display-message';
  const authDescMap = {
    celebrations: 'Sign in on the Cloud tab to view and manage celebrations for your registered RJ devices.',
    'display-message': 'Sign in on the Cloud tab to publish and manage display messages for your registered RJ devices.',
    'photo-gallery': 'Sign in on the Cloud tab to upload JPG photos and manage your RJ Photo Gallery.'
  };
  if (!isSupabaseConfigured()) {
    syncDisplayNoticeState(prefix, 'Supabase not configured', 'Configure Supabase credentials to manage device display settings.', false);
    return false;
  }
  if (!cloudUser) {
    syncDisplayNoticeState(prefix, 'Sign in required', authDescMap[section] || authDescMap['display-message'], false);
    return false;
  }
  if (!ownerDisplayDevicesLoaded) {
    syncDisplayNoticeState(prefix, 'Loading registered RJ devices…', 'Checking your registered RJ devices.', false);
    return false;
  }
  if (ownerDisplayDevices.length === 0) {
    syncDisplayNoticeState(
      prefix,
      'No registered RJ device found',
      'Register your RJ device on the Cloud tab before configuring this feature.',
      false
    );
    return false;
  }
  syncDisplayNoticeState(prefix, '', '', true);
  return true;
}

async function loadOwnerDisplayDevices({ force = false } = {}) {
  if (!isSupabaseConfigured() || !cloudUser) {
    ownerDisplayDevices = [];
    ownerDisplayDevicesLoaded = false;
    selectedCelebrationDeviceId = populateDeviceSelector('#celebrations-device-select', [], '');
    selectedMessageDeviceId = populateDeviceSelector('#display-message-device-select', [], '');
    selectedPhotoDeviceId = populateDeviceSelector('#photo-gallery-device-select', [], '');
    applyDisplayAvailability('celebrations');
    applyDisplayAvailability('display-message');
    applyDisplayAvailability('photo-gallery');
    return [];
  }
  if (ownerDisplayDevicesLoaded && !force) {
    selectedCelebrationDeviceId = populateDeviceSelector('#celebrations-device-select', ownerDisplayDevices, selectedCelebrationDeviceId);
    selectedMessageDeviceId = populateDeviceSelector('#display-message-device-select', ownerDisplayDevices, selectedMessageDeviceId);
    selectedPhotoDeviceId = populateDeviceSelector('#photo-gallery-device-select', ownerDisplayDevices, selectedPhotoDeviceId);
    return ownerDisplayDevices;
  }
  try {
    const client = getSupabaseClient();
    ownerDisplayDevices = await fetchOwnerDevices(client);
    ownerDisplayDevicesLoaded = true;
    selectedCelebrationDeviceId = populateDeviceSelector('#celebrations-device-select', ownerDisplayDevices, selectedCelebrationDeviceId);
    selectedMessageDeviceId = populateDeviceSelector('#display-message-device-select', ownerDisplayDevices, selectedMessageDeviceId);
    selectedPhotoDeviceId = populateDeviceSelector('#photo-gallery-device-select', ownerDisplayDevices, selectedPhotoDeviceId);
  } catch (error) {
    ownerDisplayDevices = [];
    ownerDisplayDevicesLoaded = true;
    selectedCelebrationDeviceId = populateDeviceSelector('#celebrations-device-select', [], '');
    selectedMessageDeviceId = populateDeviceSelector('#display-message-device-select', [], '');
    selectedPhotoDeviceId = populateDeviceSelector('#photo-gallery-device-select', [], '');
    const msg = resolveDisplayActionError(error, 'load your registered RJ devices');
    setDisplayFeedback('#celebrations-feedback', msg, true);
    setDisplayFeedback('#display-message-feedback', msg, true);
    setDisplayFeedback('#photo-gallery-feedback', msg, true);
  }
  applyDisplayAvailability('celebrations');
  applyDisplayAvailability('display-message');
  applyDisplayAvailability('photo-gallery');
  return ownerDisplayDevices;
}

function setCelebrationsBusyState(busy) {
  celebrationsBusy = busy;
  const saveBtn = $('#celebrations-save-btn');
  const cancelBtn = $('#celebrations-cancel-btn');
  const addBtn = $('#celebrations-add-btn');
  const refreshBtn = $('#celebrations-refresh-btn');
  const deviceSelect = $('#celebrations-device-select');
  if (saveBtn) {
    saveBtn.disabled = busy;
    saveBtn.textContent = busy ? 'Saving…' : (editingCelebrationId ? 'Save changes' : 'Save celebration');
  }
  if (cancelBtn) cancelBtn.disabled = busy;
  if (addBtn) addBtn.disabled = busy || !selectedCelebrationDeviceId;
  if (refreshBtn) refreshBtn.disabled = busy;
  if (deviceSelect) deviceSelect.disabled = busy || ownerDisplayDevices.length === 0;
}

function openCelebrationForm(item = null) {
  const form = $('#celebrations-form');
  const titleEl = $('#celebrations-form-title');
  const nameInput = $('#celebration-name-input');
  const typeSelect = $('#celebration-type-select');
  const dateInput = $('#celebration-date-input');
  const recurrenceSelect = $('#celebration-recurrence-select');
  const enabledInput = $('#celebration-enabled-input');
  if (!form) return;

  deletingCelebrationId = null;
  setDisplayFeedback('#celebrations-feedback');
  if (item) {
    editingCelebrationId = item.id;
    if (titleEl) titleEl.textContent = 'Edit celebration';
    if (nameInput) nameInput.value = item.name || '';
    if (typeSelect) typeSelect.value = item.celebration_type || 'custom';
    if (dateInput) dateInput.value = item.celebration_date || '';
    if (recurrenceSelect) recurrenceSelect.value = item.repeat_yearly ? 'annual' : 'once';
    if (enabledInput) enabledInput.checked = Boolean(item.enabled);
  } else {
    editingCelebrationId = null;
    if (titleEl) titleEl.textContent = 'Add celebration';
    if (nameInput) nameInput.value = '';
    if (typeSelect) typeSelect.value = 'birthday';
    if (dateInput) dateInput.value = '';
    if (recurrenceSelect) recurrenceSelect.value = 'annual';
    if (enabledInput) enabledInput.checked = true;
  }
  updateCelebrationNameCounter();
  setCelebrationsBusyState(celebrationsBusy);
  form.classList.remove('hidden');
  nameInput?.focus();
}

function closeCelebrationForm() {
  editingCelebrationId = null;
  $('#celebrations-form')?.classList.add('hidden');
  setCelebrationsBusyState(false);
}

function renderCelebrationsList() {
  const listEl = $('#celebrations-list');
  const emptyEl = $('#celebrations-empty');
  const countEl = $('#celebrations-count');
  if (!listEl || !emptyEl || !countEl) return;

  listEl.replaceChildren();
  const count = celebrationsItems.length;
  countEl.textContent = `${count} celebration${count === 1 ? '' : 's'}${selectedCelebrationDeviceId ? ` · ${selectedCelebrationDeviceId}` : ''}`;
  emptyEl.classList.toggle('hidden', count > 0);
  if (count === 0) return;

  for (const item of celebrationsItems) {
    const card = document.createElement('article');
    card.className = `celebration-card${item.enabled ? '' : ' is-disabled'}`;

    const main = document.createElement('div');
    main.className = 'celebration-card-main';

    const titleRow = document.createElement('div');
    titleRow.className = 'celebration-card-title';

    const nameHeading = document.createElement('h4');
    nameHeading.textContent = item.name;

    const statusBadge = document.createElement('span');
    statusBadge.className = `display-badge ${item.enabled ? 'display-badge-enabled' : 'display-badge-disabled'}`;
    statusBadge.textContent = item.enabled ? 'Enabled' : 'Disabled';

    const typeBadge = document.createElement('span');
    typeBadge.className = 'display-badge display-badge-type';
    typeBadge.textContent = CELEBRATION_TYPE_LABELS[item.celebration_type] || item.celebration_type;

    const recurrenceBadge = document.createElement('span');
    recurrenceBadge.className = 'display-badge display-badge-recurrence';
    recurrenceBadge.textContent = item.repeat_yearly ? 'Every year' : 'One-time';

    titleRow.append(nameHeading, statusBadge, typeBadge, recurrenceBadge);

    const meta = document.createElement('div');
    meta.className = 'celebration-meta';
    const dateSpan = document.createElement('span');
    dateSpan.textContent = `Date: ${formatCelebrationDate(item.celebration_date, item.repeat_yearly)}`;
    const exactSpan = document.createElement('span');
    exactSpan.textContent = `Stored date: ${item.celebration_date}`;
    meta.append(dateSpan, exactSpan);

    main.append(titleRow, meta);

    const actions = document.createElement('div');
    actions.className = 'celebration-card-actions';

    if (deletingCelebrationId === item.id) {
      const confirmBox = document.createElement('div');
      confirmBox.className = 'celebration-delete-confirm';
      const label = document.createElement('span');
      label.textContent = 'Delete this celebration?';
      const confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'library-action library-action-danger';
      confirmBtn.textContent = 'Confirm delete';
      confirmBtn.disabled = celebrationsBusy;
      confirmBtn.addEventListener('click', () => void handleConfirmDeleteCelebration(item));

      const cancelDeleteBtn = document.createElement('button');
      cancelDeleteBtn.type = 'button';
      cancelDeleteBtn.className = 'library-action';
      cancelDeleteBtn.textContent = 'Cancel';
      cancelDeleteBtn.disabled = celebrationsBusy;
      cancelDeleteBtn.addEventListener('click', () => {
        deletingCelebrationId = null;
        renderCelebrationsList();
      });

      confirmBox.append(label, confirmBtn, cancelDeleteBtn);
      actions.append(confirmBox);
    } else {
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'library-action';
      editBtn.textContent = 'Edit';
      editBtn.disabled = celebrationsBusy;
      editBtn.addEventListener('click', () => openCelebrationForm(item));

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'library-action';
      toggleBtn.textContent = item.enabled ? 'Disable' : 'Enable';
      toggleBtn.disabled = celebrationsBusy;
      toggleBtn.addEventListener('click', () => void handleToggleCelebration(item));

      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'library-action library-action-danger';
      deleteBtn.textContent = 'Delete';
      deleteBtn.disabled = celebrationsBusy;
      deleteBtn.addEventListener('click', () => {
        deletingCelebrationId = item.id;
        renderCelebrationsList();
      });

      actions.append(editBtn, toggleBtn, deleteBtn);
    }

    card.append(main, actions);
    listEl.append(card);
  }
}

async function loadCelebrationsForSelectedDevice() {
  const statusEl = $('#celebrations-status');
  const emptyEl = $('#celebrations-empty');
  const listEl = $('#celebrations-list');
  if (!applyDisplayAvailability('celebrations')) return;

  const seq = ++celebrationsLoadSeq;
  const deviceId = selectedCelebrationDeviceId;
  if (statusEl) {
    statusEl.className = 'library-status';
    statusEl.textContent = 'Loading celebrations…';
  }
  emptyEl?.classList.add('hidden');
  listEl?.replaceChildren();

  try {
    const client = getSupabaseClient();
    const rows = await fetchCelebrations(client, deviceId);
    if (seq !== celebrationsLoadSeq) return;
    celebrationsItems = rows;
    deletingCelebrationId = null;
    if (statusEl) statusEl.textContent = '';
    renderCelebrationsList();
  } catch (error) {
    if (seq !== celebrationsLoadSeq) return;
    celebrationsItems = [];
    if (statusEl) statusEl.textContent = '';
    listEl?.replaceChildren();
    setDisplayFeedback('#celebrations-feedback', resolveDisplayActionError(error, 'load celebrations'), true);
  }
}

async function handleToggleCelebration(item) {
  if (celebrationsBusy || !selectedCelebrationDeviceId) return;
  const nextEnabled = !item.enabled;
  setDisplayFeedback('#celebrations-feedback');
  setCelebrationsBusyState(true);
  renderCelebrationsList();
  try {
    const client = getSupabaseClient();
    await toggleCelebrationEnabled(client, item.id, selectedCelebrationDeviceId, nextEnabled);
    await loadCelebrationsForSelectedDevice();
    setDisplayFeedback('#celebrations-feedback', `Celebration "${item.name}" ${nextEnabled ? 'enabled' : 'disabled'}.`);
  } catch (error) {
    setDisplayFeedback('#celebrations-feedback', resolveDisplayActionError(error, 'update celebration status'), true);
  } finally {
    setCelebrationsBusyState(false);
    renderCelebrationsList();
  }
}

async function handleConfirmDeleteCelebration(item) {
  if (celebrationsBusy || !selectedCelebrationDeviceId) return;
  setDisplayFeedback('#celebrations-feedback');
  setCelebrationsBusyState(true);
  renderCelebrationsList();
  try {
    const client = getSupabaseClient();
    await deleteCelebration(client, item.id, selectedCelebrationDeviceId);
    if (editingCelebrationId === item.id) closeCelebrationForm();
    deletingCelebrationId = null;
    await loadCelebrationsForSelectedDevice();
    setDisplayFeedback('#celebrations-feedback', `Celebration "${item.name}" deleted.`);
  } catch (error) {
    setDisplayFeedback('#celebrations-feedback', resolveDisplayActionError(error, 'delete celebration'), true);
  } finally {
    setCelebrationsBusyState(false);
    renderCelebrationsList();
  }
}

function setDisplayMessageBusyState(busy) {
  displayMessageBusy = busy;
  const publishBtn = $('#display-message-publish-btn');
  const toggleBtn = $('#display-message-toggle-btn');
  const deleteBtn = $('#display-message-delete-btn');
  const confirmDeleteBtn = $('#display-message-confirm-delete-btn');
  const cancelDeleteBtn = $('#display-message-cancel-delete-btn');
  const refreshBtn = $('#display-message-refresh-btn');
  const deviceSelect = $('#display-message-device-select');
  if (publishBtn) {
    publishBtn.disabled = busy || !selectedMessageDeviceId;
    publishBtn.textContent = busy ? 'Saving…' : (currentDisplayMessage ? 'Update message' : 'Publish message');
  }
  if (toggleBtn) {
    const canToggle = Boolean(currentDisplayMessage?.message_text?.trim());
    toggleBtn.disabled = busy || !currentDisplayMessage || !canToggle;
  }
  if (deleteBtn) deleteBtn.disabled = busy || !currentDisplayMessage;
  if (confirmDeleteBtn) confirmDeleteBtn.disabled = busy || !currentDisplayMessage;
  if (cancelDeleteBtn) cancelDeleteBtn.disabled = busy;
  if (refreshBtn) refreshBtn.disabled = busy;
  if (deviceSelect) deviceSelect.disabled = busy || ownerDisplayDevices.length === 0;
}

function renderDisplayMessageView({ syncTextarea = false } = {}) {
  const headingEl = $('#display-message-device-heading');
  const badgeEl = $('#display-message-status-badge');
  const emptyEl = $('#display-message-empty');
  const savedWrap = $('#display-message-saved-wrap');
  const savedTextEl = $('#display-message-saved-text');
  const updatedAtEl = $('#display-message-updated-at');
  const toggleBtn = $('#display-message-toggle-btn');
  const actionsWrap = $('#display-message-actions');
  const deleteConfirmWrap = $('#display-message-delete-confirm');
  const textareaEl = $('#display-message-textarea');

  if (headingEl) {
    headingEl.textContent = selectedMessageDeviceId ? `Device: ${selectedMessageDeviceId}` : 'RJ Device';
  }
  if (syncTextarea && textareaEl) {
    textareaEl.value = currentDisplayMessage?.message_text || '';
    updateDisplayMessageCounter();
  }

  if (!currentDisplayMessage) {
    deletingDisplayMessage = false;
    if (badgeEl) {
      badgeEl.className = 'display-badge display-badge-disabled';
      badgeEl.textContent = 'Not set';
    }
    emptyEl?.classList.remove('hidden');
    savedWrap?.classList.add('hidden');
    actionsWrap?.classList.remove('hidden');
    deleteConfirmWrap?.classList.add('hidden');
  } else {
    const isEnabled = Boolean(currentDisplayMessage.enabled);
    if (badgeEl) {
      badgeEl.className = `display-badge ${isEnabled ? 'display-badge-enabled' : 'display-badge-disabled'}`;
      badgeEl.textContent = isEnabled ? 'Enabled' : 'Disabled';
    }
    emptyEl?.classList.add('hidden');
    savedWrap?.classList.remove('hidden');
    if (savedTextEl) {
      savedTextEl.textContent = currentDisplayMessage.message_text || '(Empty message)';
      savedTextEl.classList.toggle('is-disabled', !isEnabled);
    }
    if (updatedAtEl) {
      updatedAtEl.textContent = currentDisplayMessage.updated_at
        ? `Updated: ${formatIstTimestamp(currentDisplayMessage.updated_at)} (IST)`
        : '';
    }
    if (toggleBtn) {
      toggleBtn.textContent = isEnabled ? 'Disable message' : 'Enable saved message';
    }
    actionsWrap?.classList.toggle('hidden', deletingDisplayMessage);
    deleteConfirmWrap?.classList.toggle('hidden', !deletingDisplayMessage);
  }
  setDisplayMessageBusyState(displayMessageBusy);
}

async function loadDisplayMessageForSelectedDevice({ syncTextarea = true } = {}) {
  const statusEl = $('#display-message-status');
  if (!applyDisplayAvailability('display-message')) return;

  const seq = ++displayMessageLoadSeq;
  const deviceId = selectedMessageDeviceId;
  currentDisplayMessage = null;
  deletingDisplayMessage = false;
  if ($('#display-message-device-heading')) {
    $('#display-message-device-heading').textContent = deviceId ? `Device: ${deviceId}` : 'RJ Device';
  }
  $('#display-message-saved-wrap')?.classList.add('hidden');
  $('#display-message-empty')?.classList.add('hidden');
  if (statusEl) {
    statusEl.className = 'library-status';
    statusEl.textContent = 'Loading display message…';
  }
  try {
    const client = getSupabaseClient();
    const row = await fetchDisplayMessage(client, deviceId);
    if (seq !== displayMessageLoadSeq) return;
    currentDisplayMessage = row;
    if (statusEl) statusEl.textContent = '';
    renderDisplayMessageView({ syncTextarea });
  } catch (error) {
    if (seq !== displayMessageLoadSeq) return;
    currentDisplayMessage = null;
    if (statusEl) statusEl.textContent = '';
    renderDisplayMessageView({ syncTextarea: false });
    setDisplayFeedback('#display-message-feedback', resolveDisplayActionError(error, 'load display message'), true);
  }
}

async function openDisplaySection(section, { forceDevices = false } = {}) {
  await loadOwnerDisplayDevices({ force: forceDevices });
  if (!applyDisplayAvailability(section)) return;
  if (section === 'celebrations') {
    await loadCelebrationsForSelectedDevice();
  } else if (section === 'display-message') {
    await loadDisplayMessageForSelectedDevice({ syncTextarea: true });
  } else if (section === 'photo-gallery') {
    await loadPhotoGalleryForSelectedDevice();
  }
}

async function syncDisplaySectionsForAuthState(user) {
  setDisplayFeedback('#celebrations-feedback');
  setDisplayFeedback('#display-message-feedback');
  setDisplayFeedback('#photo-gallery-feedback');
  closeCelebrationForm();
  deletingCelebrationId = null;
  celebrationsItems = [];
  currentDisplayMessage = null;
  deletingDisplayMessage = false;
  photoGalleryItems = [];
  deletingPhotoId = null;
  clearStagedPhotos();
  photoXbmCache.clear();
  if (!user) {
    ownerDisplayDevices = [];
    ownerDisplayDevicesLoaded = false;
    selectedCelebrationDeviceId = '';
    selectedMessageDeviceId = '';
    selectedPhotoDeviceId = '';
    populateDeviceSelector('#celebrations-device-select', [], '');
    populateDeviceSelector('#display-message-device-select', [], '');
    populateDeviceSelector('#photo-gallery-device-select', [], '');
    applyDisplayAvailability('celebrations');
    applyDisplayAvailability('display-message');
    applyDisplayAvailability('photo-gallery');
    return;
  }
  await loadOwnerDisplayDevices({ force: true });
  if ($('#library-celebrations') && !$('#library-celebrations').classList.contains('hidden')) {
    await loadCelebrationsForSelectedDevice();
  }
  if ($('#library-display-message') && !$('#library-display-message').classList.contains('hidden')) {
    await loadDisplayMessageForSelectedDevice({ syncTextarea: true });
  }
  if ($('#library-photo-gallery') && !$('#library-photo-gallery').classList.contains('hidden')) {
    await loadPhotoGalleryForSelectedDevice();
  }
}

$('#celebrations-device-select')?.addEventListener('change', (e) => {
  selectedCelebrationDeviceId = e.target.value;
  closeCelebrationForm();
  setDisplayFeedback('#celebrations-feedback');
  void loadCelebrationsForSelectedDevice();
});

$('#celebrations-refresh-btn')?.addEventListener('click', () => {
  setDisplayFeedback('#celebrations-feedback');
  void openDisplaySection('celebrations', { forceDevices: true });
});

$('#celebrations-add-btn')?.addEventListener('click', () => {
  openCelebrationForm(null);
});

$('#celebrations-cancel-btn')?.addEventListener('click', () => {
  closeCelebrationForm();
});

$('#celebration-name-input')?.addEventListener('input', updateCelebrationNameCounter);

$('#celebrations-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (celebrationsBusy) return;
  setDisplayFeedback('#celebrations-feedback');

  const dateInputEl = $('#celebration-date-input');
  if (dateInputEl?.validity?.badInput) {
    setDisplayFeedback(
      '#celebrations-feedback',
      'Enter a valid calendar date (YYYY-MM-DD). 29 February requires a leap year such as 2024.',
      true
    );
    return;
  }

  let validated;
  try {
    validated = validateCelebrationInput({
      device_id: selectedCelebrationDeviceId,
      name: $('#celebration-name-input')?.value || '',
      celebration_date: dateInputEl?.value || '',
      celebration_type: $('#celebration-type-select')?.value || 'custom',
      repeat_yearly: ($('#celebration-recurrence-select')?.value || 'annual') === 'annual',
      enabled: Boolean($('#celebration-enabled-input')?.checked)
    });
  } catch (error) {
    setDisplayFeedback('#celebrations-feedback', resolveDisplayActionError(error, 'validate celebration'), true);
    return;
  }

  setCelebrationsBusyState(true);
  renderCelebrationsList();
  try {
    const client = getSupabaseClient();
    const isEditing = Boolean(editingCelebrationId);
    if (isEditing) {
      await updateCelebration(client, editingCelebrationId, selectedCelebrationDeviceId, validated);
    } else {
      await createCelebration(client, validated);
    }
    closeCelebrationForm();
    await loadCelebrationsForSelectedDevice();
    setDisplayFeedback(
      '#celebrations-feedback',
      isEditing ? `Celebration "${validated.name}" updated.` : `Celebration "${validated.name}" added.`
    );
  } catch (error) {
    setDisplayFeedback('#celebrations-feedback', resolveDisplayActionError(error, 'save celebration'), true);
  } finally {
    setCelebrationsBusyState(false);
    renderCelebrationsList();
  }
});

$('#display-message-device-select')?.addEventListener('change', (e) => {
  selectedMessageDeviceId = e.target.value;
  deletingDisplayMessage = false;
  setDisplayFeedback('#display-message-feedback');
  void loadDisplayMessageForSelectedDevice({ syncTextarea: true });
});

$('#display-message-refresh-btn')?.addEventListener('click', () => {
  setDisplayFeedback('#display-message-feedback');
  void openDisplaySection('display-message', { forceDevices: true });
});

$('#display-message-textarea')?.addEventListener('input', updateDisplayMessageCounter);

$('#display-message-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (displayMessageBusy) return;
  setDisplayFeedback('#display-message-feedback');

  const textareaEl = $('#display-message-textarea');
  let validated;
  try {
    validated = validateDisplayMessageInput({
      device_id: selectedMessageDeviceId,
      message_text: textareaEl?.value || '',
      enabled: true
    });
  } catch (error) {
    setDisplayFeedback('#display-message-feedback', resolveDisplayActionError(error, 'validate display message'), true);
    return;
  }

  setDisplayMessageBusyState(true);
  deletingDisplayMessage = false;
  try {
    const client = getSupabaseClient();
    const saved = await publishDisplayMessage(client, validated);
    currentDisplayMessage = saved;
    renderDisplayMessageView({ syncTextarea: true });
    setDisplayFeedback('#display-message-feedback', 'Display message published and enabled on this RJ device.');
  } catch (error) {
    setDisplayFeedback('#display-message-feedback', resolveDisplayActionError(error, 'publish display message'), true);
  } finally {
    setDisplayMessageBusyState(false);
  }
});

$('#display-message-toggle-btn')?.addEventListener('click', async () => {
  if (displayMessageBusy || !selectedMessageDeviceId || !currentDisplayMessage) return;
  setDisplayFeedback('#display-message-feedback');
  const nextEnabled = !currentDisplayMessage.enabled;
  deletingDisplayMessage = false;
  setDisplayMessageBusyState(true);
  try {
    const client = getSupabaseClient();
    const saved = await setDisplayMessageEnabled(client, {
      device_id: selectedMessageDeviceId,
      enabled: nextEnabled,
      message_text: currentDisplayMessage.message_text
    });
    currentDisplayMessage = saved;
    renderDisplayMessageView({ syncTextarea: false });
    setDisplayFeedback(
      '#display-message-feedback',
      nextEnabled
        ? 'Display message enabled for this RJ device.'
        : 'Display message disabled. Saved text is preserved so you can enable it again.'
    );
  } catch (error) {
    setDisplayFeedback('#display-message-feedback', resolveDisplayActionError(error, 'update display message status'), true);
  } finally {
    setDisplayMessageBusyState(false);
  }
});

$('#display-message-delete-btn')?.addEventListener('click', () => {
  if (displayMessageBusy || !currentDisplayMessage) return;
  deletingDisplayMessage = true;
  setDisplayFeedback('#display-message-feedback');
  renderDisplayMessageView({ syncTextarea: false });
});

$('#display-message-cancel-delete-btn')?.addEventListener('click', () => {
  if (displayMessageBusy) return;
  deletingDisplayMessage = false;
  renderDisplayMessageView({ syncTextarea: false });
});

$('#display-message-confirm-delete-btn')?.addEventListener('click', async () => {
  if (displayMessageBusy || !selectedMessageDeviceId || !currentDisplayMessage) return;
  setDisplayFeedback('#display-message-feedback');
  setDisplayMessageBusyState(true);
  try {
    const client = getSupabaseClient();
    await deleteDisplayMessage(client, selectedMessageDeviceId);
    currentDisplayMessage = null;
    deletingDisplayMessage = false;
    renderDisplayMessageView({ syncTextarea: true });
    setDisplayFeedback('#display-message-feedback', 'Display message deleted from this RJ device.');
  } catch (error) {
    setDisplayFeedback('#display-message-feedback', resolveDisplayActionError(error, 'delete display message'), true);
  } finally {
    setDisplayMessageBusyState(false);
  }
});

// =============================================================================
// Photo Gallery: Browser JPG->XBM Converter & Cloud Synchronization UI
// =============================================================================

function clearStagedPhotos() {
  for (const item of stagedPhotos) {
    if (item.originalUrl) URL.revokeObjectURL(item.originalUrl);
  }
  stagedPhotos = [];
  const fileInput = $('#photo-gallery-files');
  if (fileInput) fileInput.value = '';
  renderStagedPhotos();
}

function setPhotoGalleryBusyState(busy) {
  photoGalleryBusy = busy;
  const uploadBtn = $('#photo-gallery-upload-btn');
  const clearBtn = $('#photo-gallery-clear-btn');
  const refreshBtn = $('#photo-gallery-refresh-btn');
  const deviceSelect = $('#photo-gallery-device-select');
  const fileInput = $('#photo-gallery-files');
  if (uploadBtn) {
    uploadBtn.disabled = busy || stagedPhotos.length === 0 || !selectedPhotoDeviceId;
    uploadBtn.textContent = busy
      ? 'Uploading…'
      : `Upload ${stagedPhotos.length || ''} Photo${stagedPhotos.length === 1 ? '' : 's'} to Cloud`.trim();
  }
  if (clearBtn) clearBtn.disabled = busy || stagedPhotos.length === 0;
  if (refreshBtn) refreshBtn.disabled = busy;
  if (deviceSelect) deviceSelect.disabled = busy || ownerDisplayDevices.length === 0;
  if (fileInput) fileInput.disabled = busy;
}

function renderStagedPhotos() {
  const wrap = $('#photo-gallery-staged-wrap');
  const listEl = $('#photo-gallery-staged-list');
  const countEl = $('#photo-gallery-staged-count');
  if (!wrap || !listEl || !countEl) return;

  wrap.classList.toggle('hidden', stagedPhotos.length === 0);
  countEl.textContent = `${stagedPhotos.length} photo${stagedPhotos.length === 1 ? '' : 's'} staged (128 × 64 · ${PHOTO_XBM_BYTES} B XBM each)`;
  listEl.replaceChildren();

  for (const item of stagedPhotos) {
    const card = document.createElement('article');
    card.className = 'celebration-card photo-staged-item';

    const previewPair = document.createElement('div');
    previewPair.className = 'photo-preview-pair';

    const originalImg = document.createElement('img');
    originalImg.className = 'photo-original-thumb';
    originalImg.src = item.originalUrl;
    originalImg.alt = `Original ${item.title}`;

    const oledThumb = document.createElement('canvas');
    oledThumb.className = 'device-thumbnail';
    oledThumb.width = PHOTO_WIDTH;
    oledThumb.height = PHOTO_HEIGHT;
    oledThumb.setAttribute('aria-label', `128x64 monochrome preview of ${item.title}`);
    renderXbmToCanvas(item.xbm, oledThumb);

    previewPair.append(originalImg, oledThumb);

    const main = document.createElement('div');
    main.className = 'celebration-card-main';

    const titleField = document.createElement('label');
    titleField.className = 'display-field';
    const labelSpan = document.createElement('span');
    labelSpan.textContent = 'Photo title';
    const titleInput = document.createElement('input');
    titleInput.className = 'display-input';
    titleInput.type = 'text';
    titleInput.maxLength = 80;
    titleInput.value = item.title;
    titleInput.disabled = photoGalleryBusy;
    titleInput.addEventListener('input', () => {
      item.title = titleInput.value;
    });
    titleField.append(labelSpan, titleInput);

    const meta = document.createElement('div');
    meta.className = 'celebration-meta';
    meta.style.marginTop = '6px';
    const sourceMeta = document.createElement('span');
    sourceMeta.textContent = `Source: ${item.sourceWidth} × ${item.sourceHeight} JPG`;
    const formatMeta = document.createElement('span');
    formatMeta.textContent = `Output: ${PHOTO_WIDTH} × ${PHOTO_HEIGHT} XBM (${item.xbm.byteLength} B)`;
    meta.append(sourceMeta, formatMeta);

    main.append(titleField, meta);

    const actions = document.createElement('div');
    actions.className = 'celebration-card-actions';
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'library-action';
    removeBtn.textContent = 'Remove';
    removeBtn.disabled = photoGalleryBusy;
    removeBtn.addEventListener('click', () => {
      if (item.originalUrl) URL.revokeObjectURL(item.originalUrl);
      stagedPhotos = stagedPhotos.filter((entry) => entry.localId !== item.localId);
      renderStagedPhotos();
    });
    actions.append(removeBtn);

    card.append(previewPair, main, actions);
    listEl.append(card);
  }

  setPhotoGalleryBusyState(photoGalleryBusy);
}

async function reconvertStagedPhotos() {
  if (stagedPhotos.length === 0) return;
  for (const item of stagedPhotos) {
    try {
      const converted = await convertJpegFileToXbm(item.file, photoConversionSettings, {
        captureContainSource: captureCompactContainSource,
        workspace: photoConversionWorkspace
      });
      item.xbm = converted.xbm;
      item.sourceWidth = converted.sourceWidth;
      item.sourceHeight = converted.sourceHeight;
    } catch (error) {
      setDisplayFeedback('#photo-gallery-feedback', getErrorDetails(error, `Could not convert "${item.title}".`), true);
    }
  }
  renderStagedPhotos();
}

async function stageSelectedPhotoFiles(files) {
  if (photoGalleryBusy || !files || files.length === 0) return;
  setDisplayFeedback('#photo-gallery-feedback');
  const rejected = [];
  let added = 0;

  for (const file of Array.from(files)) {
    if (!isValidJpegFile(file)) {
      rejected.push(file?.name || 'unknown');
      continue;
    }
    try {
      const converted = await convertJpegFileToXbm(file, photoConversionSettings, {
        captureContainSource: captureCompactContainSource,
        workspace: photoConversionWorkspace
      });
      stagedPhotos.push({
        localId: `${Date.now()}_${Math.random().toString(36).slice(2)}`,
        file,
        title: sanitizePhotoTitle(file.name),
        originalUrl: URL.createObjectURL(file),
        xbm: converted.xbm,
        sourceWidth: converted.sourceWidth,
        sourceHeight: converted.sourceHeight
      });
      added++;
    } catch (error) {
      rejected.push(`${file.name} (${getErrorDetails(error, 'decode error')})`);
    }
  }

  renderStagedPhotos();
  if (rejected.length > 0) {
    setDisplayFeedback(
      '#photo-gallery-feedback',
      `Skipped invalid or unreadable file(s): ${rejected.join(', ')}. Choose valid JPG/JPEG photos.`,
      true
    );
  } else if (added > 0) {
    setDisplayFeedback('#photo-gallery-feedback', `Converted ${added} photo${added === 1 ? '' : 's'} to 128 × 64 XBM preview. Click Upload to Cloud to sync.`);
  }
}

async function renderPhotoCardPreview(item, canvasEl) {
  try {
    let xbm = photoXbmCache.get(item.storage_path);
    if (!xbm) {
      const client = getSupabaseClient();
      xbm = await downloadDevicePhotoXbm(client, item.storage_path);
      photoXbmCache.set(item.storage_path, xbm);
    }
    if (canvasEl.isConnected) {
      renderXbmToCanvas(xbm, canvasEl);
    }
  } catch (error) {
    console.warn(`[RJ Photo Gallery] Could not load XBM preview for ${item.photo_id}`, error);
  }
}

function renderPhotoGalleryList() {
  const listEl = $('#photo-gallery-list');
  const emptyEl = $('#photo-gallery-empty');
  const countEl = $('#photo-gallery-count');
  if (!listEl || !emptyEl || !countEl) return;

  listEl.replaceChildren();
  const count = photoGalleryItems.length;
  countEl.textContent = `${count} / ${MAX_DEVICE_PHOTOS} cloud photo${count === 1 ? '' : 's'}${selectedPhotoDeviceId ? ` · ${selectedPhotoDeviceId}` : ''}`;
  emptyEl.classList.toggle('hidden', count > 0);
  if (count === 0) return;

  for (const item of photoGalleryItems) {
    const card = document.createElement('article');
    card.className = 'celebration-card photo-gallery-card';

    const previewCanvas = document.createElement('canvas');
    previewCanvas.className = 'device-thumbnail';
    previewCanvas.width = PHOTO_WIDTH;
    previewCanvas.height = PHOTO_HEIGHT;
    previewCanvas.setAttribute('aria-label', `OLED preview of ${item.filename}`);

    const main = document.createElement('div');
    main.className = 'celebration-card-main';
    const titleRow = document.createElement('div');
    titleRow.className = 'celebration-card-title';
    const titleHeading = document.createElement('h4');
    titleHeading.textContent = item.filename;
    const sizeBadge = document.createElement('span');
    sizeBadge.className = 'display-badge display-badge-recurrence';
    sizeBadge.textContent = `${item.width || PHOTO_WIDTH} × ${item.height || PHOTO_HEIGHT} · ${item.file_size} B`;
    titleRow.append(titleHeading, sizeBadge);

    const meta = document.createElement('div');
    meta.className = 'celebration-meta';
    const idSpan = document.createElement('span');
    idSpan.textContent = `ID: ${item.photo_id}`;
    const timeSpan = document.createElement('span');
    timeSpan.textContent = item.created_at ? `Uploaded: ${formatIstTimestamp(item.created_at)} (IST)` : 'Synced to Cloud';
    meta.append(idSpan, timeSpan);
    main.append(titleRow, meta);

    const actions = document.createElement('div');
    actions.className = 'celebration-card-actions';

    if (deletingPhotoId === item.photo_id) {
      const confirmBox = document.createElement('div');
      confirmBox.className = 'celebration-delete-confirm';
      const label = document.createElement('span');
      label.textContent = 'Delete photo from Cloud & RJ?';
      const confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'library-action library-action-danger';
      confirmBtn.textContent = 'Confirm delete';
      confirmBtn.disabled = photoGalleryBusy;
      confirmBtn.addEventListener('click', () => void handleConfirmDeletePhoto(item));

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'library-action';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.disabled = photoGalleryBusy;
      cancelBtn.addEventListener('click', () => {
        deletingPhotoId = null;
        renderPhotoGalleryList();
      });
      confirmBox.append(label, confirmBtn, cancelBtn);
      actions.append(confirmBox);
    } else {
      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'library-action library-action-danger';
      deleteBtn.textContent = 'Delete';
      deleteBtn.disabled = photoGalleryBusy;
      deleteBtn.addEventListener('click', () => {
        deletingPhotoId = item.photo_id;
        renderPhotoGalleryList();
      });
      actions.append(deleteBtn);
    }

    card.append(previewCanvas, main, actions);
    listEl.append(card);
    void renderPhotoCardPreview(item, previewCanvas);
  }
}

async function loadPhotoGalleryForSelectedDevice() {
  const statusEl = $('#photo-gallery-status');
  const emptyEl = $('#photo-gallery-empty');
  const listEl = $('#photo-gallery-list');
  if (!applyDisplayAvailability('photo-gallery')) return;

  const seq = ++photoGalleryLoadSeq;
  const deviceId = selectedPhotoDeviceId;
  if (statusEl) {
    statusEl.className = 'library-status';
    statusEl.textContent = 'Loading cloud photos…';
  }
  emptyEl?.classList.add('hidden');
  listEl?.replaceChildren();

  try {
    const client = getSupabaseClient();
    const rows = await fetchDevicePhotos(client, deviceId);
    if (seq !== photoGalleryLoadSeq) return;
    photoGalleryItems = rows;
    deletingPhotoId = null;
    if (statusEl) statusEl.textContent = '';
    renderPhotoGalleryList();
    setPhotoGalleryBusyState(photoGalleryBusy);
  } catch (error) {
    if (seq !== photoGalleryLoadSeq) return;
    photoGalleryItems = [];
    if (statusEl) statusEl.textContent = '';
    listEl?.replaceChildren();
    setDisplayFeedback('#photo-gallery-feedback', resolveDisplayActionError(error, 'load photo gallery'), true);
  }
}

async function handleConfirmDeletePhoto(item) {
  if (photoGalleryBusy || !selectedPhotoDeviceId) return;
  setDisplayFeedback('#photo-gallery-feedback');
  setPhotoGalleryBusyState(true);
  renderPhotoGalleryList();
  try {
    const client = getSupabaseClient();
    await deleteDevicePhoto(client, {
      photo_id: item.photo_id,
      device_id: selectedPhotoDeviceId,
      storage_path: item.storage_path
    });
    photoXbmCache.delete(item.storage_path);
    deletingPhotoId = null;
    await loadPhotoGalleryForSelectedDevice();
    setDisplayFeedback('#photo-gallery-feedback', `Deleted "${item.filename}". It will be removed from RJ on the next background sync.`);
  } catch (error) {
    setDisplayFeedback('#photo-gallery-feedback', resolveDisplayActionError(error, 'delete photo'), true);
  } finally {
    setPhotoGalleryBusyState(false);
    renderPhotoGalleryList();
  }
}

async function handleUploadStagedPhotos() {
  if (photoGalleryBusy || !selectedPhotoDeviceId || stagedPhotos.length === 0) return;

  const remainingSlots = MAX_DEVICE_PHOTOS - photoGalleryItems.length;
  if (remainingSlots <= 0) {
    setDisplayFeedback('#photo-gallery-feedback', `This RJ device already has ${MAX_DEVICE_PHOTOS} cloud photos. Delete one before uploading more.`, true);
    return;
  }
  if (stagedPhotos.length > remainingSlots) {
    setDisplayFeedback('#photo-gallery-feedback', `Only ${remainingSlots} photo slot${remainingSlots === 1 ? '' : 's'} left on ${selectedPhotoDeviceId} (max ${MAX_DEVICE_PHOTOS}). Remove ${stagedPhotos.length - remainingSlots} staged photo(s) first.`, true);
    return;
  }

  setDisplayFeedback('#photo-gallery-feedback');
  setPhotoGalleryBusyState(true);
  renderStagedPhotos();
  renderPhotoGalleryList();

  let uploadedCount = 0;
  const remaining = [];
  const errors = [];
  try {
    const client = getSupabaseClient();
    for (let i = 0; i < stagedPhotos.length; i++) {
      const item = stagedPhotos[i];
      const statusEl = $('#photo-gallery-status');
      if (statusEl) {
        statusEl.className = 'library-status';
        statusEl.textContent = `Uploading photo ${i + 1} of ${stagedPhotos.length}: ${item.title}…`;
      }
      try {
        const created = await uploadDevicePhoto(client, {
          device_id: selectedPhotoDeviceId,
          filename: sanitizePhotoTitle(item.title || item.file?.name),
          xbmBytes: item.xbm
        });
        if (created?.storage_path) {
          photoXbmCache.set(created.storage_path, item.xbm);
        }
        if (item.originalUrl) URL.revokeObjectURL(item.originalUrl);
        uploadedCount++;
      } catch (error) {
        errors.push(`${item.title}: ${resolveDisplayActionError(error, 'upload photo')}`);
        remaining.push(item);
      }
    }
    stagedPhotos = remaining;
    const fileInput = $('#photo-gallery-files');
    if (fileInput) fileInput.value = '';
    await loadPhotoGalleryForSelectedDevice();
    renderStagedPhotos();

    if (errors.length > 0) {
      setDisplayFeedback(
        '#photo-gallery-feedback',
        `Uploaded ${uploadedCount} photo${uploadedCount === 1 ? '' : 's'}; ${errors.length} failed (${errors[0]}).`,
        true
      );
    } else {
      setDisplayFeedback(
        '#photo-gallery-feedback',
        `Uploaded ${uploadedCount} photo${uploadedCount === 1 ? '' : 's'} to Cloud for ${selectedPhotoDeviceId}. RJ will sync automatically in the background.`
      );
    }
  } finally {
    setPhotoGalleryBusyState(false);
    renderStagedPhotos();
    renderPhotoGalleryList();
  }
}

bindMonoConversionControls({
  profileSelect: $('#photo-mono-profile'),
  brightnessInput: $('#photo-mono-brightness'),
  contrastInput: $('#photo-mono-contrast'),
  sharpnessInput: $('#photo-mono-sharpness'),
  ditherInput: $('#photo-mono-dither'),
  resetButton: $('#photo-mono-reset'),
  brightnessReadout: $('#photo-mono-brightness-value'),
  contrastReadout: $('#photo-mono-contrast-value'),
  sharpnessReadout: $('#photo-mono-sharpness-value'),
  ditherReadout: $('#photo-mono-dither-value'),
  defaultProfile: 'photo',
  getSettings: () => photoConversionSettings,
  setSettings: (next) => { photoConversionSettings = next; },
  onUpdate: () => { void reconvertStagedPhotos(); }
});

$('#photo-gallery-device-select')?.addEventListener('change', (e) => {
  selectedPhotoDeviceId = e.target.value;
  deletingPhotoId = null;
  setDisplayFeedback('#photo-gallery-feedback');
  void loadPhotoGalleryForSelectedDevice();
});

$('#photo-gallery-refresh-btn')?.addEventListener('click', () => {
  setDisplayFeedback('#photo-gallery-feedback');
  void openDisplaySection('photo-gallery', { forceDevices: true });
});

$('#photo-gallery-files')?.addEventListener('change', (e) => {
  void stageSelectedPhotoFiles(e.target.files);
});

$('#photo-gallery-clear-btn')?.addEventListener('click', () => {
  if (photoGalleryBusy) return;
  setDisplayFeedback('#photo-gallery-feedback');
  clearStagedPhotos();
});

$('#photo-gallery-upload-btn')?.addEventListener('click', () => {
  void handleUploadStagedPhotos();
});

window.addEventListener('resize', () => {
  locationMap?.invalidateSize();
});

if (typeof IntersectionObserver !== 'undefined') {
  const locObserver = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) {
      locationMap?.invalidateSize();
    }
  }, { threshold: 0.1 });
  const locEl = document.getElementById('library-markers') || document.getElementById('workspace-library');
  if (locEl) locObserver.observe(locEl);
}

function handleHashNavigation() {
  const hash = window.location.hash;
  if (hash === '#markers-workspace' || hash === '#markers' || hash === '#library-markers') {
    showLibraryTab('markers');
    const libEl = document.getElementById('workspace-library');
    if (libEl) libEl.scrollIntoView({ behavior: 'smooth' });
  }
}
window.addEventListener('hashchange', handleHashNavigation);
if (window.location.hash) {
  handleHashNavigation();
}

$('#convert').addEventListener('click', async () => {
  if (!sourceFile || !ffmpegSource || !sourceDuration) return;
  clearError();
  $('#convert').disabled = true;
  $('#result').classList.add('hidden');
  $('#progress-wrap').classList.remove('hidden');
  const fps = Number(fpsSelect.value);
  const exportSettingsSnapshot = snapshotConversionSettings(conversionSettings);
  const exportMonoOptions = toMonoProcessorOptions(exportSettingsSnapshot);
  outputName = makeOutputName(sourceFile.name);
  try {
    let rgbFrames = await decodeRgbFramesWithFFmpeg(ffmpegSource.ffmpeg, ffmpegSource.inputName, fps, (progress, message) => {
      $('#progress-label').textContent = message;
      $('#progress-value').textContent = Math.round(progress * 100) + '%';
      $('#progress-bar').style.width = Math.round(progress * 100) + '%';
    });
    const frameCount = rgbFrames.length / (RJV1.WIDTH * RJV1.HEIGHT * 3);
    outputBlob = await encodeRgbFrames(rgbFrames, {
      fps,
      durationMs: Math.min(60000, Math.round(sourceDuration * 1000)),
      sourceWidth: ffmpegSource.width || decoder.videoWidth || undefined,
      sourceHeight: ffmpegSource.height || decoder.videoHeight || undefined,
      profile: exportSettingsSnapshot.profile,
      monoOptions: exportMonoOptions,
      onProgress: (done, total) => {
        const percent = Math.round(done / total * 100);
        $('#progress-label').textContent = 'Packing frame ' + done + ' of ' + total;
        $('#progress-value').textContent = percent + '%';
        $('#progress-bar').style.width = percent + '%';
      },
      onFrame: (pixels) => renderMonoPixelsToPreview(pixels)
    });
    rgbFrames = null;
    const validation = validateRJV1(new Uint8Array(await outputBlob.arrayBuffer()));
    if (!validation.valid) throw new Error('Generated RJV1 file failed validation: ' + validation.error);
    if (previewUrl) {
      try {
        const thumbnailResponse = await fetch(previewUrl);
        if (!thumbnailResponse.ok) throw new Error(`Thumbnail fetch failed with HTTP ${thumbnailResponse.status}.`);
        cloudOriginalThumbnails.set(validation.videoId, await thumbnailResponse.blob());
      } catch (error) {
        console.warn('[RJ Video Studio] Original-frame Cloud thumbnail is not available; select the source video when uploading.', error);
      }
    }
    try {
      const savedVideo = await saveComputerVideo({
        name: outputName,
        blob: outputBlob,
        metadata: {
          durationMs: validation.durationMs,
          fps: validation.fps,
          width: validation.width,
          height: validation.height,
          frameCount: validation.frameCount,
          frameSize: validation.frameSize,
          fileSize: validation.fileSize,
          videoId: validation.videoId
        }
      });
      outputName = savedVideo.name;
      await refreshComputerLibrary();
      renderComputerLibrary();
    } catch (error) {
      console.error('[RJ Video Studio] Converted video could not be saved to the Computer library', error);
      setLibraryStatus(`Conversion succeeded, but the file could not be saved: ${getErrorDetails(error, 'IndexedDB error')}`, true);
      setError(`Conversion succeeded, but could not save this video to the Computer library.\n${getErrorDetails(error, 'IndexedDB error')}`);
    }
    $('#result-name').textContent = outputName;
    $('#result-info').textContent = `${formatBytes(outputBlob.size)} · ${frameCount} frames · ${fps} FPS · ID ${validation.videoId}${computerVideos.some((video) => video.name === outputName) ? ' · Saved to Computer' : ''}`;
    $('#result').classList.remove('hidden');
    $('#progress-label').textContent = 'Conversion and validation complete';
    $('#progress-bar').style.width = '100%';
    $('#progress-value').textContent = '100%';
  } catch (error) {
    console.error('[RJ Video Studio] RJV conversion failed', error);
    setError(getErrorDetails(error, 'Conversion failed. Please try another video.'));
  } finally {
    $('#progress-wrap').classList.add('hidden');
    $('#convert').disabled = !ffmpegSource;
    refreshActiveOledPreview();
  }
});
$('#download').addEventListener('click', () => {
  if (!outputBlob) return;
  const url = URL.createObjectURL(outputBlob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = outputName;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
