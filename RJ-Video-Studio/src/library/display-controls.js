import { formatIstTimestamp } from './location-history.js';

export const CELEBRATION_NAME_MAX_LENGTH = 40;
export const DISPLAY_MESSAGE_MAX_LENGTH = 240;

export const CELEBRATION_TYPES = Object.freeze([
  'birthday',
  'anniversary',
  'festival',
  'custom'
]);

export const CELEBRATION_TYPE_LABELS = Object.freeze({
  birthday: 'Birthday',
  anniversary: 'Anniversary',
  festival: 'Festival',
  custom: 'Custom'
});

const MONTH_SHORT_NAMES = Object.freeze([
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
]);

export function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * Strictly validate YYYY-MM-DD dates without rolling Feb 29 into Feb 28 or Mar 1.
 */
export function validateCelebrationDate(dateStr) {
  if (typeof dateStr !== 'string') {
    return { valid: false, error: 'Select a celebration date.' };
  }
  const trimmed = dateStr.trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    return { valid: false, error: 'Celebration date must use YYYY-MM-DD format.' };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) {
    return { valid: false, error: 'Celebration month must be between 01 and 12.' };
  }

  const daysInMonth = [
    31,
    isLeapYear(year) ? 29 : 28,
    31, 30, 31, 30, 31, 31, 30, 31, 30, 31
  ][month - 1];

  if (month === 2 && day === 29 && !isLeapYear(year)) {
    return {
      valid: false,
      error: '29 February requires a leap year (such as 2024) for the date value.'
    };
  }

  if (day < 1 || day > daysInMonth) {
    return { valid: false, error: 'Celebration day is not valid for the selected month.' };
  }

  return {
    valid: true,
    value: `${match[1]}-${match[2]}-${match[3]}`,
    year,
    month,
    day
  };
}

/**
 * Format YYYY-MM-DD purely numerically so leap dates like 2024-02-29 never shift across timezones.
 */
export function formatCelebrationDate(dateStr, repeatYearly = true) {
  const check = validateCelebrationDate(dateStr);
  if (!check.valid) return dateStr || '—';
  const monthLabel = MONTH_SHORT_NAMES[check.month - 1];
  if (repeatYearly) {
    return `${check.day} ${monthLabel} · Every year`;
  }
  return `${check.day} ${monthLabel} ${check.year} · One-time`;
}

export function validateCelebrationInput({
  device_id,
  name,
  celebration_date,
  celebration_type,
  repeat_yearly = true,
  enabled = true
} = {}) {
  const cleanDeviceId = typeof device_id === 'string' ? device_id.trim() : '';
  if (!cleanDeviceId) {
    throw new Error('Select a registered RJ device first.');
  }

  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (!cleanName) {
    throw new Error('Enter a celebration name (1–40 characters).');
  }
  if (cleanName.length > CELEBRATION_NAME_MAX_LENGTH) {
    throw new Error(`Celebration name must be ${CELEBRATION_NAME_MAX_LENGTH} characters or fewer.`);
  }

  if (!CELEBRATION_TYPES.includes(celebration_type)) {
    throw new Error('Choose a valid celebration type (Birthday, Anniversary, Festival, or Custom).');
  }

  const dateCheck = validateCelebrationDate(celebration_date);
  if (!dateCheck.valid) {
    throw new Error(dateCheck.error);
  }

  return {
    device_id: cleanDeviceId,
    name: cleanName,
    celebration_date: dateCheck.value,
    celebration_type,
    repeat_yearly: Boolean(repeat_yearly),
    enabled: Boolean(enabled)
  };
}

export function validateDisplayMessageInput({
  device_id,
  message_text,
  enabled = true
} = {}) {
  const cleanDeviceId = typeof device_id === 'string' ? device_id.trim() : '';
  if (!cleanDeviceId) {
    throw new Error('Select a registered RJ device first.');
  }

  if (typeof message_text !== 'string') {
    throw new Error('Enter a display message.');
  }

  if (message_text.length > DISPLAY_MESSAGE_MAX_LENGTH) {
    throw new Error(`Display message must be ${DISPLAY_MESSAGE_MAX_LENGTH} characters or fewer.`);
  }

  const isEnabled = Boolean(enabled);
  if (isEnabled && message_text.trim().length === 0) {
    throw new Error('Enter a display message before publishing.');
  }

  return {
    device_id: cleanDeviceId,
    message_text,
    enabled: isEnabled
  };
}

export function formatDisplaySupabaseError(error, action = 'complete request') {
  if (!error) return `Could not ${action}.`;
  const code = error.code || '';
  const msg = String(error.message || '');

  if (code === '42P01' || /relation .* does not exist|could not find the table/i.test(msg)) {
    return 'Display features database migration has not been applied yet.';
  }
  if (code === '42501' || /row-level security|permission denied/i.test(msg)) {
    return 'Permission denied: you can only manage celebrations and messages for your own registered RJ device.';
  }
  if (code === '23503') {
    return 'Selected RJ device is not registered to this account.';
  }
  if (code === '23514') {
    return `Validation failed while attempting to ${action}: ${msg}`;
  }
  return msg ? `Could not ${action}: ${msg}` : `Could not ${action}.`;
}

async function getAuthenticatedOwnerUser(client) {
  if (!client || typeof client.from !== 'function' || !client.auth) {
    throw new Error('Supabase client is not configured.');
  }

  if (typeof client.auth.getUser === 'function') {
    const { data, error } = await client.auth.getUser();
    if (!error && data?.user?.id) return data.user;
  }

  if (typeof client.auth.getSession === 'function') {
    const { data, error } = await client.auth.getSession();
    if (!error && data?.session?.user?.id) return data.session.user;
  }

  throw new Error('Sign in to manage RJ celebrations and display messages.');
}

export async function fetchOwnerDevices(client) {
  const user = await getAuthenticatedOwnerUser(client);
  const { data, error } = await client
    .from('rj_devices')
    .select('device_id, status, last_seen_at, registered_at')
    .eq('user_id', user.id)
    .order('registered_at', { ascending: true });

  if (error) {
    throw new Error(formatDisplaySupabaseError(error, 'load registered RJ devices'));
  }

  return (data || []).filter((d) => typeof d?.device_id === 'string' && d.device_id.length > 0);
}

export async function fetchCelebrations(client, deviceId) {
  const cleanDeviceId = typeof deviceId === 'string' ? deviceId.trim() : '';
  if (!cleanDeviceId) return [];

  const user = await getAuthenticatedOwnerUser(client);
  const { data, error } = await client
    .from('rj_device_celebrations')
    .select('id, user_id, device_id, name, celebration_date, celebration_type, enabled, repeat_yearly, created_at, updated_at')
    .eq('user_id', user.id)
    .eq('device_id', cleanDeviceId)
    .order('celebration_date', { ascending: true })
    .order('id', { ascending: true });

  if (error) {
    throw new Error(formatDisplaySupabaseError(error, 'load celebrations'));
  }
  return data || [];
}

export async function createCelebration(client, input) {
  const user = await getAuthenticatedOwnerUser(client);
  const validated = validateCelebrationInput(input);
  const { data, error } = await client
    .from('rj_device_celebrations')
    .insert({
      user_id: user.id,
      device_id: validated.device_id,
      name: validated.name,
      celebration_date: validated.celebration_date,
      celebration_type: validated.celebration_type,
      enabled: validated.enabled,
      repeat_yearly: validated.repeat_yearly
    })
    .select('id, user_id, device_id, name, celebration_date, celebration_type, enabled, repeat_yearly, created_at, updated_at')
    .single();

  if (error) {
    throw new Error(formatDisplaySupabaseError(error, 'create celebration'));
  }
  return data;
}

export async function updateCelebration(client, celebrationId, deviceId, patch) {
  if (celebrationId === undefined || celebrationId === null || celebrationId === '') {
    throw new Error('Missing celebration ID.');
  }
  const user = await getAuthenticatedOwnerUser(client);
  const validated = validateCelebrationInput({ ...patch, device_id: deviceId });

  const { data, error } = await client
    .from('rj_device_celebrations')
    .update({
      name: validated.name,
      celebration_date: validated.celebration_date,
      celebration_type: validated.celebration_type,
      enabled: validated.enabled,
      repeat_yearly: validated.repeat_yearly
    })
    .eq('id', celebrationId)
    .eq('device_id', validated.device_id)
    .eq('user_id', user.id)
    .select('id, user_id, device_id, name, celebration_date, celebration_type, enabled, repeat_yearly, created_at, updated_at')
    .single();

  if (error) {
    throw new Error(formatDisplaySupabaseError(error, 'update celebration'));
  }
  return data;
}

export async function toggleCelebrationEnabled(client, celebrationId, deviceId, enabled) {
  if (celebrationId === undefined || celebrationId === null || celebrationId === '') {
    throw new Error('Missing celebration ID.');
  }
  const cleanDeviceId = typeof deviceId === 'string' ? deviceId.trim() : '';
  if (!cleanDeviceId) {
    throw new Error('Select a registered RJ device first.');
  }

  const user = await getAuthenticatedOwnerUser(client);
  const { data, error } = await client
    .from('rj_device_celebrations')
    .update({ enabled: Boolean(enabled) })
    .eq('id', celebrationId)
    .eq('device_id', cleanDeviceId)
    .eq('user_id', user.id)
    .select('id, user_id, device_id, name, celebration_date, celebration_type, enabled, repeat_yearly, created_at, updated_at')
    .single();

  if (error) {
    throw new Error(formatDisplaySupabaseError(error, 'update celebration status'));
  }
  return data;
}

export async function deleteCelebration(client, celebrationId, deviceId) {
  if (celebrationId === undefined || celebrationId === null || celebrationId === '') {
    throw new Error('Missing celebration ID.');
  }
  const cleanDeviceId = typeof deviceId === 'string' ? deviceId.trim() : '';
  if (!cleanDeviceId) {
    throw new Error('Select a registered RJ device first.');
  }

  const user = await getAuthenticatedOwnerUser(client);
  const { error } = await client
    .from('rj_device_celebrations')
    .delete()
    .eq('id', celebrationId)
    .eq('device_id', cleanDeviceId)
    .eq('user_id', user.id);

  if (error) {
    throw new Error(formatDisplaySupabaseError(error, 'delete celebration'));
  }
  return { deleted: true };
}

export async function fetchDisplayMessage(client, deviceId) {
  const cleanDeviceId = typeof deviceId === 'string' ? deviceId.trim() : '';
  if (!cleanDeviceId) return null;

  const user = await getAuthenticatedOwnerUser(client);
  const { data, error } = await client
    .from('rj_device_messages')
    .select('device_id, user_id, message_text, enabled, updated_at')
    .eq('user_id', user.id)
    .eq('device_id', cleanDeviceId)
    .maybeSingle();

  if (error) {
    throw new Error(formatDisplaySupabaseError(error, 'load display message'));
  }
  return data || null;
}

export async function publishDisplayMessage(client, input) {
  const user = await getAuthenticatedOwnerUser(client);
  const validated = validateDisplayMessageInput({ ...input, enabled: true });

  const { data, error } = await client
    .from('rj_device_messages')
    .upsert(
      {
        device_id: validated.device_id,
        user_id: user.id,
        message_text: validated.message_text,
        enabled: true
      },
      { onConflict: 'device_id' }
    )
    .select('device_id, user_id, message_text, enabled, updated_at')
    .single();

  if (error) {
    throw new Error(formatDisplaySupabaseError(error, 'publish display message'));
  }
  return data;
}

/**
 * Enable or disable a device's saved message while keeping message_text intact.
 */
export async function setDisplayMessageEnabled(client, { device_id, enabled, message_text = null } = {}) {
  const cleanDeviceId = typeof device_id === 'string' ? device_id.trim() : '';
  if (!cleanDeviceId) {
    throw new Error('Select a registered RJ device first.');
  }

  const user = await getAuthenticatedOwnerUser(client);
  const targetEnabled = Boolean(enabled);

  if (!targetEnabled) {
    const { data, error } = await client
      .from('rj_device_messages')
      .update({ enabled: false })
      .eq('device_id', cleanDeviceId)
      .eq('user_id', user.id)
      .select('device_id, user_id, message_text, enabled, updated_at')
      .maybeSingle();

    if (error) {
      throw new Error(formatDisplaySupabaseError(error, 'disable display message'));
    }
    if (!data) {
      throw new Error('No saved message exists to disable for this device.');
    }
    return data;
  }

  let textToEnable = typeof message_text === 'string' ? message_text : null;
  if (textToEnable === null) {
    const existing = await fetchDisplayMessage(client, cleanDeviceId);
    textToEnable = existing?.message_text ?? '';
  }

  const validated = validateDisplayMessageInput({
    device_id: cleanDeviceId,
    message_text: textToEnable,
    enabled: true
  });

  const { data, error } = await client
    .from('rj_device_messages')
    .upsert(
      {
        device_id: validated.device_id,
        user_id: user.id,
        message_text: validated.message_text,
        enabled: true
      },
      { onConflict: 'device_id' }
    )
    .select('device_id, user_id, message_text, enabled, updated_at')
    .single();

  if (error) {
    throw new Error(formatDisplaySupabaseError(error, 'enable display message'));
  }
  return data;
}

export async function deleteDisplayMessage(client, deviceId) {
  const cleanDeviceId = typeof deviceId === 'string' ? deviceId.trim() : '';
  if (!cleanDeviceId) {
    throw new Error('Select a registered RJ device first.');
  }

  const user = await getAuthenticatedOwnerUser(client);
  const { error } = await client
    .from('rj_device_messages')
    .delete()
    .eq('device_id', cleanDeviceId)
    .eq('user_id', user.id);

  if (error) {
    throw new Error(formatDisplaySupabaseError(error, 'delete display message'));
  }
  return { deleted: true, device_id: cleanDeviceId };
}

export { formatIstTimestamp };
