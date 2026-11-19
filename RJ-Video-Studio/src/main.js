import './style.css';
import { ditherAndPack, encodeGrayFrames, formatBytes, makeOutputName, validateRJV1 } from './converter/rjv1.js';
import { decodeGrayFramesWithFFmpeg, inspectVideoWithFFmpeg } from './converter/ffmpeg.js';
import { deleteComputerVideo, listComputerVideos, renameComputerVideo, saveComputerVideo } from './library/rjv-library.js';
import {
  deleteCloudVideo,
  downloadCloudThumbnail,
  downloadCloudVideo,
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
  uploadCloudVideo
} from './library/supabase-cloud.js';

const app = document.querySelector('#app');

app.innerHTML = `
  <header class="topbar">
    <a class="brand" href="#" aria-label="RJ Video Studio home">
      <span class="brand-mark">RJ</span>
      <span><strong>RJ Video Studio</strong><small>OLED video converter</small></span>
    </a>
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
                <input id="claim-mac" type="text" placeholder="D8:BF:C0:9B:6F:B8" maxlength="17" required />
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
        <div class="library-future"><strong>RJ microSD library is planned</strong><span>Device discovery and local transfer are not connected in this prototype.</span></div>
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
const fpsSelect = $('#fps');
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
      createMetadataItem('Saved', new Date(video.createdAt).toLocaleString()),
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
      lastSeenSpan.title = parsedDate.toLocaleString();
    }
  }

  registeredEl.append(idSpan, dot1, badge, dot2, lastSeenSpan);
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
    return;
  }
  $('#cloud-account-email').textContent = user.email || 'Signed-in account';
  $('#cloud-device-unregistered').classList.add('hidden');
  $('#cloud-registered-device').classList.add('hidden');
  $('#cloud-library-content').classList.remove('hidden');
  renderComputerLibrary();
  startDevicePolling(user);
  void refreshCloudDeviceStatus(user);
  await refreshCloudLibrary();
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

function renderOledPreview(source, sourceWidth, sourceHeight) {
  if (!sourceWidth || !sourceHeight) return;
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 64;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.fillStyle = '#000';
  context.fillRect(0, 0, 128, 64);
  const scale = Math.min(128 / sourceWidth, 64 / sourceHeight);
  const width = Math.round(sourceWidth * scale);
  const height = Math.round(sourceHeight * scale);
  context.drawImage(source, Math.floor((128 - width) / 2), Math.floor((64 - height) / 2), width, height);
  const { pixels } = ditherAndPack(context.getImageData(0, 0, 128, 64));
  const output = new ImageData(128, 64);
  for (let i = 0; i < pixels.length; i++) {
    const value = pixels[i] ? 255 : 0, p = i * 4;
    output.data[p] = output.data[p + 1] = output.data[p + 2] = value;
    output.data[p + 3] = 255;
  }
  oledContext.putImageData(output, 0, 0);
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
  renderOledPreview(image, image.naturalWidth, image.naturalHeight);
}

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
    const expiresAt = new Date(result.expires_at);
    claimSecretExpiry.textContent = `Expires at: ${expiresAt.toLocaleTimeString()} (${expiresAt.toLocaleDateString()})`;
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

$('#convert').addEventListener('click', async () => {
  if (!sourceFile || !ffmpegSource || !sourceDuration) return;
  clearError();
  $('#convert').disabled = true;
  $('#result').classList.add('hidden');
  $('#progress-wrap').classList.remove('hidden');
  const fps = Number(fpsSelect.value);
  outputName = makeOutputName(sourceFile.name);
  try {
    const grayFrames = await decodeGrayFramesWithFFmpeg(ffmpegSource.ffmpeg, ffmpegSource.inputName, fps, (progress, message) => {
      $('#progress-label').textContent = message;
      $('#progress-value').textContent = Math.round(progress * 100) + '%';
      $('#progress-bar').style.width = Math.round(progress * 100) + '%';
    });
    const frameCount = grayFrames.length / (128 * 64);
    outputBlob = await encodeGrayFrames(grayFrames, {
      fps,
      durationMs: Math.min(60000, Math.round(sourceDuration * 1000)),
      onProgress: (done, total) => {
        const percent = Math.round(done / total * 100);
        $('#progress-label').textContent = 'Packing frame ' + done + ' of ' + total;
        $('#progress-value').textContent = percent + '%';
        $('#progress-bar').style.width = percent + '%';
      },
      onFrame: (pixels) => {
        const image = new ImageData(128, 64);
        for (let i = 0; i < pixels.length; i++) {
          const value = pixels[i] ? 255 : 0, p = i * 4;
          image.data[p] = image.data[p + 1] = image.data[p + 2] = value;
          image.data[p + 3] = 255;
        }
        oledContext.putImageData(image, 0, 0);
      }
    });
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
