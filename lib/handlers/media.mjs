// Private media upload/download signed URL handlers backed by Supabase Storage.
// Allows large photos, videos, and audio to bypass Vercel's 4.5 MB body limit.

import { randomUUID } from 'node:crypto';
import { requireAuth } from '../auth.mjs';
import { ApiError, readJsonBody, sendJson } from '../http.mjs';
import { assertSupabaseConfigured, supabaseRest, supabaseStorage } from '../supabase.mjs';
import {
  ALLOWED_UPLOAD_MIME_TYPES,
  validateStoragePath,
} from '../validation.mjs';

const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB
const EXT_BY_MIME = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/ogg': 'ogv',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/x-m4a': 'm4a',
  'audio/flac': 'flac',
};

export async function handleCreateUploadUrl(req, res, { config }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const body = await readJsonBody(req, 8 * 1024);

  const mimeType = String(body.mimeType || '').trim().toLowerCase();
  if (!ALLOWED_UPLOAD_MIME_TYPES.has(mimeType)) {
    throw new ApiError(400, 'UNSUPPORTED_MEDIA_TYPE', 'This file type is not allowed for upload.');
  }

  const sizeBytes = Number(body.sizeBytes || 0);
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_FILE_BYTES) {
    throw new ApiError(400, 'INVALID_FILE_SIZE', 'File size must be between 1 byte and 50 MB.');
  }

  const ext = EXT_BY_MIME[mimeType] || 'bin';
  const category = mimeType.split('/')[0];
  const objectPath = `${session.user.id}/${category}/${randomUUID()}.${ext}`;

  const data = await supabaseStorage(
    config,
    `/object/upload/sign/${encodeURIComponent(config.storageBucket)}/${objectPath}`,
    {
      method: 'POST',
      accessToken: session.accessToken,
      body: {},
    }
  );

  const rawUrl = data?.url || data?.signedURL;
  const signedUploadUrl = rawUrl
    ? rawUrl.startsWith('http')
      ? rawUrl
      : `${config.supabaseUrl}/storage/v1${rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`}`
    : null;

  if (!signedUploadUrl) {
    throw new ApiError(502, 'UPLOAD_URL_FAILED', 'Could not create upload URL.');
  }

  return sendJson(res, 200, {
    path: objectPath,
    ref: `storage:${objectPath}`,
    uploadUrl: signedUploadUrl,
    token: data?.token || null,
    expiresIn: 120,
  });
}

async function userCanReadStorageRef(config, session, storagePath) {
  const ownerFolder = storagePath.split('/')[0];
  if (ownerFolder.toLowerCase() === session.user.id.toLowerCase()) return true;

  const ref = `storage:${storagePath}`;
  // Check if shared via media_grants (RLS enforces owner OR verified recipient).
  const { data: grants } = await supabaseRest(
    config,
    `media_grants?media=eq.${encodeURIComponent(ref)}&select=id&limit=1`,
    { accessToken: session.accessToken }
  );
  if (Array.isArray(grants) && grants.length > 0) return true;

  // Check if shared via circle_posts (RLS enforces circle owner OR member).
  const { data: posts } = await supabaseRest(
    config,
    `circle_posts?content=eq.${encodeURIComponent(ref)}&select=id&limit=1`,
    { accessToken: session.accessToken }
  );
  return Array.isArray(posts) && posts.length > 0;
}

export async function handleCreateSignedReadUrl(req, res, { config, query }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const storagePath = validateStoragePath(query.get('path') || '');

  const allowed = await userCanReadStorageRef(config, session, storagePath);
  if (!allowed) {
    throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to view this file.');
  }

  const isOwner = storagePath.split('/')[0].toLowerCase() === session.user.id.toLowerCase();
  const data = await supabaseStorage(
    config,
    `/object/sign/${encodeURIComponent(config.storageBucket)}/${storagePath}`,
    {
      method: 'POST',
      accessToken: isOwner ? session.accessToken : null,
      useAdminKey: !isOwner,
      body: { expiresIn: 300 },
    }
  );

  const rawUrl = data?.signedURL || data?.url;
  const signedUrl = rawUrl
    ? rawUrl.startsWith('http')
      ? rawUrl
      : `${config.supabaseUrl}/storage/v1${rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`}`
    : null;

  if (!signedUrl) {
    throw new ApiError(404, 'NOT_FOUND', 'Media file not found.');
  }

  return sendJson(res, 200, { url: signedUrl, expiresIn: 300 });
}
