// Minimal, zero-dependency Supabase Auth / PostgREST / Storage client.
// Enforces timeouts, safe error mapping, and strict separation between anon/user and admin keys.

import { ApiError } from './http.mjs';
import { localAuthRequest, localRest } from './local-db.mjs';

const DEFAULT_TIMEOUT_MS = 12_000;

export function assertSupabaseConfigured(config) {
  if (!config.isConfigured) {
    throw new ApiError(
      503,
      'BACKEND_NOT_CONFIGURED',
      'Cloud backend is not configured. Set SUPABASE_URL and SUPABASE_ANON_KEY in your environment variables.'
    );
  }
}

async function parseResponseBody(resp) {
  const text = await resp.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function mapSupabaseError(status, payload, fallbackMessage) {
  const rawCode = typeof payload === 'object' && payload ? payload.code || payload.error_code || '' : '';
  const rawMsg =
    typeof payload === 'object' && payload
      ? payload.msg || payload.error_description || payload.message || payload.error || ''
      : '';

  if (status === 401 || rawCode === 'invalid_credentials' || rawCode === 'bad_jwt') {
    return new ApiError(401, 'UNAUTHORIZED', rawMsg && /invalid login/i.test(rawMsg) ? 'Invalid email or password.' : 'Authentication required. Please sign in again.');
  }
  if (status === 403 || rawCode === '42501') {
    return new ApiError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
  }
  if (status === 404) {
    return new ApiError(404, 'NOT_FOUND', 'The requested resource was not found.');
  }
  if (status === 409 || rawCode === '23505') {
    return new ApiError(409, 'CONFLICT', 'This record already exists.');
  }
  if (status === 422 || rawCode === 'user_already_exists') {
    return new ApiError(409, 'USER_EXISTS', 'An account with this email already exists.');
  }
  if (status === 429 || rawCode === 'over_email_send_rate_limit' || rawCode === 'over_request_rate_limit') {
    return new ApiError(429, 'RATE_LIMITED', 'Too many requests. Please wait a moment and try again.');
  }
  if (rawCode === 'email_not_confirmed') {
    return new ApiError(403, 'EMAIL_NOT_CONFIRMED', 'Please verify your email address before signing in.');
  }
  if (rawCode === '23514' || rawCode === '22P02') {
    return new ApiError(400, 'INVALID_INPUT', 'One or more fields contain invalid values.');
  }
  if (status >= 400 && status < 500) {
    return new ApiError(status, 'BAD_REQUEST', fallbackMessage || 'Request could not be processed.');
  }
  return new ApiError(502, 'UPSTREAM_ERROR', fallbackMessage || 'Cloud service is temporarily unavailable.');
}

export async function supabaseFetch(config, path, options = {}) {
  assertSupabaseConfigured(config);
  if (config.dbMode === 'local-sqlite' && path === '/auth/v1/health') {
    const data = await localAuthRequest(config, '/health', options);
    return { ok: true, status: 200, data, headers: new Headers() };
  }
  const {
    method = 'GET',
    accessToken = null,
    useAdminKey = false,
    body = undefined,
    headers = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options;

  if (useAdminKey && !config.supabaseServiceRoleKey) {
    throw new ApiError(
      503,
      'ADMIN_KEY_MISSING',
      'This operation requires SUPABASE_SERVICE_ROLE_KEY to be configured on the server.'
    );
  }

  const apiKey = useAdminKey ? config.supabaseServiceRoleKey : config.supabaseAnonKey;
  const bearer = useAdminKey ? config.supabaseServiceRoleKey : accessToken || config.supabaseAnonKey;

  const reqHeaders = {
    apikey: apiKey,
    Authorization: `Bearer ${bearer}`,
    Accept: 'application/json',
    ...headers,
  };

  let serializedBody;
  if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
    serializedBody = JSON.stringify(body);
  }

  let resp;
  try {
    resp = await fetch(`${config.supabaseUrl}${path}`, {
      method,
      headers: reqHeaders,
      body: serializedBody,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new ApiError(504, 'UPSTREAM_TIMEOUT', 'Cloud service timed out. Please try again.');
    }
    throw new ApiError(502, 'UPSTREAM_UNREACHABLE', 'Unable to reach cloud service.');
  }

  const data = await parseResponseBody(resp);
  return { ok: resp.ok, status: resp.status, data, headers: resp.headers };
}

export async function supabaseAuthRequest(config, path, options = {}) {
  if (config.dbMode === 'local-sqlite') {
    return localAuthRequest(config, path, options);
  }
  const res = await supabaseFetch(config, `/auth/v1${path}`, options);
  if (!res.ok) {
    throw mapSupabaseError(res.status, res.data, options.fallbackMessage);
  }
  return res.data;
}

export async function supabaseRest(config, tablePath, options = {}) {
  if (config.dbMode === 'local-sqlite') {
    return localRest(config, tablePath, options);
  }
  const preferParts = [];
  if (options.returnRepresentation) preferParts.push('return=representation');
  if (options.upsert) preferParts.push('resolution=merge-duplicates');
  if (options.countExact) preferParts.push('count=exact');

  const headers = { ...(options.headers || {}) };
  if (preferParts.length) headers.Prefer = preferParts.join(',');

  const res = await supabaseFetch(config, `/rest/v1/${tablePath}`, {
    method: options.method || 'GET',
    accessToken: options.accessToken,
    useAdminKey: options.useAdminKey,
    body: options.body,
    headers,
    timeoutMs: options.timeoutMs,
  });

  if (!res.ok) {
    throw mapSupabaseError(res.status, res.data, options.fallbackMessage);
  }
  return { data: res.data, headers: res.headers };
}

export async function supabaseStorage(config, path, options = {}) {
  const res = await supabaseFetch(config, `/storage/v1${path}`, {
    method: options.method || 'POST',
    accessToken: options.accessToken,
    useAdminKey: options.useAdminKey,
    body: options.body,
    headers: options.headers,
    timeoutMs: options.timeoutMs,
  });
  if (!res.ok) {
    throw mapSupabaseError(res.status, res.data, options.fallbackMessage || 'Storage operation failed.');
  }
  return res.data;
}

export function extractPublicUser(supabaseUser) {
  if (!supabaseUser || !supabaseUser.id) return null;
  // Strictly rely on server-controlled confirmation timestamps — never user_metadata.
  const emailVerified = Boolean(supabaseUser.email_confirmed_at || supabaseUser.confirmed_at);
  return {
    id: supabaseUser.id,
    email: supabaseUser.email ? String(supabaseUser.email).toLowerCase() : null,
    emailVerified,
    provider: supabaseUser.app_metadata?.provider || 'email',
    createdAt: supabaseUser.created_at || null,
  };
}
