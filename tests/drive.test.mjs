// Dedicated integration & security tests for Google Drive file storage.

import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, describe, test } from 'node:test';
import { handleApiRequest } from '../api/index.mjs';
import { decryptSecret, encryptSecret, parseEncryptionKey } from '../lib/crypto.mjs';
import { resetRateLimitsForTests } from '../lib/rate-limit.mjs';

const ANON_KEY = 'test-anon-key';
const SERVICE_KEY = 'test-service-role-key';
const ENC_KEY_HEX = randomBytes(32).toString('hex');
const DRIVE_FOLDER_ID = 'folder_musafir_001';
const SAMPLE_BYTES = Buffer.from('HELLOWORLD-PHOTO-BYTES');

const db = {
  users: new Map(),
  tokens: new Map(),
  driveConnections: new Map(), // user_id -> row
  driveFiles: new Map(), // file_id -> row
  memories: new Map(),
  grants: new Map(),
  invites: [],
  remoteDriveFiles: new Map(), // file_id -> { id, name, mimeType, size, parents, bytes }
  remoteDeleted: [],
  revokedTokens: [],
  refreshCalls: 0,
};

function resetAll() {
  db.users.clear();
  db.tokens.clear();
  db.driveConnections.clear();
  db.driveFiles.clear();
  db.memories.clear();
  db.grants.clear();
  db.invites = [];
  db.remoteDriveFiles.clear();
  db.remoteDeleted = [];
  db.revokedTokens = [];
  db.refreshCalls = 0;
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

function sendJson(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function makeMockSupabase() {
  return createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const auth = String(req.headers.authorization || '');
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const isAdmin = bearer === SERVICE_KEY;
    const uid = db.tokens.get(bearer) || null;
    const user = uid ? db.users.get(uid) : null;
    const body = await readBody(req);

    if (url.pathname === '/auth/v1/user') {
      return user ? sendJson(res, 200, user) : sendJson(res, 401, { code: 'bad_jwt' });
    }
    if (url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'password') {
      const found = [...db.users.values()].find((u) => u.email === body.email);
      if (!found) return sendJson(res, 401, { code: 'invalid_credentials' });
      const at = `at-${randomUUID()}`;
      db.tokens.set(at, found.id);
      return sendJson(res, 200, { access_token: at, refresh_token: `rt-${randomUUID()}`, expires_in: 3600, user: found });
    }

    if (!url.pathname.startsWith('/rest/v1/')) return sendJson(res, 404, {});
    const table = url.pathname.replace('/rest/v1/', '');
    const eq = (k) => {
      const v = url.searchParams.get(k);
      return v && v.startsWith('eq.') ? v.slice(3) : null;
    };

    if (table === 'drive_connections') {
      // Strictly service_role only (mimics REVOKE ALL from anon/authenticated)
      if (!isAdmin) return sendJson(res, 403, { code: '42501', msg: 'Forbidden' });
      if (req.method === 'GET') {
        let rows = [...db.driveConnections.values()];
        if (eq('user_id')) rows = rows.filter((r) => r.user_id === eq('user_id'));
        return sendJson(res, 200, rows);
      }
      if (req.method === 'POST') {
        db.driveConnections.set(body.user_id, { ...body });
        return sendJson(res, 201, [body]);
      }
      if (req.method === 'PATCH') {
        const cur = db.driveConnections.get(eq('user_id'));
        if (cur) db.driveConnections.set(cur.user_id, { ...cur, ...body });
        return sendJson(res, 200, cur ? [db.driveConnections.get(cur.user_id)] : []);
      }
      if (req.method === 'DELETE') {
        db.driveConnections.delete(eq('user_id'));
        return sendJson(res, 200, []);
      }
    }

    if (!user && !isAdmin) return sendJson(res, 401, { code: 'bad_jwt' });

    if (table === 'drive_files') {
      if (req.method === 'GET') {
        let rows = [...db.driveFiles.values()];
        if (!isAdmin) rows = rows.filter((r) => r.owner === user.id);
        if (eq('owner')) rows = rows.filter((r) => r.owner === eq('owner'));
        if (eq('file_id')) rows = rows.filter((r) => r.file_id === eq('file_id'));
        return sendJson(res, 200, rows);
      }
      if (req.method === 'POST') {
        db.driveFiles.set(body.file_id, { ...body, created_at: new Date().toISOString() });
        return sendJson(res, 201, [db.driveFiles.get(body.file_id)]);
      }
      if (req.method === 'DELETE') {
        db.driveFiles.delete(eq('file_id'));
        return sendJson(res, 200, []);
      }
    }

    if (table === 'memories') {
      if (req.method === 'GET') {
        let rows = [...db.memories.values()];
        if (eq('id')) rows = rows.filter((r) => r.id === eq('id'));
        return sendJson(res, 200, rows);
      }
      if (req.method === 'POST') {
        const row = { ...body, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
        db.memories.set(row.id, row);
        return sendJson(res, 201, [row]);
      }
    }

    if (table === 'media_grants') {
      if (req.method === 'GET') {
        let rows = [...db.grants.values()];
        if (eq('media')) rows = rows.filter((r) => r.media === eq('media'));
        rows = rows.filter((r) => r.owner === user.id || r.recipient === user.email);
        return sendJson(res, 200, rows);
      }
      if (req.method === 'POST') {
        const row = { id: randomUUID(), ...body, created_at: new Date().toISOString() };
        db.grants.set(row.id, row);
        return sendJson(res, 201, [row]);
      }
    }

    if (table === 'invites') {
      const invites = db.invites.filter((row) => row.owner === eq('owner') &&
        row.email === eq('email') && row.email === user.email);
      return sendJson(res, 200, invites);
    }
    if (table === 'circle_posts') {
      return sendJson(res, 200, []);
    }

    return sendJson(res, 404, {});
  });
}

function makeMockGoogle() {
  return createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const body = await readBody(req);

    if (url.pathname === '/token' && req.method === 'POST') {
      const params = new URLSearchParams(String(body || ''));
      const gt = params.get('grant_type');
      if (gt === 'authorization_code') {
        return sendJson(res, 200, {
          access_token: 'g_access_initial',
          refresh_token: 'g_refresh_secret_value',
          expires_in: 3600,
          scope: 'openid email https://www.googleapis.com/auth/drive.file',
        });
      }
      if (gt === 'refresh_token') {
        db.refreshCalls++;
        return sendJson(res, 200, {
          access_token: 'g_access_refreshed',
          expires_in: 3600,
        });
      }
    }
    if (url.pathname === '/revoke' && req.method === 'POST') {
      db.revokedTokens.push(url.searchParams.get('token'));
      return sendJson(res, 200, {});
    }
    if (url.pathname === '/oauth2/v2/userinfo') {
      return sendJson(res, 200, { email: 'driver@gmail.com' });
    }
    if (url.pathname === '/upload/drive/v3/files' && req.method === 'POST') {
      return sendJson(res, 200, {}, { Location: 'http://127.0.0.1/mock-resumable-upload?upload_id=abc' });
    }
    if (url.pathname === '/drive/v3/files' && req.method === 'GET') {
      return sendJson(res, 200, { files: [{ id: DRIVE_FOLDER_ID, name: "Musafir's Kahani" }] });
    }
    if (url.pathname.startsWith('/drive/v3/files/')) {
      const fileId = decodeURIComponent(url.pathname.split('/').pop());
      const f = db.remoteDriveFiles.get(fileId);
      if (req.method === 'DELETE') {
        db.remoteDeleted.push(fileId);
        db.remoteDriveFiles.delete(fileId);
        res.writeHead(204);
        res.end();
        return;
      }
      if (!f) return sendJson(res, 404, { error: 'Not found' });
      if (url.searchParams.get('alt') === 'media') {
        const range = req.headers.range;
        if (range && range.startsWith('bytes=')) {
          const [startStr, endStr] = range.slice(6).split('-');
          const start = Number(startStr || 0);
          const end = endStr ? Number(endStr) : f.bytes.length - 1;
          const slice = f.bytes.subarray(start, end + 1);
          res.writeHead(206, {
            'Content-Type': f.mimeType,
            'Content-Length': slice.length,
            'Content-Range': `bytes ${start}-${end}/${f.bytes.length}`,
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, { 'Content-Type': f.mimeType, 'Content-Length': f.bytes.length });
        res.end(f.bytes);
        return;
      }
      return sendJson(res, 200, {
        id: f.id,
        name: f.name,
        mimeType: f.mimeType,
        size: String(f.bytes.length),
        parents: f.parents,
      });
    }
    return sendJson(res, 404, {});
  });
}

let mockSb, mockGoogle, apiServer, apiUrl, baseEnv, currentEnv;

function seedUser(email) {
  const u = {
    id: randomUUID(),
    email,
    email_confirmed_at: new Date().toISOString(),
    app_metadata: { provider: 'email' },
    created_at: new Date().toISOString(),
  };
  db.users.set(u.id, u);
  return u;
}

async function reqApi(path, { method = 'GET', body, cookie, headers = {} } = {}) {
  const h = { Origin: apiUrl, 'X-Requested-With': 'Musafir', ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (cookie) h.Cookie = cookie;
  const resp = await fetch(`${apiUrl}${path}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const buf = Buffer.from(await resp.arrayBuffer());
  let json = null;
  if (String(resp.headers.get('content-type') || '').includes('application/json')) {
    json = JSON.parse(buf.toString('utf8'));
  }
  const setCookies = typeof resp.headers.getSetCookie === 'function' ? resp.headers.getSetCookie() : [];
  return { status: resp.status, json, buf, headers: resp.headers, setCookies };
}

const ck = (setCookies) => setCookies.map((c) => c.split(';')[0]).join('; ');

before(async () => {
  mockSb = makeMockSupabase();
  mockGoogle = makeMockGoogle();
  await new Promise((r) => mockSb.listen(0, '127.0.0.1', r));
  await new Promise((r) => mockGoogle.listen(0, '127.0.0.1', r));

  baseEnv = {
    SUPABASE_URL: `http://127.0.0.1:${mockSb.address().port}`,
    SUPABASE_ANON_KEY: ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
    GOOGLE_DRIVE_CLIENT_ID: 'test-drive-client-id',
    GOOGLE_DRIVE_CLIENT_SECRET: 'test-drive-client-secret',
    TOKEN_ENCRYPTION_KEY: ENC_KEY_HEX,
    GOOGLE_OAUTH_BASE_URL: `http://127.0.0.1:${mockGoogle.address().port}`,
    GOOGLE_ACCOUNTS_BASE_URL: `http://127.0.0.1:${mockGoogle.address().port}`,
    GOOGLE_API_BASE_URL: `http://127.0.0.1:${mockGoogle.address().port}`,
    NODE_ENV: 'test',
    RATE_LIMIT_AUTH_MAX: '50',
    RATE_LIMIT_API_MAX: '200',
  };
  currentEnv = baseEnv;
  apiServer = createServer((req, res) => handleApiRequest(req, res, currentEnv));
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
  apiUrl = `http://127.0.0.1:${apiServer.address().port}`;
  baseEnv.APP_ORIGIN = apiUrl;
});

after(async () => {
  await new Promise((r) => apiServer.close(r));
  await new Promise((r) => mockGoogle.close(r));
  await new Promise((r) => mockSb.close(r));
});

describe('Google Drive file storage', () => {
  test('AES-256-GCM encryption binds ciphertext to user AAD', () => {
    const key = parseEncryptionKey(ENC_KEY_HEX);
    const enc = encryptSecret('secret-refresh-token', key, 'user-a:google_drive');
    assert.ok(enc.startsWith('v1:'));
    assert.ok(!enc.includes('secret-refresh-token'));
    assert.equal(decryptSecret(enc, key, 'user-a:google_drive'), 'secret-refresh-token');
    assert.throws(() => decryptSecret(enc, key, 'user-b:google_drive'));
  });

  test('reports disabled cleanly when Drive env vars are missing', async () => {
    currentEnv = { ...baseEnv, GOOGLE_DRIVE_CLIENT_ID: '' };
    try {
      const cfg = await reqApi('/api/config');
      assert.equal(cfg.json.googleDriveEnabled, false);
      const st = await reqApi('/api/drive/status');
      assert.equal(st.status, 200);
      assert.equal(st.json.enabled, false);
      const conn = await reqApi('/api/drive/connect');
      assert.equal(conn.status, 503);
    } finally {
      currentEnv = baseEnv;
    }
  });

  test('full OAuth PKCE connect, encrypted storage, upload confirm, Range streaming, sharing, refresh & disconnect', async () => {
    resetAll();
    resetRateLimitsForTests();
    const owner = seedUser('owner@example.com');
    const friend = seedUser('friend@example.com');
    const stranger = seedUser('stranger@example.com');

    const loginAs = async (email) =>
      ck((await reqApi('/api/auth/login', { method: 'POST', body: { email, password: 'x' } })).setCookies);

    const ownerC = await loginAs('owner@example.com');
    const friendC = await loginAs('friend@example.com');
    const strangerC = await loginAs('stranger@example.com');

    // Start OAuth connect
    const start = await reqApi('/api/drive/connect', { cookie: ownerC });
    assert.equal(start.status, 302);
    assert.ok(start.headers.get('location').includes('drive.file'));
    const oauthCk = ck(start.setCookies);
    const stateVal = start.setCookies.find((c) => c.startsWith('musafir_drive_s=')).split(';')[0].split('=')[1];

    // Wrong user completing callback must be rejected (link-CSRF protection)
    const hijack = await reqApi(`/api/drive/callback?code=ok&state=${stateVal}`, {
      cookie: `${strangerC}; ${oauthCk}`,
    });
    assert.equal(hijack.status, 302);
    assert.ok(hijack.headers.get('location').includes('drive=invalid_state'));

    // Valid owner callback connects and encrypts tokens at rest
    const cb = await reqApi(`/api/drive/callback?code=ok&state=${stateVal}`, {
      cookie: `${ownerC}; ${oauthCk}`,
    });
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get('location'), '/?drive=connected');

    const storedConn = db.driveConnections.get(owner.id);
    assert.ok(storedConn);
    assert.ok(!storedConn.refresh_token_enc.includes('g_refresh_secret_value'));
    assert.ok(!storedConn.access_token_enc.includes('g_access_initial'));

    const status = await reqApi('/api/drive/status', { cookie: ownerC });
    assert.equal(status.json.connected, true);
    assert.equal(status.json.email, 'driver@gmail.com');

    // Resumable upload session validation
    assert.equal(
      (await reqApi('/api/drive/upload-session', { method: 'POST', cookie: ownerC, body: { mimeType: 'image/svg+xml', sizeBytes: 100 } })).status,
      400
    );
    const up = await reqApi('/api/drive/upload-session', {
      method: 'POST',
      cookie: ownerC,
      body: { name: 'sunset.jpg', mimeType: 'image/jpeg', sizeBytes: SAMPLE_BYTES.length },
    });
    assert.equal(up.status, 200);
    assert.ok(up.json.uploadUrl.includes('mock-resumable-upload'));

    // Confirm rejects disallowed file MIME and cleans it up from Drive
    db.remoteDriveFiles.set('bad_file_12345', {
      id: 'bad_file_12345',
      name: 'evil.html',
      mimeType: 'text/html',
      parents: [DRIVE_FOLDER_ID],
      bytes: Buffer.from('<script>alert(1)</script>'),
    });
    const badConfirm = await reqApi('/api/drive/files/confirm', {
      method: 'POST',
      cookie: ownerC,
      body: { fileId: 'bad_file_12345' },
    });
    assert.equal(badConfirm.status, 400);
    assert.ok(db.remoteDeleted.includes('bad_file_12345'));

    // Confirm valid file in app folder
    db.remoteDriveFiles.set('good_file_98765', {
      id: 'good_file_98765',
      name: 'sunset.jpg',
      mimeType: 'image/jpeg',
      parents: [DRIVE_FOLDER_ID],
      bytes: SAMPLE_BYTES,
    });
    const confirm = await reqApi('/api/drive/files/confirm', {
      method: 'POST',
      cookie: ownerC,
      body: { fileId: 'good_file_98765' },
    });
    assert.equal(confirm.status, 201);
    assert.equal(confirm.json.ref, 'gdrive:good_file_98765');

    // Memory with gdrive: ref passes validation
    const mem = await reqApi('/api/memories', {
      method: 'POST',
      cookie: ownerC,
      body: { title: 'Drive Sunset', date: '2026-08-01', media: 'gdrive:good_file_98765' },
    });
    assert.equal(mem.status, 201);

    // Owner streams full file & Range request (206)
    const full = await reqApi('/api/drive/files/good_file_98765', { cookie: ownerC });
    assert.equal(full.status, 200);
    assert.deepEqual(full.buf, SAMPLE_BYTES);

    const partial = await reqApi('/api/drive/files/good_file_98765', {
      cookie: ownerC,
      headers: { Range: 'bytes=0-4' },
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.buf.toString('utf8'), 'HELLO');
    assert.equal(partial.headers.get('content-range'), `bytes 0-4/${SAMPLE_BYTES.length}`);

    // Stranger denied; granted friend allowed!
    assert.equal((await reqApi('/api/drive/files/good_file_98765', { cookie: strangerC })).status, 403);
    db.invites.push({ owner: owner.id, email: friend.email, scope: 'media', media_ids: [mem.json.item.id] });
    const byInvite = await reqApi('/api/drive/files/good_file_98765', { cookie: friendC });
    assert.equal(byInvite.status, 200);
    assert.deepEqual(byInvite.buf, SAMPLE_BYTES);
    db.invites = [];
    assert.equal((await reqApi('/api/drive/files/good_file_98765', { cookie: friendC })).status, 403);

    const grant = await reqApi('/api/media-grants', {
      method: 'POST',
      cookie: ownerC,
      body: { source: randomUUID(), recipient: 'friend@example.com', media: 'gdrive:good_file_98765' },
    });
    assert.equal(grant.status, 201);
    const friendStream = await reqApi('/api/drive/files/good_file_98765', { cookie: friendC });
    assert.equal(friendStream.status, 200);
    assert.deepEqual(friendStream.buf, SAMPLE_BYTES);

    // Force expired access token -> verifies automatic refresh
    storedConn.token_expires_at = new Date(Date.now() - 10_000).toISOString();
    const afterRefresh = await reqApi('/api/drive/files/good_file_98765', { cookie: ownerC });
    assert.equal(afterRefresh.status, 200);
    assert.equal(db.refreshCalls, 1);

    // Stranger cannot delete; owner deletes cleanly
    assert.equal((await reqApi('/api/drive/files/good_file_98765', { method: 'DELETE', cookie: strangerC })).status, 404);
    assert.equal((await reqApi('/api/drive/files/good_file_98765', { method: 'DELETE', cookie: ownerC })).status, 200);
    assert.ok(db.remoteDeleted.includes('good_file_98765'));

    // Disconnect revokes refresh token & removes DB record
    const disc = await reqApi('/api/drive/disconnect', { method: 'POST', cookie: ownerC });
    assert.equal(disc.status, 200);
    assert.equal(db.driveConnections.has(owner.id), false);
    assert.ok(db.revokedTokens.includes('g_refresh_secret_value'));
  });
});
