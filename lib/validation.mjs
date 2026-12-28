// Strict input validation & sanitization helpers for Musafir's Kahani.

import { ApiError } from './http.mjs';

export const ALLOWED_MOODS = new Set(['Peaceful', 'Awestruck', 'Thrilled', 'Grateful', 'Nostalgic']);
export const ALLOWED_ROLES = new Set(['viewer', 'contributor']);
export const ALLOWED_POST_KINDS = new Set(['photo', 'video', 'voice']);
export const ALLOWED_UPLOAD_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/ogg',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/aac',
  'audio/x-m4a',
  'audio/flac',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@<>()[\]\\.,;:"']+@[^\s@<>()[\]\\.,;:"']+\.[^\s@<>()[\]\\.,;:"']{2,}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_DATA_IMAGE_RE = /^data:image\/(jpeg|jpg|png|webp|gif|avif);base64,[A-Za-z0-9+/=\s]+$/i;
const SAFE_DATA_VIDEO_RE = /^data:video\/(mp4|webm|quicktime|ogg)(?:;\s*codecs=[a-zA-Z0-9.,_-]+)?;base64,[A-Za-z0-9+/=\s]+$/i;
const SAFE_DATA_AUDIO_RE = /^data:audio\/(mpeg|mp3|wav|webm|ogg|mp4|aac|x-m4a|flac)(?:;\s*codecs=[a-zA-Z0-9.,_-]+)?;base64,[A-Za-z0-9+/=\s]+$/i;
const SAFE_STATIC_PATH_RE = /^\/[a-zA-Z0-9._-]+\.(webp|jpg|jpeg|png|mp3|svg)$/;
const SAFE_STORAGE_REF_RE = /^storage:[0-9a-f-]{36}\/[a-zA-Z0-9._/-]+$/i;
const SAFE_GDRIVE_REF_RE = /^gdrive:[a-zA-Z0-9_-]{8,128}$/;
const SAFE_LOCAL_REF_RE = /^local:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{2,5}$/i;
const DRIVE_FILE_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;

const COMMON_WEAK_PASSWORDS = new Set([
  'password',
  'password123',
  '1234567890',
  '12345678901',
  'qwerty12345',
  'letmein1234',
  'admin123456',
  'welcome1234',
  'musafir1234',
]);

export function assertDriveFileId(value) {
  if (typeof value !== 'string' || !DRIVE_FILE_ID_RE.test(value.trim())) {
    throw new ApiError(400, 'INVALID_FILE_ID', 'Invalid Google Drive file ID.');
  }
  return value.trim();
}

export function assertUuid(value, field = 'id') {
  if (typeof value !== 'string' || !UUID_RE.test(value.trim())) {
    throw new ApiError(400, 'INVALID_ID', `Invalid ${field}: expected a UUID.`);
  }
  return value.trim().toLowerCase();
}

export function normalizeEmail(value, field = 'email') {
  if (typeof value !== 'string') {
    throw new ApiError(400, 'INVALID_EMAIL', `Please provide a valid ${field}.`);
  }
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) {
    throw new ApiError(400, 'INVALID_EMAIL', `Please provide a valid ${field}.`);
  }
  return email;
}

export function validatePassword(value, { isSignup = false } = {}) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ApiError(400, 'INVALID_PASSWORD', 'Password is required.');
  }
  if (value.length > 128) {
    throw new ApiError(400, 'INVALID_PASSWORD', 'Password must be 128 characters or fewer.');
  }
  if (isSignup) {
    if (value.length < 10) {
      throw new ApiError(400, 'WEAK_PASSWORD', 'Password must be at least 10 characters long.');
    }
    if (COMMON_WEAK_PASSWORDS.has(value.toLowerCase())) {
      throw new ApiError(400, 'WEAK_PASSWORD', 'Please choose a less common password.');
    }
    const hasLetter = /[A-Za-z]/.test(value);
    const hasNumberOrSymbol = /[0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?`~]/.test(value);
    if (!hasLetter || !hasNumberOrSymbol) {
      throw new ApiError(
        400,
        'WEAK_PASSWORD',
        'Password must contain at least one letter and one number or symbol.'
      );
    }
  }
  return value;
}

export function assertSafeDate(value, field = 'date') {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    throw new ApiError(400, 'INVALID_DATE', `Invalid ${field}: expected YYYY-MM-DD.`);
  }
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new ApiError(400, 'INVALID_DATE', `Invalid calendar ${field}.`);
  }
  return value;
}

export function isSafeMediaUrl(value, kind = 'any') {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (!v) return false;
  // Explicitly block dangerous schemes & active SVG payloads.
  if (/^(javascript|vbscript|data:text\/|data:image\/svg)/i.test(v)) return false;

  if (v.startsWith('https://')) {
    try {
      const u = new URL(v);
      return u.protocol === 'https:' && u.hostname.length > 0;
    } catch {
      return false;
    }
  }
  if (SAFE_STORAGE_REF_RE.test(v)) {
    return !v.includes('..');
  }
  if (SAFE_GDRIVE_REF_RE.test(v)) {
    return true;
  }
  if (SAFE_LOCAL_REF_RE.test(v)) {
    return true;
  }
  if (SAFE_STATIC_PATH_RE.test(v) && !v.includes('..')) {
    return !v.toLowerCase().endsWith('.svg') || kind === 'image';
  }
  if (kind === 'photo' || kind === 'image') return SAFE_DATA_IMAGE_RE.test(v);
  if (kind === 'video') return SAFE_DATA_VIDEO_RE.test(v);
  if (kind === 'voice' || kind === 'audio') return SAFE_DATA_AUDIO_RE.test(v);
  return SAFE_DATA_IMAGE_RE.test(v) || SAFE_DATA_VIDEO_RE.test(v) || SAFE_DATA_AUDIO_RE.test(v);
}

export function assertSafeMediaUrl(value, kind = 'any', field = 'media') {
  if (!isSafeMediaUrl(value, kind)) {
    throw new ApiError(
      400,
      'INVALID_MEDIA',
      `Invalid or unsupported ${field} URL/format. Active content (HTML/SVG/scripts) is rejected.`
    );
  }
  return value.trim();
}

export function assertSafeString(value, field, { maxLen = 500, required = false, defaultVal = '' } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new ApiError(400, 'MISSING_FIELD', `${field} is required.`);
    return defaultVal;
  }
  if (typeof value !== 'string') {
    throw new ApiError(400, 'INVALID_FIELD', `${field} must be a string.`);
  }
  const trimmed = value.trim();
  if (required && !trimmed) {
    throw new ApiError(400, 'MISSING_FIELD', `${field} is required.`);
  }
  if (trimmed.length > maxLen) {
    throw new ApiError(400, 'FIELD_TOO_LONG', `${field} must be at most ${maxLen} characters.`);
  }
  return trimmed;
}

export function validateStoragePath(pathValue, expectedOwnerId = null) {
  if (typeof pathValue !== 'string') {
    throw new ApiError(400, 'INVALID_PATH', 'Invalid storage path.');
  }
  const cleaned = pathValue.replace(/^storage:/, '').trim();
  if (
    !cleaned ||
    cleaned.startsWith('/') ||
    cleaned.includes('..') ||
    cleaned.includes('\\') ||
    cleaned.includes('\0') ||
    !/^[a-zA-Z0-9._/-]{3,200}$/.test(cleaned)
  ) {
    throw new ApiError(400, 'INVALID_PATH', 'Invalid storage path.');
  }
  const segments = cleaned.split('/');
  if (segments.length < 2) {
    throw new ApiError(400, 'INVALID_PATH', 'Storage path must include owner folder.');
  }
  if (expectedOwnerId && segments[0].toLowerCase() !== expectedOwnerId.toLowerCase()) {
    throw new ApiError(403, 'FORBIDDEN', 'You can only access your own storage folder.');
  }
  return cleaned;
}

export function validateMemoryEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(400, 'INVALID_MEMORY', 'Memory entry must be an object.');
  }

  const title = assertSafeString(raw.title, 'title', { maxLen: 200, required: true });
  const place = assertSafeString(raw.place, 'place', { maxLen: 200, defaultVal: 'Personal page' }) || 'Personal page';
  const trip = assertSafeString(raw.trip, 'trip', { maxLen: 120, defaultVal: 'Journal' }) || 'Journal';
  const date = assertSafeDate(raw.date, 'date');
  const moodRaw = assertSafeString(raw.mood, 'mood', { maxLen: 40, defaultVal: 'Peaceful' });
  const mood = ALLOWED_MOODS.has(moodRaw) ? moodRaw : 'Peaceful';
  const note = assertSafeString(raw.note, 'note', { maxLen: 20_000, defaultVal: '' });

  let lat = null;
  if (raw.lat !== null && raw.lat !== undefined && raw.lat !== '') {
    const n = Number(raw.lat);
    if (!Number.isFinite(n) || n < -90 || n > 90) {
      throw new ApiError(400, 'INVALID_COORDS', 'Latitude must be between -90 and 90.');
    }
    lat = n;
  }

  let lng = null;
  if (raw.lng !== null && raw.lng !== undefined && raw.lng !== '') {
    const n = Number(raw.lng);
    if (!Number.isFinite(n) || n < -180 || n > 180) {
      throw new ApiError(400, 'INVALID_COORDS', 'Longitude must be between -180 and 180.');
    }
    lng = n;
  }

  const video = Boolean(raw.video);
  const media = raw.media ? assertSafeMediaUrl(raw.media, video ? 'video' : 'image', 'media') : '';
  const voice = raw.voice ? assertSafeMediaUrl(raw.voice, 'audio', 'voice') : '';
  const sketch =
    raw.sketch && typeof raw.sketch === 'string'
      ? assertSafeMediaUrl(raw.sketch, 'image', 'sketch')
      : '';

  let unlock = '';
  if (raw.unlock) {
    unlock = assertSafeDate(raw.unlock, 'unlock');
  }

  return {
    title,
    place,
    trip,
    date,
    mood,
    note,
    lat,
    lng,
    media,
    voice,
    sketch,
    video,
    fav: Boolean(raw.fav),
    plain: Boolean(raw.plain),
    ...(unlock ? { unlock } : {}),
  };
}

export function validatePagination(searchParams, { defaultLimit = 100, maxLimit = 200 } = {}) {
  const limitRaw = searchParams.get('limit');
  const offsetRaw = searchParams.get('offset');
  const limit = limitRaw === null ? defaultLimit : Number.parseInt(limitRaw, 10);
  const offset = offsetRaw === null ? 0 : Number.parseInt(offsetRaw, 10);

  if (!Number.isFinite(limit) || limit < 1 || limit > maxLimit) {
    throw new ApiError(400, 'INVALID_PAGINATION', `limit must be between 1 and ${maxLimit}.`);
  }
  if (!Number.isFinite(offset) || offset < 0 || offset > 100_000) {
    throw new ApiError(400, 'INVALID_PAGINATION', 'offset must be a non-negative integer.');
  }
  return { limit, offset };
}
