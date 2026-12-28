// Integration tests for the connected local SQLite database adapter (`node:sqlite`).

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { handleApiRequest } from '../api/index.mjs';
import { getConfig } from '../lib/config.mjs';
import { closeLocalDbForTests, localRest } from '../lib/local-db.mjs';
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
  test('respects explicit database settings and never auto-enables SQLite in production', () => {
    const dev = { LOCAL_DB_AUTO: 'true' };
    assert.equal(getConfig(dev).dbMode, 'local-sqlite');
    for (const flags of [
      { NODE_ENV: 'production' }, { VERCEL: '1' }, { REQUIRE_REMOTE_DB: 'true' },
      { ENABLE_LOCAL_DB: 'false' }, { SUPABASE_URL: 'https://example.test' },
    ]) {
      assert.equal(getConfig({ ...dev, ...flags }).dbMode, 'unconfigured');
    }
  });

  test('keeps in-memory SQLite sessions across requests and rejects edits of deleted memories', async () => {
    const savedPath = env.LOCAL_DB_PATH;
    env.LOCAL_DB_PATH = ':memory:';
    try {
      const signup = await reqApi('/api/auth/signup', {
        method: 'POST', body: { email: 'test@memory.test', password: 'Strong!Password99' },
      });
      const cookie = ck(signup.setCookies);
      const path = '/api/memories/' + randomUUID();
      const body = { title: 'First draft', date: '2026-09-02' };
      const created = await reqApi(path, { cookie, body, method: 'PUT' });
      assert.equal(created.status, 201);
      assert.equal((await reqApi(path, { cookie, method: 'DELETE' })).status, 200);
      const stale = await reqApi(path, {
        cookie, method: 'PUT', body: { ...body, expectedRevision: created.json.item.revision },
      });
      assert.equal(stale.status, 409);
      assert.equal((await reqApi(path, { cookie })).status, 404);
    } finally {
      closeLocalDbForTests(':memory:');
      env.LOCAL_DB_PATH = savedPath;
    }
  });

  test('paginates account exports and invites beyond the first 200 memories', async () => {
    const user = await reqApi('/api/auth/signup', {
      method: 'POST', body: { email: 'pages@local.test', password: 'Strong!Password99' },
    });
    const cookie = ck(user.setCookies);
    const config = getConfig(env);
    const ids = [];
    for (let i = 0; i < 202; i++) {
      const id = randomUUID();
      ids.push(id);
      await localRest(config, 'memories', {
        method: 'POST', useAdminKey: true,
        body: { id, owner: user.json.user.id, entry: { title: 'Page ' + i, date: '2026-01-01', media: '/lake.jpg' } },
      });
    }
    const backup = await reqApi('/api/account/export', { cookie });
    assert.equal(backup.json.count, ids.length);
    assert.deepEqual(new Set(backup.json.memories.map((item) => item.id)), new Set(ids));
    const selected = backup.json.memories.at(-1).id;
    const invite = await reqApi('/api/invites', {
      cookie, method: 'POST', body: { email: 'reader@local.test', scope: 'media', mediaIds: [selected] },
    });
    const path = '/api/invites/view/' + invite.json.item.id;
    const first = await reqApi(path + '?limit=200', { cookie });
    assert.deepEqual(first.json.items, []);
    assert.equal(first.json.nextOffset, 200);
    const last = await reqApi(path + '?offset=200', { cookie });
    assert.deepEqual(last.json.items.map((item) => item.id), [selected]);
    assert.equal(last.json.nextOffset, null);
  });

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
        note: 'Private text',
        lat: 34.15,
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

    for (const [range, status, expected] of [
      ['bytes=-4', 206, 'CDEF'], ['bytes=13-', 206, 'DEF'],
      ['bytes=-99', 206, videoBytes.toString()], ['bytes=-0', 416, ''], ['bytes=16-', 416, ''],
    ]) {
      const result = await fetch(apiUrl + up.url, { headers: { Cookie: aliceC1, Range: range } });
      assert.equal(result.status, status);
      assert.equal(await result.text(), expected);
    }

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

    assert.ok(!('note' in rahulView.json.items[0]));
    assert.ok(!('lat' in rahulView.json.items[0]));
    const rahulStream = await fetch(`${apiUrl}/api/media/local/${up.fileId}`, {
      headers: { Cookie: rahulC },
    });
    assert.equal(rahulStream.status, 200);
    assert.equal(await rahulStream.text(), '0123456789ABCDEF');

    // RLS hides unowned/uninvited invite completely (404 avoids existence leakage)
    const strangerView = await reqApi(`/api/invites/view/${inv.json.item.id}`, { cookie: strangerC });
    assert.equal(strangerView.status, 404);

    // Editing scope must change both gallery and stream access.
    const update = await reqApi('/api/invites', {
      method: 'POST', cookie: aliceC1,
      body: { id: inv.json.item.id, email: 'rahul-viewer@local.test', scope: 'trips', trips: ['Other'] },
    });
    assert.equal(update.status, 201);
    const viewPath = '/api/invites/view/' + inv.json.item.id;
    const stream = () => fetch(apiUrl + up.url, { headers: { Cookie: rahulC } });
    assert.deepEqual((await reqApi(viewPath, { cookie: rahulC })).json.items, []);
    assert.equal((await stream()).status, 403);
    const future = await reqApi('/api/memories', {
      method: 'POST', cookie: aliceC1,
      body: { trip: 'Other', title: 'Later', date: '2026-01-01', unlock: '2999-01-01', media: up.ref, video: true },
    });
    assert.equal(future.status, 201);
    assert.equal((await stream()).status, 403);
    assert.deepEqual((await reqApi(viewPath, { cookie: rahulC })).json.items, []);

    // A separate circle share grants its members access only while they belong.
    const circle = await reqApi('/api/circles', { method: 'POST', cookie: aliceC1, body: { name: 'Team' } });
    const circlePath = '/api/circles/' + circle.json.item.id;
    const email = 'rahul-viewer@local.test';
    assert.equal((await reqApi(circlePath + '/members', { method: 'POST', cookie: aliceC1, body: { email } })).status, 201);
    for (const [kind, content] of [['voice', mem.json.item.voice], ['video', up.ref]]) {
      const post = await reqApi(circlePath + '/posts', {
        method: 'POST', cookie: aliceC1, body: { kind, content, source: memId },
      });
      assert.equal(post.status, 201);
    }
    const voicePath = '/api/circles/voice/' + memId;
    assert.equal((await reqApi(voicePath, { cookie: rahulC })).status, 200);
    assert.equal((await reqApi(voicePath, { cookie: strangerC })).status, 404);
    assert.equal((await stream()).status, 200);
    assert.equal((await reqApi(circlePath + '/members?email=' + email, { method: 'DELETE', cookie: aliceC1 })).status, 200);
    assert.equal((await reqApi(voicePath, { cookie: rahulC })).status, 404);
    assert.equal((await stream()).status, 403);

    // 5. logout-all invalidates BOTH Alice sessions (aliceC1 and aliceC2)
    const outAll = await reqApi('/api/auth/logout-all', { method: 'POST', cookie: aliceC1 });
    assert.equal(outAll.status, 200);
    const s1 = await reqApi('/api/auth/session', { cookie: aliceC1 });
    const s2 = await reqApi('/api/auth/session', { cookie: aliceC2 });
    assert.equal(s1.json.authenticated, false);
    assert.equal(s2.json.authenticated, false);
  });
});
