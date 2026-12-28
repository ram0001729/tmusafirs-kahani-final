// Private friend-only media grant handlers with strict owner/recipient authorization.

import { requireAuth } from '../auth.mjs';
import { ApiError, readJsonBody, sendJson } from '../http.mjs';
import { assertSupabaseConfigured, supabaseRest } from '../supabase.mjs';
import { assertSafeMediaUrl, assertUuid, normalizeEmail } from '../validation.mjs';

const GRANT_META_FIELDS = 'id,owner,source,recipient,created_at';

export async function handleListGrants(req, res, { config, query }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);

  const filters = [`select=${GRANT_META_FIELDS}`, 'order=created_at.desc'];
  const sourceParam = query.get('source');
  if (sourceParam) {
    const sourceId = assertUuid(sourceParam, 'source id');
    filters.push(`owner=eq.${encodeURIComponent(session.user.id)}`);
    filters.push(`source=eq.${encodeURIComponent(sourceId)}`);
  }

  const { data } = await supabaseRest(config, `media_grants?${filters.join('&')}`, {
    accessToken: session.accessToken,
  });

  return sendJson(res, 200, { items: Array.isArray(data) ? data : [] });
}

export async function handleCreateGrant(req, res, { config }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const body = await readJsonBody(req, config.maxBodyBytes);

  const source = assertUuid(body.source, 'source id');
  const recipient = normalizeEmail(body.recipient, 'recipient email');
  if (session.user.email && recipient === session.user.email.toLowerCase()) {
    throw new ApiError(400, 'SELF_SHARE', 'You already own this media.');
  }

  const cloudMemory = body.cloud_memory ? assertUuid(body.cloud_memory, 'cloud_memory') : null;
  if (cloudMemory) {
    const { data: memRows } = await supabaseRest(
      config,
      `memories?id=eq.${encodeURIComponent(cloudMemory)}&owner=eq.${encodeURIComponent(session.user.id)}&select=id&limit=1`,
      { accessToken: session.accessToken }
    );
    if (!Array.isArray(memRows) || !memRows[0]) {
      throw new ApiError(403, 'FORBIDDEN', 'Referenced cloud memory does not belong to you.');
    }
  }

  const media = assertSafeMediaUrl(body.media, 'any', 'media');
  if (!/^(data:(image|video)\/|https:\/\/|storage:|gdrive:)/i.test(media)) {
    throw new ApiError(400, 'INVALID_MEDIA', 'Only photo or video media can be shared via grants.');
  }

  const { data } = await supabaseRest(config, 'media_grants', {
    method: 'POST',
    accessToken: session.accessToken,
    returnRepresentation: true,
    body: {
      owner: session.user.id,
      source,
      cloud_memory: cloudMemory,
      recipient,
      media,
    },
  });

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) throw new ApiError(500, 'CREATE_FAILED', 'Could not create share grant.');
  const { media: _omitted, ...meta } = row;
  return sendJson(res, 201, { item: meta });
}

export async function handleGetGrant(req, res, { config, params, query }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const id = assertUuid(params.id, 'grant id');
  const metaOnly = query.get('meta') === '1' || query.get('check') === '1';

  const select = metaOnly ? 'id' : 'id,owner,recipient,media,created_at';
  const { data } = await supabaseRest(
    config,
    `media_grants?id=eq.${encodeURIComponent(id)}&select=${select}&limit=1`,
    { accessToken: session.accessToken }
  );

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new ApiError(404, 'NOT_FOUND', 'Access unavailable or revoked.');
  }

  // Defense-in-depth server-side authorization check in addition to Postgres RLS.
  if (!metaOnly) {
    const isOwner = row.owner === session.user.id;
    const isRecipient =
      session.user.emailVerified &&
      session.user.email &&
      row.recipient === session.user.email.toLowerCase();
    if (!isOwner && !isRecipient) {
      throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to view this shared media.');
    }
  }

  return sendJson(res, 200, { item: row });
}

export async function handleDeleteGrant(req, res, { config, params }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const id = assertUuid(params.id, 'grant id');

  const { data } = await supabaseRest(
    config,
    `media_grants?id=eq.${encodeURIComponent(id)}&owner=eq.${encodeURIComponent(session.user.id)}&select=id`,
    {
      method: 'DELETE',
      accessToken: session.accessToken,
      returnRepresentation: true,
    }
  );

  const deleted = Array.isArray(data) ? data[0] : null;
  if (!deleted) {
    throw new ApiError(404, 'NOT_FOUND', 'Grant not found or not owned by you.');
  }
  return sendJson(res, 200, { ok: true, id: deleted.id });
}
