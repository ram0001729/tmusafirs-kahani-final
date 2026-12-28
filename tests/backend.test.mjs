// Comprehensive end-to-end backend & security tests for Musafir's Kahani.
// Spins up a real HTTP server backed by an in-process mock Supabase Auth/REST/Storage server.

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, describe, test } from 'node:test';
import { handleApiRequest } from '../api/index.mjs';
import { resetRateLimitsForTests } from '../lib/rate-limit.mjs';

const ANON_KEY = 'test-anon-key';
const SERVICE_KEY = 'test-service-role-key';

const state = {
  users: new Map(), // id -> { id, email, password, email_confirmed_at, user_metadata, app_metadata }
  tokens: new Map(), // token -> userId
  refreshTokens: new Map(), // rt -> userId
  memories: new Map(), // id -> { id, owner, entry, revision, created_at, updated_at }
  grants: new Map(), // id -> row
  circles: new Map(), // id -> row
  members: [], // { circle, email, role, created_at }
  posts: new Map(), // id -> row
};

function resetDb() {
  state.users.clear();
  state.tokens.clear();
  state.refreshTokens.clear();
  state.memories.clear();
  state.grants.clear();
  state.circles.clear();
  state.members = [];
  state.posts.clear();
}

function issueSession(user) {
  const at = `at-${randomUUID()}`;
  const rt = `rt-${randomUUID()}`;
  state.tokens.set(at, user.id);
  state.refreshTokens.set(rt, user.id);
  return {
    access_token: at,
    refresh_token: rt,
    expires_in: 3600,
    token_type: 'bearer',
    user,
  };
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve(null);
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve(raw);
      }
    });
  });
}

function jsonRes(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function createMockSupabase() {
  return createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const auth = String(req.headers.authorization || '');
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const isAdmin = bearer === SERVICE_KEY;
    const authedUserId = state.tokens.get(bearer) || null;
    const authedUser = authedUserId ? state.users.get(authedUserId) : null;
    const body = await readBody(req);

    // Auth endpoints
    if (url.pathname === '/auth/v1/health') {
      return jsonRes(res, 200, { version: 'mock' });
    }
    if (url.pathname === '/auth/v1/user' && req.method === 'GET') {
      if (!authedUser) return jsonRes(res, 401, { code: 'bad_jwt', msg: 'Invalid token' });
      return jsonRes(res, 200, authedUser);
    }
    if (url.pathname === '/auth/v1/user' && req.method === 'PUT') {
      if (!authedUser) return jsonRes(res, 401, {});
      authedUser.password = body.password;
      return jsonRes(res, 200, authedUser);
    }
    if (url.pathname === '/auth/v1/signup' && req.method === 'POST') {
      for (const u of state.users.values()) {
        if (u.email === body.email) return jsonRes(res, 422, { code: 'user_already_exists', msg: 'Exists' });
      }
      const user = {
        id: randomUUID(),
        email: body.email,
        password: body.password,
        email_confirmed_at: null,
        user_metadata: {},
        app_metadata: { provider: 'email' },
        created_at: new Date().toISOString(),
      };
      state.users.set(user.id, user);
      return jsonRes(res, 200, { user });
    }
    if (url.pathname === '/auth/v1/token' && req.method === 'POST') {
      const grant = url.searchParams.get('grant_type');
      if (grant === 'password') {
        const user = [...state.users.values()].find((u) => u.email === body.email && u.password === body.password);
        if (!user) return jsonRes(res, 401, { code: 'invalid_credentials', msg: 'Invalid login credentials' });
        return jsonRes(res, 200, issueSession(user));
      }
      if (grant === 'refresh_token') {
        const uid = state.refreshTokens.get(body.refresh_token);
        const user = uid ? state.users.get(uid) : null;
        if (!user) return jsonRes(res, 401, { code: 'bad_jwt', msg: 'Invalid refresh token' });
        state.refreshTokens.delete(body.refresh_token);
        return jsonRes(res, 200, issueSession(user));
      }
      if (grant === 'pkce' && body.auth_code === 'recovery-test') {
        const challenge = createHash('sha256').update(body.code_verifier).digest('base64url');
        if (challenge !== state.recovery?.code_challenge) return jsonRes(res, 400, {});
        const user = [...state.users.values()].find((u) => u.email === state.recovery.email);
        state.recovery = null;
        return jsonRes(res, 200, issueSession(user));
      }
      if (grant === 'pkce') {
        if (body.auth_code !== 'valid-pkce-code' || !body.code_verifier) {
          return jsonRes(res, 400, { msg: 'Invalid code' });
        }
        const user = [...state.users.values()][0];
        return jsonRes(res, 200, issueSession(user));
      }
    }
    if (url.pathname === '/auth/v1/logout' && req.method === 'POST') {
      state.tokens.delete(bearer);
      return jsonRes(res, 204, {});
    }
    if (url.pathname === '/auth/v1/recover' && req.method === 'POST') {
      state.recovery = { ...body, redirect: url.searchParams.get('redirect_to') };
      return jsonRes(res, 200, {});
    }
    if (url.pathname.startsWith('/auth/v1/admin/users/') && req.method === 'DELETE') {
      if (!isAdmin) return jsonRes(res, 403, { msg: 'Admin required' });
      const uid = url.pathname.split('/').pop();
      state.users.delete(uid);
      for (const [k, m] of state.memories.entries()) if (m.owner === uid) state.memories.delete(k);
      return jsonRes(res, 200, {});
    }

    // Storage endpoints
    if (url.pathname.startsWith('/storage/v1/object/upload/sign/')) {
      if (!authedUser) return jsonRes(res, 401, { msg: 'Unauthorized' });
      const p = url.pathname.replace('/storage/v1/object/upload/sign/', '');
      return jsonRes(res, 200, { url: `/object/upload/sign/${p}?token=mock-tok`, token: 'mock-tok' });
    }
    if (url.pathname.startsWith('/storage/v1/object/sign/')) {
      if (!authedUser && !isAdmin) return jsonRes(res, 401, { msg: 'Unauthorized' });
      const p = url.pathname.replace('/storage/v1/object/sign/', '');
      return jsonRes(res, 200, { signedURL: `/object/sign/${p}?token=mock-read` });
    }

    // REST endpoints (PostgREST simulation)
    if (!url.pathname.startsWith('/rest/v1/')) {
      return jsonRes(res, 404, { msg: 'Not found' });
    }
    if (!authedUser && !isAdmin) return jsonRes(res, 401, { code: 'bad_jwt', msg: 'Unauthorized' });

    const table = url.pathname.replace('/rest/v1/', '');
    const sp = url.searchParams;
    const eq = (col) => {
      const v = sp.get(col);
      return v && v.startsWith('eq.') ? v.slice(3) : null;
    };

    if (table === 'memories') {
      if (req.method === 'GET') {
        let rows = [...state.memories.values()];
        if (eq('owner')) rows = rows.filter((r) => r.owner === eq('owner'));
        if (eq('id')) rows = rows.filter((r) => r.id === eq('id'));
        const total = rows.length;
        const limit = Number(sp.get('limit') || 100);
        const offset = Number(sp.get('offset') || 0);
        rows = rows.slice(offset, offset + limit);
        return jsonRes(res, 200, rows, {
          'Content-Range': `${offset}-${Math.max(offset, offset + rows.length - 1)}/${total}`,
        });
      }
      if (req.method === 'POST') {
        const now = new Date().toISOString();
        const row = { ...body, created_at: now, updated_at: now };
        state.memories.set(row.id, row);
        return jsonRes(res, 201, [row]);
      }
      if (req.method === 'PATCH') {
        const id = eq('id');
        const row = state.memories.get(id);
        if (!row) return jsonRes(res, 200, []);
        if (eq('owner') && row.owner !== eq('owner')) return jsonRes(res, 200, []);
        if (eq('revision') && row.revision !== eq('revision')) return jsonRes(res, 200, []);
        const updated = { ...row, ...body, updated_at: new Date().toISOString() };
        state.memories.set(id, updated);
        return jsonRes(res, 200, [updated]);
      }
      if (req.method === 'DELETE') {
        const id = eq('id');
        const row = state.memories.get(id);
        if (!row || (eq('owner') && row.owner !== eq('owner'))) return jsonRes(res, 200, []);
        state.memories.delete(id);
        return jsonRes(res, 200, [{ id }]);
      }
    }

    if (table === 'media_grants') {
      if (req.method === 'GET') {
        let rows = [...state.grants.values()];
        if (eq('id')) rows = rows.filter((r) => r.id === eq('id'));
        if (eq('owner')) rows = rows.filter((r) => r.owner === eq('owner'));
        if (eq('source')) rows = rows.filter((r) => r.source === eq('source'));
        if (eq('media')) rows = rows.filter((r) => r.media === eq('media'));
        // Simulate RLS: only owner or verified recipient
        rows = rows.filter(
          (r) => r.owner === authedUser.id || (authedUser.email_confirmed_at && r.recipient === authedUser.email)
        );
        return jsonRes(res, 200, rows);
      }
      if (req.method === 'POST') {
        const dup = [...state.grants.values()].find(
          (r) => r.owner === body.owner && r.source === body.source && r.recipient === body.recipient
        );
        if (dup) return jsonRes(res, 409, { code: '23505', msg: 'Duplicate' });
        const row = { id: randomUUID(), ...body, created_at: new Date().toISOString() };
        state.grants.set(row.id, row);
        return jsonRes(res, 201, [row]);
      }
      if (req.method === 'DELETE') {
        const id = eq('id');
        const row = state.grants.get(id);
        if (!row || row.owner !== authedUser.id) return jsonRes(res, 200, []);
        state.grants.delete(id);
        return jsonRes(res, 200, [{ id }]);
      }
    }

    if (table === 'circles') {
      if (req.method === 'GET') {
        let rows = [...state.circles.values()].filter(
          (c) =>
            c.owner === authedUser.id ||
            state.members.some((m) => m.circle === c.id && m.email === authedUser.email)
        );
        if (eq('id')) rows = rows.filter((c) => c.id === eq('id'));
        return jsonRes(res, 200, rows);
      }
      if (req.method === 'POST') {
        const row = { id: randomUUID(), ...body, created_at: new Date().toISOString() };
        state.circles.set(row.id, row);
        return jsonRes(res, 201, [row]);
      }
      if (req.method === 'DELETE') {
        const id = eq('id');
        state.circles.delete(id);
        state.members = state.members.filter((m) => m.circle !== id);
        for (const [k, p] of state.posts.entries()) if (p.circle === id) state.posts.delete(k);
        return jsonRes(res, 200, [{ id }]);
      }
    }

    if (table === 'circle_members') {
      if (req.method === 'GET') {
        let rows = state.members.filter((m) => m.circle === eq('circle'));
        if (eq('email')) rows = rows.filter((m) => m.email === eq('email'));
        return jsonRes(res, 200, rows);
      }
      if (req.method === 'POST') {
        const row = { ...body, created_at: new Date().toISOString() };
        state.members.push(row);
        return jsonRes(res, 201, [row]);
      }
      if (req.method === 'PATCH') {
        const m = state.members.find((x) => x.circle === eq('circle') && x.email === eq('email'));
        if (!m) return jsonRes(res, 200, []);
        m.role = body.role;
        return jsonRes(res, 200, [m]);
      }
      if (req.method === 'DELETE') {
        state.members = state.members.filter((x) => !(x.circle === eq('circle') && x.email === eq('email')));
        return jsonRes(res, 200, []);
      }
    }

    if (table === 'circle_posts') {
      if (req.method === 'GET') {
        let rows = [...state.posts.values()];
        if (eq('id')) rows = rows.filter((p) => p.id === eq('id'));
        if (eq('circle')) rows = rows.filter((p) => p.circle === eq('circle'));
        if (eq('source')) rows = rows.filter((p) => p.source === eq('source'));
        if (eq('kind')) rows = rows.filter((p) => p.kind === eq('kind'));
        return jsonRes(res, 200, rows);
      }
      if (req.method === 'POST') {
        const row = { id: randomUUID(), ...body, created_at: new Date().toISOString() };
        state.posts.set(row.id, row);
        return jsonRes(res, 201, [row]);
      }
      if (req.method === 'DELETE') {
        state.posts.delete(eq('id'));
        return jsonRes(res, 200, [{ id: eq('id') }]);
      }
    }

    return jsonRes(res, 404, { msg: `Unhandled mock table: ${table}` });
  });
}

let mockSb;
let apiServer;
let apiUrl;
let mockEnv;

function seedUser(email, password, { verified = true, spoofMeta = false } = {}) {
  const user = {
    id: randomUUID(),
    email,
    password,
    email_confirmed_at: verified ? new Date().toISOString() : null,
    user_metadata: spoofMeta ? { email_verified: true } : {},
    app_metadata: { provider: 'email' },
    created_at: new Date().toISOString(),
  };
  state.users.set(user.id, user);
  return user;
}

async function reqApi(path, { method = 'GET', body, cookie, headers = {}, envOverride = null } = {}) {
  if (envOverride) {
    // Call handler directly via a temp request helper? Easier to swap global test env.
  }
  const h = {
    Origin: apiUrl,
    'X-Requested-With': 'Musafir',
    ...headers,
  };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (cookie) h.Cookie = cookie;
  const resp = await fetch(`${apiUrl}${path}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await resp.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  const setCookies = typeof resp.headers.getSetCookie === 'function' ? resp.headers.getSetCookie() : [];
  return { status: resp.status, json, headers: resp.headers, setCookies };
}

function cookieHeader(setCookies) {
  return setCookies.map((c) => c.split(';')[0]).join('; ');
}

let currentEnv;

before(async () => {
  mockSb = createMockSupabase();
  await new Promise((r) => mockSb.listen(0, '127.0.0.1', r));
  const sbPort = mockSb.address().port;

  mockEnv = {
    SUPABASE_URL: `http://127.0.0.1:${sbPort}`,
    SUPABASE_ANON_KEY: ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
    REQUIRE_EMAIL_VERIFICATION: 'true',
    ALLOW_SIGNUPS: 'true',
    OAUTH_PROVIDERS: 'google',
    RATE_LIMIT_AUTH_MAX: '50',
    RATE_LIMIT_API_MAX: '200',
    RATE_LIMIT_WINDOW_MS: '60000',
    NODE_ENV: 'test',
  };
  currentEnv = mockEnv;

  apiServer = createServer((req, res) => handleApiRequest(req, res, currentEnv));
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
  apiUrl = `http://127.0.0.1:${apiServer.address().port}`;
  currentEnv.APP_ORIGIN = apiUrl;
});

after(async () => {
  await new Promise((r) => apiServer.close(r));
  await new Promise((r) => mockSb.close(r));
});

describe('Musafir backend authentication & security', () => {
  test('fails closed with 503 when Supabase is unconfigured', async () => {
    resetRateLimitsForTests();
    currentEnv = { NODE_ENV: 'test', APP_ORIGIN: apiUrl };
    try {
      const cfg = await reqApi('/api/config');
      assert.equal(cfg.status, 200);
      assert.equal(cfg.json.configured, false);

      const sess = await reqApi('/api/auth/session');
      assert.equal(sess.status, 200);
      assert.equal(sess.json.authenticated, false);

      const mem = await reqApi('/api/memories');
      assert.equal(mem.status, 503);
      assert.equal(mem.json.error.code, 'BACKEND_NOT_CONFIGURED');
    } finally {
      currentEnv = mockEnv;
    }
  });

  test('health endpoint reports healthy upstream and never leaks secrets', async () => {
    const r = await reqApi('/api/health');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.upstream, 'healthy');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(r.headers.get('x-request-id'));
    const raw = JSON.stringify(r.json);
    assert.ok(!raw.includes(ANON_KEY));
    assert.ok(!raw.includes(SERVICE_KEY));
  });

  test('rejects weak passwords on signup', async () => {
    resetDb();
    resetRateLimitsForTests();
    const short = await reqApi('/api/auth/signup', {
      method: 'POST',
      body: { email: 'a@example.com', password: 'abc12' },
    });
    assert.equal(short.status, 400);
    assert.equal(short.json.error.code, 'WEAK_PASSWORD');

    const common = await reqApi('/api/auth/signup', {
      method: 'POST',
      body: { email: 'a@example.com', password: 'password123' },
    });
    assert.equal(common.status, 400);

    const ok = await reqApi('/api/auth/signup', {
      method: 'POST',
      body: { email: 'newuser@example.com', password: 'Strong!Password99' },
    });
    assert.equal(ok.status, 202);
    assert.equal(ok.json.requiresEmailVerification, true);
  });

  test('blocks unverified email even with spoofed user_metadata.email_verified', async () => {
    resetDb();
    seedUser('spoof@example.com', 'Strong!Password99', { verified: false, spoofMeta: true });
    const login = await reqApi('/api/auth/login', {
      method: 'POST',
      body: { email: 'spoof@example.com', password: 'Strong!Password99' },
    });
    assert.equal(login.status, 403);
    assert.equal(login.json.error.code, 'EMAIL_NOT_CONFIRMED');
  });

  test('full login, HttpOnly cookies, silent refresh, and logout lifecycle', async () => {
    resetDb();
    seedUser('alice@example.com', 'Strong!Password99', { verified: true });

    const login = await reqApi('/api/auth/login', {
      method: 'POST',
      body: { email: 'alice@example.com', password: 'Strong!Password99' },
    });
    assert.equal(login.status, 200);
    assert.equal(login.json.authenticated, true);
    assert.equal(login.json.user.email, 'alice@example.com');
    assert.equal(login.json.access_token, undefined);
    assert.ok(login.setCookies.some((c) => c.startsWith('musafir_at=') && /HttpOnly/i.test(c) && /SameSite=Lax/i.test(c)));
    assert.ok(login.setCookies.some((c) => c.startsWith('musafir_rt=') && /HttpOnly/i.test(c)));

    const cookies = cookieHeader(login.setCookies);
    const sess = await reqApi('/api/auth/session', { cookie: cookies });
    assert.equal(sess.status, 200);
    assert.equal(sess.json.authenticated, true);
    assert.equal(sess.json.refreshed, false);

    // Simulate expired access token while keeping valid refresh token
    const rtCookie = login.setCookies.find((c) => c.startsWith('musafir_rt=')).split(';')[0];
    const refreshed = await reqApi('/api/auth/session', { cookie: `musafir_at=expired; ${rtCookie}` });
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.json.authenticated, true);
    assert.equal(refreshed.json.refreshed, true);
    assert.ok(refreshed.setCookies.some((c) => c.startsWith('musafir_at=')));

    // Logout clears cookies
    const out = await reqApi('/api/auth/logout', { method: 'POST', cookie: cookies });
    assert.equal(out.status, 200);
    assert.ok(out.setCookies.some((c) => c.startsWith('musafir_at=') && c.includes('Max-Age=0')));
  });

  test('OAuth PKCE start sets state/verifier cookies and rejects invalid callback state', async () => {
    resetDb();
    seedUser('oauth@example.com', 'Strong!Password99', { verified: true });

    const badProvider = await reqApi('/api/auth/oauth?provider=evil');
    assert.equal(badProvider.status, 400);

    const start = await reqApi('/api/auth/oauth?provider=google&next=https://evil.example/steal');
    assert.equal(start.status, 302);
    const loc = start.headers.get('location');
    assert.ok(loc.includes('code_challenge_method=s256'));
    const ck = cookieHeader(start.setCookies);
    assert.ok(ck.includes('musafir_pkce_v='));
    assert.ok(ck.includes('musafir_oauth_s='));

    // Mismatched state must redirect with error, never issue session cookies
    const badCb = await reqApi('/api/auth/callback?code=valid-pkce-code&state=wrong', { cookie: ck });
    assert.equal(badCb.status, 302);
    assert.ok(badCb.headers.get('location').includes('auth_error=invalid_oauth_state'));

    // Valid state completes PKCE exchange and sanitizes external next URL to /
    const stateVal = start.setCookies.find((c) => c.startsWith('musafir_oauth_s=')).split(';')[0].split('=')[1];
    const goodCb = await reqApi(`/api/auth/callback?code=valid-pkce-code&state=${stateVal}`, { cookie: ck });
    assert.equal(goodCb.status, 302);
    assert.equal(goodCb.headers.get('location'), '/');
    assert.ok(goodCb.setCookies.some((c) => c.startsWith('musafir_at=') && !c.includes('Max-Age=0')));
  });

  test('password recovery uses the requesting browser and the recovered account', async () => {
    resetDb();
    const user = seedUser('recover@example.test', 'FirstPassword88', { verified: true });
    const other = seedUser('other@example.test', 'OtherPassword77', { verified: true });
    const session = 'musafir_at=' + issueSession(other).access_token;
    const start = await reqApi('/api/auth/reset-password', {
      method: 'POST', body: { email: user.email },
    });
    assert.equal(start.status, 200);
    assert.equal(state.recovery.code_challenge_method, 's256');
    assert.equal(state.recovery.redirect, apiUrl + '/?reset=1');
    assert.match(start.setCookies[0], /HttpOnly/);
    const path = '/api/auth/update-password';
    const body = { recoveryCode: 'recovery-test', password: 'NewPassword77' };
    assert.equal((await reqApi(path, { method: 'POST', body, cookie: session })).status, 400);
    const cookie = session + '; ' + cookieHeader(start.setCookies);
    const updated = await reqApi(path, { method: 'POST', body, cookie });
    assert.equal(updated.status, 200);
    assert.match(updated.setCookies[0], /Max-Age=0/);
    assert.equal(user.password, body.password);
    assert.equal(other.password, 'OtherPassword77');
    assert.equal((await reqApi(path, { method: 'POST', body, cookie })).status, 400);
  });

  test('CSRF guard rejects untrusted origins and cross-site requests', async () => {
    const crossSite = await reqApi('/api/auth/logout', {
      method: 'POST',
      headers: { Origin: 'https://attacker.example', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.json.error.code, 'CSRF_REJECTED');

    const badOrigin = await reqApi('/api/auth/logout', {
      method: 'POST',
      headers: { Origin: 'https://attacker.example' },
    });
    assert.equal(badOrigin.status, 403);
  });

  test('enforces rate limiting with Retry-After header', async () => {
    resetRateLimitsForTests();
    currentEnv = { ...mockEnv, RATE_LIMIT_AUTH_MAX: '3', RATE_LIMIT_WINDOW_MS: '60000' };
    try {
      for (let i = 0; i < 3; i++) {
        await reqApi('/api/auth/login', { method: 'POST', body: { email: 'x@y.com', password: 'z' } });
      }
      const blocked = await reqApi('/api/auth/login', {
        method: 'POST',
        body: { email: 'x@y.com', password: 'z' },
      });
      assert.equal(blocked.status, 429);
      assert.ok(blocked.headers.get('retry-after'));
    } finally {
      currentEnv = mockEnv;
      resetRateLimitsForTests();
    }
  });

  test('memories CRUD enforces ownership, optimistic concurrency, and XSS media guard', async () => {
    resetDb();
    seedUser('alice@example.com', 'Strong!Password99', { verified: true });
    seedUser('bob@example.com', 'Strong!Password99', { verified: true });

    const aliceCookie = cookieHeader(
      (await reqApi('/api/auth/login', { method: 'POST', body: { email: 'alice@example.com', password: 'Strong!Password99' } })).setCookies
    );
    const bobCookie = cookieHeader(
      (await reqApi('/api/auth/login', { method: 'POST', body: { email: 'bob@example.com', password: 'Strong!Password99' } })).setCookies
    );

    // Reject SVG/javascript payloads
    const badSvg = await reqApi('/api/memories', {
      method: 'POST',
      cookie: aliceCookie,
      body: { title: 'Bad', date: '2026-05-01', media: 'data:image/svg+xml;base64,PHN2Zz4=' },
    });
    assert.equal(badSvg.status, 400);
    assert.equal(badSvg.json.error.code, 'INVALID_MEDIA');

    const memId = randomUUID();
    const created = await reqApi(`/api/memories/${memId}`, {
      method: 'PUT',
      cookie: aliceCookie,
      body: {
        title: 'Ladakh pass',
        place: 'Khardung La',
        trip: 'Himalayas',
        date: '2026-06-15',
        mood: 'Awestruck',
        note: 'Clear mountain sky',
        media: 'data:image/webp;base64,UklGRg==',
        lat: 34.2787,
        lng: 77.6047,
      },
    });
    assert.equal(created.status, 201);
    const rev1 = created.json.item.revision;
    assert.ok(rev1);

    // Bob cannot edit or delete Alice's memory
    const bobEdit = await reqApi(`/api/memories/${memId}`, {
      method: 'PUT',
      cookie: bobCookie,
      body: { title: 'Hacked', date: '2026-06-15' },
    });
    assert.equal(bobEdit.status, 403);

    const bobDel = await reqApi(`/api/memories/${memId}`, { method: 'DELETE', cookie: bobCookie });
    assert.equal(bobDel.status, 404);

    // Alice updates with valid revision -> succeeds and gets new revision
    const updated = await reqApi(`/api/memories/${memId}`, {
      method: 'PUT',
      cookie: aliceCookie,
      body: {
        title: 'Ladakh pass sunrise',
        date: '2026-06-15',
        media: 'data:image/webp;base64,UklGRg==',
        expectedRevision: rev1,
      },
    });
    assert.equal(updated.status, 200);
    assert.notEqual(updated.json.item.revision, rev1);

    // Stale revision update fails with 409 conflict
    const stale = await reqApi(`/api/memories/${memId}`, {
      method: 'PUT',
      cookie: aliceCookie,
      body: { title: 'Stale write', date: '2026-06-15', expectedRevision: rev1 },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.error.code, 'REVISION_CONFLICT');

    // Account export returns Alice's memory
    const exp = await reqApi('/api/account/export', { cookie: aliceCookie });
    assert.equal(exp.status, 200);
    assert.equal(exp.json.count, 1);
  });

  test('media grants & travel circles enforce strict RBAC', async () => {
    resetDb();
    seedUser('owner@example.com', 'Strong!Password99', { verified: true });
    seedUser('viewer@example.com', 'Strong!Password99', { verified: true });
    seedUser('contrib@example.com', 'Strong!Password99', { verified: true });
    seedUser('stranger@example.com', 'Strong!Password99', { verified: true });

    const loginAs = async (email) =>
      cookieHeader(
        (await reqApi('/api/auth/login', { method: 'POST', body: { email, password: 'Strong!Password99' } })).setCookies
      );

    const ownerC = await loginAs('owner@example.com');
    const viewerC = await loginAs('viewer@example.com');
    const contribC = await loginAs('contrib@example.com');
    const strangerC = await loginAs('stranger@example.com');

    // Self-grant rejected
    const srcId = randomUUID();
    const selfGrant = await reqApi('/api/media-grants', {
      method: 'POST',
      cookie: ownerC,
      body: { source: srcId, recipient: 'owner@example.com', media: 'data:image/jpeg;base64,/9j/4A==' },
    });
    assert.equal(selfGrant.status, 400);

    // Grant to viewer
    const grant = await reqApi('/api/media-grants', {
      method: 'POST',
      cookie: ownerC,
      body: { source: srcId, recipient: 'viewer@example.com', media: 'data:image/jpeg;base64,/9j/4A==' },
    });
    assert.equal(grant.status, 201);

    // Viewer can read; stranger cannot
    assert.equal((await reqApi(`/api/media-grants/${grant.json.item.id}`, { cookie: viewerC })).status, 200);
    assert.equal((await reqApi(`/api/media-grants/${grant.json.item.id}?check=1`, { cookie: viewerC })).status, 200);
    assert.equal((await reqApi(`/api/media-grants/${grant.json.item.id}`, { cookie: strangerC })).status, 404);

    // Circle creation & invites
    const circle = await reqApi('/api/circles', { method: 'POST', cookie: ownerC, body: { name: 'Spiti 2026' } });
    assert.equal(circle.status, 201);
    const cid = circle.json.item.id;

    assert.equal(
      (await reqApi(`/api/circles/${cid}/members`, { method: 'POST', cookie: ownerC, body: { email: 'viewer@example.com', role: 'viewer' } })).status,
      201
    );
    assert.equal(
      (await reqApi(`/api/circles/${cid}/members`, { method: 'POST', cookie: ownerC, body: { email: 'contrib@example.com', role: 'contributor' } })).status,
      201
    );

    // Viewer sees accurate role = viewer and CANNOT post
    const vMembers = await reqApi(`/api/circles/${cid}/members`, { cookie: viewerC });
    assert.equal(vMembers.status, 200);
    assert.equal(vMembers.json.role, 'viewer');

    const vPost = await reqApi(`/api/circles/${cid}/posts`, {
      method: 'POST',
      cookie: viewerC,
      body: { source: srcId, kind: 'photo', content: 'data:image/jpeg;base64,/9j/4A==' },
    });
    assert.equal(vPost.status, 403);

    // Contributor CAN post voice note, and viewer can look it up via QR endpoint
    const cPost = await reqApi(`/api/circles/${cid}/posts`, {
      method: 'POST',
      cookie: contribC,
      body: { source: srcId, kind: 'voice', content: 'data:audio/mpeg;base64,SUQz' },
    });
    assert.equal(cPost.status, 201);

    const qrVoice = await reqApi(`/api/circles/voice/${srcId}`, { cookie: viewerC });
    assert.equal(qrVoice.status, 200);
    assert.equal(qrVoice.json.item.content, 'data:audio/mpeg;base64,SUQz');

    // Non-owner cannot delete circle
    assert.equal((await reqApi(`/api/circles/${cid}`, { method: 'DELETE', cookie: contribC })).status, 403);

    // Delete account requires DELETE confirmation
    assert.equal((await reqApi('/api/account', { method: 'DELETE', cookie: strangerC, body: { confirm: 'NO' } })).status, 400);
    assert.equal((await reqApi('/api/account', { method: 'DELETE', cookie: strangerC, body: { confirm: 'DELETE' } })).status, 200);
  });

  test('storage upload URL validates MIME, size, and rejects path traversal', async () => {
    resetDb();
    seedUser('media@example.com', 'Strong!Password99', { verified: true });
    const c = cookieHeader(
      (await reqApi('/api/auth/login', { method: 'POST', body: { email: 'media@example.com', password: 'Strong!Password99' } })).setCookies
    );

    assert.equal(
      (await reqApi('/api/media/upload-url', { method: 'POST', cookie: c, body: { mimeType: 'image/svg+xml', sizeBytes: 100 } })).status,
      400
    );
    assert.equal(
      (await reqApi('/api/media/upload-url', { method: 'POST', cookie: c, body: { mimeType: 'image/jpeg', sizeBytes: 99_000_000 } })).status,
      400
    );
    const ok = await reqApi('/api/media/upload-url', {
      method: 'POST',
      cookie: c,
      body: { mimeType: 'image/jpeg', sizeBytes: 12345 },
    });
    assert.equal(ok.status, 200);
    assert.ok(ok.json.ref.startsWith('storage:'));

    const traversal = await reqApi('/api/media/signed-url?path=../other/secret.jpg', { cookie: c });
    assert.equal(traversal.status, 400);
  });
});
