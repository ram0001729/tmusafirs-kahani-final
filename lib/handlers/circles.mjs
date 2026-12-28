// Private travel circles handlers with explicit server-side RBAC.
// Fixes the role-resolution bug where member[0].role could misreport a user's permissions.

import { requireAuth } from '../auth.mjs';
import { ApiError, readJsonBody, sendJson } from '../http.mjs';
import { assertSupabaseConfigured, supabaseRest } from '../supabase.mjs';
import {
  ALLOWED_POST_KINDS,
  ALLOWED_ROLES,
  assertSafeMediaUrl,
  assertSafeString,
  assertUuid,
  normalizeEmail,
} from '../validation.mjs';

async function getCircleAccess(config, session, circleId) {
  const { data: circles } = await supabaseRest(
    config,
    `circles?id=eq.${encodeURIComponent(circleId)}&select=id,name,owner,created_at&limit=1`,
    { accessToken: session.accessToken }
  );
  const circle = Array.isArray(circles) ? circles[0] : null;
  if (!circle) {
    throw new ApiError(404, 'NOT_FOUND', 'Circle not found or access denied.');
  }

  const isOwner = circle.owner === session.user.id;
  if (isOwner) {
    return { circle, role: 'owner', isOwner: true };
  }

  const email = session.user.email?.toLowerCase();
  if (!email) throw new ApiError(403, 'FORBIDDEN', 'Access denied.');

  const { data: memberships } = await supabaseRest(
    config,
    `circle_members?circle=eq.${encodeURIComponent(circleId)}&email=eq.${encodeURIComponent(email)}&select=email,role&limit=1`,
    { accessToken: session.accessToken }
  );
  const membership = Array.isArray(memberships) ? memberships[0] : null;
  if (!membership) {
    throw new ApiError(403, 'FORBIDDEN', 'You are not a member of this circle.');
  }
  return { circle, role: membership.role, isOwner: false };
}

export async function handleListCircles(req, res, { config }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);

  const { data } = await supabaseRest(config, 'circles?select=id,name,owner,created_at&order=name.asc', {
    accessToken: session.accessToken,
  });

  return sendJson(res, 200, { items: Array.isArray(data) ? data : [] });
}

export async function handleCreateCircle(req, res, { config }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const body = await readJsonBody(req, 8 * 1024);
  const name = assertSafeString(body.name, 'name', { maxLen: 80, required: true });

  const { data } = await supabaseRest(config, 'circles', {
    method: 'POST',
    accessToken: session.accessToken,
    returnRepresentation: true,
    body: { name, owner: session.user.id },
  });

  const circle = Array.isArray(data) ? data[0] : null;
  return sendJson(res, 201, { item: circle });
}

export async function handleDeleteCircle(req, res, { config, params }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const circleId = assertUuid(params.id, 'circle id');

  const access = await getCircleAccess(config, session, circleId);
  if (!access.isOwner) {
    throw new ApiError(403, 'FORBIDDEN', 'Only the circle owner can delete this circle.');
  }

  await supabaseRest(
    config,
    `circles?id=eq.${encodeURIComponent(circleId)}&owner=eq.${encodeURIComponent(session.user.id)}`,
    { method: 'DELETE', accessToken: session.accessToken }
  );

  return sendJson(res, 200, { ok: true, id: circleId });
}

export async function handleListCircleMembers(req, res, { config, params }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const circleId = assertUuid(params.id, 'circle id');

  const access = await getCircleAccess(config, session, circleId);
  const queryPath = access.isOwner
    ? `circle_members?circle=eq.${encodeURIComponent(circleId)}&select=circle,email,role,created_at&order=created_at.asc`
    : `circle_members?circle=eq.${encodeURIComponent(circleId)}&email=eq.${encodeURIComponent(session.user.email.toLowerCase())}&select=circle,email,role,created_at`;

  const { data } = await supabaseRest(config, queryPath, { accessToken: session.accessToken });
  return sendJson(res, 200, {
    role: access.role,
    items: Array.isArray(data) ? data : [],
  });
}

export async function handleAddCircleMember(req, res, { config, params }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const circleId = assertUuid(params.id, 'circle id');

  const access = await getCircleAccess(config, session, circleId);
  if (!access.isOwner) {
    throw new ApiError(403, 'FORBIDDEN', 'Only the circle owner can invite members.');
  }

  const body = await readJsonBody(req, 8 * 1024);
  const email = normalizeEmail(body.email);
  const role = String(body.role || 'viewer').trim().toLowerCase();
  if (!ALLOWED_ROLES.has(role)) {
    throw new ApiError(400, 'INVALID_ROLE', 'Role must be viewer or contributor.');
  }
  if (session.user.email && email === session.user.email.toLowerCase()) {
    throw new ApiError(400, 'SELF_INVITE', 'You already own this circle.');
  }

  const { data } = await supabaseRest(config, 'circle_members', {
    method: 'POST',
    accessToken: session.accessToken,
    returnRepresentation: true,
    body: { circle: circleId, email, role },
  });

  return sendJson(res, 201, { item: Array.isArray(data) ? data[0] : { circle: circleId, email, role } });
}

export async function handleUpdateCircleMember(req, res, { config, params }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const circleId = assertUuid(params.id, 'circle id');

  const access = await getCircleAccess(config, session, circleId);
  if (!access.isOwner) {
    throw new ApiError(403, 'FORBIDDEN', 'Only the circle owner can change member roles.');
  }

  const body = await readJsonBody(req, 8 * 1024);
  const email = normalizeEmail(body.email);
  const role = String(body.role || '').trim().toLowerCase();
  if (!ALLOWED_ROLES.has(role)) {
    throw new ApiError(400, 'INVALID_ROLE', 'Role must be viewer or contributor.');
  }

  const { data } = await supabaseRest(
    config,
    `circle_members?circle=eq.${encodeURIComponent(circleId)}&email=eq.${encodeURIComponent(email)}`,
    {
      method: 'PATCH',
      accessToken: session.accessToken,
      returnRepresentation: true,
      body: { role },
    }
  );
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) throw new ApiError(404, 'NOT_FOUND', 'Member not found.');
  return sendJson(res, 200, { item: row });
}

export async function handleRemoveCircleMember(req, res, { config, params, query }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const circleId = assertUuid(params.id, 'circle id');
  const email = normalizeEmail(query.get('email'));

  const access = await getCircleAccess(config, session, circleId);
  const isSelf = session.user.email && email === session.user.email.toLowerCase();
  if (!access.isOwner && !isSelf) {
    throw new ApiError(403, 'FORBIDDEN', 'Only the circle owner can remove other members.');
  }

  await supabaseRest(
    config,
    `circle_members?circle=eq.${encodeURIComponent(circleId)}&email=eq.${encodeURIComponent(email)}`,
    { method: 'DELETE', accessToken: session.accessToken }
  );

  return sendJson(res, 200, { ok: true, email });
}

export async function handleListCirclePosts(req, res, { config, params }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const circleId = assertUuid(params.id, 'circle id');

  await getCircleAccess(config, session, circleId);
  const { data } = await supabaseRest(
    config,
    `circle_posts?circle=eq.${encodeURIComponent(circleId)}&select=id,kind,author,source,created_at&order=created_at.desc`,
    { accessToken: session.accessToken }
  );
  return sendJson(res, 200, { items: Array.isArray(data) ? data : [] });
}

export async function handleCreateCirclePost(req, res, { config, params }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const circleId = assertUuid(params.id, 'circle id');

  const access = await getCircleAccess(config, session, circleId);
  if (access.role !== 'owner' && access.role !== 'contributor') {
    throw new ApiError(403, 'FORBIDDEN', 'Viewers cannot post to this circle.');
  }

  const body = await readJsonBody(req, config.maxBodyBytes);
  const source = assertUuid(body.source, 'source id');
  const kind = String(body.kind || '').trim().toLowerCase();
  if (!ALLOWED_POST_KINDS.has(kind)) {
    throw new ApiError(400, 'INVALID_KIND', 'Post kind must be photo, video, or voice.');
  }
  const content = assertSafeMediaUrl(body.content, kind, 'content');

  const { data } = await supabaseRest(config, 'circle_posts', {
    method: 'POST',
    accessToken: session.accessToken,
    returnRepresentation: true,
    body: {
      circle: circleId,
      source,
      author: session.user.id,
      kind,
      content,
    },
  });
  const row = Array.isArray(data) ? data[0] : null;
  const { content: _omitted, ...meta } = row || {};
  return sendJson(res, 201, { item: meta });
}

export async function handleGetCirclePost(req, res, { config, params }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const postId = assertUuid(params.postId, 'post id');

  const { data } = await supabaseRest(
    config,
    `circle_posts?id=eq.${encodeURIComponent(postId)}&select=id,circle,kind,author,content,created_at&limit=1`,
    { accessToken: session.accessToken }
  );
  const post = Array.isArray(data) ? data[0] : null;
  if (!post) throw new ApiError(404, 'NOT_FOUND', 'Post not found or access denied.');
  await getCircleAccess(config, session, post.circle);

  return sendJson(res, 200, { item: post });
}

export async function handleDeleteCirclePost(req, res, { config, params }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const postId = assertUuid(params.postId, 'post id');

  const { data: rows } = await supabaseRest(
    config,
    `circle_posts?id=eq.${encodeURIComponent(postId)}&select=id,circle,author&limit=1`,
    { accessToken: session.accessToken }
  );
  const post = Array.isArray(rows) ? rows[0] : null;
  if (!post) throw new ApiError(404, 'NOT_FOUND', 'Post not found.');

  const access = await getCircleAccess(config, session, post.circle);
  if (!access.isOwner && post.author !== session.user.id) {
    throw new ApiError(403, 'FORBIDDEN', 'Only the post author or circle owner can delete this post.');
  }

  await supabaseRest(config, `circle_posts?id=eq.${encodeURIComponent(postId)}`, {
    method: 'DELETE',
    accessToken: session.accessToken,
  });

  return sendJson(res, 200, { ok: true, id: postId });
}

export async function handleLookupVoicePost(req, res, { config, params }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const sourceId = assertUuid(params.sourceId, 'source id');

  const { data } = await supabaseRest(
    config,
    `circle_posts?source=eq.${encodeURIComponent(sourceId)}&kind=eq.voice&select=id,circle,content,created_at&order=created_at.desc&limit=1`,
    { accessToken: session.accessToken }
  );
  const post = Array.isArray(data) ? data[0] : null;
  if (!post) {
    throw new ApiError(404, 'NOT_FOUND', 'Voice note not found or access denied.');
  }
  return sendJson(res, 200, { item: { id: post.id, content: post.content } });
}
