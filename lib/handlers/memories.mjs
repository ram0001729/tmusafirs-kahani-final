// Authenticated CRUD handlers for travel memories with optimistic concurrency.

import { randomUUID } from 'node:crypto';
import { requireAuth } from '../auth.mjs';
import { ApiError, readJsonBody, sendJson } from '../http.mjs';
import { assertSupabaseConfigured, supabaseRest } from '../supabase.mjs';
import {
  assertUuid,
  validateMemoryEntry,
  validatePagination,
} from '../validation.mjs';

function mapMemoryRow(row) {
  return {
    ...(row.entry && typeof row.entry === 'object' ? row.entry : {}),
    id: row.id,
    owner: row.owner,
    revision: row.revision,
    updatedAt: row.updated_at,
  };
}

export async function handleListMemories(req, res, { config, query }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const { limit, offset } = validatePagination(query, { defaultLimit: 100, maxLimit: 200 });

  const path =
    `memories?owner=eq.${encodeURIComponent(session.user.id)}` +
    `&select=id,owner,entry,revision,created_at,updated_at` +
    `&order=updated_at.desc&limit=${limit}&offset=${offset}`;

  const { data, headers } = await supabaseRest(config, path, {
    accessToken: session.accessToken,
    countExact: true,
  });

  const rows = Array.isArray(data) ? data : [];
  const contentRange = headers?.get('content-range') || '';
  const totalMatch = contentRange.match(/\/(\d+)$/);
  const total = totalMatch ? Number.parseInt(totalMatch[1], 10) : rows.length;

  return sendJson(res, 200, {
    items: rows.map(mapMemoryRow),
    pagination: {
      limit,
      offset,
      total,
      hasMore: offset + rows.length < total,
    },
  });
}

export async function handleGetMemory(req, res, { config, params }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const id = assertUuid(params.id, 'memory id');

  const { data } = await supabaseRest(
    config,
    `memories?id=eq.${encodeURIComponent(id)}&owner=eq.${encodeURIComponent(session.user.id)}&select=id,owner,entry,revision,created_at,updated_at&limit=1`,
    { accessToken: session.accessToken }
  );

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) throw new ApiError(404, 'NOT_FOUND', 'Memory not found.');
  return sendJson(res, 200, { item: mapMemoryRow(row) });
}

export async function handleUpsertMemory(req, res, { config, params }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const body = await readJsonBody(req, config.maxBodyBytes);

  const rawId = params?.id || body.id || randomUUID();
  const id = assertUuid(rawId, 'memory id');
  const expectedRevision = body.expectedRevision || body.revision || null;
  const rawEntry = body.entry && typeof body.entry === 'object' ? body.entry : body;
  const entry = validateMemoryEntry(rawEntry);
  const newRevision = randomUUID();

  // Check if record already exists to enforce ownership & optimistic concurrency.
  const { data: existingRows } = await supabaseRest(
    config,
    `memories?id=eq.${encodeURIComponent(id)}&select=id,owner,revision&limit=1`,
    { accessToken: session.accessToken }
  );
  const existing = Array.isArray(existingRows) ? existingRows[0] : null;

  if (existing) {
    if (existing.owner !== session.user.id) {
      throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to edit this memory.');
    }
    if (expectedRevision && existing.revision && expectedRevision !== existing.revision) {
      throw new ApiError(
        409,
        'REVISION_CONFLICT',
        'This memory was modified on another device or tab. Sync and try again.'
      );
    }

    const revisionFilter = expectedRevision
      ? `&revision=eq.${encodeURIComponent(expectedRevision)}`
      : '';
    const { data: updated } = await supabaseRest(
      config,
      `memories?id=eq.${encodeURIComponent(id)}&owner=eq.${encodeURIComponent(session.user.id)}${revisionFilter}`,
      {
        method: 'PATCH',
        accessToken: session.accessToken,
        returnRepresentation: true,
        body: { entry, revision: newRevision },
      }
    );
    const row = Array.isArray(updated) ? updated[0] : null;
    if (!row) {
      if (expectedRevision) {
        throw new ApiError(
          409,
          'REVISION_CONFLICT',
          'This memory was modified on another device or tab. Sync and try again.'
        );
      }
      throw new ApiError(404, 'NOT_FOUND', 'Memory not found.');
    }
    return sendJson(res, 200, { item: mapMemoryRow(row) });
  }

  const { data: created } = await supabaseRest(config, 'memories', {
    method: 'POST',
    accessToken: session.accessToken,
    returnRepresentation: true,
    body: {
      id,
      owner: session.user.id,
      entry,
      revision: newRevision,
    },
  });

  const row = Array.isArray(created) ? created[0] : null;
  return sendJson(res, 201, { item: row ? mapMemoryRow(row) : { ...entry, id, owner: session.user.id, revision: newRevision } });
}

export async function handleDeleteMemory(req, res, { config, params }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const id = assertUuid(params.id, 'memory id');

  const { data } = await supabaseRest(
    config,
    `memories?id=eq.${encodeURIComponent(id)}&owner=eq.${encodeURIComponent(session.user.id)}&select=id`,
    {
      method: 'DELETE',
      accessToken: session.accessToken,
      returnRepresentation: true,
    }
  );

  const deleted = Array.isArray(data) ? data[0] : null;
  if (!deleted) throw new ApiError(404, 'NOT_FOUND', 'Memory not found.');
  return sendJson(res, 200, { ok: true, id: deleted.id });
}
