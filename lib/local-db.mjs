// Production-grade local SQLite database adapter (uses Node.js 22+/24 built-in `node:sqlite`).
// Automatically used in local development (`server.mjs` or ENABLE_LOCAL_DB=true) when
// SUPABASE_URL/SUPABASE_ANON_KEY are not configured. Disabled on Vercel serverless where
// the filesystem is ephemeral — production always requires remote Supabase PostgreSQL.

import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ApiError } from './http.mjs';

const instances = new Map();

function sha256(val) {
  return createHash('sha256').update(String(val)).digest('hex');
}

function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored.startsWith('scrypt:')) return false;
  const [, salt, hex] = stored.split(':');
  if (!salt || !hex) return false;
  const expected = Buffer.from(hex, 'hex');
  const actual = scryptSync(String(password), salt, expected.length);
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

function nowIso() {
  return new Date().toISOString();
}

function getDb(dbPath) {
  const absPath = dbPath === ':memory:' ? ':memory:' : resolve(dbPath);
  if (instances.has(absPath)) {
    return instances.get(absPath);
  }
  if (absPath !== ':memory:') {
    mkdirSync(dirname(absPath), { recursive: true });
  }
  const db = new DatabaseSync(absPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      email_confirmed_at TEXT,
      provider TEXT NOT NULL DEFAULT 'email',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      refresh_hash TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      entry TEXT NOT NULL,
      revision TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memories_owner_updated ON memories(owner, updated_at DESC);

    CREATE TABLE IF NOT EXISTS media_grants (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      cloud_memory TEXT REFERENCES memories(id) ON DELETE CASCADE,
      recipient TEXT NOT NULL,
      media TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (owner, source, recipient)
    );
    CREATE INDEX IF NOT EXISTS idx_grants_recipient ON media_grants(recipient, created_at DESC);

    CREATE TABLE IF NOT EXISTS invites (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      scope TEXT NOT NULL DEFAULT 'all',
      trips TEXT NOT NULL DEFAULT '[]',
      media_ids TEXT NOT NULL DEFAULT '[]',
      message TEXT NOT NULL DEFAULT '',
      permission TEXT NOT NULL DEFAULT 'listen-only',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (owner, email)
    );
    CREATE INDEX IF NOT EXISTS idx_invites_email ON invites(email);

    CREATE TABLE IF NOT EXISTS circles (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS circle_members (
      circle TEXT NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'viewer',
      created_at TEXT NOT NULL,
      PRIMARY KEY (circle, email)
    );

    CREATE TABLE IF NOT EXISTS circle_posts (
      id TEXT PRIMARY KEY,
      circle TEXT NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      author TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS drive_connections (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      google_email TEXT NOT NULL,
      folder_id TEXT NOT NULL,
      access_token_enc TEXT NOT NULL,
      refresh_token_enc TEXT NOT NULL,
      token_expires_at TEXT NOT NULL,
      scope TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS drive_files (
      file_id TEXT PRIMARY KEY,
      owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
  `);

  instances.set(absPath, db);
  return db;
}

export function closeLocalDbForTests(dbPath) {
  const absPath = dbPath === ':memory:' ? ':memory:' : resolve(dbPath);
  const db = instances.get(absPath);
  if (db) {
    db.close();
    instances.delete(absPath);
  }
}

function toPublicSupabaseUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    email_confirmed_at: row.email_confirmed_at || null,
    app_metadata: { provider: row.provider || 'email' },
    user_metadata: {},
    created_at: row.created_at,
  };
}

function createSession(db, userRow) {
  const accessToken = `mk_at_${randomBytes(32).toString('base64url')}`;
  const refreshToken = `mk_rt_${randomBytes(32).toString('base64url')}`;
  const expiresIn = 3600;
  const expiresAt = Date.now() + expiresIn * 1000;
  db.prepare(
    'INSERT INTO sessions (token_hash, refresh_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(sha256(accessToken), sha256(refreshToken), userRow.id, expiresAt, nowIso());
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_in: expiresIn,
    token_type: 'bearer',
    user: toPublicSupabaseUser(userRow),
  };
}

function resolveUserByToken(db, accessToken) {
  if (!accessToken) return null;
  const row = db
    .prepare(
      `SELECT u.*, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`
    )
    .get(sha256(accessToken));
  if (!row) return null;
  if (row.expires_at < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(accessToken));
    return null;
  }
  return row;
}

function requireUser(db, accessToken, useAdminKey) {
  if (useAdminKey) return { id: '__admin__', email: null, isAdmin: true };
  const user = resolveUserByToken(db, accessToken);
  if (!user) throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required. Please sign in again.');
  return { ...user, isAdmin: false };
}

function parseTablePath(tablePath) {
  const [table, queryStr = ''] = String(tablePath).split('?');
  const params = new URLSearchParams(queryStr);
  const eq = (col) => {
    const raw = params.get(col);
    return raw && raw.startsWith('eq.') ? raw.slice(3) : null;
  };
  return { table, params, eq };
}

function parseJsonCol(val, fallback) {
  if (typeof val !== 'string') return val ?? fallback;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

export async function localAuthRequest(config, path, options = {}) {
  const db = getDb(config.localDbPath);
  const method = String(options.method || 'GET').toUpperCase();
  const body = options.body || {};
  const [cleanPath, qs = ''] = String(path).split('?');
  const params = new URLSearchParams(qs);

  if (cleanPath === '/health') {
    return { status: 'ok', engine: 'sqlite' };
  }

  if (cleanPath === '/user' && method === 'GET') {
    const user = resolveUserByToken(db, options.accessToken);
    if (!user) throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required. Please sign in again.');
    return toPublicSupabaseUser(user);
  }

  if (cleanPath === '/user' && method === 'PUT') {
    const user = resolveUserByToken(db, options.accessToken);
    if (!user) throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required. Please sign in again.');
    if (!body.password) throw new ApiError(400, 'INVALID_PASSWORD', 'Password is required.');
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(body.password), user.id);
    return toPublicSupabaseUser(user);
  }

  if (cleanPath === '/signup' && method === 'POST') {
    const email = String(body.email || '').trim().toLowerCase();
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) {
      throw new ApiError(409, 'USER_EXISTS', 'An account with this email already exists.');
    }
    const id = randomUUID();
    const ts = nowIso();
    // Local dev SQLite has no SMTP server, so accounts are marked confirmed immediately for instant login.
    const confirmedAt = ts;
    db.prepare(
      'INSERT INTO users (id, email, password_hash, email_confirmed_at, provider, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(id, email, hashPassword(body.password), confirmedAt, 'email', ts);
    const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    return createSession(db, userRow);
  }

  if (cleanPath === '/token' && method === 'POST') {
    const grantType = params.get('grant_type');
    if (grantType === 'password') {
      const email = String(body.email || '').trim().toLowerCase();
      const userRow = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (!userRow || !verifyPassword(body.password, userRow.password_hash)) {
        throw new ApiError(401, 'UNAUTHORIZED', 'Invalid email or password.');
      }
      return createSession(db, userRow);
    }
    if (grantType === 'refresh_token') {
      const rt = String(body.refresh_token || '');
      if (!rt) throw new ApiError(401, 'UNAUTHORIZED', 'Session expired. Please sign in again.');
      const sess = db
        .prepare('SELECT s.token_hash, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.refresh_hash = ?')
        .get(sha256(rt));
      if (!sess) throw new ApiError(401, 'UNAUTHORIZED', 'Session expired. Please sign in again.');
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sess.token_hash);
      return createSession(db, sess);
    }
    throw new ApiError(400, 'BAD_REQUEST', 'Unsupported grant type in local SQLite mode.');
  }

  if (cleanPath === '/logout' && method === 'POST') {
    if (options.accessToken) {
      if (params.get('scope') === 'global') {
        const user = resolveUserByToken(db, options.accessToken);
        if (user) {
          db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
        }
      } else {
        db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(options.accessToken));
      }
    }
    return {};
  }

  if (cleanPath === '/recover' && method === 'POST') {
    return {};
  }

  if (cleanPath.startsWith('/admin/users/') && method === 'DELETE') {
    const targetId = decodeURIComponent(cleanPath.split('/').pop());
    db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
    return {};
  }

  throw new ApiError(404, 'NOT_FOUND', `Unsupported local auth endpoint: ${cleanPath}`);
}

function makeRangeHeaders(offset, len, total) {
  const h = new Headers();
  const end = len > 0 ? offset + len - 1 : offset;
  h.set('content-range', `${offset}-${end}/${total}`);
  return h;
}

export async function localRest(config, tablePath, options = {}) {
  const db = getDb(config.localDbPath);
  const method = String(options.method || 'GET').toUpperCase();
  const { table, params, eq } = parseTablePath(tablePath);
  const actor = requireUser(db, options.accessToken, options.useAdminKey);
  const body = options.body || {};
  const ts = nowIso();

  if (table === 'memories') {
    if (method === 'GET') {
      const clauses = [];
      const args = [];
      if (!actor.isAdmin) {
        clauses.push('owner = ?');
        args.push(actor.id);
      } else if (eq('owner')) {
        clauses.push('owner = ?');
        args.push(eq('owner'));
      }
      if (eq('id')) {
        clauses.push('id = ?');
        args.push(eq('id'));
      }
      if (options.mediaRef) {
        clauses.push("(json_extract(entry, '$.media') = ? OR json_extract(entry, '$.voice') = ?)");
        args.push(options.mediaRef, options.mediaRef);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const totalRow = db.prepare(`SELECT COUNT(*) AS c FROM memories ${where}`).get(...args);
      const total = Number(totalRow?.c || 0);
      const limit = Math.min(200, Math.max(1, Number(params.get('limit') || 200)));
      const offset = Math.max(0, Number(params.get('offset') || 0));
      const rows = db
        .prepare(`SELECT * FROM memories ${where} ORDER BY updated_at DESC, id ASC LIMIT ? OFFSET ?`)
        .all(...args, limit, offset)
        .map((r) => ({ ...r, entry: parseJsonCol(r.entry, {}) }));
      return { data: rows, headers: makeRangeHeaders(offset, rows.length, total) };
    }
    if (method === 'POST') {
      const id = body.id || randomUUID();
      const owner = actor.isAdmin ? body.owner : actor.id;
      const rev = body.revision || randomUUID();
      const inserted = db.prepare(
        'INSERT INTO memories (id, owner, entry, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING'
      ).run(id, owner, JSON.stringify(body.entry || {}), rev, ts, ts);
      if (!inserted.changes) throw new ApiError(409, 'CONFLICT', 'This memory already exists.');
      const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
      return { data: [{ ...row, entry: parseJsonCol(row.entry, {}) }], headers: new Headers() };
    }
    if (method === 'PATCH') {
      const id = eq('id');
      const expectedRev = eq('revision');
      const clauses = ['id = ?'];
      const args = [id];
      if (!actor.isAdmin) {
        clauses.push('owner = ?');
        args.push(actor.id);
      }
      if (expectedRev) {
        clauses.push('revision = ?');
        args.push(expectedRev);
      }
      const sets = [];
      const setArgs = [];
      if (body.entry !== undefined) {
        sets.push('entry = ?');
        setArgs.push(JSON.stringify(body.entry));
      }
      if (body.revision !== undefined) {
        sets.push('revision = ?');
        setArgs.push(body.revision);
      }
      sets.push('updated_at = ?');
      setArgs.push(ts);
      const info = db
        .prepare(`UPDATE memories SET ${sets.join(', ')} WHERE ${clauses.join(' AND ')}`)
        .run(...setArgs, ...args);
      if (info.changes === 0) return { data: [], headers: new Headers() };
      const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
      return { data: [{ ...row, entry: parseJsonCol(row.entry, {}) }], headers: new Headers() };
    }
    if (method === 'DELETE') {
      const id = eq('id');
      const existing = db.prepare('SELECT id, owner FROM memories WHERE id = ?').get(id);
      if (!existing || (!actor.isAdmin && existing.owner !== actor.id)) {
        return { data: [], headers: new Headers() };
      }
      db.prepare('DELETE FROM memories WHERE id = ?').run(id);
      return { data: [{ id }], headers: new Headers() };
    }
  }

  if (table === 'media_grants') {
    if (method === 'GET') {
      let rows = db.prepare('SELECT * FROM media_grants ORDER BY created_at DESC').all();
      if (!actor.isAdmin) {
        rows = rows.filter(
          (r) =>
            r.owner === actor.id ||
            (actor.email_confirmed_at && r.recipient === actor.email.toLowerCase())
        );
      }
      if (eq('id')) rows = rows.filter((r) => r.id === eq('id'));
      if (eq('owner')) rows = rows.filter((r) => r.owner === eq('owner'));
      if (eq('source')) rows = rows.filter((r) => r.source === eq('source'));
      if (eq('media')) rows = rows.filter((r) => r.media === eq('media'));
      return { data: rows, headers: new Headers() };
    }
    if (method === 'POST') {
      const id = randomUUID();
      const owner = actor.isAdmin ? body.owner : actor.id;
      const recipient = String(body.recipient || '').trim().toLowerCase();
      try {
        db.prepare(
          'INSERT INTO media_grants (id, owner, source, cloud_memory, recipient, media, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(id, owner, body.source, body.cloud_memory || null, recipient, body.media, ts);
      } catch (err) {
        if (String(err.message).includes('UNIQUE')) {
          throw new ApiError(409, 'CONFLICT', 'This friend already has access to this media.');
        }
        throw err;
      }
      const row = db.prepare('SELECT * FROM media_grants WHERE id = ?').get(id);
      return { data: [row], headers: new Headers() };
    }
    if (method === 'DELETE') {
      const id = eq('id');
      const existing = db.prepare('SELECT * FROM media_grants WHERE id = ?').get(id);
      if (!existing || (!actor.isAdmin && existing.owner !== actor.id)) {
        return { data: [], headers: new Headers() };
      }
      db.prepare('DELETE FROM media_grants WHERE id = ?').run(id);
      return { data: [{ id }], headers: new Headers() };
    }
  }

  if (table === 'invites') {
    if (method === 'GET') {
      let rows = db.prepare('SELECT * FROM invites ORDER BY updated_at DESC').all();
      if (!actor.isAdmin) {
        rows = rows.filter(
          (r) => r.owner === actor.id || r.email === String(actor.email || '').toLowerCase()
        );
      }
      if (eq('id')) rows = rows.filter((r) => r.id === eq('id'));
      if (eq('owner')) rows = rows.filter((r) => r.owner === eq('owner'));
      if (eq('email')) rows = rows.filter((r) => r.email === eq('email'));
      return {
        data: rows.map((r) => ({
          ...r,
          trips: parseJsonCol(r.trips, []),
          media_ids: parseJsonCol(r.media_ids, []),
        })),
        headers: new Headers(),
      };
    }
    if (method === 'POST') {
      const owner = actor.isAdmin ? body.owner : actor.id;
      const email = String(body.email || '').trim().toLowerCase();
      const existing = db.prepare('SELECT id FROM invites WHERE owner = ? AND email = ?').get(owner, email);
      const id = existing?.id || body.id || randomUUID();
      if (existing) {
        db.prepare(
          `UPDATE invites SET display_name = ?, scope = ?, trips = ?, media_ids = ?, message = ?, permission = ?, updated_at = ?
           WHERE id = ?`
        ).run(
          body.display_name || '',
          body.scope || 'all',
          JSON.stringify(body.trips || []),
          JSON.stringify(body.media_ids || []),
          body.message || '',
          body.permission || 'listen-only',
          ts,
          id
        );
      } else {
        db.prepare(
          `INSERT INTO invites (id, owner, email, display_name, scope, trips, media_ids, message, permission, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          owner,
          email,
          body.display_name || '',
          body.scope || 'all',
          JSON.stringify(body.trips || []),
          JSON.stringify(body.media_ids || []),
          body.message || '',
          body.permission || 'listen-only',
          ts,
          ts
        );
      }
      const row = db.prepare('SELECT * FROM invites WHERE id = ?').get(id);
      return {
        data: [{ ...row, trips: parseJsonCol(row.trips, []), media_ids: parseJsonCol(row.media_ids, []) }],
        headers: new Headers(),
      };
    }
    if (method === 'DELETE') {
      const id = eq('id');
      const existing = db.prepare('SELECT id, owner FROM invites WHERE id = ?').get(id);
      if (!existing || (!actor.isAdmin && existing.owner !== actor.id)) {
        return { data: [], headers: new Headers() };
      }
      db.prepare('DELETE FROM invites WHERE id = ?').run(id);
      return { data: [{ id }], headers: new Headers() };
    }
  }

  if (table === 'circles') {
    if (method === 'GET') {
      let rows = db.prepare('SELECT * FROM circles ORDER BY name ASC').all();
      if (!actor.isAdmin) {
        const myEmail = String(actor.email || '').toLowerCase();
        rows = rows.filter(
          (c) =>
            c.owner === actor.id ||
            Boolean(db.prepare('SELECT 1 FROM circle_members WHERE circle = ? AND email = ?').get(c.id, myEmail))
        );
      }
      if (eq('id')) rows = rows.filter((c) => c.id === eq('id'));
      return { data: rows, headers: new Headers() };
    }
    if (method === 'POST') {
      const id = randomUUID();
      const owner = actor.isAdmin ? body.owner : actor.id;
      db.prepare('INSERT INTO circles (id, owner, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(
        id,
        owner,
        body.name,
        ts,
        ts
      );
      return { data: [db.prepare('SELECT * FROM circles WHERE id = ?').get(id)], headers: new Headers() };
    }
    if (method === 'DELETE') {
      const id = eq('id');
      const existing = db.prepare('SELECT id, owner FROM circles WHERE id = ?').get(id);
      if (!existing || (!actor.isAdmin && existing.owner !== actor.id)) return { data: [], headers: new Headers() };
      db.prepare('DELETE FROM circles WHERE id = ?').run(id);
      return { data: [{ id }], headers: new Headers() };
    }
  }

  if (table === 'circle_members') {
    if (method === 'GET') {
      let rows = db.prepare('SELECT * FROM circle_members WHERE circle = ? ORDER BY created_at ASC').all(eq('circle'));
      if (eq('email')) rows = rows.filter((r) => r.email === eq('email').toLowerCase());
      return { data: rows, headers: new Headers() };
    }
    if (method === 'POST') {
      const email = String(body.email || '').toLowerCase();
      try {
        db.prepare('INSERT INTO circle_members (circle, email, role, created_at) VALUES (?, ?, ?, ?)').run(
          body.circle,
          email,
          body.role || 'viewer',
          ts
        );
      } catch (err) {
        if (String(err.message).includes('UNIQUE') || String(err.message).includes('PRIMARY KEY')) {
          throw new ApiError(409, 'CONFLICT', 'This member is already in the circle.');
        }
        throw err;
      }
      return {
        data: [db.prepare('SELECT * FROM circle_members WHERE circle = ? AND email = ?').get(body.circle, email)],
        headers: new Headers(),
      };
    }
    if (method === 'PATCH') {
      const circle = eq('circle');
      const email = String(eq('email') || '').toLowerCase();
      const info = db
        .prepare('UPDATE circle_members SET role = ? WHERE circle = ? AND email = ?')
        .run(body.role, circle, email);
      if (info.changes === 0) return { data: [], headers: new Headers() };
      return {
        data: [db.prepare('SELECT * FROM circle_members WHERE circle = ? AND email = ?').get(circle, email)],
        headers: new Headers(),
      };
    }
    if (method === 'DELETE') {
      db.prepare('DELETE FROM circle_members WHERE circle = ? AND email = ?').run(
        eq('circle'),
        String(eq('email') || '').toLowerCase()
      );
      return { data: [], headers: new Headers() };
    }
  }

  if (table === 'circle_posts') {
    if (method === 'GET') {
      // Voice links and binary streams can query a post without a circle ID.
      // Apply the same membership rule to all of these lookups.
      let rows = actor.isAdmin
        ? db.prepare('SELECT * FROM circle_posts ORDER BY created_at DESC').all()
        : db.prepare(`SELECT p.* FROM circle_posts p JOIN circles c ON c.id = p.circle
            WHERE c.owner = ? OR EXISTS (
              SELECT 1 FROM circle_members m WHERE m.circle = p.circle AND m.email = ?
            ) ORDER BY p.created_at DESC`).all(actor.id, actor.email.toLowerCase());
      if (eq('author')) rows = rows.filter((p) => p.author === eq('author'));
      if (eq('content')) rows = rows.filter((p) => p.content === eq('content'));
      if (eq('id')) rows = rows.filter((p) => p.id === eq('id'));
      if (eq('circle')) rows = rows.filter((p) => p.circle === eq('circle'));
      if (eq('source')) rows = rows.filter((p) => p.source === eq('source'));
      if (eq('kind')) rows = rows.filter((p) => p.kind === eq('kind'));
      return { data: rows, headers: new Headers() };
    }
    if (method === 'POST') {
      const id = randomUUID();
      const author = actor.isAdmin ? body.author : actor.id;
      db.prepare(
        'INSERT INTO circle_posts (id, circle, source, author, kind, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(id, body.circle, body.source, author, body.kind, body.content, ts);
      return { data: [db.prepare('SELECT * FROM circle_posts WHERE id = ?').get(id)], headers: new Headers() };
    }
    if (method === 'DELETE') {
      const id = eq('id');
      db.prepare('DELETE FROM circle_posts WHERE id = ?').run(id);
      return { data: [{ id }], headers: new Headers() };
    }
  }

  if (table === 'drive_connections') {
    if (!actor.isAdmin) throw new ApiError(403, 'FORBIDDEN', 'Server-only table.');
    if (method === 'GET') {
      let rows = db.prepare('SELECT * FROM drive_connections').all();
      if (eq('user_id')) rows = rows.filter((r) => r.user_id === eq('user_id'));
      return { data: rows, headers: new Headers() };
    }
    if (method === 'POST') {
      const existing = db.prepare('SELECT user_id FROM drive_connections WHERE user_id = ?').get(body.user_id);
      if (existing) {
        db.prepare(
          `UPDATE drive_connections SET google_email = ?, folder_id = ?, access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ?, scope = ?, updated_at = ?
           WHERE user_id = ?`
        ).run(
          body.google_email,
          body.folder_id,
          body.access_token_enc,
          body.refresh_token_enc,
          body.token_expires_at,
          body.scope,
          ts,
          body.user_id
        );
      } else {
        db.prepare(
          `INSERT INTO drive_connections (user_id, google_email, folder_id, access_token_enc, refresh_token_enc, token_expires_at, scope, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          body.user_id,
          body.google_email,
          body.folder_id,
          body.access_token_enc,
          body.refresh_token_enc,
          body.token_expires_at,
          body.scope,
          ts,
          ts
        );
      }
      return {
        data: [db.prepare('SELECT * FROM drive_connections WHERE user_id = ?').get(body.user_id)],
        headers: new Headers(),
      };
    }
    if (method === 'PATCH') {
      const uid = eq('user_id');
      const cur = db.prepare('SELECT * FROM drive_connections WHERE user_id = ?').get(uid);
      if (!cur) return { data: [], headers: new Headers() };
      db.prepare(
        'UPDATE drive_connections SET access_token_enc = ?, refresh_token_enc = ?, token_expires_at = ?, updated_at = ? WHERE user_id = ?'
      ).run(
        body.access_token_enc || cur.access_token_enc,
        body.refresh_token_enc || cur.refresh_token_enc,
        body.token_expires_at || cur.token_expires_at,
        ts,
        uid
      );
      return {
        data: [db.prepare('SELECT * FROM drive_connections WHERE user_id = ?').get(uid)],
        headers: new Headers(),
      };
    }
    if (method === 'DELETE') {
      db.prepare('DELETE FROM drive_connections WHERE user_id = ?').run(eq('user_id'));
      return { data: [], headers: new Headers() };
    }
  }

  if (table === 'drive_files') {
    if (method === 'GET') {
      let rows = db.prepare('SELECT * FROM drive_files ORDER BY created_at DESC').all();
      if (!actor.isAdmin) rows = rows.filter((r) => r.owner === actor.id);
      if (eq('owner')) rows = rows.filter((r) => r.owner === eq('owner'));
      if (eq('file_id')) rows = rows.filter((r) => r.file_id === eq('file_id'));
      return { data: rows, headers: new Headers() };
    }
    if (method === 'POST') {
      db.prepare(
        'INSERT OR REPLACE INTO drive_files (file_id, owner, name, mime_type, size_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(body.file_id, actor.isAdmin ? body.owner : actor.id, body.name, body.mime_type, body.size_bytes || 0, ts);
      return {
        data: [db.prepare('SELECT * FROM drive_files WHERE file_id = ?').get(body.file_id)],
        headers: new Headers(),
      };
    }
    if (method === 'DELETE') {
      db.prepare('DELETE FROM drive_files WHERE file_id = ?').run(eq('file_id'));
      return { data: [], headers: new Headers() };
    }
  }

  throw new ApiError(404, 'NOT_FOUND', `Unsupported local table: ${table}`);
}
