// Authenticated CRUD, Resend email delivery, and friend listen-only view
// handlers for persisted Invite & Access Control records.

import { randomUUID } from 'node:crypto';
import { requireAuth } from '../auth.mjs';
import { sendInviteEmail } from '../email.mjs';
import { ApiError, buildAbsoluteUrl, readJsonBody, sendJson } from '../http.mjs';
import { assertSupabaseConfigured, supabaseRest } from '../supabase.mjs';
import { assertSafeString, assertUuid, normalizeEmail } from '../validation.mjs';

const ALLOWED_SCOPES = new Set(['all', 'trips', 'media']);

function mapInviteRow(row) {
  return {
    id: row.id,
    owner: row.owner,
    email: row.email,
    displayName: row.display_name || '',
    scope: row.scope || 'all',
    trips: Array.isArray(row.trips) ? row.trips : [],
    mediaIds: Array.isArray(row.media_ids) ? row.media_ids : [],
    message: row.message || '',
    permission: row.permission || 'listen-only',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    cloudSynced: true,
  };
}

function formatScopeLabel(invite) {
  if (invite.scope === 'all') return 'All trips & memories';
  if (invite.scope === 'trips') {
    const n = (invite.trips || []).length;
    return `${n} trip${n === 1 ? '' : 's'}`;
  }
  const n = (invite.mediaIds || []).length;
  return `${n} photo${n === 1 ? '' : 's'}/video${n === 1 ? '' : 's'}`;
}

export async function handleListInvites(req, res, { config }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);

  const { data } = await supabaseRest(
    config,
    `invites?owner=eq.${encodeURIComponent(session.user.id)}&order=updated_at.desc`,
    { accessToken: session.accessToken }
  );
  const rows = Array.isArray(data) ? data : [];
  return sendJson(res, 200, { items: rows.map(mapInviteRow) });
}

export async function handleUpsertInvite(req, res, { config }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const body = await readJsonBody(req, 32 * 1024);

  const email = normalizeEmail(body.email, "friend's email");
  if (session.user.email && email === session.user.email.toLowerCase()) {
    throw new ApiError(400, 'SELF_INVITE', 'You already own this journal.');
  }

  const displayName = assertSafeString(body.displayName, 'displayName', { maxLen: 80, defaultVal: '' });
  const scope = String(body.scope || 'all').trim().toLowerCase();
  if (!ALLOWED_SCOPES.has(scope)) {
    throw new ApiError(400, 'INVALID_SCOPE', 'Scope must be all, trips, or media.');
  }

  const trips = Array.isArray(body.trips)
    ? [...new Set(body.trips.map((t) => String(t).trim()).filter((t) => t && t.length <= 120))].slice(0, 100)
    : [];
  const mediaIds = Array.isArray(body.mediaIds)
    ? [...new Set(body.mediaIds.map((id) => assertUuid(id, 'media id')))].slice(0, 200)
    : [];
  const message = assertSafeString(body.message, 'message', { maxLen: 500, defaultVal: '' });

  if (scope === 'trips' && trips.length === 0) {
    throw new ApiError(400, 'EMPTY_SCOPE', 'Select at least one trip to share.');
  }
  if (scope === 'media' && mediaIds.length === 0) {
    throw new ApiError(400, 'EMPTY_SCOPE', 'Select at least one photo or video to share.');
  }

  const { data } = await supabaseRest(config, 'invites', {
    method: 'POST',
    accessToken: session.accessToken,
    upsert: true,
    returnRepresentation: true,
    body: {
      id: body.id ? assertUuid(body.id, 'invite id') : randomUUID(),
      owner: session.user.id,
      email,
      display_name: displayName,
      scope,
      trips,
      media_ids: mediaIds,
      message,
      permission: 'listen-only',
    },
  });

  const row = Array.isArray(data) ? data[0] : null;
  const item = row ? mapInviteRow(row) : null;

  let emailResult = { sent: false, reason: 'EMAIL_NOT_CONFIGURED' };
  if (item && body.sendEmail !== false && config.emailEnabled) {
    const inviteUrl = buildAbsoluteUrl(req, config, `/?shared=${encodeURIComponent(item.id)}`);
    emailResult = await sendInviteEmail(config, {
      to: item.email,
      displayName: item.displayName,
      ownerEmail: session.user.email,
      scopeLabel: formatScopeLabel(item),
      message: item.message,
      inviteUrl,
    });
  }

  return sendJson(res, 201, { item, emailDelivery: emailResult });
}

export async function handleResendInviteEmail(req, res, { config, params }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const id = assertUuid(params.id, 'invite id');

  const { data } = await supabaseRest(
    config,
    `invites?id=eq.${encodeURIComponent(id)}&owner=eq.${encodeURIComponent(session.user.id)}&limit=1`,
    { accessToken: session.accessToken }
  );
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new ApiError(404, 'NOT_FOUND', 'Invite not found.');
  }
  const item = mapInviteRow(row);
  const inviteUrl = buildAbsoluteUrl(req, config, `/?shared=${encodeURIComponent(item.id)}`);
  const emailResult = await sendInviteEmail(config, {
    to: item.email,
    displayName: item.displayName,
    ownerEmail: session.user.email,
    scopeLabel: formatScopeLabel(item),
    message: item.message,
    inviteUrl,
  });

  return sendJson(res, 200, { ok: true, inviteUrl, emailDelivery: emailResult });
}

// Dedicated friend listen-only view endpoint (supports /?shared=<inviteId>).
// Strictly enforces that caller is either the invite owner OR the invited email.
export async function handleViewInvite(req, res, { config, params }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const id = assertUuid(params.id, 'invite id');

  const { data: inviteRows } = await supabaseRest(
    config,
    `invites?id=eq.${encodeURIComponent(id)}&limit=1`,
    { accessToken: session.accessToken }
  );
  const row = Array.isArray(inviteRows) ? inviteRows[0] : null;
  if (!row) {
    throw new ApiError(404, 'NOT_FOUND', 'This invite link is unavailable or has been revoked.');
  }

  const isOwner = row.owner === session.user.id;
  const isInvitedEmail =
    session.user.email && row.email === session.user.email.toLowerCase();
  if (!isOwner && !isInvitedEmail) {
    throw new ApiError(403, 'FORBIDDEN', 'Sign in with the invited email address to open these memories.');
  }

  // Fetch owner's memories with admin key (only after strict authorization above)
  const { data: memRows } = await supabaseRest(
    config,
    `memories?owner=eq.${encodeURIComponent(row.owner)}&limit=200`,
    { useAdminKey: true }
  );

  const invite = mapInviteRow(row);
  const tripSet = new Set(invite.trips || []);
  const idSet = new Set(invite.mediaIds || []);
  const today = new Date().toISOString().slice(0, 10);

  const memories = (Array.isArray(memRows) ? memRows : [])
    .map((m) => ({
      ...(m.entry && typeof m.entry === 'object' ? m.entry : {}),
      id: m.id,
      owner: m.owner,
    }))
    .filter((m) => {
      if (m.sealed || (m.unlock && m.unlock > today)) return false;
      if (invite.scope === 'all') return true;
      if (invite.scope === 'trips') return tripSet.has(m.trip || 'Journal');
      if (invite.scope === 'media') return idSet.has(m.id);
      return false;
    });

  return sendJson(res, 200, {
    invite: {
      id: invite.id,
      displayName: invite.displayName,
      email: invite.email,
      scope: invite.scope,
      scopeLabel: formatScopeLabel(invite),
      message: invite.message,
      permission: 'listen-only',
    },
    items: memories,
  });
}

export async function handleDeleteInvite(req, res, { config, params }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const id = assertUuid(params.id, 'invite id');

  const { data } = await supabaseRest(
    config,
    `invites?id=eq.${encodeURIComponent(id)}&owner=eq.${encodeURIComponent(session.user.id)}&select=id`,
    {
      method: 'DELETE',
      accessToken: session.accessToken,
      returnRepresentation: true,
    }
  );
  const deleted = Array.isArray(data) ? data[0] : null;
  if (!deleted) {
    throw new ApiError(404, 'NOT_FOUND', 'Invite not found.');
  }
  return sendJson(res, 200, { ok: true, id: deleted.id });
}
