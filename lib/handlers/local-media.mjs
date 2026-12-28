// Local binary media upload & Range-streaming handlers for local SQLite mode.
// Allows large photos, videos, and audio files (up to 100 MB) to stream cleanly
// from `./data/uploads/` without hitting the 4 MB JSON base64 limit.
// Disabled in remote Supabase mode (where Supabase Storage / Google Drive are used).

import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { requireAuth } from '../auth.mjs';
import { ApiError, sendJson } from '../http.mjs';
import { supabaseRest } from '../supabase.mjs';
import { ALLOWED_UPLOAD_MIME_TYPES } from '../validation.mjs';

const MAX_LOCAL_MEDIA_BYTES = 100 * 1024 * 1024; // 100 MB
const FILE_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{2,5}$/i;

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

const MIME_BY_EXT = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
};

function assertLocalMode(config) {
  if (config.dbMode !== 'local-sqlite') {
    throw new ApiError(
      501,
      'LOCAL_MEDIA_UNAVAILABLE',
      'Local disk media upload is only enabled in local SQLite mode. Use Google Drive or Supabase Storage in production.'
    );
  }
}

function getUploadsDir(config) {
  const dir = resolve(config.localUploadsDir || './data/uploads');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export async function handleLocalMediaUpload(req, res, { config }) {
  assertLocalMode(config);
  const session = await requireAuth(req, res, config);

  const rawType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!ALLOWED_UPLOAD_MIME_TYPES.has(rawType)) {
    throw new ApiError(400, 'UNSUPPORTED_MEDIA_TYPE', 'Unsupported file type for upload.');
  }

  const contentLength = Number.parseInt(String(req.headers['content-length'] || ''), 10);
  if (Number.isFinite(contentLength) && contentLength > MAX_LOCAL_MEDIA_BYTES) {
    throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'File exceeds the 100 MB local upload limit.');
  }

  const ext = EXT_BY_MIME[rawType] || 'bin';
  const fileName = `${randomUUID()}.${ext}`;
  const uploadsDir = getUploadsDir(config);
  const destPath = join(uploadsDir, fileName);

  let bytesWritten = 0;
  const maxBytes = MAX_LOCAL_MEDIA_BYTES;
  const writeStream = createWriteStream(destPath);

  try {
    await pipeline(
      async function* () {
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytesWritten += buf.length;
          if (bytesWritten > maxBytes) {
            throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'File exceeds the 100 MB local upload limit.');
          }
          yield buf;
        }
      },
      writeStream
    );
  } catch (err) {
    try {
      if (existsSync(destPath)) unlinkSync(destPath);
    } catch {}
    throw err;
  }

  if (bytesWritten === 0) {
    try {
      if (existsSync(destPath)) unlinkSync(destPath);
    } catch {}
    throw new ApiError(400, 'EMPTY_FILE', 'Uploaded file is empty.');
  }

  // Record ownership in drive_files index (reuses existing ownership table cleanly)
  await supabaseRest(config, 'drive_files', {
    method: 'POST',
    accessToken: session.accessToken,
    body: {
      file_id: fileName,
      owner: session.user.id,
      name: String(req.headers['x-file-name'] || fileName).slice(0, 120),
      mime_type: rawType,
      size_bytes: bytesWritten,
    },
  });

  return sendJson(res, 201, {
    fileId: fileName,
    ref: `local:${fileName}`,
    url: `/api/media/local/${fileName}`,
    mimeType: rawType,
    sizeBytes: bytesWritten,
  });
}

async function canReadLocalFile(config, session, fileName) {
  const { data: rows } = await supabaseRest(
    config,
    `drive_files?file_id=eq.${encodeURIComponent(fileName)}&limit=1`,
    { useAdminKey: true }
  );
  const meta = Array.isArray(rows) ? rows[0] : null;
  if (!meta) return null;
  if (meta.owner === session.user.id) return meta;

  const ref = `local:${fileName}`;
  const { data: grants } = await supabaseRest(
    config,
    `media_grants?media=eq.${encodeURIComponent(ref)}&select=id&limit=1`,
    { accessToken: session.accessToken }
  );
  if (Array.isArray(grants) && grants.length > 0) return meta;

  const { data: invites } = await supabaseRest(
    config,
    `invites?owner=eq.${encodeURIComponent(meta.owner)}`,
    { useAdminKey: true }
  );
  const myEmail = String(session.user.email || '').toLowerCase();
  const hasInvite = Array.isArray(invites) && invites.some((inv) => inv.email === myEmail);
  if (hasInvite) {
    // Check whether any memory belonging to owner referencing this file is covered by the invite
    const { data: mems } = await supabaseRest(
      config,
      `memories?owner=eq.${encodeURIComponent(meta.owner)}&limit=200`,
      { useAdminKey: true }
    );
    const matchingMem = (Array.isArray(mems) ? mems : []).find(
      (m) => m.entry?.media === ref || m.entry?.voice === ref
    );
    if (matchingMem) {
      const covered = invites.some((inv) => {
        if (inv.email !== myEmail) return false;
        if (inv.scope === 'all') return true;
        if (inv.scope === 'trips') return (inv.trips || []).includes(matchingMem.entry?.trip || 'Journal');
        if (inv.scope === 'media') return (inv.media_ids || []).includes(matchingMem.id);
        return false;
      });
      if (covered) return meta;
    }
  }

  return null;
}

export async function handleLocalMediaStream(req, res, { config, params }) {
  assertLocalMode(config);
  const session = await requireAuth(req, res, config);
  const fileName = String(params.fileId || '').trim();
  if (!FILE_NAME_RE.test(fileName)) {
    throw new ApiError(400, 'INVALID_FILE_ID', 'Invalid media file identifier.');
  }

  const meta = await canReadLocalFile(config, session, fileName);
  if (!meta) {
    throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to view this file.');
  }

  const fullPath = resolve(getUploadsDir(config), fileName);
  if (!existsSync(fullPath)) {
    throw new ApiError(404, 'NOT_FOUND', 'Media file not found on disk.');
  }

  const stat = statSync(fullPath);
  const ext = fileName.split('.').pop().toLowerCase();
  const mimeType = meta.mime_type || MIME_BY_EXT[ext] || 'application/octet-stream';

  res.setHeader('Content-Type', mimeType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, max-age=300');

  const range = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (match && stat.size > 0) {
    const start = match[1] ? Number.parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(stat.size - 1, Number.parseInt(match[2], 10)) : stat.size - 1;
    if (start > end || start >= stat.size) {
      res.statusCode = 416;
      res.setHeader('Content-Range', `bytes */${stat.size}`);
      res.end();
      return;
    }
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    res.setHeader('Content-Length', end - start + 1);
    createReadStream(fullPath, { start, end }).pipe(res);
    return;
  }

  res.statusCode = 200;
  res.setHeader('Content-Length', stat.size);
  createReadStream(fullPath).pipe(res);
}

export async function handleLocalMediaDelete(req, res, { config, params }) {
  assertLocalMode(config);
  const session = await requireAuth(req, res, config);
  const fileName = String(params.fileId || '').trim();
  if (!FILE_NAME_RE.test(fileName)) {
    throw new ApiError(400, 'INVALID_FILE_ID', 'Invalid media file identifier.');
  }

  const { data: rows } = await supabaseRest(
    config,
    `drive_files?file_id=eq.${encodeURIComponent(fileName)}&owner=eq.${encodeURIComponent(session.user.id)}&limit=1`,
    { accessToken: session.accessToken }
  );
  if (!Array.isArray(rows) || !rows[0]) {
    throw new ApiError(404, 'NOT_FOUND', 'File not found or not owned by you.');
  }

  const fullPath = resolve(getUploadsDir(config), fileName);
  try {
    if (existsSync(fullPath)) unlinkSync(fullPath);
  } catch {}

  await supabaseRest(
    config,
    `drive_files?file_id=eq.${encodeURIComponent(fileName)}&owner=eq.${encodeURIComponent(session.user.id)}`,
    { method: 'DELETE', accessToken: session.accessToken }
  );

  return sendJson(res, 200, { ok: true, fileId: fileName });
}
