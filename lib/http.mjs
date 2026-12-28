// HTTP utilities: safe errors, security headers, cookies, CSRF checks,
// bounded JSON body parsing, and open-redirect protection.

import { randomUUID } from 'node:crypto';
import { getAllowedOrigins, getRequestOrigin } from './config.mjs';

export class ApiError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function applySecurityHeaders(res, requestId = null) {
  if (requestId) res.setHeader('X-Request-Id', requestId);
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
}

export function getOrCreateRequestId(req) {
  const existing = req.headers['x-request-id'];
  if (typeof existing === 'string' && /^[a-zA-Z0-9._-]{8,64}$/.test(existing)) {
    return existing;
  }
  return randomUUID();
}

export function sendJson(res, status, payload, extraHeaders = {}) {
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v);
  }
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

export function sendEmpty(res, status = 204) {
  res.statusCode = status;
  res.end();
}

export function sendRedirect(res, location, status = 302) {
  res.statusCode = status;
  res.setHeader('Location', location);
  res.end();
}

export function sendError(res, err, requestId) {
  const isApi = err instanceof ApiError;
  const status = isApi ? err.status : 500;
  const code = isApi ? err.code : 'INTERNAL_ERROR';
  const message = isApi ? err.message : 'An unexpected server error occurred.';

  if (!isApi) {
    // Structured server log without secrets or request bodies.
    console.error(
      JSON.stringify({
        level: 'error',
        requestId,
        code,
        message: err?.message || String(err),
        timestamp: new Date().toISOString(),
      })
    );
  }

  const body = {
    error: {
      code,
      message,
      requestId,
      ...(isApi && err.details ? { details: err.details } : {}),
    },
  };
  sendJson(res, status, body);
}

export function parseCookies(cookieHeader) {
  const result = Object.create(null);
  if (!cookieHeader || typeof cookieHeader !== 'string') return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

export function serializeCookie(name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(options.maxAge)}`);
  if (options.path) parts.push(`Path=${options.path}`);
  if (options.domain) parts.push(`Domain=${options.domain}`);
  if (options.httpOnly) parts.push('HttpOnly');
  if (options.secure) parts.push('Secure');
  if (options.sameSite) parts.push(`SameSite=${options.sameSite}`);
  return parts.join('; ');
}

export function appendSetCookie(res, cookieStr) {
  const prev = res.getHeader('Set-Cookie');
  if (!prev) {
    res.setHeader('Set-Cookie', [cookieStr]);
  } else if (Array.isArray(prev)) {
    res.setHeader('Set-Cookie', [...prev, cookieStr]);
  } else {
    res.setHeader('Set-Cookie', [String(prev), cookieStr]);
  }
}

export async function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
  // Support pre-parsed bodies if a host platform already consumed the stream.
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      const size = Buffer.byteLength(JSON.stringify(req.body));
      if (size > maxBytes) {
        throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds maximum allowed size.');
      }
      return req.body;
    }
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body);
    if (Buffer.byteLength(raw) > maxBytes) {
      throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds maximum allowed size.');
    }
    if (!raw.trim()) return {};
    try {
      const parsed = JSON.parse(raw);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ApiError(400, 'INVALID_JSON', 'Request body must be a JSON object.');
      }
      return parsed;
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError(400, 'INVALID_JSON', 'Malformed JSON request body.');
    }
  }

  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (contentType && !contentType.includes('application/json')) {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected Content-Type: application/json.');
  }

  const contentLength = Number.parseInt(String(req.headers['content-length'] || ''), 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds maximum allowed size.');
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds maximum allowed size.');
    }
    chunks.push(buf);
  }

  if (total === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ApiError(400, 'INVALID_JSON', 'Request body must be a JSON object.');
    }
    return parsed;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw new ApiError(400, 'INVALID_JSON', 'Malformed JSON request body.');
  }
}

export function enforceCsrf(req, config) {
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;

  // Authorization: Bearer requests are not sent automatically by browsers (immune to classic cookie CSRF).
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && /^Bearer\s+.+/i.test(authHeader)) {
    return;
  }

  const allowed = getAllowedOrigins(req, config);
  const originHeader = req.headers.origin;
  const refererHeader = req.headers.referer;
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();

  if (secFetchSite === 'cross-site') {
    throw new ApiError(403, 'CSRF_REJECTED', 'Cross-site request rejected.');
  }

  if (originHeader) {
    let origin;
    try {
      origin = new URL(originHeader).origin;
    } catch {
      throw new ApiError(403, 'CSRF_REJECTED', 'Invalid Origin header.');
    }
    if (!allowed.has(origin)) {
      throw new ApiError(403, 'CSRF_REJECTED', 'Untrusted request origin.');
    }
    return;
  }

  if (refererHeader) {
    let refOrigin;
    try {
      refOrigin = new URL(refererHeader).origin;
    } catch {
      throw new ApiError(403, 'CSRF_REJECTED', 'Invalid Referer header.');
    }
    if (!allowed.has(refOrigin)) {
      throw new ApiError(403, 'CSRF_REJECTED', 'Untrusted request referer.');
    }
    return;
  }

  // Require explicit custom header when neither Origin nor Referer is present.
  const requestedWith = String(req.headers['x-requested-with'] || '').toLowerCase();
  if (requestedWith !== 'musafir' && requestedWith !== 'xmlhttprequest') {
    throw new ApiError(403, 'CSRF_REJECTED', 'Missing Origin or X-Requested-With header.');
  }
}

export function sanitizeRedirectPath(raw, fallback = '/') {
  if (!raw || typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  // Only allow safe same-origin relative paths (prevents open redirects & protocol-relative //evil.com).
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return fallback;
  }
  try {
    const u = new URL(trimmed, 'http://localhost');
    if (u.origin !== 'http://localhost') return fallback;
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return fallback;
  }
}

export function buildAbsoluteUrl(req, config, relativePath = '/') {
  const origin = config.appOrigin || getRequestOrigin(req, config) || 'http://localhost:3000';
  const safePath = sanitizeRedirectPath(relativePath, '/');
  return `${origin}${safePath}`;
}
