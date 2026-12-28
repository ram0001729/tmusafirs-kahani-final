// Authentication & account lifecycle handlers.
// All tokens are stored strictly in HttpOnly cookies — never returned to browser JS.

import { timingSafeEqual } from 'node:crypto';
import { isSecureRequest } from '../config.mjs';
import {
  clearOAuthCookies,
  clearSessionCookies,
  createPkcePair,
  extractAuthTokens,
  getOptionalSession,
  OAUTH_NEXT_COOKIE,
  OAUTH_STATE_COOKIE,
  OAUTH_VERIFIER_COOKIE,
  requireAuth,
  setOAuthCookies,
  setSessionCookies,
} from '../auth.mjs';
import {
  ApiError,
  appendSetCookie,
  serializeCookie,
  buildAbsoluteUrl,
  parseCookies,
  readJsonBody,
  sanitizeRedirectPath,
  sendJson,
  sendRedirect,
} from '../http.mjs';
import { readMemoryPage } from '../memory-page.mjs';
import {
  assertSupabaseConfigured,
  extractPublicUser,
  supabaseAuthRequest,
} from '../supabase.mjs';
import { normalizeEmail, validatePassword } from '../validation.mjs';

function safeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export async function handleSession(req, res, { config }) {
  if (!config.isConfigured) {
    return sendJson(res, 200, {
      authenticated: false,
      configured: false,
      user: null,
    });
  }
  const session = await getOptionalSession(req, res, config);
  if (!session) {
    return sendJson(res, 200, {
      authenticated: false,
      configured: true,
      user: null,
    });
  }
  return sendJson(res, 200, {
    authenticated: true,
    configured: true,
    user: session.user,
    refreshed: session.refreshed,
  });
}

export async function handleSignup(req, res, { config }) {
  assertSupabaseConfigured(config);
  if (!config.allowSignups) {
    throw new ApiError(403, 'SIGNUPS_DISABLED', 'New account registrations are currently disabled.');
  }

  const body = await readJsonBody(req, 16 * 1024);
  const email = normalizeEmail(body.email);
  const password = validatePassword(body.password, { isSignup: true });
  const redirectTo = buildAbsoluteUrl(req, config, sanitizeRedirectPath(body.next, '/'));

  const data = await supabaseAuthRequest(
    config,
    `/signup?redirect_to=${encodeURIComponent(redirectTo)}`,
    {
      method: 'POST',
      body: { email, password },
      fallbackMessage: 'Unable to create account. Please try again.',
    }
  );

  // Supabase may return a session immediately (if email confirmation is off)
  // or only a user object pending email confirmation.
  if (data?.access_token && data?.user) {
    const user = extractPublicUser(data.user);
    if (config.requireEmailVerification && user && !user.emailVerified) {
      return sendJson(res, 202, {
        authenticated: false,
        requiresEmailVerification: true,
        message: 'Account created. Check your email to verify your address before signing in.',
      });
    }
    setSessionCookies(req, res, config, data);
    return sendJson(res, 201, {
      authenticated: true,
      requiresEmailVerification: false,
      user,
    });
  }

  return sendJson(res, 202, {
    authenticated: false,
    requiresEmailVerification: true,
    message: 'If this email is eligible, a verification link has been sent. Check your inbox.',
  });
}

export async function handleLogin(req, res, { config }) {
  assertSupabaseConfigured(config);
  const body = await readJsonBody(req, 16 * 1024);
  const email = normalizeEmail(body.email);
  const password = validatePassword(body.password, { isSignup: false });

  const data = await supabaseAuthRequest(config, '/token?grant_type=password', {
    method: 'POST',
    body: { email, password },
    fallbackMessage: 'Invalid email or password.',
  });

  if (!data?.access_token || !data?.user) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
  }

  const user = extractPublicUser(data.user);
  if (config.requireEmailVerification && (!user || !user.emailVerified)) {
    throw new ApiError(
      403,
      'EMAIL_NOT_CONFIRMED',
      'Please verify your email address before signing in.'
    );
  }

  setSessionCookies(req, res, config, data);
  return sendJson(res, 200, {
    authenticated: true,
    user,
  });
}

export async function handleRefresh(req, res, { config }) {
  assertSupabaseConfigured(config);
  const { refreshToken } = extractAuthTokens(req);
  if (!refreshToken) {
    clearSessionCookies(req, res, config);
    throw new ApiError(401, 'NO_REFRESH_TOKEN', 'Session expired. Please sign in again.');
  }

  try {
    const data = await supabaseAuthRequest(config, '/token?grant_type=refresh_token', {
      method: 'POST',
      body: { refresh_token: refreshToken },
    });
    if (!data?.access_token || !data?.user) {
      throw new ApiError(401, 'INVALID_REFRESH', 'Session expired. Please sign in again.');
    }
    setSessionCookies(req, res, config, data);
    return sendJson(res, 200, {
      authenticated: true,
      user: extractPublicUser(data.user),
    });
  } catch (err) {
    clearSessionCookies(req, res, config);
    throw err;
  }
}

export async function handleLogout(req, res, { config }) {
  const { accessToken } = extractAuthTokens(req);
  if (config.isConfigured && accessToken) {
    try {
      await supabaseAuthRequest(config, '/logout', {
        method: 'POST',
        accessToken,
      });
    } catch {
      // Best-effort remote revocation; always clear local cookies.
    }
  }
  clearSessionCookies(req, res, config);
  clearOAuthCookies(req, res, config);
  return sendJson(res, 200, { ok: true, authenticated: false });
}

export async function handleLogoutAll(req, res, { config }) {
  const { accessToken } = extractAuthTokens(req);
  if (config.isConfigured && accessToken) {
    try {
      await supabaseAuthRequest(config, '/logout?scope=global', {
        method: 'POST',
        accessToken,
      });
    } catch {
      // Always clear local cookies even if upstream session already expired.
    }
  }
  clearSessionCookies(req, res, config);
  clearOAuthCookies(req, res, config);
  return sendJson(res, 200, { ok: true, authenticated: false, scope: 'global' });
}

export async function handleOAuthStart(req, res, { config, query }) {
  assertSupabaseConfigured(config);
  const provider = String(query.get('provider') || 'google').trim().toLowerCase();
  if (!config.oauthProviders.includes(provider)) {
    throw new ApiError(400, 'UNSUPPORTED_PROVIDER', `Sign-in provider "${provider}" is not enabled.`);
  }

  const nextPath = sanitizeRedirectPath(query.get('next'), '/');
  const { verifier, challenge, state } = createPkcePair();
  setOAuthCookies(req, res, config, { verifier, state, nextPath });

  const callbackUrl = buildAbsoluteUrl(req, config, `/api/auth/callback?state=${encodeURIComponent(state)}`);
  const params = new URLSearchParams({
    provider,
    redirect_to: callbackUrl,
    code_challenge: challenge,
    code_challenge_method: 's256',
  });

  const authorizeUrl = `${config.supabaseUrl}/auth/v1/authorize?${params.toString()}`;
  if (req.headers.accept?.includes('application/json')) {
    return sendJson(res, 200, { url: authorizeUrl });
  }
  return sendRedirect(res, authorizeUrl, 302);
}

export async function handleOAuthCallback(req, res, { config, query }) {
  assertSupabaseConfigured(config);
  const cookies = parseCookies(req.headers.cookie);
  const expectedState = cookies[OAUTH_STATE_COOKIE];
  const verifier = cookies[OAUTH_VERIFIER_COOKIE];
  const nextPath = sanitizeRedirectPath(cookies[OAUTH_NEXT_COOKIE], '/');
  clearOAuthCookies(req, res, config);

  const errorParam = query.get('error');
  if (errorParam) {
    return sendRedirect(res, `/?auth_error=${encodeURIComponent('oauth_cancelled')}`, 302);
  }

  const code = query.get('code');
  const receivedState = query.get('state');
  if (!code || !verifier || !expectedState || !receivedState || !safeEquals(expectedState, receivedState)) {
    return sendRedirect(res, `/?auth_error=${encodeURIComponent('invalid_oauth_state')}`, 302);
  }

  try {
    const data = await supabaseAuthRequest(config, '/token?grant_type=pkce', {
      method: 'POST',
      body: { auth_code: code, code_verifier: verifier },
    });
    if (!data?.access_token || !data?.user) {
      return sendRedirect(res, `/?auth_error=${encodeURIComponent('oauth_failed')}`, 302);
    }
    setSessionCookies(req, res, config, data);
    return sendRedirect(res, nextPath, 302);
  } catch {
    return sendRedirect(res, `/?auth_error=${encodeURIComponent('oauth_failed')}`, 302);
  }
}

// Keep recovery separate from both the ordinary session and the OAuth flow.
const RECOVERY_COOKIE = 'musafir_recovery_v';
function setRecoveryVerifier(req, res, config, verifier) {
  appendSetCookie(res, serializeCookie(RECOVERY_COOKIE, verifier, {
    httpOnly: true, secure: isSecureRequest(req, config), sameSite: 'Lax',
    path: '/api/auth/update-password', maxAge: verifier ? 3600 : 0,
  }));
}

export async function handleResetPassword(req, res, { config }) {
  assertSupabaseConfigured(config);
  const body = await readJsonBody(req, 16 * 1024);
  const email = normalizeEmail(body.email);
  if (config.dbMode === 'local-sqlite') {
    throw new ApiError(501, 'EMAIL_UNAVAILABLE', 'Password reset email requires Supabase.');
  }
  const redirectTo = buildAbsoluteUrl(req, config, '/?reset=1');
  const { challenge, verifier } = createPkcePair();
  setRecoveryVerifier(req, res, config, verifier);

  try {
    await supabaseAuthRequest(config, `/recover?redirect_to=${encodeURIComponent(redirectTo)}`, {
      method: 'POST',
      body: { email, code_challenge: challenge, code_challenge_method: 's256' },
    });
  } catch (err) {
    // Only surface rate limiting; avoid leaking whether an email exists.
    if (err?.status === 429) throw err;
  }

  return sendJson(res, 200, {
    ok: true,
    message: 'If an account matches that email, open the latest reset link in this browser.',
  });
}

export async function handleUpdatePassword(req, res, { config }) {
  assertSupabaseConfigured(config);
  const body = await readJsonBody(req, 16 * 1024);
  const password = validatePassword(body.password, { isSignup: true });
  const recovery = Object.hasOwn(body, 'recoveryCode');
  let accessToken;
  if (recovery) {
    const verifier = parseCookies(req.headers.cookie)[RECOVERY_COOKIE];
    const code = body.recoveryCode;
    if (!verifier || typeof code !== 'string' || !code.trim() || config.dbMode !== 'supabase') {
      throw new ApiError(400, 'INVALID_RECOVERY', 'Request a new link and open it in the same browser.');
    }
    const data = await supabaseAuthRequest(config, '/token?grant_type=pkce', {
      method: 'POST', body: { auth_code: code, code_verifier: verifier },
      fallbackMessage: 'Reset link expired or invalid. Request a new link.',
    });
    if (!data?.access_token || !data?.user) {
      throw new ApiError(400, 'INVALID_RECOVERY', 'Request a new password reset link.');
    }
    accessToken = data.access_token;
    setRecoveryVerifier(req, res, config, '');
  } else {
    accessToken = (await requireAuth(req, res, config)).accessToken;
  }

  await supabaseAuthRequest(config, '/user', {
    method: 'PUT',
    accessToken,
    body: { password },
    fallbackMessage: 'Unable to update password.',
  });

  return sendJson(res, 200, { ok: true, message: 'Password updated successfully.' });
}

export async function handleDeleteAccount(req, res, { config }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const body = await readJsonBody(req, 16 * 1024);

  if (body.confirm !== 'DELETE') {
    throw new ApiError(400, 'CONFIRMATION_REQUIRED', 'Type DELETE to confirm permanent account removal.');
  }
  if (!config.hasAdminKey) {
    throw new ApiError(
      503,
      'ADMIN_KEY_MISSING',
      'Server account deletion is not enabled. Set SUPABASE_SERVICE_ROLE_KEY in your environment.'
    );
  }

  // Delete user record via Supabase Admin API (cascades to memories, grants, circles via FK ON DELETE CASCADE).
  await supabaseAuthRequest(config, `/admin/users/${encodeURIComponent(session.user.id)}`, {
    method: 'DELETE',
    useAdminKey: true,
    fallbackMessage: 'Could not delete account.',
  });

  clearSessionCookies(req, res, config);
  clearOAuthCookies(req, res, config);
  return sendJson(res, 200, { ok: true, deleted: true });
}

export async function handleExportAccount(req, res, { config }) {
  assertSupabaseConfigured(config);
  const session = await requireAuth(req, res, config);
  const entries = [];
  let offset = 0;
  do {
    const page = await readMemoryPage(config, session.user.id, {
      accessToken: session.accessToken, offset, limit: 200,
    });
    for (const { entry, id, owner, revision } of page.rows) {
      entries.push({ ...entry, id, owner, revision });
    }
    offset = page.nextOffset;
  } while (offset !== null);

  res.setHeader('Content-Disposition', 'attachment; filename="musafir-backup.json"');
  return sendJson(res, 200, {
    exportedAt: new Date().toISOString(),
    account: { id: session.user.id, email: session.user.email },
    count: entries.length,
    memories: entries,
  });
}
