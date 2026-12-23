import { formatIstTimestamp } from './location-history.js';

export { formatIstTimestamp };

export function formatAudioDuration(durationMs) {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return '0s';
  const totalSeconds = Math.round(durationMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) {
    return `${seconds}s`;
  }
  return `${minutes}m ${seconds.toString().padStart(2, '0')}s`;
}

export function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Returns a date key in Indian Standard Time (Asia/Kolkata) formatted as YYYY-MM-DD.
 */
export function getIstDateKey(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(d);
}

/**
 * Formats an ISO timestamp or YYYY-MM-DD key into human-readable IST date header.
 * E.g. "24 November 2026"
 */
export function formatIstDateHeader(isoOrKey) {
  if (!isoOrKey) return '';
  let d;
  if (typeof isoOrKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(isoOrKey)) {
    const [year, month, day] = isoOrKey.split('-').map(Number);
    d = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  } else {
    d = new Date(isoOrKey);
  }
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  }).format(d);
}

/**
 * Groups audio recordings by IST date in descending order (newest day first).
 * Within each day group, recordings are sorted newest first.
 */
export function groupRecordingsByDate(recordings = []) {
  if (!Array.isArray(recordings) || recordings.length === 0) {
    return [];
  }

  const groupsMap = new Map();

  for (const rec of recordings) {
    const timestamp = rec.recorded_at || rec.created_at;
    const dateKey = getIstDateKey(timestamp) || 'unknown';
    if (!groupsMap.has(dateKey)) {
      const dateLabel = dateKey === 'unknown' ? 'Unknown Date' : formatIstDateHeader(dateKey);
      groupsMap.set(dateKey, {
        dateKey,
        dateLabel,
        recordings: []
      });
    }
    groupsMap.get(dateKey).recordings.push(rec);
  }

  // Sort groups newest date first
  const sortedGroups = Array.from(groupsMap.values()).sort((a, b) => {
    if (a.dateKey === 'unknown') return 1;
    if (b.dateKey === 'unknown') return -1;
    return b.dateKey.localeCompare(a.dateKey);
  });

  // Sort recordings within each group newest first
  for (const group of sortedGroups) {
    group.recordings.sort((a, b) => {
      const timeA = new Date(a.recorded_at || a.created_at || 0).getTime();
      const timeB = new Date(b.recorded_at || b.created_at || 0).getTime();
      return timeB - timeA;
    });
  }

  return sortedGroups;
}

export async function fetchAudioRecordings(client, recordingType) {
  if (!client) {
    return { data: [], error: new Error('Supabase client not initialized') };
  }
  if (recordingType !== 'automatic' && recordingType !== 'talk') {
    return { data: [], error: new Error("Invalid recording type: expected 'automatic' or 'talk'") };
  }

  try {
    const { data, error } = await client
      .from('rj_audio_recordings')
      .select('id, user_id, device_id, recording_type, filename, file_path, file_size, duration_ms, status, recorded_at, created_at')
      .eq('recording_type', recordingType)
      .eq('status', 'ready')
      .order('recorded_at', { ascending: false });

    if (error) {
      if (error.code === '42P01') {
        return { data: [], error: null };
      }
      return { data: [], error };
    }

    return { data: data || [], error: null };
  } catch (err) {
    return { data: [], error: err };
  }
}

export async function getAudioSignedUrl(client, filePath, expiresIn = 3600) {
  if (!client || !filePath) return null;
  try {
    const { data, error } = await client
      .storage
      .from('rj-audio')
      .createSignedUrl(filePath, expiresIn);

    if (error || !data?.signedUrl) return null;
    return data.signedUrl;
  } catch {
    return null;
  }
}

export async function deleteAudioRecording(client, recording) {
  if (!client) {
    return { success: false, error: new Error('Supabase client not initialized') };
  }
  if (!recording || recording.id === undefined || recording.id === null || !recording.file_path) {
    return { success: false, error: new Error('Invalid recording: id and file_path are required') };
  }

  try {
    const { data: { user } = {}, error: userError } = await client.auth.getUser();
    if (userError || !user) {
      return { success: false, error: new Error('You must be signed in to delete recordings') };
    }

    if (recording.user_id && recording.user_id !== user.id) {
      return { success: false, error: new Error('You do not have permission to delete this recording') };
    }

    const { data, error } = await client.functions.invoke('device-audio-upload', {
      body: {
        action: 'delete',
        recording_id: recording.id,
        file_path: recording.file_path
      }
    });

    if (error) {
      const isPartial = error?.code === 'PARTIAL_DELETION_FAILURE' || data?.code === 'PARTIAL_DELETION_FAILURE';
      return {
        success: false,
        error: new Error(error.message || 'Error invoking delete function'),
        partialFailure: Boolean(isPartial),
        reconciliation: data?.reconciliation || null
      };
    }

    if (data?.code === 'PARTIAL_DELETION_FAILURE') {
      return {
        success: false,
        partialFailure: true,
        reconciliation: data.reconciliation,
        error: new Error(data.error || 'Partial deletion failure')
      };
    }

    if (data?.error) {
      return {
        success: false,
        error: new Error(data.error)
      };
    }

    return {
      success: true,
      data: data || { ok: true, deleted: true, recording_id: recording.id }
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err : new Error(String(err))
    };
  }
}

export function renderAudioCard(recording, signedUrl = '') {
  const istTime = formatIstTimestamp(recording.recorded_at || recording.created_at);
  const duration = formatAudioDuration(recording.duration_ms);
  const size = formatFileSize(recording.file_size);
  const badgeClass = recording.recording_type === 'talk' ? 'audio-badge-talk' : 'audio-badge-auto';
  const badgeLabel = recording.recording_type === 'talk' ? 'Talk' : 'Automatic';
  const recId = recording.id ?? '';
  const filePath = recording.file_path ?? '';
  const filename = recording.filename ?? '';

  return `
    <div class="audio-card" data-audio-id="${recId}" data-file-path="${filePath}">
      <div class="audio-card-header">
        <div class="audio-card-title-row">
          <strong class="audio-filename">${filename}</strong>
          <span class="audio-type-badge ${badgeClass}">${badgeLabel}</span>
        </div>
        <div class="audio-meta-row">
          <span class="audio-meta-item"><span class="meta-icon">🕒</span> ${istTime}</span>
          <span class="audio-meta-item"><span class="meta-icon">⏱</span> ${duration}</span>
          <span class="audio-meta-item"><span class="meta-icon">💾</span> ${size}</span>
        </div>
      </div>
      <div class="audio-player-row">
        ${signedUrl ? `
          <audio controls preload="none" class="audio-player" src="${signedUrl}"></audio>
          <div class="audio-card-actions">
            <a class="btn-sm btn-secondary audio-download-btn" href="${signedUrl}" download="${filename}" target="_blank" rel="noopener">Download WAV</a>
            <button class="btn-sm btn-danger audio-delete-btn" type="button" data-audio-id="${recId}" data-file-path="${filePath}" data-filename="${filename}">Delete</button>
          </div>
        ` : `
          <span class="audio-pending-msg subtle">Audio playback unavailable</span>
          <div class="audio-card-actions">
            <button class="btn-sm btn-danger audio-delete-btn" type="button" data-audio-id="${recId}" data-file-path="${filePath}" data-filename="${filename}">Delete</button>
          </div>
        `}
      </div>
    </div>
  `.trim();
}

export function renderAudioDayGroup(group, signedUrlsMap = {}, isCollapsed = false) {
  const count = group.recordings.length;
  const countLabel = `${count} ${count === 1 ? 'recording' : 'recordings'}`;
  const collapsedClass = isCollapsed ? 'collapsed' : '';
  const hiddenClass = isCollapsed ? 'hidden' : '';
  const ariaExpanded = isCollapsed ? 'false' : 'true';

  const cardsHtml = group.recordings
    .map((rec) => renderAudioCard(rec, signedUrlsMap[rec.file_path] || ''))
    .join('');

  return `
    <div class="audio-day-group ${collapsedClass}" data-date-key="${group.dateKey}">
      <div class="audio-day-header" role="button" tabindex="0" aria-expanded="${ariaExpanded}" data-date-key="${group.dateKey}">
        <div class="audio-day-title">
          <span class="audio-day-chevron">▼</span>
          <span class="day-calendar-icon">📅</span>
          <strong class="audio-day-label">${group.dateLabel}</strong>
        </div>
        <span class="audio-day-count-badge">${countLabel}</span>
      </div>
      <div class="audio-day-recordings ${hiddenClass}" id="audio-day-${group.dateKey}">
        ${cardsHtml}
      </div>
    </div>
  `.trim();
}

export function renderAudioLibrary(recordings = [], signedUrlsMap = {}, collapsedMap = {}) {
  if (!Array.isArray(recordings) || recordings.length === 0) {
    return '';
  }
  const groups = groupRecordingsByDate(recordings);
  return groups
    .map((group) => renderAudioDayGroup(group, signedUrlsMap, Boolean(collapsedMap[group.dateKey])))
    .join('\n');
}
