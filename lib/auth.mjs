// Session cookie management, PKCE state cookies, and JWT verification with
// transparent access-token refresh via HttpOnly refresh cookie.

import { randomBytes, createHash } from 'node:crypto';
import { isSecureRequest } from './config.mjs';
import { ApiError, appendSetCookie, parseCookies, serializeCookie } from './http.mjs';
import { extractPublicUser, supabaseAuthRequest } from './supabase.mjs';

export const ACCESS_COOKIE = 'musafir_at';
export const REFRESH_COOKIE = 'musafir_rt';
export const OAUTH_VERIFIER_COOKIE = 'musafir_pkce_v';
export const OAUTH_STATE_COOKIE = 'musafir_oauth_s';
export const OAUTH_NEXT_COOKIE = 'musafir_oauth_next';

const REFRESH_COOKIE_MAX_AGE = 60 * 60 * 24 * 30; // 30 days
const OAUTH_COOKIE_MAX_AGE = 60 * 10; // 10 minutes

export function setSessionCookies(req, res, config, session) {
  const secure = isSecureRequest(req, config);
  const expiresIn = Math.max(60, Math.min(Number(session.expires_in) || 3600, 60 * 60 * 24));

  appendSetCookie(
    res,
    serializeCookie(ACCESS_COOKIE, session.access_token, {
      httpOnly: true,
      secure,
      sameSite: 'Lax',
      path: '/',
      maxAge: expiresIn,
    })
  );

  if (session.refresh_token) {
    appendSetCookie(
      res,
      serializeCookie(REFRESH_COOKIE, session.refresh_token, {
        httpOnly: true,
        secure,
        sameSite: 'Lax',
        path: '/',
        maxAge: REFRESH_COOKIE_MAX_AGE,
      })
    );
  }
}

export function clearSessionCookies(req, res, config) {
  const secure = isSecureRequest(req, config);
  for (const name of [ACCESS_COOKIE, REFRESH_COOKIE]) {
    appendSetCookie(
      res,
      serializeCookie(name, '', {
        httpOnly: true,
        secure,
        sameSite: 'Lax',
        path: '/',
        maxAge: 0,
      })
    );
  }
}

export function setOAuthCookies(req, res, config, { verifier, state, nextPath }) {
  const secure = isSecureRequest(req, config);
  const opts = { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: OAUTH_COOKIE_MAX_AGE };
  appendSetCookie(res, serializeCookie(OAUTH_VERIFIER_COOKIE, verifier, opts));
  appendSetCookie(res, serializeCookie(OAUTH_STATE_COOKIE, state, opts));
  appendSetCookie(res, serializeCookie(OAUTH_NEXT_COOKIE, nextPath || '/', opts));
}

export function clearOAuthCookies(req, res, config) {
  const secure = isSecureRequest(req, config);
  const opts = { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: 0 };
  for (const name of [OAUTH_VERIFIER_COOKIE, OAUTH_STATE_COOKIE, OAUTH_NEXT_COOKIE]) {
    appendSetCookie(res, serializeCookie(name, '', opts));
  }
}

export function createPkcePair() {
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(24).toString('base64url');
  return { verifier, challenge, state };
}

export function extractAuthTokens(req) {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (token) return { accessToken: token, refreshToken: null, source: 'bearer' };
  }
  const cookies = parseCookies(req.headers.cookie);
  return {
    accessToken: cookies[ACCESS_COOKIE] || null,
    refreshToken: cookies[REFRESH_COOKIE] || null,
    source: 'cookie',
  };
}

export async function getOptionalSession(req, res, config) {
  if (!config.isConfigured) return null;
  const { accessToken, refreshToken, source } = extractAuthTokens(req);

  if (accessToken) {
    try {
      const userData = await supabaseAuthRequest(config, '/user', {
        method: 'GET',
        accessToken,
      });
      const user = extractPublicUser(userData);
      if (user) {
        return { user, accessToken, refreshed: false, source };
      }
    } catch (err) {
      // Only fall through to refresh if the token is unauthorized and we have a cookie refresh token.
      if (err?.status !== 401 || !refreshToken) {
        if (err?.status === 401 && source === 'cookie') {
          clearSessionCookies(req, res, config);
        }
        return null;
      }
    }
  }

  if (refreshToken) {
    try {
      const refreshed = await supabaseAuthRequest(config, '/token?grant_type=refresh_token', {
        method: 'POST',
        body: { refresh_token: refreshToken },
      });
      if (refreshed?.access_token && refreshed?.user) {
        setSessionCookies(req, res, config, refreshed);
        const user = extractPublicUser(refreshed.user);
        if (user) {
          return { user, accessToken: refreshed.access_token, refreshed: true, source: 'cookie' };
        }
      }
    } catch {
      clearSessionCookies(req, res, config);
      return null;
    }
  }

  return null;
}

export async function requireAuth(req, res, config) {
  const session = await getOptionalSession(req, res, config);
  if (!session) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Please sign in to continue.');
  }
  if (config.requireEmailVerification && !session.user.emailVerified) {
    throw new ApiError(
      403,
      'EMAIL_NOT_CONFIRMED',
      'Please verify your email address before accessing cloud features.'
    );
  }
  return session;
}
