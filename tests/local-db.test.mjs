// Integration tests for the connected local SQLite database adapter (`node:sqlite`).

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { handleApiRequest } from '../api/index.mjs';
import { closeLocalDbForTests } from '../lib/local-db.mjs';
import { resetRateLimitsForTests } from '../lib/rate-limit.mjs';

let tmpDir;
let dbPath;
let server;
let apiUrl;
let env;

async function reqApi(path, { method = 'GET', body, cookie } = {}) {
  const headers = { Origin: apiUrl, 'X-Requested-With': 'Musafir' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  const resp = await fetch(`${apiUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await resp.json();
  const setCookies = typeof resp.headers.getSetCookie === 'function' ? resp.headers.getSetCookie() : [];
  return { status: resp.status, json, setCookies };
}

const ck = (setCookies) => setCookies.map((c) => c.split(';')[0]).join('; ');

before(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'musafir-sqlite-test-'));
  dbPath = join(tmpDir, 'test.db');
  env = {
    LOCAL_DB_AUTO: 'true',
    LOCAL_DB_PATH: dbPath,
    LOCAL_UPLOADS_DIR: join(tmpDir, 'uploads'),
    RATE_LIMIT_AUTH_MAX: '50',
    RATE_LIMIT_API_MAX: '200',
    NODE_ENV: 'test',
  };
  server = createServer((req, res) => handleApiRequest(req, res, env));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  apiUrl = `http://127.0.0.1:${server.address().port}`;
  env.APP_ORIGIN = apiUrl;
});

after(async () => {
  await new Promise((r) => server.close(r));
  closeLocalDbForTests(dbPath);
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('Local SQLite database integration', () => {
  test('reports healthy local-sqlite mode and persists users, memories, invites, and RBAC', async () => {
    resetRateLimitsForTests();

    const health = await reqApi('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.dbMode, 'local-sqlite');
    assert.equal(health.json.upstream, 'healthy');

    // Sign up user A (scrypt password hashing + HttpOnly session cookie)
    const sA = await reqApi('/api/auth/signup', {
      method: 'POST',
      body: { email: 'alice@local.test', password: 'Strong!Password99' },
    });
    assert.equal(sA.status, 201);
    assert.equal(sA.json.authenticated, true);
    const cookieA = ck(sA.setCookies);

    // Wrong password rejected
    const badLogin = await reqApi('/api/auth/login', {
      method: 'POST',
      body: { email: 'alice@local.test', password: 'Wrong!Password99' },
    });
    assert.equal(badLogin.status, 401);

    // Valid login succeeds
    const goodLogin = await reqApi('/api/auth/login', {
      method: 'POST',
      body: { email: 'alice@local.test', password: 'Strong!Password99' },
    });
    assert.equal(goodLogin.status, 200);

    // Create memory in SQLite + optimistic concurrency check
    const memId = randomUUID();
    const created = await reqApi(`/api/memories/${memId}`, {
      method: 'PUT',
      cookie: cookieA,
      body: {
        title: 'Spiti Dusk',
        place: 'Kaza',
        trip: 'Spiti 2026',
        date: '2026-09-01',
        mood: 'Peaceful',
        note: 'Silent valley',
        media: 'data:image/webp;base64,UklGRg==',
      },
    });
    assert.equal(created.status, 201);
    const rev1 = created.json.item.revision;

    const list = await reqApi('/api/memories', { cookie: cookieA });
    assert.equal(list.status, 200);
    assert.equal(list.json.items.length, 1);
    assert.equal(list.json.items[0].title, 'Spiti Dusk');

    const stale = await reqApi(`/api/memories/${memId}`, {
      method: 'PUT',
      cookie: cookieA,
      body: { title: 'Stale', date: '2026-09-01', expectedRevision: randomUUID() },
    });
    assert.equal(stale.status, 409);

    // Persist an Invite & Access Control record in SQLite
    const inv = await reqApi('/api/invites', {
      method: 'POST',
      cookie: cookieA,
      body: {
        email: 'rahul@gmail.com',
        displayName: 'Rahul',
        scope: 'trips',
        trips: ['Spiti 2026'],
        message: 'Listen to how calm this evening was!',
      },
    });
    assert.equal(inv.status, 201);
    assert.equal(inv.json.item.email, 'rahul@gmail.com');
    assert.equal(inv.json.item.displayName, 'Rahul');

    const invites = await reqApi('/api/invites', { cookie: cookieA });
    assert.equal(invites.status, 200);
    assert.equal(invites.json.items.length, 1);

    // Second user cannot see Alice's memories or delete Alice's invite
    const sB = await reqApi('/api/auth/signup', {
      method: 'POST',
      body: { email: 'bob@local.test', password: 'Strong!Password99' },
    });
    const cookieB = ck(sB.setCookies);
    assert.equal((await reqApi('/api/memories', { cookie: cookieB })).json.items.length, 0);
    assert.equal(
      (await reqApi(`/api/invites/${inv.json.item.id}`, { method: 'DELETE', cookie: cookieB })).status,
      404
    );

    // Alice can delete her own invite
    assert.equal(
      (await reqApi(`/api/invites/${inv.json.item.id}`, { method: 'DELETE', cookie: cookieA })).status,
      200
    );
    assert.equal((await reqApi('/api/invites', { cookie: cookieA })).json.items.length, 0);
    assert.ok(rev1);
  });

  test('supports codecs=opus voice notes, local binary upload/Range streaming, invite view, resend fallback, and logout-all', async () => {
    resetRateLimitsForTests();
    const alice = await reqApi('/api/auth/signup', {
      method: 'POST',
      body: { email: 'media-owner@local.test', password: 'Strong!Password99' },
    });
    const aliceC1 = ck(alice.setCookies);
    const aliceC2 = ck(
      (await reqApi('/api/auth/login', {
        method: 'POST',
        body: { email: 'media-owner@local.test', password: 'Strong!Password99' },
      })).setCookies
    );

    const rahul = await reqApi('/api/auth/signup', {
      method: 'POST',
      body: { email: 'rahul-viewer@local.test', password: 'Strong!Password99' },
    });
    const rahulC = ck(rahul.setCookies);

    const stranger = await reqApi('/api/auth/signup', {
      method: 'POST',
      body: { email: 'stranger2@local.test', password: 'Strong!Password99' },
    });
    const strangerC = ck(stranger.setCookies);

    // 1. Local binary video upload & Range (206) streaming
    const videoBytes = Buffer.from('0123456789ABCDEF');
    const upResp = await fetch(`${apiUrl}/api/media/local-upload`, {
      method: 'POST',
      headers: {
        Origin: apiUrl,
        'X-Requested-With': 'Musafir',
        'Content-Type': 'video/mp4',
        'X-File-Name': 'sunset.mp4',
        Cookie: aliceC1,
      },
      body: videoBytes,
    });
    assert.equal(upResp.status, 201);
    const up = await upResp.json();
    assert.ok(up.ref.startsWith('local:'));

    // 2. Memory with local: video ref + audio/webm;codecs=opus voice note passes validation!
    const memId = randomUUID();
    const mem = await reqApi(`/api/memories/${memId}`, {
      method: 'PUT',
      cookie: aliceC1,
      body: {
        title: 'Leh Ride',
        trip: 'Ladakh',
        date: '2026-09-10',
        video: true,
        media: up.ref,
        voice: 'data:audio/webm;codecs=opus;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQRChYECGFOAZw==',
      },
    });
    assert.equal(mem.status, 201);

    // 3. Owner Range stream works; stranger denied (403)
    const ownerRange = await fetch(`${apiUrl}/api/media/local/${up.fileId}`, {
      headers: { Cookie: aliceC1, Range: 'bytes=0-3' },
    });
    assert.equal(ownerRange.status, 206);
    assert.equal(await ownerRange.text(), '0123');

    const strangerStream = await fetch(`${apiUrl}/api/media/local/${up.fileId}`, {
      headers: { Cookie: strangerC },
    });
    assert.equal(strangerStream.status, 403);

    // 4. Create trip invite for Rahul -> Rahul can view gallery AND stream video!
    const inv = await reqApi('/api/invites', {
      method: 'POST',
      cookie: aliceC1,
      body: {
        email: 'rahul-viewer@local.test',
        displayName: 'Rahul',
        scope: 'trips',
        trips: ['Ladakh'],
        message: 'Check out Leh!',
      },
    });
    assert.equal(inv.status, 201);
    assert.equal(inv.json.emailDelivery.sent, false);

    const resend = await reqApi(`/api/invites/${inv.json.item.id}/resend`, {
      method: 'POST',
      cookie: aliceC1,
    });
    assert.equal(resend.status, 200);
    assert.equal(resend.json.emailDelivery.reason, 'EMAIL_NOT_CONFIGURED');

    const rahulView = await reqApi(`/api/invites/view/${inv.json.item.id}`, { cookie: rahulC });
    assert.equal(rahulView.status, 200);
    assert.equal(rahulView.json.items.length, 1);
    assert.equal(rahulView.json.items[0].title, 'Leh Ride');

    const rahulStream = await fetch(`${apiUrl}/api/media/local/${up.fileId}`, {
      headers: { Cookie: rahulC },
    });
    assert.equal(rahulStream.status, 200);
    assert.equal(await rahulStream.text(), '0123456789ABCDEF');

    // RLS hides unowned/uninvited invite completely (404 avoids existence leakage)
    const strangerView = await reqApi(`/api/invites/view/${inv.json.item.id}`, { cookie: strangerC });
    assert.equal(strangerView.status, 404);

    // 5. logout-all invalidates BOTH Alice sessions (aliceC1 and aliceC2)
    const outAll = await reqApi('/api/auth/logout-all', { method: 'POST', cookie: aliceC1 });
    assert.equal(outAll.status, 200);
    const s1 = await reqApi('/api/auth/session', { cookie: aliceC1 });
    const s2 = await reqApi('/api/auth/session', { cookie: aliceC2 });
    assert.equal(s1.json.authenticated, false);
    assert.equal(s2.json.authenticated, false);
  });
});
