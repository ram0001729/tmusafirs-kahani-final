// Google Drive file storage handlers (least-privilege `drive.file` scope).
// OAuth tokens are encrypted at rest with AES-256-GCM (bound to userId via AAD)
// inside `public.drive_connections`, accessible strictly via SUPABASE_SERVICE_ROLE_KEY.

import { timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { createPkcePair, requireAuth } from '../auth.mjs';
import { getRequestOrigin, isSecureRequest } from '../config.mjs';
import { decryptSecret, encryptSecret } from '../crypto.mjs';
import {
  ApiError,
  appendSetCookie,
  buildAbsoluteUrl,
  parseCookies,
  readJsonBody,
  sendJson,
  sendRedirect,
  serializeCookie,
} from '../http.mjs';
import { supabaseRest } from '../supabase.mjs';
import {
  ALLOWED_UPLOAD_MIME_TYPES,
  assertDriveFileId,
  assertSafeString,
  validatePagination,
} from '../validation.mjs';

const DRIVE_SCOPE = 'openid email https://www.googleapis.com/auth/drive.file';
const DRIVE_STATE_COOKIE = 'musafir_drive_s';
const DRIVE_VERIFIER_COOKIE = 'musafir_drive_v';
const DRIVE_UID_COOKIE = 'musafir_drive_u';
const DRIVE_COOKIE_MAX_AGE = 60 * 10; // 10 minutes
const MAX_DRIVE_FILE_BYTES = 100 * 1024 * 1024; // 100 MB per file

function assertDriveConfigured(config) {
  if (!config.googleDriveEnabled) {
    throw new ApiError(
      503,
      'DRIVE_NOT_CONFIGURED',
      'Google Drive storage is not configured. Set GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET, TOKEN_ENCRYPTION_KEY, and SUPABASE_SERVICE_ROLE_KEY.'
    );
  }
}

function safeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function aadFor(userId) {
  return `${userId}:google_drive`;
}

function sanitizeFileName(raw) {
  const cleaned = String(raw || 'memory')
    .replace(/[\r\n\0\\/:*?"<>|]/g, '_')
    .trim()
    .slice(0, 120);
  return cleaned || 'memory';
}

function setDriveOAuthCookies(req, res, config, { state, verifier, userId }) {
  const secure = isSecureRequest(req, config);
  const opts = { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: DRIVE_COOKIE_MAX_AGE };
  appendSetCookie(res, serializeCookie(DRIVE_STATE_COOKIE, state, opts));
  appendSetCookie(res, serializeCookie(DRIVE_VERIFIER_COOKIE, verifier, opts));
  appendSetCookie(res, serializeCookie(DRIVE_UID_COOKIE, userId, opts));
}

function clearDriveOAuthCookies(req, res, config) {
  const secure = isSecureRequest(req, config);
  const opts = { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: 0 };
  for (const name of [DRIVE_STATE_COOKIE, DRIVE_VERIFIER_COOKIE, DRIVE_UID_COOKIE]) {
    appendSetCookie(res, serializeCookie(name, '', opts));
  }
}

async function getDriveConnection(config, userId) {
  const { data } = await supabaseRest(
    config,
    `drive_connections?user_id=eq.${encodeURIComponent(userId)}&select=user_id,google_email,folder_id,access_token_enc,refresh_token_enc,token_expires_at,scope&limit=1`,
    { useAdminKey: true }
  );
  return Array.isArray(data) ? data[0] || null : null;
}

async function getValidAccessToken(config, connection) {
  const expiresAt = Date.parse(connection.token_expires_at || '');
  const nowPlusBuffer = Date.now() + 60_000;
  const aad = aadFor(connection.user_id);

  if (Number.isFinite(expiresAt) && expiresAt > nowPlusBuffer) {
    return decryptSecret(connection.access_token_enc, config.tokenEncryptionKey, aad);
  }

  const refreshToken = decryptSecret(connection.refresh_token_enc, config.tokenEncryptionKey, aad);
  const form = new URLSearchParams({
    client_id: config.googleDriveClientId,
    client_secret: config.googleDriveClientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });

  let resp;
  try {
    resp = await fetch(`${config.googleOAuthBaseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new ApiError(502, 'DRIVE_UNREACHABLE', 'Unable to reach Google OAuth service.');
  }

  if (!resp.ok) {
    throw new ApiError(401, 'DRIVE_REAUTH_REQUIRED', 'Google Drive access expired or was revoked. Please reconnect Google Drive.');
  }

  const tokens = await resp.json();
  if (!tokens?.access_token) {
    throw new ApiError(502, 'DRIVE_TOKEN_ERROR', 'Invalid response from Google token refresh.');
  }

  const newExpiresAt = new Date(Date.now() + (Number(tokens.expires_in) || 3600) * 1000).toISOString();
  const patch = {
    access_token_enc: encryptSecret(tokens.access_token, config.tokenEncryptionKey, aad),
    token_expires_at: newExpiresAt,
  };
  if (tokens.refresh_token) {
    patch.refresh_token_enc = encryptSecret(tokens.refresh_token, config.tokenEncryptionKey, aad);
  }

  await supabaseRest(config, `drive_connections?user_id=eq.${encodeURIComponent(connection.user_id)}`, {
    method: 'PATCH',
    useAdminKey: true,
    body: patch,
  });

  return tokens.access_token;
}

async function ensureDriveFolder(config, accessToken, folderName) {
  const escaped = folderName.replace(/'/g, "\\'");
  const q = `mimeType = 'application/vnd.google-apps.folder' and name = '${escaped}' and trashed = false`;
  const searchResp = await fetch(
    `${config.googleApiBaseUrl}/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=1&spaces=drive`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    }
  );
  if (!searchResp.ok) {
    throw new ApiError(502, 'DRIVE_API_ERROR', 'Could not inspect Google Drive folder.');
  }
  const searchData = await searchResp.json();
  if (Array.isArray(searchData?.files) && searchData.files[0]?.id) {
    return searchData.files[0].id;
  }

  const createResp = await fetch(`${config.googleApiBaseUrl}/drive/v3/files?fields=id`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder',
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!createResp.ok) {
    throw new ApiError(502, 'DRIVE_API_ERROR', 'Could not create folder in Google Drive.');
  }
  const created = await createResp.json();
  if (!created?.id) throw new ApiError(502, 'DRIVE_API_ERROR', 'Google Drive did not return a folder ID.');
  return created.id;
}

export async function handleDriveStatus(req, res, { config }) {
  if (!config.googleDriveEnabled) {
    return sendJson(res, 200, { enabled: false, connected: false });
  }
  const session = await requireAuth(req, res, config);
  const connection = await getDriveConnection(config, session.user.id);
  if (!connection) {
    return sendJson(res, 200, { enabled: true, connected: false });
  }

  const { data: files } = await supabaseRest(
    config,
    `drive_files?owner=eq.${encodeURIComponent(session.user.id)}&select=size_bytes`,
    { accessToken: session.accessToken }
  );
  const list = Array.isArray(files) ? files : [];
  const totalBytes = list.reduce((sum, f) => sum + (Number(f.size_bytes) || 0), 0);

  return sendJson(res, 200, {
    enabled: true,
    connected: true,
    email: connection.google_email,
    folderName: config.googleDriveFolderName,
    usedFiles: list.length,
    totalBytes,
  });
}

export async function handleDriveConnect(req, res, { config }) {
  assertDriveConfigured(config);
  const session = await requireAuth(req, res, config);
  const { verifier, challenge, state } = createPkcePair();
  setDriveOAuthCookies(req, res, config, { state, verifier, userId: session.user.id });

  const redirectUri = buildAbsoluteUrl(req, config, '/api/drive/callback');
  const params = new URLSearchParams({
    client_id: config.googleDriveClientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: DRIVE_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });

  const authUrl = `${config.googleAccountsBaseUrl}/o/oauth2/v2/auth?${params.toString()}`;
  if (req.headers.accept?.includes('application/json')) {
    return sendJson(res, 200, { url: authUrl });
  }
  return sendRedirect(res, authUrl, 302);
}

export async function handleDriveCallback(req, res, { config, query }) {
  assertDriveConfigured(config);
  const cookies = parseCookies(req.headers.cookie);
  const expectedState = cookies[DRIVE_STATE_COOKIE];
  const verifier = cookies[DRIVE_VERIFIER_COOKIE];
  const cookieUserId = cookies[DRIVE_UID_COOKIE];
  clearDriveOAuthCookies(req, res, config);

  if (query.get('error')) {
    return sendRedirect(res, '/?drive=cancelled', 302);
  }

  let session;
  try {
    session = await requireAuth(req, res, config);
  } catch {
    return sendRedirect(res, '/?drive=auth_required', 302);
  }

  const code = query.get('code');
  const receivedState = query.get('state');
  // Prevent login/link CSRF: state must match AND active user must match initiator.
  if (
    !code ||
    !verifier ||
    !expectedState ||
    !receivedState ||
    !cookieUserId ||
    !safeEquals(expectedState, receivedState) ||
    !safeEquals(cookieUserId, session.user.id)
  ) {
    return sendRedirect(res, '/?drive=invalid_state', 302);
  }

  try {
    const redirectUri = buildAbsoluteUrl(req, config, '/api/drive/callback');
    const tokenResp = await fetch(`${config.googleOAuthBaseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: config.googleDriveClientId,
        client_secret: config.googleDriveClientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        code_verifier: verifier,
      }).toString(),
      signal: AbortSignal.timeout(12_000),
    });

    if (!tokenResp.ok) {
      return sendRedirect(res, '/?drive=token_failed', 302);
    }
    const tokens = await tokenResp.json();
    if (!tokens?.access_token) {
      return sendRedirect(res, '/?drive=token_failed', 302);
    }

    const existing = await getDriveConnection(config, session.user.id);
    const refreshTokenPlain = tokens.refresh_token || null;
    if (!refreshTokenPlain && !existing?.refresh_token_enc) {
      return sendRedirect(res, '/?drive=missing_refresh_token', 302);
    }

    // Fetch Google email associated with the connected Drive account.
    let googleEmail = existing?.google_email || session.user.email || 'connected';
    const userInfoResp = await fetch(`${config.googleApiBaseUrl}/oauth2/v2/userinfo`, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
      signal: AbortSignal.timeout(8_000),
    });
    if (userInfoResp.ok) {
      const info = await userInfoResp.json();
      if (info?.email) googleEmail = String(info.email).toLowerCase();
    }

    const folderId = await ensureDriveFolder(config, tokens.access_token, config.googleDriveFolderName);
    const aad = aadFor(session.user.id);
    const record = {
      user_id: session.user.id,
      google_email: googleEmail,
      folder_id: folderId,
      access_token_enc: encryptSecret(tokens.access_token, config.tokenEncryptionKey, aad),
      refresh_token_enc: refreshTokenPlain
        ? encryptSecret(refreshTokenPlain, config.tokenEncryptionKey, aad)
        : existing.refresh_token_enc,
      token_expires_at: new Date(Date.now() + (Number(tokens.expires_in) || 3600) * 1000).toISOString(),
      scope: tokens.scope || DRIVE_SCOPE,
    };

    await supabaseRest(config, 'drive_connections', {
      method: 'POST',
      useAdminKey: true,
      upsert: true,
      body: record,
    });

    return sendRedirect(res, '/?drive=connected', 302);
  } catch {
    return sendRedirect(res, '/?drive=failed', 302);
  }
}

export async function handleDriveDisconnect(req, res, { config }) {
  assertDriveConfigured(config);
  const session = await requireAuth(req, res, config);
  const connection = await getDriveConnection(config, session.user.id);

  if (connection) {
    try {
      const refreshToken = decryptSecret(connection.refresh_token_enc, config.tokenEncryptionKey, aadFor(session.user.id));
      await fetch(`${config.googleOAuthBaseUrl}/revoke?token=${encodeURIComponent(refreshToken)}`, {
        method: 'POST',
        signal: AbortSignal.timeout(6_000),
      });
    } catch {
      // Best-effort remote revocation; always delete local encrypted record.
    }
    await supabaseRest(config, `drive_connections?user_id=eq.${encodeURIComponent(session.user.id)}`, {
      method: 'DELETE',
      useAdminKey: true,
    });
  }

  return sendJson(res, 200, { ok: true, connected: false });
}

export async function handleDriveCreateUploadSession(req, res, { config }) {
  assertDriveConfigured(config);
  const session = await requireAuth(req, res, config);
  const connection = await getDriveConnection(config, session.user.id);
  if (!connection) {
    throw new ApiError(409, 'DRIVE_NOT_CONNECTED', 'Connect your Google Drive account first.');
  }

  const body = await readJsonBody(req, 8 * 1024);
  const mimeType = String(body.mimeType || '').trim().toLowerCase();
  if (!ALLOWED_UPLOAD_MIME_TYPES.has(mimeType)) {
    throw new ApiError(400, 'UNSUPPORTED_MEDIA_TYPE', 'This file type is not allowed for upload.');
  }
  const sizeBytes = Number(body.sizeBytes || 0);
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_DRIVE_FILE_BYTES) {
    throw new ApiError(400, 'INVALID_FILE_SIZE', 'File size must be between 1 byte and 100 MB.');
  }

  const name = sanitizeFileName(assertSafeString(body.name, 'name', { maxLen: 160, defaultVal: 'memory' }));
  const accessToken = await getValidAccessToken(config, connection);
  const reqOrigin = req.headers.origin || getRequestOrigin(req, config);

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json; charset=UTF-8',
    'X-Upload-Content-Type': mimeType,
    'X-Upload-Content-Length': String(Math.floor(sizeBytes)),
  };
  if (reqOrigin) headers.Origin = reqOrigin;

  const initResp = await fetch(`${config.googleApiBaseUrl}/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,size`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name,
      parents: [connection.folder_id],
      appProperties: {
        musafirOwner: session.user.id,
      },
    }),
    signal: AbortSignal.timeout(12_000),
  });

  if (!initResp.ok) {
    throw new ApiError(502, 'DRIVE_UPLOAD_INIT_FAILED', 'Could not start Google Drive upload session.');
  }
  const uploadUrl = initResp.headers.get('location');
  if (!uploadUrl) {
    throw new ApiError(502, 'DRIVE_UPLOAD_INIT_FAILED', 'Google Drive did not return an upload URL.');
  }

  return sendJson(res, 200, {
    uploadUrl,
    name,
    mimeType,
    sizeBytes: Math.floor(sizeBytes),
  });
}

export async function handleDriveConfirmUpload(req, res, { config }) {
  assertDriveConfigured(config);
  const session = await requireAuth(req, res, config);
  const connection = await getDriveConnection(config, session.user.id);
  if (!connection) {
    throw new ApiError(409, 'DRIVE_NOT_CONNECTED', 'Connect your Google Drive account first.');
  }

  const body = await readJsonBody(req, 8 * 1024);
  const fileId = assertDriveFileId(body.fileId);
  const accessToken = await getValidAccessToken(config, connection);

  // Verify authoritative file metadata directly with Google Drive.
  const metaResp = await fetch(
    `${config.googleApiBaseUrl}/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,parents`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    }
  );
  if (!metaResp.ok) {
    throw new ApiError(404, 'NOT_FOUND', 'Uploaded file was not found in Google Drive.');
  }
  const meta = await metaResp.json();
  const inAppFolder = Array.isArray(meta.parents) && meta.parents.includes(connection.folder_id);
  if (!inAppFolder) {
    throw new ApiError(403, 'FORBIDDEN', 'File is not located inside your Musafir Google Drive folder.');
  }

  const actualMime = String(meta.mimeType || '').toLowerCase();
  if (!ALLOWED_UPLOAD_MIME_TYPES.has(actualMime)) {
    // Clean up disallowed upload from Drive
    await fetch(`${config.googleApiBaseUrl}/drive/v3/files/${encodeURIComponent(fileId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(6_000),
    }).catch(() => {});
    throw new ApiError(400, 'UNSUPPORTED_MEDIA_TYPE', 'Uploaded file type is not allowed and was removed.');
  }

  const actualSize = Number(meta.size || 0);
  if (!Number.isFinite(actualSize) || actualSize < 0 || actualSize > MAX_DRIVE_FILE_BYTES) {
    throw new ApiError(400, 'INVALID_FILE_SIZE', 'Uploaded file exceeds the 100 MB limit.');
  }

  const row = {
    file_id: meta.id,
    owner: session.user.id,
    name: sanitizeFileName(meta.name),
    mime_type: actualMime,
    size_bytes: Math.floor(actualSize),
  };

  await supabaseRest(config, 'drive_files', {
    method: 'POST',
    accessToken: session.accessToken,
    upsert: true,
    body: row,
  });

  return sendJson(res, 201, {
    fileId: row.file_id,
    ref: `gdrive:${row.file_id}`,
    name: row.name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
  });
}

export async function handleDriveListFiles(req, res, { config, query }) {
  assertDriveConfigured(config);
  const session = await requireAuth(req, res, config);
  const { limit, offset } = validatePagination(query, { defaultLimit: 50, maxLimit: 200 });

  const { data } = await supabaseRest(
    config,
    `drive_files?owner=eq.${encodeURIComponent(session.user.id)}&select=file_id,name,mime_type,size_bytes,created_at&order=created_at.desc&limit=${limit}&offset=${offset}`,
    { accessToken: session.accessToken }
  );

  const items = (Array.isArray(data) ? data : []).map((f) => ({
    fileId: f.file_id,
    ref: `gdrive:${f.file_id}`,
    name: f.name,
    mimeType: f.mime_type,
    sizeBytes: Number(f.size_bytes) || 0,
    createdAt: f.created_at,
  }));
  return sendJson(res, 200, { items });
}

async function resolveAuthorizedDriveOwner(config, session, fileId) {
  // Check ownership via admin lookup so we can find the owner's Drive connection for shared reads.
  const { data: metaRows } = await supabaseRest(
    config,
    `drive_files?file_id=eq.${encodeURIComponent(fileId)}&select=file_id,owner,mime_type,name,size_bytes&limit=1`,
    { useAdminKey: true }
  );
  const fileMeta = Array.isArray(metaRows) ? metaRows[0] : null;
  if (!fileMeta) {
    throw new ApiError(404, 'NOT_FOUND', 'Drive file not found.');
  }

  if (fileMeta.owner === session.user.id) {
    return fileMeta;
  }

  // Not the owner — check RLS-enforced media_grants and circle_posts using the caller's own JWT.
  const ref = `gdrive:${fileId}`;
  const { data: grants } = await supabaseRest(
    config,
    `media_grants?media=eq.${encodeURIComponent(ref)}&select=id&limit=1`,
    { accessToken: session.accessToken }
  );
  if (Array.isArray(grants) && grants.length > 0) {
    return fileMeta;
  }

  const { data: posts } = await supabaseRest(
    config,
    `circle_posts?content=eq.${encodeURIComponent(ref)}&select=id&limit=1`,
    { accessToken: session.accessToken }
  );
  if (Array.isArray(posts) && posts.length > 0) {
    return fileMeta;
  }

  throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to access this file.');
}

export async function handleDriveGetFile(req, res, { config, params }) {
  assertDriveConfigured(config);
  const session = await requireAuth(req, res, config);
  const fileId = assertDriveFileId(params.fileId);

  const fileMeta = await resolveAuthorizedDriveOwner(config, session, fileId);
  const connection = await getDriveConnection(config, fileMeta.owner);
  if (!connection) {
    throw new ApiError(404, 'DRIVE_DISCONNECTED', 'The owner has disconnected Google Drive.');
  }

  const accessToken = await getValidAccessToken(config, connection);
  const headers = { Authorization: `Bearer ${accessToken}` };
  if (typeof req.headers.range === 'string' && /^bytes=\d*-\d*$/.test(req.headers.range.trim())) {
    headers.Range = req.headers.range.trim();
  }

  let driveResp;
  try {
    driveResp = await fetch(
      `${config.googleApiBaseUrl}/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
      {
        headers,
        signal: AbortSignal.timeout(25_000),
      }
    );
  } catch {
    throw new ApiError(502, 'DRIVE_UNREACHABLE', 'Unable to stream file from Google Drive.');
  }

  if (driveResp.status === 404) {
    throw new ApiError(404, 'NOT_FOUND', 'File no longer exists in Google Drive.');
  }
  if (!driveResp.ok && driveResp.status !== 206) {
    throw new ApiError(502, 'DRIVE_STREAM_ERROR', 'Could not download file from Google Drive.');
  }

  res.statusCode = driveResp.status;
  res.setHeader('Content-Type', fileMeta.mime_type || driveResp.headers.get('content-type') || 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Disposition', `inline; filename="${sanitizeFileName(fileMeta.name)}"`);

  const contentLength = driveResp.headers.get('content-length');
  if (contentLength) res.setHeader('Content-Length', contentLength);
  const contentRange = driveResp.headers.get('content-range');
  if (contentRange) res.setHeader('Content-Range', contentRange);

  if (!driveResp.body) {
    res.end();
    return;
  }

  Readable.fromWeb(driveResp.body).pipe(res);
}

export async function handleDriveDeleteFile(req, res, { config, params }) {
  assertDriveConfigured(config);
  const session = await requireAuth(req, res, config);
  const fileId = assertDriveFileId(params.fileId);

  const { data: rows } = await supabaseRest(
    config,
    `drive_files?file_id=eq.${encodeURIComponent(fileId)}&owner=eq.${encodeURIComponent(session.user.id)}&select=file_id&limit=1`,
    { accessToken: session.accessToken }
  );
  if (!Array.isArray(rows) || !rows[0]) {
    throw new ApiError(404, 'NOT_FOUND', 'Drive file not found or not owned by you.');
  }

  const connection = await getDriveConnection(config, session.user.id);
  if (connection) {
    try {
      const accessToken = await getValidAccessToken(config, connection);
      await fetch(`${config.googleApiBaseUrl}/drive/v3/files/${encodeURIComponent(fileId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      // If file was already removed from Drive manually, still remove index record.
    }
  }

  await supabaseRest(
    config,
    `drive_files?file_id=eq.${encodeURIComponent(fileId)}&owner=eq.${encodeURIComponent(session.user.id)}`,
    { method: 'DELETE', accessToken: session.accessToken }
  );

  return sendJson(res, 200, { ok: true, fileId });
}
