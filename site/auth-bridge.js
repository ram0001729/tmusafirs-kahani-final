/* Musafir's Kahani — Production Backend & Authentication Bridge.
 *
 * Routes all authentication and cloud database operations through the server-side
 * /api/* endpoints using HttpOnly session cookies (no JWTs in localStorage).
 */
(() => {
  'use strict';

  const CSRF_HEADER = { 'X-Requested-With': 'Musafir' };
  const STORAGE_URL_CACHE = new Map();
  const DRIVE_PREF_KEY = 'mkStorageProvider';

  let cachedConfig = null;
  let currentUser = null;
  let cachedDriveStatus = null;
  let lastSyncMessage = '';
  let autoSyncTimer = null;

  const EMAIL_RE = /^[^\s@<>()[\]\\.,;:"']+@[^\s@<>()[\]\\.,;:"']+\.[^\s@<>()[\]\\.,;:"']{2,}$/;

  function escHtml(v) {
    return String(v ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  function readLocalIndexedDbEntries() {
    return new Promise((resolve) => {
      try {
        const req = indexedDB.open('keyval-store');
        req.onupgradeneeded = () => req.result.createObjectStore('keyval');
        req.onerror = () => resolve([]);
        req.onsuccess = () => {
          try {
            const db = req.result;
            if (!db.objectStoreNames.contains('keyval')) return resolve([]);
            const tx = db.transaction('keyval', 'readonly');
            const get = tx.objectStore('keyval').get('entries');
            db.close();
            get.onsuccess = () => resolve(Array.isArray(get.result) ? get.result : []);
            get.onerror = () => resolve([]);
          } catch {
            resolve([]);
          }
        };
      } catch {
        resolve([]);
      }
    });
  }

  async function listAllMemories() {
    const items = [];
    while (true) {
      const res = await apiFetch(`/api/memories?limit=100&offset=${items.length}`);
      const page = res?.items || [];
      items.push(...page);
      if (!res?.pagination?.hasMore || !page.length) return items;
    }
  }

  async function pushAllMemories(onProgress) {
    if (!currentUser) throw new Error('Sign in first.');
    const localEntries = await readLocalIndexedDbEntries();
    const validLocal = localEntries.filter((e) => e && !e.sealed && e.id && e.title && e.date);

    // Fetch existing cloud memories so inline base64 photos can also migrate into Drive if newly linked.
    const cloudItems = await listAllMemories();
    const cloudIds = new Set(cloudItems.map((m) => m.id));

    const queue = [];
    for (const loc of validLocal) {
      if (!cloudIds.has(loc.id)) queue.push({ mode: 'create', item: loc });
    }
    const driveReady = cachedConfig?.googleDriveEnabled && (await fetchDriveStatus())?.connected;
    if (driveReady && (localStorage.getItem(DRIVE_PREF_KEY) || 'gdrive') === 'gdrive') {
      for (const cm of cloudItems) {
        const hasInline =
          (typeof cm.media === 'string' && /^data:(image|video)\//i.test(cm.media)) ||
          (typeof cm.voice === 'string' && /^data:audio\//i.test(cm.voice));
        if (hasInline) queue.push({ mode: 'migrate', item: cm });
      }
    }

    let done = 0;
    for (const task of queue) {
      const { id, owner, revision, updatedAt, ...entry } = task.item;
      const prepared = await offloadEntryMediaToDrive(entry);
      await apiFetch(`/api/memories/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: { id, entry: prepared, expectedRevision: task.mode === 'migrate' ? revision : undefined },
      });
      done++;
      onProgress?.(done, queue.length);
    }
    return done;
  }

  async function pullSharedUpdates() {
    if (!currentUser) return { received: 0, sent: 0, circles: 0 };
    const [grantsRes, circlesRes] = await Promise.all([
      apiFetch('/api/media-grants'),
      apiFetch('/api/circles'),
    ]);
    const grants = grantsRes?.items || [];
    const received = grants.filter((g) => g.owner !== currentUser.id).length;
    const sent = grants.filter((g) => g.owner === currentUser.id).length;
    const circles = (circlesRes?.items || []).length;
    lastSyncMessage = `Synced at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${received} shared with you, ${circles} circle${circles === 1 ? '' : 's'}.`;
    return { received, sent, circles };
  }

  function startAutoSync() {
    if (autoSyncTimer) return;
    const tick = () => {
      if (!currentUser || document.visibilityState !== 'visible') return;
      pullSharedUpdates().catch(() => {});
    };
    autoSyncTimer = setInterval(tick, 30_000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') tick();
    });
  }

  function safeMediaUrl(raw) {
    if (typeof raw !== 'string') return '';
    const v = raw.trim();
    if (!v) return '';
    if (/^(javascript|vbscript|data:text\/|data:image\/svg)/i.test(v)) return '';
    const displayUrl = toDisplayUrl(v);
    if (displayUrl !== v) return displayUrl;
    if (/^storage:[0-9a-f-]{36}\/[a-zA-Z0-9._/-]+$/i.test(v) && !v.includes('..')) return v;
    if (/^(https:\/\/|\/(?!\/)|data:(image\/(jpeg|jpg|png|webp|gif|avif)|video\/(mp4|webm|quicktime|ogg)|audio\/(mpeg|mp3|wav|webm|ogg|mp4|aac|x-m4a|flac))(?:;\s*codecs=[a-zA-Z0-9.,_-]+)?;base64,)/i.test(v)) {
      return v;
    }
    return '';
  }

  function extForMime(mimeType) {
    const map = {
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'image/avif': 'avif',
      'video/mp4': 'mp4',
      'video/webm': 'webm',
      'video/quicktime': 'mov',
      'video/ogg': 'ogv',
      'audio/mpeg': 'mp3',
      'audio/mp3': 'mp3',
      'audio/wav': 'wav',
      'audio/webm': 'webm',
      'audio/ogg': 'ogg',
      'audio/mp4': 'm4a',
      'audio/aac': 'aac',
      'audio/x-m4a': 'm4a',
      'audio/flac': 'flac',
    };
    return map[mimeType] || 'bin';
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  async function fetchDriveStatus(force = false) {
    if (cachedDriveStatus && !force) return cachedDriveStatus;
    try {
      cachedDriveStatus = await apiFetch('/api/drive/status');
    } catch {
      cachedDriveStatus = { enabled: Boolean(cachedConfig?.googleDriveEnabled), connected: false };
    }
    return cachedDriveStatus;
  }

  async function uploadToDrive(file, fileName = null) {
    const mimeType = (file.type || 'application/octet-stream').toLowerCase();
    const name = fileName || file.name || `musafir-${Date.now()}.${extForMime(mimeType)}`;
    const session = await apiFetch('/api/drive/upload-session', {
      method: 'POST',
      body: { name, mimeType, sizeBytes: file.size },
    });

    const uploadResp = await fetch(session.uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': mimeType,
      },
      body: file,
    });
    if (!uploadResp.ok) {
      throw new Error('Google Drive upload failed. Please try again.');
    }

    const uploadedMeta = await uploadResp.json();
    if (!uploadedMeta?.id) {
      throw new Error('Google Drive did not return a file ID.');
    }

    const confirmed = await apiFetch('/api/drive/files/confirm', {
      method: 'POST',
      body: { fileId: uploadedMeta.id },
    });
    cachedDriveStatus = null;
    return confirmed;
  }

  function toDisplayUrl(val) {
    if (typeof val !== 'string') return val;
    if (/^gdrive:([a-zA-Z0-9_-]{8,128})$/.test(val)) {
      return `/api/drive/files/${encodeURIComponent(val.slice('gdrive:'.length))}`;
    }
    if (/^local:([0-9a-f-]{36}\.[a-z0-9]{2,5})$/i.test(val)) {
      return `/api/media/local/${encodeURIComponent(val.slice('local:'.length))}`;
    }
    return val;
  }

  function toCanonicalRef(val) {
    if (typeof val !== 'string') return val;
    const m = /^\/api\/drive\/files\/([a-zA-Z0-9_-]{8,128})(?:#.*)?$/.exec(val.trim());
    if (m) return `gdrive:${decodeURIComponent(m[1])}`;
    const lm = /^\/api\/media\/local\/([0-9a-f-]{36}\.[a-z0-9]{2,5})(?:#.*)?$/i.exec(val.trim());
    if (lm) return `local:${decodeURIComponent(lm[1])}`;
    return val;
  }

  function dataUrlToBlob(dataUrl) {
    const match = /^data:([^;,]+)(?:;[^,]*)?;base64,(.+)$/i.exec(dataUrl);
    if (!match) return null;
    const mimeType = match[1].toLowerCase();
    const bin = atob(match[2].replace(/\s+/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mimeType });
  }

  async function compressImageBlob(blob, maxDim = 1600, quality = 0.84) {
    if (!blob || !/^image\/(jpeg|jpg|png|webp)$/i.test(blob.type) || blob.size < 450_000) {
      return blob;
    }
    try {
      const bitmap = await createImageBitmap(blob);
      const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
      if (scale === 1 && blob.size < 900_000) {
        bitmap.close?.();
        return blob;
      }
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close?.();
      const outBlob = await new Promise((res) => canvas.toBlob(res, 'image/webp', quality));
      if (outBlob && outBlob.size > 0 && outBlob.size < blob.size) {
        return outBlob;
      }
    } catch {
      // Fallback to original blob if browser can't transcode
    }
    return blob;
  }

  async function uploadToLocalMedia(blob, fileName = 'memory') {
    const mimeType = (blob.type === 'image/jpg' ? 'image/jpeg' : blob.type || 'application/octet-stream').toLowerCase();
    const resp = await fetch('/api/media/local-upload', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        ...CSRF_HEADER,
        'Content-Type': mimeType,
        'X-File-Name': encodeURIComponent(fileName).slice(0, 120),
      },
      body: blob,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data?.error?.message || 'Local media upload failed.');
    }
    return data;
  }

  async function offloadEntryMediaToDrive(entry) {
    if (!entry || typeof entry !== 'object') return entry;
    const updated = { ...entry };
    // Always canonicalize /api/drive/files/<id> and /api/media/local/<id> before storing in DB.
    for (const field of ['media', 'voice']) {
      if (typeof updated[field] === 'string') {
        updated[field] = toCanonicalRef(updated[field]);
      }
    }

    const wantDrive = (localStorage.getItem(DRIVE_PREF_KEY) || 'gdrive') === 'gdrive' && cachedConfig?.googleDriveEnabled;
    const driveStatus = wantDrive ? await fetchDriveStatus() : null;
    const useDrive = Boolean(driveStatus?.connected);
    const useLocalDisk = !useDrive && Boolean(cachedConfig?.localMediaEnabled);

    for (const field of ['media', 'voice']) {
      const val = updated[field];
      if (typeof val !== 'string' || !/^data:(image|video|audio)\/[^,]+;base64,/i.test(val)) continue;
      let blob = dataUrlToBlob(val);
      if (!blob) continue;
      const originalSize = blob.size;
      if (field === 'media' && /^image\//i.test(blob.type)) {
        blob = await compressImageBlob(blob);
      }
      const mime = blob.type === 'image/jpg' ? 'image/jpeg' : blob.type;
      const name = `${(updated.title || 'memory').slice(0, 40)}-${field}.${extForMime(mime)}`;
      const fileObj = blob.type === mime ? blob : new Blob([blob], { type: mime });

      if (useDrive) {
        const confirmed = await uploadToDrive(fileObj, name);
        updated[field] = confirmed.ref;
      } else if (useLocalDisk) {
        const uploaded = await uploadToLocalMedia(fileObj, name);
        updated[field] = uploaded.ref;
      } else if (field === 'media' && blob.size !== originalSize) {
        // Keep compressed data URL inline for smaller DB footprint
        updated[field] = await new Promise((resolve) => {
          const r = new FileReader();
          r.onload = () => resolve(String(r.result));
          r.onerror = () => resolve(val);
          r.readAsDataURL(fileObj);
        });
      }
    }
    return updated;
  }

  async function apiFetch(path, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = {
      Accept: 'application/json',
      ...CSRF_HEADER,
      ...(options.headers || {}),
    };
    let body = options.body;
    if (body !== undefined && typeof body !== 'string') {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }

    const resp = await fetch(path, {
      method,
      headers,
      body,
      credentials: 'same-origin',
    });

    let data = null;
    const text = await resp.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { error: { message: 'Unexpected response from server.' } };
      }
    }

    if (!resp.ok) {
      const msg = data?.error?.message || `Request failed (${resp.status})`;
      const err = new Error(msg);
      err.status = resp.status;
      err.code = data?.error?.code || 'API_ERROR';
      throw err;
    }
    return data;
  }

  async function loadConfig() {
    if (cachedConfig) return cachedConfig;
    try {
      cachedConfig = await apiFetch('/api/config');
    } catch {
      cachedConfig = {
        configured: false,
        authMode: 'local-only',
        allowSignups: false,
        oauthProviders: [],
        accountDeletionEnabled: false,
      };
    }
    return cachedConfig;
  }

  // Translates Supabase-style query builder calls from the bundled UI into our
  // hardened REST /api/* calls while keeping HttpOnly cookies as the sole credential.
  class QueryBuilder {
    constructor(table) {
      this.table = table;
      this.op = 'select';
      this.columns = '*';
      this.filters = [];
      this.orderBy = null;
      this.limitVal = null;
      this.payload = null;
      this.mode = 'many'; // 'many' | 'single' | 'maybeSingle'
    }

    select(columns = '*') {
      if (this.op === 'select') this.columns = columns;
      return this;
    }

    insert(payload) {
      this.op = 'insert';
      this.payload = payload;
      return this;
    }

    upsert(payload) {
      this.op = 'upsert';
      this.payload = payload;
      return this;
    }

    update(payload) {
      this.op = 'update';
      this.payload = payload;
      return this;
    }

    delete() {
      this.op = 'delete';
      return this;
    }

    eq(column, value) {
      this.filters.push([column, value]);
      return this;
    }

    order(column, opts = {}) {
      this.orderBy = { column, ascending: opts.ascending !== false };
      return this;
    }

    limit(n) {
      this.limitVal = n;
      return this;
    }

    single() {
      this.mode = 'single';
      return this;
    }

    maybeSingle() {
      this.mode = 'maybeSingle';
      return this;
    }

    getFilter(col) {
      const hit = this.filters.find(([k]) => k === col);
      return hit ? hit[1] : undefined;
    }

    then(resolve, reject) {
      return this.execute().then(resolve, reject);
    }

    async execute() {
      try {
        const data = await this.dispatch();
        return { data, error: null };
      } catch (err) {
        if (this.mode === 'maybeSingle' && err?.status === 404) {
          return { data: null, error: null };
        }
        return { data: null, error: err };
      }
    }

    async dispatch() {
      if (this.table === 'memories') {
        if (this.op === 'select') {
          return (await listAllMemories()).map(({ id, owner, revision, updatedAt, ...entry }) => ({
            id, owner, revision, updated_at: updatedAt,
            entry: { ...entry, media: toDisplayUrl(entry.media), voice: toDisplayUrl(entry.voice) },
          }));
        }
        if (this.op === 'upsert' || this.op === 'insert') {
          const p = this.payload || {};
          const preparedEntry = await offloadEntryMediaToDrive(p.entry);
          const res = await apiFetch(`/api/memories/${encodeURIComponent(p.id)}`, {
            method: 'PUT',
            body: {
              id: p.id,
              entry: preparedEntry,
              expectedRevision: p.revision || p.entry?.revision || undefined,
            },
          });
          const item = res.item;
          return { ...item, media: toDisplayUrl(item.media), voice: toDisplayUrl(item.voice) };
        }
        if (this.op === 'delete') {
          const id = this.getFilter('id');
          await apiFetch(`/api/memories/${encodeURIComponent(id)}`, { method: 'DELETE' });
          return { id };
        }
      }

      if (this.table === 'media_grants') {
        if (this.op === 'select') {
          const id = this.getFilter('id');
          if (id) {
            const isCheck = this.columns === 'id';
            const res = await apiFetch(
              `/api/media-grants/${encodeURIComponent(id)}${isCheck ? '?check=1' : ''}`
            );
            const item = res?.item || null;
            if (item?.media) item.media = toDisplayUrl(item.media);
            return item;
          }
          const source = this.getFilter('source');
          const qs = source ? `?source=${encodeURIComponent(source)}` : '';
          const res = await apiFetch(`/api/media-grants${qs}`);
          return res?.items || [];
        }
        if (this.op === 'insert') {
          const payload = { ...this.payload, media: toCanonicalRef(this.payload?.media) };
          const res = await apiFetch('/api/media-grants', {
            method: 'POST',
            body: payload,
          });
          return res?.item || null;
        }
        if (this.op === 'delete') {
          const id = this.getFilter('id');
          const res = await apiFetch(`/api/media-grants/${encodeURIComponent(id)}`, {
            method: 'DELETE',
          });
          return this.mode === 'single' ? { id: res?.id || id } : res;
        }
      }

      if (this.table === 'circles') {
        if (this.op === 'select') {
          const res = await apiFetch('/api/circles');
          return res?.items || [];
        }
        if (this.op === 'insert') {
          const res = await apiFetch('/api/circles', {
            method: 'POST',
            body: this.payload,
          });
          return res?.item || null;
        }
        if (this.op === 'delete') {
          const id = this.getFilter('id');
          await apiFetch(`/api/circles/${encodeURIComponent(id)}`, { method: 'DELETE' });
          return { id };
        }
      }

      if (this.table === 'circle_members') {
        const circleId = this.getFilter('circle') || this.payload?.circle;
        if (this.op === 'select') {
          const res = await apiFetch(`/api/circles/${encodeURIComponent(circleId)}/members`);
          return res?.items || [];
        }
        if (this.op === 'insert') {
          const res = await apiFetch(`/api/circles/${encodeURIComponent(circleId)}/members`, {
            method: 'POST',
            body: { email: this.payload.email, role: this.payload.role },
          });
          return res?.item || null;
        }
        if (this.op === 'update') {
          const email = this.getFilter('email');
          const res = await apiFetch(`/api/circles/${encodeURIComponent(circleId)}/members`, {
            method: 'PATCH',
            body: { email, role: this.payload.role },
          });
          return res?.item || null;
        }
        if (this.op === 'delete') {
          const email = this.getFilter('email');
          await apiFetch(
            `/api/circles/${encodeURIComponent(circleId)}/members?email=${encodeURIComponent(email)}`,
            { method: 'DELETE' }
          );
          return { email };
        }
      }

      if (this.table === 'circle_posts') {
        if (this.op === 'select') {
          const id = this.getFilter('id');
          if (id) {
            const res = await apiFetch(`/api/circle-posts/${encodeURIComponent(id)}`);
            const item = res?.item || null;
            if (item?.content) item.content = toDisplayUrl(item.content);
            return item;
          }
          const source = this.getFilter('source');
          const kind = this.getFilter('kind');
          if (source && kind === 'voice') {
            try {
              const res = await apiFetch(`/api/circles/voice/${encodeURIComponent(source)}`);
              if (res?.item?.content) res.item.content = toDisplayUrl(res.item.content);
              return res?.item ? [res.item] : [];
            } catch (err) {
              if (err?.status === 404) return [];
              throw err;
            }
          }
          const circleId = this.getFilter('circle');
          const res = await apiFetch(`/api/circles/${encodeURIComponent(circleId)}/posts`);
          return res?.items || [];
        }
        if (this.op === 'insert') {
          const circleId = this.payload?.circle;
          const res = await apiFetch(`/api/circles/${encodeURIComponent(circleId)}/posts`, {
            method: 'POST',
            body: {
              source: this.payload.source,
              kind: this.payload.kind,
              content: toCanonicalRef(this.payload.content),
            },
          });
          return res?.item || null;
        }
        if (this.op === 'delete') {
          const id = this.getFilter('id');
          await apiFetch(`/api/circle-posts/${encodeURIComponent(id)}`, { method: 'DELETE' });
          return { id };
        }
      }

      throw new Error(`Unsupported query: ${this.op} ${this.table}`);
    }
  }

  function createBackendClient() {
    return {
      from(table) {
        return new QueryBuilder(table);
      },
      auth: {
        async getSession() {
          try {
            const res = await apiFetch('/api/auth/session');
            currentUser = res?.authenticated ? res.user : null;
            if (currentUser) startAutoSync();
            return {
              data: {
                session: currentUser ? { user: currentUser } : null,
              },
              error: null,
            };
          } catch (error) {
            currentUser = null;
            return { data: { session: null }, error };
          }
        },
        async signInWithOAuth({ provider = 'google' } = {}) {
          if (!navigator.onLine) {
            return { data: null, error: new Error('You appear to be offline.') };
          }
          const next = `${location.pathname}${location.search}`;
          const url = `/api/auth/oauth?provider=${encodeURIComponent(provider)}&next=${encodeURIComponent(next)}`;
          location.assign(url);
          return { data: { url }, error: null };
        },
        async signOut() {
          try {
            await apiFetch('/api/auth/logout', { method: 'POST' });
            currentUser = null;
            STORAGE_URL_CACHE.clear();
            return { error: null };
          } catch (error) {
            return { error };
          }
        },
      },
    };
  }

  async function uploadMedia(file) {
    const res = await apiFetch('/api/media/upload-url', {
      method: 'POST',
      body: { mimeType: file.type, sizeBytes: file.size },
    });
    const putResp = await fetch(res.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': file.type },
      body: file,
    });
    if (!putResp.ok) throw new Error('Media upload failed. Please try again.');
    return res.ref;
  }

  async function resolveMediaUrl(ref) {
    if (!ref || typeof ref !== 'string') return '';
    if (ref.startsWith('gdrive:')) {
      const id = ref.slice('gdrive:'.length);
      return `/api/drive/files/${encodeURIComponent(id)}`;
    }
    if (!ref.startsWith('storage:')) return safeMediaUrl(ref);
    const cached = STORAGE_URL_CACHE.get(ref);
    if (cached && cached.expiresAt > Date.now()) return cached.url;
    const path = ref.slice('storage:'.length);
    const res = await apiFetch(`/api/media/signed-url?path=${encodeURIComponent(path)}`);
    STORAGE_URL_CACHE.set(ref, {
      url: res.url,
      expiresAt: Date.now() + Math.max(30, (res.expiresIn || 300) - 30) * 1000,
    });
    return res.url;
  }

  function rewriteCloudMediaElements(root = document) {
    const nodes = root.querySelectorAll?.('img[src],video[src],audio[src]') || [];
    for (const el of nodes) {
      const raw = el.getAttribute('src') || '';
      if (raw.startsWith('gdrive:')) {
        const id = raw.slice('gdrive:'.length).split('#')[0];
        const hash = raw.includes('#') ? raw.slice(raw.indexOf('#')) : '';
        if (/^[a-zA-Z0-9_-]{8,128}$/.test(id)) {
          el.setAttribute('src', `/api/drive/files/${encodeURIComponent(id)}${hash}`);
        }
      } else if (raw.startsWith('local:')) {
        const id = raw.slice('local:'.length).split('#')[0];
        const hash = raw.includes('#') ? raw.slice(raw.indexOf('#')) : '';
        if (/^[0-9a-f-]{36}\.[a-z0-9]{2,5}$/i.test(id)) {
          el.setAttribute('src', `/api/media/local/${encodeURIComponent(id)}${hash}`);
        }
      } else if (raw.startsWith('storage:')) {
        if (el.dataset.mkPendingSrc === raw) continue;
        el.dataset.mkPendingSrc = raw;
        resolveMediaUrl(raw)
          .then((url) => {
            if (url && el.dataset.mkPendingSrc === raw) {
              el.setAttribute('src', url);
            }
          })
          .finally(() => { delete el.dataset.mkPendingSrc; })
          .catch(() => {});
      }
    }
  }

  function showStatus(container, message, type = 'error') {
    let el = container.querySelector('.mk-auth-status');
    if (!el) {
      el = document.createElement('p');
      el.role = 'alert';
      container.appendChild(el);
    }
    el.className = `mk-auth-status ${type}`;
    el.textContent = message;
  }

  function enhanceAuthDialog(dialog) {
    if (!dialog || !dialog.open) return;
    const titleEl = dialog.querySelector('#dialogTitle');
    const title = titleEl?.textContent?.trim() || '';
    if (title !== 'Your journal' && title !== 'Friends only') {
      dialog.classList.remove('mk-auth-modal');
      return;
    }

    // Surface OAuth callback errors from query string once.
    const urlParams = new URLSearchParams(location.search);
    const authErr = urlParams.get('auth_error');
    if (authErr) {
      urlParams.delete('auth_error');
      const cleanSearch = urlParams.toString();
      history.replaceState(null, '', `${location.pathname}${cleanSearch ? `?${cleanSearch}` : ''}${location.hash}`);
    }

    const config = cachedConfig || { configured: false, oauthProviders: [] };

    // Enhance signed-out dialog with clean Email/Password + Signup + Reset + OAuth panel.
    const signinBox = dialog.querySelector('.signin');
    if (signinBox && !signinBox.dataset.mkEnhanced && config.configured) {
      signinBox.dataset.mkEnhanced = '1';
      dialog.classList.add('mk-auth-modal');
      const hasGoogle = (config.oauthProviders || []).includes('google');
      const isLocalSqlite = config.dbMode === 'local-sqlite';

      // Clean header subtitle matching the warm journal vibe
      if (titleEl && !dialog.querySelector('.mk-auth-subtitle')) {
        const sub = document.createElement('p');
        sub.className = 'mk-mem-subtitle mk-auth-subtitle';
        sub.textContent = isLocalSqlite
          ? 'Sign in to your local journal database'
          : 'Open your private cloud journal';
        const wrap = document.createElement('div');
        titleEl.parentNode.insertBefore(wrap, titleEl);
        wrap.append(titleEl, sub);
      }

      // Remove confusing duplicate bundled paragraph inside .signin
      const bundledP = signinBox.querySelector('p');
      if (bundledP && /entries saved on this device stay separate/i.test(bundledP.textContent)) {
        bundledP.remove();
      }

      let activeTab = 'signin';
      let savedEmail = '';
      let showPw = false;

      const panel = document.createElement('div');
      panel.className = 'mk-auth-panel';

      const renderPanel = () => {
        const prevEmail = panel.querySelector('input[name="email"]');
        if (prevEmail) savedEmail = prevEmail.value;

        panel.innerHTML = `
          <div class="mk-auth-tabs" role="tablist" aria-label="Authentication options">
            <button type="button" role="tab" data-tab="signin" aria-selected="${activeTab === 'signin'}">Sign in</button>
            <button type="button" role="tab" data-tab="signup" aria-selected="${activeTab === 'signup'}" ${config.allowSignups ? '' : 'disabled'}>Create account</button>
            <button type="button" role="tab" data-tab="reset" aria-selected="${activeTab === 'reset'}">Reset</button>
          </div>
          <form class="mk-auth-form" autocomplete="on" novalidate>
            <label>Email address
              <input type="email" name="email" required autocomplete="email" placeholder="you@example.com" value="${escHtml(savedEmail)}" />
            </label>
            ${
              activeTab !== 'reset'
                ? `<label>Password
                    <div class="mk-pw-wrap">
                      <input type="${showPw ? 'text' : 'password'}" name="password" required autocomplete="${activeTab === 'signup' ? 'new-password' : 'current-password'}" placeholder="${activeTab === 'signup' ? 'Min 10 chars, letter & number' : 'Enter your password'}" />
                      <button type="button" class="mk-pw-toggle" aria-label="${showPw ? 'Hide password' : 'Show password'}" title="${showPw ? 'Hide password' : 'Show password'}">${showPw ? 'Hide' : 'Show'}</button>
                    </div>
                  </label>`
                : ''
            }
            ${
              activeTab === 'signup'
                ? `<p class="mk-auth-hint">At least 10 characters with letters and a number or symbol.</p>`
                : activeTab === 'reset' && isLocalSqlite
                  ? `<p class="mk-auth-hint">Note: Local SQLite mode has no email server configured. Password reset emails work automatically once Supabase is connected.</p>`
                  : activeTab === 'reset'
                    ? `<p class="mk-auth-hint">We’ll email you a secure link to choose a new password.</p>`
                    : ''
            }
            <button type="submit" class="orange mk-auth-submit">${
              activeTab === 'signin'
                ? 'Sign in'
                : activeTab === 'signup'
                  ? 'Create account'
                  : 'Send reset link'
            }</button>
          </form>
          <p class="mk-auth-mode-note">${
            isLocalSqlite
              ? 'Stored locally in SQLite (./data/musafir.db) with scrypt hashing & HttpOnly cookies.'
              : 'Secured with HttpOnly session cookies and encrypted storage.'
          }</p>
          ${hasGoogle ? `<div class="mk-auth-divider">or</div>` : ''}
        `;

        if (authErr && activeTab === 'signin') {
          showStatus(
            panel,
            authErr === 'oauth_cancelled'
              ? 'Sign-in was cancelled. You can try again anytime.'
              : 'Sign-in could not be completed. Please try again.',
            'error'
          );
        }

        panel.querySelectorAll('[data-tab]').forEach((btn) => {
          btn.onclick = () => {
            activeTab = btn.dataset.tab;
            renderPanel();
            panel.querySelector('input[name="email"]')?.focus();
          };
        });

        const pwToggle = panel.querySelector('.mk-pw-toggle');
        if (pwToggle) {
          pwToggle.onclick = () => {
            showPw = !showPw;
            const pwInput = panel.querySelector('input[name="password"]');
            if (pwInput) {
              pwInput.type = showPw ? 'text' : 'password';
              pwToggle.textContent = showPw ? 'Hide' : 'Show';
              pwToggle.setAttribute('aria-label', showPw ? 'Hide password' : 'Show password');
            }
          };
        }

        const form = panel.querySelector('form');
        form.onsubmit = async (ev) => {
          ev.preventDefault();
          const submitBtn = form.querySelector('button[type="submit"]');
          const email = form.elements.email.value.trim().toLowerCase();
          const password = form.elements.password?.value || '';
          savedEmail = email;

          if (!EMAIL_RE.test(email)) {
            return showStatus(panel, 'Enter a valid email address (e.g. you@example.com).', 'error');
          }
          if (activeTab !== 'reset' && !password) {
            return showStatus(panel, 'Enter your password.', 'error');
          }
          if (activeTab === 'signup') {
            if (password.length < 10) {
              return showStatus(panel, 'Password must be at least 10 characters long.', 'error');
            }
            if (!/[A-Za-z]/.test(password) || !/[0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?`~]/.test(password)) {
              return showStatus(panel, 'Include at least one letter and one number or symbol.', 'error');
            }
          }
          if (activeTab === 'reset' && isLocalSqlite) {
            return showStatus(
              panel,
              'Password reset emails are unavailable in local SQLite mode (no SMTP server). Connect Supabase in .env for email resets.',
              'error'
            );
          }

          submitBtn.disabled = true;
          const prevLabel = submitBtn.textContent;
          submitBtn.textContent = 'Please wait…';

          try {
            if (activeTab === 'signin') {
              await apiFetch('/api/auth/login', {
                method: 'POST',
                body: { email, password },
              });
              location.reload();
              return;
            }
            if (activeTab === 'signup') {
              const res = await apiFetch('/api/auth/signup', {
                method: 'POST',
                body: { email, password },
              });
              if (res?.authenticated) {
                location.reload();
                return;
              }
              showStatus(
                panel,
                res?.message || 'Account created. Check your email to verify before signing in.',
                'success'
              );
              form.reset();
              savedEmail = '';
            } else {
              const res = await apiFetch('/api/auth/reset-password', {
                method: 'POST',
                body: { email },
              });
              showStatus(
                panel,
                res?.message || 'If an account matches that email, a reset link has been sent.',
                'success'
              );
            }
          } catch (err) {
            showStatus(panel, err.message || 'Authentication failed. Please try again.', 'error');
          } finally {
            submitBtn.disabled = false;
            submitBtn.textContent = prevLabel;
          }
        };
      };

      renderPanel();
      const googleBtn = signinBox.querySelector('[data-a="login"]');
      if (googleBtn && !hasGoogle) googleBtn.remove();
      signinBox.prepend(panel);

      // Fold secondary local backup controls into a clean collapsible section when signed out
      if (!dialog.querySelector('.mk-local-tools-fold')) {
        const fold = document.createElement('details');
        fold.className = 'mk-local-tools-fold';
        const sum = document.createElement('summary');
        sum.textContent = 'Offline journal & backup options';
        fold.appendChild(sum);
        const body = document.createElement('div');
        body.className = 'mk-local-tools-body';
        let sib = signinBox.nextElementSibling;
        while (sib) {
          const next = sib.nextElementSibling;
          if (!sib.classList.contains('mk-drive-card') && !sib.classList.contains('mk-storage-guide')) {
            body.appendChild(sib);
          }
          sib = next;
        }
        fold.appendChild(body);
        signinBox.after(fold);
      }
    }

    // Add note if backend is not yet configured.
    if (!config.configured && title === 'Your journal' && !dialog.querySelector('.mk-backend-note')) {
      const note = document.createElement('p');
      note.className = 'mk-backend-note';
      note.textContent =
        'Cloud backend setup: configure SUPABASE_URL and SUPABASE_ANON_KEY in Vercel Environment Variables to enable sign-in, sync, and private sharing.';
      dialog.appendChild(note);
    }

    // Enhance signed-in Account dialog with verified badge + server export + account deletion.
    if (currentUser && title === 'Your journal' && !dialog.querySelector('.mk-account-meta')) {
      const meta = document.createElement('div');
      meta.className = 'mk-account-meta';
      const badge = document.createElement('span');
      badge.className = `mk-badge${currentUser.emailVerified ? '' : ' warn'}`;
      badge.textContent = currentUser.emailVerified ? 'Verified account' : 'Email unverified';
      const label = document.createElement('span');
      label.textContent = `Signed in via ${currentUser.provider || 'email'}`;
      meta.append(label, badge);

      const firstP = dialog.querySelector('p');
      if (firstP) firstP.after(meta);

      const danger = document.createElement('div');
      danger.className = 'mk-danger-zone';
      const exportBtn = document.createElement('button');
      exportBtn.type = 'button';
      exportBtn.className = 'outline';
      exportBtn.textContent = 'Export account memories (JSON)';
      exportBtn.title = 'Separate media files are included as references.';
      exportBtn.onclick = async () => {
        exportBtn.disabled = true;
        try {
          const resp = await fetch('/api/account/export', {
            credentials: 'same-origin',
            headers: CSRF_HEADER,
          });
          if (!resp.ok) throw new Error('Could not export cloud backup.');
          const blob = await resp.blob();
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = 'musafir-cloud-backup.json';
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        } catch (err) {
          alert(err.message);
        } finally {
          exportBtn.disabled = false;
        }
      };
      danger.appendChild(exportBtn);

      const logoutAllBtn = document.createElement('button');
      logoutAllBtn.type = 'button';
      logoutAllBtn.className = 'outline';
      logoutAllBtn.textContent = 'Sign out of all devices';
      logoutAllBtn.onclick = async () => {
        if (!confirm('Sign out of all active sessions on every device?')) return;
        logoutAllBtn.disabled = true;
        try {
          await apiFetch('/api/auth/logout-all', { method: 'POST' });
          location.reload();
        } catch (err) {
          alert(err.message);
          logoutAllBtn.disabled = false;
        }
      };
      danger.appendChild(logoutAllBtn);

      if (config.accountDeletionEnabled) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'mk-btn-danger';
        delBtn.textContent = 'Delete account permanently';
        delBtn.onclick = async () => {
          const typed = prompt(
            'This permanently deletes your cloud account and all memories. Type DELETE to confirm:'
          );
          if (typed !== 'DELETE') return;
          delBtn.disabled = true;
          try {
            await apiFetch('/api/account', {
              method: 'DELETE',
              body: { confirm: 'DELETE' },
            });
            location.reload();
          } catch (err) {
            alert(err.message);
            delBtn.disabled = false;
          }
        };
        danger.appendChild(delBtn);
      }

      dialog.appendChild(danger);
    }

    // Google Drive Storage, Sync controls & Guide (shown inside Account for everyone)
    if (title === 'Your journal' && !dialog.querySelector('.mk-drive-card') && !dialog.querySelector('.mk-storage-guide')) {
      const driveCard = document.createElement('div');
      driveCard.className = 'mk-drive-card';
      driveCard.innerHTML = '<h3>Google Drive &amp; Cloud Sync</h3><p>Checking connection…</p>';
      const anchor = dialog.querySelector('.mk-account-meta') || dialog.querySelector('.mk-backend-note') || dialog.querySelector('p');
      if (anchor) anchor.after(driveCard);
      else dialog.appendChild(driveCard);

      const renderSyncAndGuide = (status) => {
        if (!driveCard.isConnected) return;
        const driveReady = Boolean(status?.enabled);
        const driveConnected = Boolean(status?.connected);
        const currentPref = localStorage.getItem(DRIVE_PREF_KEY) || 'gdrive';

        let driveHtml = '<h3>Google Drive &amp; Cloud Sync</h3>';
        if (!currentUser) {
          driveHtml += `<p>${
            driveReady
              ? 'Sign in above to link your Google Drive (15 GB free) and enable automatic cloud backup.'
              : 'Your memories are saved safely on this device for instant offline playback.'
          }</p>`;
          if (!driveReady) {
            driveHtml += '<div class="mk-drive-actions"><button type="button" class="outline" id="mkLinkDriveHint">Link Your Google Drive (15 GB Free)</button></div>';
          }
        } else if (!driveReady) {
          driveHtml += '<p>Google Drive API credentials are not configured yet on this server. Add <code>GOOGLE_DRIVE_CLIENT_ID</code>, <code>GOOGLE_DRIVE_CLIENT_SECRET</code>, <code>TOKEN_ENCRYPTION_KEY</code>, and <code>SUPABASE_SERVICE_ROLE_KEY</code> in <code>.env</code> / Vercel.</p>';
        } else if (!driveConnected) {
          driveHtml += `
            <p>Keep photos, videos, and voice notes privately inside a dedicated <strong>Musafir's Kahani</strong> folder in your own Google Drive (<code>drive.file</code> scope only).</p>
            <div class="mk-drive-actions">
              <button type="button" class="orange" id="mkDriveConnect">Link Your Google Drive (15 GB Free)</button>
            </div>
          `;
        } else {
          driveHtml += `
            <p>Linked to <strong>${escHtml(status.email)}</strong> · ${status.usedFiles} file${status.usedFiles === 1 ? '' : 's'} (${formatBytes(status.totalBytes)})</p>
            <label class="mk-drive-select">Upload new media to
              <select id="mkDrivePref">
                <option value="gdrive" ${currentPref === 'gdrive' ? 'selected' : ''}>Google Drive (recommended for large files)</option>
                <option value="inline" ${currentPref === 'inline' ? 'selected' : ''}>Account database (inline)</option>
              </select>
            </label>
            <div class="mk-drive-actions">
              <button type="button" class="outline" id="mkDriveDisconnect">Disconnect Google Drive</button>
            </div>
          `;
        }

        driveHtml += `
          <div class="mk-sync-actions">
            <button type="button" class="outline" id="mkCheckSync">Check Sync</button>
            <button type="button" class="outline" id="mkPushAll">Push All</button>
            <button type="button" class="outline" id="mkPullShared">Pull Shared</button>
          </div>
          <p class="mk-sync-status" id="mkSyncStatus">${escHtml(lastSyncMessage || (currentUser ? 'Auto-sync active · checks shared items every 30 sec.' : 'Offline local mode · click Check Sync to test cloud connection.'))}</p>
        `;

        driveCard.innerHTML = driveHtml;

        const linkHintBtn = driveCard.querySelector('#mkLinkDriveHint');
        if (linkHintBtn) {
          linkHintBtn.onclick = () => {
            const s = driveCard.querySelector('#mkSyncStatus');
            s.className = 'mk-sync-status warn';
            s.textContent = 'To link Google Drive, configure Supabase + Google Drive keys in .env (see DEPLOYMENT.md), then sign in.';
          };
        }
        const connectBtn = driveCard.querySelector('#mkDriveConnect');
        if (connectBtn) connectBtn.onclick = () => location.assign('/api/drive/connect');

        const prefSel = driveCard.querySelector('#mkDrivePref');
        if (prefSel) prefSel.onchange = (ev) => localStorage.setItem(DRIVE_PREF_KEY, ev.target.value);

        const discBtn = driveCard.querySelector('#mkDriveDisconnect');
        if (discBtn) {
          discBtn.onclick = async (ev) => {
            if (!confirm('Disconnect Google Drive? Existing files stay in your Drive, but cannot be streamed by this app until reconnected.')) return;
            ev.target.disabled = true;
            try {
              await apiFetch('/api/drive/disconnect', { method: 'POST' });
              cachedDriveStatus = null;
              location.reload();
            } catch (err) {
              alert(err.message);
              ev.target.disabled = false;
            }
          };
        }

        driveCard.querySelector('#mkCheckSync').onclick = async (ev) => {
          const btn = ev.currentTarget;
          const out = driveCard.querySelector('#mkSyncStatus');
          btn.disabled = true;
          out.className = 'mk-sync-status';
          out.textContent = 'Checking live cloud connection…';
          try {
            const t0 = performance.now();
            const health = await apiFetch('/api/health');
            const ms = Math.round(performance.now() - t0);
            if (!health.configured) {
              out.className = 'mk-sync-status warn';
              out.textContent = `API reachable (${ms} ms) · Local-only mode (Supabase not configured in .env yet).`;
            } else {
              const st = await fetchDriveStatus(true);
              out.className = 'mk-sync-status';
              out.textContent = `Cloud connected (${ms} ms) · Upstream: ${health.upstream} · Drive: ${st.connected ? 'linked' : 'not linked'}.`;
            }
          } catch (err) {
            out.className = 'mk-sync-status warn';
            out.textContent = `Sync check failed: ${err.message}`;
          } finally {
            btn.disabled = false;
          }
        };

        driveCard.querySelector('#mkPushAll').onclick = async (ev) => {
          const btn = ev.currentTarget;
          const out = driveCard.querySelector('#mkSyncStatus');
          if (!currentUser) {
            out.className = 'mk-sync-status warn';
            out.textContent = 'Sign in to your cloud account first to push offline memories or move photos to Google Drive.';
            return;
          }
          btn.disabled = true;
          out.className = 'mk-sync-status';
          out.textContent = 'Preparing memories to push…';
          try {
            const count = await pushAllMemories((done, total) => {
              out.textContent = `Pushing memories… (${done} / ${total})`;
            });
            cachedDriveStatus = null;
            out.textContent = count > 0
              ? `Pushed ${count} memor${count === 1 ? 'y' : 'ies'} to your cloud journal / Google Drive.`
              : 'Everything is already synced.';
            lastSyncMessage = out.textContent;
          } catch (err) {
            out.className = 'mk-sync-status warn';
            out.textContent = `Push failed: ${err.message}`;
          } finally {
            btn.disabled = false;
          }
        };

        driveCard.querySelector('#mkPullShared').onclick = async (ev) => {
          const btn = ev.currentTarget;
          const out = driveCard.querySelector('#mkSyncStatus');
          if (!currentUser) {
            out.className = 'mk-sync-status warn';
            out.textContent = 'Local preview mode · sign in with Supabase to pull shared trips from friends.';
            return;
          }
          btn.disabled = true;
          out.className = 'mk-sync-status';
          out.textContent = 'Refreshing shared memories & invites…';
          try {
            const summary = await pullSharedUpdates();
            out.textContent = `Updated just now · ${summary.received} shared with you, ${summary.sent} shared by you, ${summary.circles} circle${summary.circles === 1 ? '' : 's'}.`;
            lastSyncMessage = out.textContent;
          } catch (err) {
            out.className = 'mk-sync-status warn';
            out.textContent = `Pull failed: ${err.message}`;
          } finally {
            btn.disabled = false;
          }
        };
      };

      if (currentUser) fetchDriveStatus().then(renderSyncAndGuide);
      else renderSyncAndGuide({ enabled: Boolean(config.googleDriveEnabled), connected: false });

      const guide = document.createElement('section');
      guide.className = 'mk-storage-guide';
      guide.innerHTML = `
        <div class="mk-storage-guide-head">
          <div>
            <h3>How Your Storage, Google Drive &amp; Sync Work</h3>
            <p class="mk-guide-sub">Everything you need to know about where your memories live and what each button does.</p>
          </div>
          <span class="mk-badge">100% Private to Your Account</span>
        </div>
        <div class="mk-guide-item">
          <h4>1. Where Memories Are Stored</h4>
          <p>Signed-out memories stay in this browser. Signed-in memories save to your account and require a connection. If you link Google Drive, new media can be stored there. Extra mini-album files stay in this browser.</p>
        </div>
        <div class="mk-guide-item">
          <h4>2. Automatic Sync &amp; Sharing</h4>
          <p>Open a shared link with the invited account. Revoking an invite stops future requests through that invite. Check separate media links and travel circles for other access. Files already opened or downloaded may remain available.</p>
        </div>
        <div class="mk-guide-item">
          <h4>3. Check Sync, Push All &amp; Pull Shared</h4>
          <p><strong>Check Sync:</strong> Tests your live cloud connection.<br><strong>Push All:</strong> Uploads any offline memories or moves old photos into your newly linked Google Drive folder.<br><strong>Pull Shared:</strong> Checks the number of shared links and travel circles.</p>
        </div>
      `;
      driveCard.after(guide);
    }
  }

  // Watch <dialog> DOM updates so the enhanced auth controls attach cleanly
  // whenever the bundled app opens Account / Friends only.
  function startDialogObserver() {
    const dialog = document.querySelector('dialog');
    if (!dialog) {
      document.addEventListener('DOMContentLoaded', startDialogObserver, { once: true });
      return;
    }
    let isMutating = false;
    const obs = new MutationObserver(() => {
      if (isMutating) return;
      isMutating = true;
      try {
        if (!dialog.open) {
          dialog.classList.remove('mk-invite-modal', 'mk-memory-modal', 'mk-auth-modal');
        }
        enhanceAuthDialog(dialog);
        enhanceMemoryForm(dialog);
        rewriteCloudMediaElements(dialog);
      } finally {
        isMutating = false;
      }
    });
    obs.observe(dialog, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'src'] });

    let isBodyMutating = false;
    const bodyObs = new MutationObserver(() => {
      if (isBodyMutating) return;
      isBodyMutating = true;
      try {
        rewriteCloudMediaElements(document.body);
        mountMapModeSwitcher();
      } finally {
        isBodyMutating = false;
      }
    });
    bodyObs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
  }

  // ---------------------------------------------------------------------------
  // Add / Edit Memory & Time Capsule Form Enhancer
  // Reorganizes existing controls (preserving all event listeners & FormData)
  // into a warm, theme-matched travel-journal page with mood pills, autocomplete,
  // live media preview, and sticky Save footer.
  // ---------------------------------------------------------------------------
  const MOOD_ICONS = {
    Peaceful: '🌿',
    Awestruck: '✨',
    Thrilled: '⚡',
    Grateful: '💛',
    Nostalgic: '🕯',
  };

  function enhanceMemoryForm(dialog) {
    if (!dialog || !dialog.open) return;
    const titleEl = dialog.querySelector('#dialogTitle');
    const title = titleEl?.textContent?.trim() || '';
    const isMemoryForm =
      title === 'Add a memory' || title === 'Edit memory' || title === 'Seal a time capsule';
    if (!isMemoryForm) {
      dialog.classList.remove('mk-memory-modal');
      return;
    }

    const form = dialog.querySelector('form');
    if (!form || form.dataset.mkEnhanced) return;
    form.dataset.mkEnhanced = '1';
    dialog.classList.remove('reader', 'theater', 'mk-invite-modal');
    dialog.classList.add('mk-memory-modal');

    // Add handwritten subtitle right under dialog title
    if (titleEl && !dialog.querySelector('.mk-mem-subtitle')) {
      const wrap = document.createElement('div');
      const sub = document.createElement('p');
      sub.className = 'mk-mem-subtitle';
      sub.textContent =
        title === 'Seal a time capsule'
          ? 'A quiet letter waiting for your future self.'
          : title === 'Edit memory'
            ? 'Update the details of this page.'
            : 'Write it down while the air still feels like that day.';
      titleEl.parentNode.insertBefore(wrap, titleEl);
      wrap.append(titleEl, sub);
    }

    // Grab existing form elements (moving DOM nodes preserves ALL onclick/onchange listeners!)
    const captureBox = form.querySelector('.capture');
    const fileLabel = form.querySelector('#field-file')?.closest('label');
    const titleLabel = form.querySelector('#field-title')?.closest('label');
    const placeLabel = form.querySelector('#field-place')?.closest('label');
    const tripLabel = form.querySelector('#field-trip')?.closest('label');
    const dateLabel = form.querySelector('#field-date')?.closest('label');
    const unlockLabel = form.querySelector('#field-unlock')?.closest('label');
    const moodSelect = form.querySelector('select[name="mood"]');
    const moodLabel = moodSelect?.closest('label');
    const noteTextarea = form.querySelector('textarea[name="note"]');
    const noteLabel = noteTextarea?.closest('label');
    const audioInputLabel = form.querySelector('#field-audio')?.closest('label');
    const audioEl = form.querySelector('audio');
    const recordBtn = form.querySelector('#record');
    const locBtn = form.querySelector('#loc');
    const voiceAside = recordBtn?.closest('aside');
    const voiceHeading = [...form.querySelectorAll('p')].find((p) => p.textContent.trim() === 'Voice note');
    const coordsDetails = form.querySelector('#coordinates');
    const sketchDetails = [...form.querySelectorAll('details')].find((d) => d !== coordsDetails);
    const saveBtn = form.querySelector('#save');

    // Helpful natural placeholders
    const titleInput = form.querySelector('#field-title');
    if (titleInput && !titleInput.placeholder) titleInput.placeholder = 'e.g. Sunrise over Pangong Lake';
    const placeInput = form.querySelector('#field-place');
    if (placeInput && !placeInput.placeholder) placeInput.placeholder = 'e.g. Leh, Ladakh';
    const tripInput = form.querySelector('#field-trip');
    if (tripInput && !tripInput.placeholder) tripInput.placeholder = 'e.g. Himalayas 2026';
    if (noteTextarea && !noteTextarea.placeholder) {
      noteTextarea.placeholder = 'What happened? Who were you with? What did it sound or smell like?';
    }

    // Datalist autocomplete from existing places & trips
    const existing = window.__MUSAFIR_MEMORIES__?.().items || [];
    const places = [...new Set(existing.map((m) => m.place).filter((p) => p && p !== 'Personal page'))];
    const trips = [...new Set(existing.map((m) => m.trip).filter(Boolean))];
    if (placeInput && places.length) {
      const dl = document.createElement('datalist');
      dl.id = 'mkPlaceList';
      dl.innerHTML = places.map((p) => `<option value="${escHtml(p)}"></option>`).join('');
      placeInput.setAttribute('list', 'mkPlaceList');
      form.appendChild(dl);
    }
    if (tripInput && trips.length) {
      const dl = document.createElement('datalist');
      dl.id = 'mkTripList';
      dl.innerHTML = trips.map((t) => `<option value="${escHtml(t)}"></option>`).join('');
      tripInput.setAttribute('list', 'mkTripList');
      form.appendChild(dl);
    }

    // Card 0: Time capsule unlock date (if sealing a capsule)
    if (unlockLabel) {
      const capCard = document.createElement('div');
      capCard.className = 'mk-mem-card';
      const capH = document.createElement('p');
      capH.className = 'mk-mem-card-title';
      capH.textContent = '⏳ When to open this capsule';
      const nextP = unlockLabel.nextElementSibling?.tagName === 'P' ? unlockLabel.nextElementSibling : null;
      capCard.append(capH, unlockLabel);
      if (nextP) {
        nextP.className = 'mk-mem-helper';
        capCard.appendChild(nextP);
      }
      form.prepend(capCard);
    }

    // Card 1: Photo or Video + live preview + instant capture
    if (captureBox || fileLabel) {
      const mediaCard = document.createElement('div');
      mediaCard.className = 'mk-mem-card';
      const mediaH = document.createElement('p');
      mediaH.className = 'mk-mem-card-title';
      mediaH.textContent = '📷 Photo or video';
      mediaCard.appendChild(mediaH);

      const row = document.createElement('div');
      row.className = 'mk-mem-media-row';
      if (fileLabel) {
        fileLabel.firstChild.textContent = 'Choose from device (optional)';
        row.appendChild(fileLabel);
      }
      const camBtn = captureBox?.querySelector('#camera');
      if (camBtn) {
        camBtn.textContent = 'Take photo';
        row.appendChild(camBtn);
      }
      mediaCard.appendChild(row);
      if (captureBox) mediaCard.appendChild(captureBox);

      // Minimal zero-dependency JPEG EXIF Date + GPS extractor
      const extractJpegExif = async (file) => {
        if (!file || !/image\/jpe?g/i.test(file.type)) return null;
        try {
          const buf = await file.slice(0, 128 * 1024).arrayBuffer();
          const view = new DataView(buf);
          if (view.byteLength < 16 || view.getUint16(0, false) !== 0xffd8) return null;
          let off = 2;
          while (off + 4 < view.byteLength) {
            const marker = view.getUint16(off, false);
            off += 2;
            const len = view.getUint16(off, false);
            if (marker === 0xffe1 && off + 8 < view.byteLength) {
              const header = String.fromCharCode(
                view.getUint8(off + 2),
                view.getUint8(off + 3),
                view.getUint8(off + 4),
                view.getUint8(off + 5)
              );
              if (header === 'Exif') {
                const tiff = off + 8;
                const le = view.getUint16(tiff, false) === 0x4949;
                const u16 = (p) => view.getUint16(p, le);
                const u32 = (p) => view.getUint32(p, le);
                const readRat = (p) => {
                  const n = u32(p);
                  const d = u32(p + 4);
                  return d ? n / d : 0;
                };
                const readAscii = (p, count) => {
                  let out = '';
                  for (let i = 0; i < count - 1 && p + i < view.byteLength; i++) {
                    out += String.fromCharCode(view.getUint8(p + i));
                  }
                  return out;
                };
                const readIfd = (ifdOff) => {
                  const entries = {};
                  if (!ifdOff || tiff + ifdOff + 2 > view.byteLength) return entries;
                  const count = u16(tiff + ifdOff);
                  for (let i = 0; i < count; i++) {
                    const e = tiff + ifdOff + 2 + i * 12;
                    if (e + 12 > view.byteLength) break;
                    entries[u16(e)] = { type: u16(e + 2), count: u32(e + 4), valOff: e + 8 };
                  }
                  return entries;
                };
                const ifd0 = readIfd(u32(tiff + 4));
                const result = {};
                if (ifd0[0x0132]) {
                  const raw = readAscii(tiff + u32(ifd0[0x0132].valOff), ifd0[0x0132].count);
                  const dm = /^(\d{4}):(\d{2}):(\d{2})/.exec(raw);
                  if (dm) result.date = `${dm[1]}-${dm[2]}-${dm[3]}`;
                }
                if (ifd0[0x8825]) {
                  const gps = readIfd(u32(ifd0[0x8825].valOff));
                  if (gps[1] && gps[2] && gps[3] && gps[4]) {
                    const latRef = String.fromCharCode(view.getUint8(gps[1].valOff));
                    const lngRef = String.fromCharCode(view.getUint8(gps[3].valOff));
                    const la = tiff + u32(gps[2].valOff);
                    const lo = tiff + u32(gps[4].valOff);
                    if (lo + 24 <= view.byteLength) {
                      let lat = readRat(la) + readRat(la + 8) / 60 + readRat(la + 16) / 3600;
                      let lng = readRat(lo) + readRat(lo + 8) / 60 + readRat(lo + 16) / 3600;
                      if (latRef === 'S') lat = -lat;
                      if (lngRef === 'W') lng = -lng;
                      if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
                        result.lat = Number(lat.toFixed(6));
                        result.lng = Number(lng.toFixed(6));
                      }
                    }
                  }
                }
                return Object.keys(result).length ? result : null;
              }
            }
            off += len;
          }
        } catch {}
        return null;
      };

      // Live preview + drag-and-drop + EXIF date/GPS auto-fill
      const fileInput = form.querySelector('#field-file');
      const livePreview = document.createElement('div');
      livePreview.hidden = true;
      const dropHint = document.createElement('small');
      dropHint.className = 'mk-mem-helper';
      dropHint.textContent = 'Tip: Drag & drop a photo or video onto this card. JPEG date & GPS auto-fill!';
      mediaCard.append(dropHint, livePreview);

      let prevObjUrl = null;
      const handlePickedFile = async (f) => {
        if (prevObjUrl) {
          URL.revokeObjectURL(prevObjUrl);
          prevObjUrl = null;
        }
        if (!f) {
          livePreview.hidden = true;
          livePreview.replaceChildren();
          return;
        }
        prevObjUrl = URL.createObjectURL(f);
        livePreview.hidden = false;
        livePreview.innerHTML = f.type.startsWith('video/')
          ? `<video class="mk-file-preview" controls muted playsinline src="${prevObjUrl}"></video>`
          : `<img class="mk-file-preview" alt="Selected preview" src="${prevObjUrl}">`;

        const exif = await extractJpegExif(f);
        if (exif) {
          const notes = [];
          const dateIn = form.querySelector('#field-date');
          if (exif.date && dateIn) {
            dateIn.value = exif.date;
            notes.push(`date ${exif.date}`);
          }
          const latIn = form.querySelector('#field-lat');
          const lngIn = form.querySelector('#field-lng');
          if (exif.lat !== undefined && exif.lng !== undefined && latIn && lngIn && !latIn.value && !lngIn.value) {
            latIn.value = exif.lat;
            lngIn.value = exif.lng;
            if (coordsDetails) coordsDetails.open = true;
            notes.push(`GPS (${exif.lat}, ${exif.lng})`);
          }
          if (notes.length) {
            dropHint.textContent = `Auto-filled from photo EXIF: ${notes.join(' · ')}`;
          }
        }
      };

      if (fileInput) {
        fileInput.addEventListener('change', () => handlePickedFile(fileInput.files?.[0]));
        mediaCard.addEventListener('dragover', (ev) => {
          ev.preventDefault();
          mediaCard.classList.add('mk-drag-over');
        });
        mediaCard.addEventListener('dragleave', () => mediaCard.classList.remove('mk-drag-over'));
        mediaCard.addEventListener('drop', (ev) => {
          ev.preventDefault();
          mediaCard.classList.remove('mk-drag-over');
          const f = ev.dataTransfer?.files?.[0];
          if (!f || !/^(image|video)\//i.test(f.type)) return;
          try {
            const dt = new DataTransfer();
            dt.items.add(f);
            fileInput.files = dt.files;
            fileInput.dispatchEvent(new Event('change', { bubbles: true }));
          } catch {}
        });
      }

      const capCard = unlockLabel ? form.querySelector('.mk-mem-card') : null;
      if (capCard) capCard.after(mediaCard);
      else form.prepend(mediaCard);
    }

    // Card 2: The Story (Title, Place + Trip, Date, Mood Pills, Story)
    const storyCard = document.createElement('div');
    storyCard.className = 'mk-mem-card';
    const storyH = document.createElement('p');
    storyH.className = 'mk-mem-card-title';
    storyH.textContent = '✍️ The story';
    storyCard.appendChild(storyH);

    if (titleLabel) storyCard.appendChild(titleLabel);

    if (placeLabel || tripLabel) {
      const grid = document.createElement('div');
      grid.className = 'mk-mem-grid-2';
      if (placeLabel) grid.appendChild(placeLabel);
      if (tripLabel) grid.appendChild(tripLabel);
      storyCard.appendChild(grid);
    }

    if (dateLabel) storyCard.appendChild(dateLabel);

    // Interactive mood pills synced to the real <select name="mood">
    if (moodLabel && moodSelect) {
      const pillsWrap = document.createElement('div');
      pillsWrap.className = 'mk-mood-pills';
      pillsWrap.setAttribute('role', 'group');
      pillsWrap.setAttribute('aria-label', 'Mood');

      const opts = [...moodSelect.options];
      const syncPills = () => {
        pillsWrap.querySelectorAll('button').forEach((b) => {
          b.setAttribute('aria-pressed', String(b.dataset.mood === moodSelect.value));
        });
      };
      opts.forEach((opt) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mk-mood-pill';
        btn.dataset.mood = opt.value;
        btn.textContent = `${MOOD_ICONS[opt.value] || '●'} ${opt.text}`;
        btn.onclick = () => {
          moodSelect.value = opt.value;
          moodSelect.dispatchEvent(new Event('change', { bubbles: true }));
          syncPills();
        };
        pillsWrap.appendChild(btn);
      });
      syncPills();
      moodSelect.hidden = true;
      moodLabel.appendChild(pillsWrap);
      storyCard.appendChild(moodLabel);
    }

    if (noteLabel) storyCard.appendChild(noteLabel);
    const afterEl = form.querySelectorAll('.mk-mem-card');
    if (afterEl.length) afterEl[afterEl.length - 1].after(storyCard);
    else form.appendChild(storyCard);

    // Card 3: Voice Note & Location
    if (voiceAside || audioInputLabel || audioEl) {
      const voiceCard = document.createElement('div');
      voiceCard.className = 'mk-mem-card';
      const voiceH = document.createElement('p');
      voiceH.className = 'mk-mem-card-title';
      voiceH.textContent = '🎙 Voice note & location';
      voiceCard.appendChild(voiceH);
      if (voiceHeading) voiceHeading.remove();
      if (voiceAside) {
        voiceAside.className = 'mk-voice-gps-row';
        voiceCard.appendChild(voiceAside);
      }
      if (audioEl) voiceCard.appendChild(audioEl);
      if (audioInputLabel) {
        audioInputLabel.firstChild.textContent = 'Or upload an audio clip (optional)';
        voiceCard.appendChild(audioInputLabel);
      }
      if (locBtn) locBtn.textContent = '📍 Use my GPS';
      storyCard.after(voiceCard);
    }

    // Keep optional collapsible sections neatly below voice card
    if (sketchDetails) form.appendChild(sketchDetails);
    if (coordsDetails) form.appendChild(coordsDetails);

    // Sticky Save Footer
    if (saveBtn) {
      const footer = document.createElement('div');
      footer.className = 'mk-mem-footer';
      const hint = document.createElement('small');
      const driveLinked = cachedDriveStatus?.connected && (localStorage.getItem(DRIVE_PREF_KEY) || 'gdrive') === 'gdrive';
      hint.textContent = driveLinked
        ? 'Saves privately to your Google Drive'
        : currentUser
          ? 'Saves to your cloud account'
          : 'Saves on this device right away';
      saveBtn.textContent =
        title === 'Seal a time capsule' ? 'Seal time capsule' : title === 'Edit memory' ? 'Save changes' : 'Save memory';
      footer.append(hint, saveBtn);
      form.appendChild(footer);
    }
  }

  // ---------------------------------------------------------------------------
  // Explore Map Modes: Street, General, Altitude, and Tourist Places by region
  // ---------------------------------------------------------------------------
  const TOURIST_REGIONS = {
    'Himalayas & Ladakh': {
      center: [77.58, 34.15],
      zoom: 6.6,
      places: [
        { name: 'Pangong Tso', region: 'Himalayas & Ladakh', lat: 33.7595, lng: 78.6674, elev: '4,225 m', season: 'May–Sep' },
        { name: 'Khardung La Pass', region: 'Himalayas & Ladakh', lat: 34.2787, lng: 77.6047, elev: '5,359 m', season: 'Jun–Sep' },
        { name: 'Nubra Valley', region: 'Himalayas & Ladakh', lat: 34.6863, lng: 77.5673, elev: '3,048 m', season: 'May–Oct' },
        { name: 'Manali & Solang', region: 'Himalayas & Ladakh', lat: 32.3166, lng: 77.1574, elev: '2,560 m', season: 'Year-round' },
      ],
    },
    'Rajasthan': {
      center: [73.8, 26.2],
      zoom: 6.4,
      places: [
        { name: 'Hawa Mahal, Jaipur', region: 'Rajasthan', lat: 26.9239, lng: 75.8267, elev: '431 m', season: 'Oct–Mar' },
        { name: 'Lake Pichola, Udaipur', region: 'Rajasthan', lat: 24.5718, lng: 73.6789, elev: '598 m', season: 'Oct–Mar' },
        { name: 'Jaisalmer Sand Dunes', region: 'Rajasthan', lat: 26.8289, lng: 70.5177, elev: '225 m', season: 'Nov–Feb' },
        { name: 'Mehrangarh Fort, Jodhpur', region: 'Rajasthan', lat: 26.2978, lng: 73.0185, elev: '310 m', season: 'Oct–Mar' },
      ],
    },
    'Goa & South India': {
      center: [75.8, 12.2],
      zoom: 6.2,
      places: [
        { name: 'Palolem Beach, Goa', region: 'Goa & South India', lat: 15.01, lng: 74.0232, elev: '5 m', season: 'Nov–Mar' },
        { name: 'Munnar Tea Hills', region: 'Goa & South India', lat: 10.0889, lng: 77.0595, elev: '1,600 m', season: 'Sep–Mar' },
        { name: 'Alleppey Backwaters', region: 'Goa & South India', lat: 9.4981, lng: 76.3388, elev: '2 m', season: 'Nov–Feb' },
        { name: 'Hampi Ruins', region: 'Goa & South India', lat: 15.335, lng: 76.46, elev: '467 m', season: 'Oct–Feb' },
      ],
    },
    'Alps & Dolomites': {
      center: [11.6, 46.65],
      zoom: 7.4,
      places: [
        { name: 'Lago di Braies', region: 'Alps & Dolomites', lat: 46.6943, lng: 12.0854, elev: '1,496 m', season: 'Jun–Oct' },
        { name: 'Seceda Ridgeline', region: 'Alps & Dolomites', lat: 46.6001, lng: 11.7244, elev: '2,519 m', season: 'Jun–Oct' },
        { name: 'Zermatt & Matterhorn', region: 'Alps & Dolomites', lat: 46.0207, lng: 7.7491, elev: '1,608 m', season: 'Year-round' },
        { name: 'Hallstatt Lake', region: 'Alps & Dolomites', lat: 47.5622, lng: 13.6493, elev: '511 m', season: 'May–Oct' },
      ],
    },
    'Japan': {
      center: [137.5, 35.8],
      zoom: 5.8,
      places: [
        { name: 'Fushimi Inari, Kyoto', region: 'Japan', lat: 34.9671, lng: 135.7727, elev: '120 m', season: 'Mar–May, Oct–Nov' },
        { name: 'Mount Fuji (Kawaguchiko)', region: 'Japan', lat: 35.5171, lng: 138.7518, elev: '833 m', season: 'Oct–Feb' },
        { name: 'Shibuya Crossing, Tokyo', region: 'Japan', lat: 35.6595, lng: 139.7005, elev: '35 m', season: 'Year-round' },
        { name: 'Nara Deer Park', region: 'Japan', lat: 34.6851, lng: 135.843, elev: '95 m', season: 'Apr, Nov' },
      ],
    },
    'USA National Parks': {
      center: [-110.9, 37.3],
      zoom: 5.6,
      places: [
        { name: 'Monument Valley', region: 'USA National Parks', lat: 36.9824, lng: -110.112, elev: '1,696 m', season: 'Apr–May, Sep–Oct' },
        { name: 'Grand Canyon South Rim', region: 'USA National Parks', lat: 36.0544, lng: -112.1401, elev: '2,134 m', season: 'Apr–Oct' },
        { name: 'Yosemite Valley', region: 'USA National Parks', lat: 37.7456, lng: -119.5936, elev: '1,219 m', season: 'May–Oct' },
        { name: 'Zion Canyon', region: 'USA National Parks', lat: 37.2982, lng: -113.0263, elev: '1,210 m', season: 'Apr–May, Sep–Nov' },
      ],
    },
  };

  let activeMapMode = 'general';
  let activeTouristRegion = Object.keys(TOURIST_REGIONS)[0];

  function applyTouristPins() {
    const mapApi = window.__MUSAFIR_MAP__;
    if (!mapApi) return;
    if (activeMapMode !== 'tourist') {
      mapApi.clearTouristPins?.();
      return;
    }
    const region = TOURIST_REGIONS[activeTouristRegion];
    if (!region) return;
    mapApi.setTouristPins(region.places, (pt) => {
      mapApi.flyTo(pt.lng, pt.lat, 12.2, 55);
      const status = document.querySelector('#geo p[role="status"]');
      if (status) {
        status.textContent = `${pt.name} · ${pt.region} · Elev ${pt.elev} · Best time: ${pt.season}`;
      }
    });
  }

  function mountMapModeSwitcher() {
    const geo = document.querySelector('#geo');
    if (!geo) return;
    if (document.querySelector('.mk-map-modes')) return;

    const bar = document.createElement('div');
    bar.className = 'mk-map-modes';
    const renderBar = () => {
      const region = TOURIST_REGIONS[activeTouristRegion];
      bar.innerHTML = `
        <div class="mk-map-mode-btns" role="group" aria-label="Map view mode">
          ${[
            ['street', 'Street'],
            ['general', 'General'],
            ['altitude', 'Altitude'],
            ['tourist', 'Tourist places'],
          ]
            .map(([id, label]) => `<button type="button" data-map-mode="${id}" aria-pressed="${activeMapMode === id}">${label}</button>`)
            .join('')}
        </div>
        <small style="color:#b7bac4;font-size:12px;">Switch layers · ${activeMapMode === 'altitude' ? '3D elevation contours' : activeMapMode === 'tourist' ? 'Popular landmarks by region' : activeMapMode === 'street' ? 'Roads & street detail' : 'Overview topographic map'}</small>
        ${
          activeMapMode === 'altitude'
            ? `<div class="mk-altitude-legend"><span>0 m</span><div class="mk-altitude-bar" aria-hidden="true"></div><span>1,500 m</span><span style="margin-left:4px;">→ 4,500 m+ Peaks</span></div>`
            : ''
        }
        ${
          activeMapMode === 'tourist'
            ? `<div class="mk-tourist-panel">
                <div class="mk-region-chips" role="group" aria-label="Regions">
                  ${Object.keys(TOURIST_REGIONS)
                    .map((r) => `<button type="button" data-region="${escHtml(r)}" aria-pressed="${activeTouristRegion === r}">${escHtml(r)}</button>`)
                    .join('')}
                </div>
                <div class="mk-tourist-grid">
                  ${(region?.places || [])
                    .map(
                      (p, idx) => `<div class="mk-tourist-card" data-spot="${idx}">
                        <strong>★ ${escHtml(p.name)}</strong>
                        <small>Elev ${escHtml(p.elev)} · Best: ${escHtml(p.season)}</small>
                        <small>${p.lat.toFixed(3)}, ${p.lng.toFixed(3)}</small>
                      </div>`
                    )
                    .join('')}
                </div>
              </div>`
            : ''
        }
      `;

      bar.querySelectorAll('[data-map-mode]').forEach((btn) => {
        btn.onclick = () => {
          activeMapMode = btn.dataset.mapMode;
          window.__MUSAFIR_MAP__?.setMode(activeMapMode);
          applyTouristPins();
          if (activeMapMode === 'tourist') {
            const reg = TOURIST_REGIONS[activeTouristRegion];
            if (reg) window.__MUSAFIR_MAP__?.flyTo(reg.center[0], reg.center[1], reg.zoom, 42);
          }
          renderBar();
        };
      });

      bar.querySelectorAll('[data-region]').forEach((btn) => {
        btn.onclick = () => {
          activeTouristRegion = btn.dataset.region;
          const reg = TOURIST_REGIONS[activeTouristRegion];
          if (reg) window.__MUSAFIR_MAP__?.flyTo(reg.center[0], reg.center[1], reg.zoom, 44);
          applyTouristPins();
          renderBar();
        };
      });

      bar.querySelectorAll('[data-spot]').forEach((card) => {
        card.onclick = () => {
          const spot = region?.places[Number(card.dataset.spot)];
          if (!spot) return;
          window.__MUSAFIR_MAP__?.flyTo(spot.lng, spot.lat, 12.2, 58);
          const status = document.querySelector('#geo p[role="status"]');
          if (status) {
            status.textContent = `${spot.name} (${spot.region}) · Elevation ${spot.elev} · Best season: ${spot.season}`;
          }
        };
      });
    };

    renderBar();
    geo.parentNode?.insertBefore(bar, geo);
  }

  window.addEventListener('musafir:map-ready', () => {
    window.__MUSAFIR_MAP__?.setMode(activeMapMode);
    applyTouristPins();
  });

  // ---------------------------------------------------------------------------
  // Invite & Access Control Dashboard
  // Grant listen-only access by email ID, pick exact trips or photos/videos,
  // preview exactly what each friend sees, resend invite email/link, edit
  // permissions, or revoke access anytime.
  // ---------------------------------------------------------------------------
  const INVITES_KEY = 'mkAccessInvites:device';
  const DEFAULT_INVITE_MSG =
    'Have a look at these memories and listen to how I felt when I captured them!';

  function loadInvites() {
    try {
      const parsed = JSON.parse(localStorage.getItem(INVITES_KEY) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveInvites(list) {
    localStorage.setItem(INVITES_KEY, JSON.stringify(list));
  }

  function resolveInviteMemories(invite, allItems) {
    if (!invite) return [];
    if (invite.scope === 'all') return allItems;
    if (invite.scope === 'trips') {
      const tripSet = new Set(invite.trips || []);
      return allItems.filter((m) => tripSet.has(m.trip || 'Journal'));
    }
    if (invite.scope === 'media') {
      const idSet = new Set(invite.mediaIds || []);
      return allItems.filter((m) => idSet.has(m.id));
    }
    return [];
  }

  function inviteScopeLabel(invite) {
    if (invite.scopeLabel) return invite.scopeLabel;
    if (invite.scope === 'all') return 'All trips & memories';
    if (invite.scope === 'trips') {
      const n = (invite.trips || []).length;
      return `${n} trip${n === 1 ? '' : 's'}`;
    }
    const n = (invite.mediaIds || []).length;
    return `${n} photo${n === 1 ? '' : 's'}/video${n === 1 ? '' : 's'}`;
  }

  function buildInviteLink(invite) {
    return `${location.origin}/?shared=${encodeURIComponent(invite.id)}`;
  }

  function openInviteEmailDraft(invite) {
    const link = buildInviteLink(invite);
    const greeting = invite.displayName ? `Hi ${invite.displayName},` : 'Hi there,';
    const subject = `Musafir's Kahani — Private access to ${inviteScopeLabel(invite)}`;
    const body =
      `${greeting}\n\n${invite.message || DEFAULT_INVITE_MSG}\n\n` +
      `What you can view & listen to: ${inviteScopeLabel(invite)}\n` +
      `Open with your invited email (${invite.email}):\n${link}\n\n` +
      `— Sent from Musafir's Kahani`;
    location.href = `mailto:${encodeURIComponent(invite.email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  }

  async function openSharedInvite(id) {
    const items = [];
    let invite;
    let offset = 0;
    do {
      let page;
      try {
        page = await apiFetch(`/api/invites/view/${encodeURIComponent(id)}?offset=${offset}`);
      } catch (err) {
        // Old single-media links use the same ?shared= URL.
        if (offset === 0 && err.status === 404) return false;
        throw err;
      }
      invite = page.invite;
      items.push(...page.items);
      offset = page.nextOffset;
    } while (offset != null);
    const dialog = document.querySelector('dialog');
    renderFriendPreviewDialog(dialog, invite, items, () => dialog.close(), true);
    if (!dialog.open) dialog.showModal();
    return true;
  }

  function renderFriendPreviewDialog(dialog, invite, allItems, onBack, shared = false) {
    const allowed = shared ? allItems : resolveInviteMemories(invite, allItems);
    const label = invite.displayName || invite.email;

    dialog.classList.remove('reader', 'theater');
    dialog.classList.add('mk-invite-modal');
    dialog.innerHTML = `
      <div class="mk-iac-header">
        <div class="mk-iac-header-text">
          <h2 id="dialogTitle">${shared ? 'Shared memories' : `Previewing as ${escHtml(label)}`}</h2>
          <p>Listen-only view for <strong>${escHtml(invite.email)}</strong> · ${escHtml(inviteScopeLabel(invite))} (${allowed.length} item${allowed.length === 1 ? '' : 's'}).</p>
        </div>
        <div class="mk-iac-header-right">
          <button type="button" class="outline" id="mkPreviewBack">← Back</button>
          <button type="button" data-a="close" aria-label="Close">✕</button>
        </div>
      </div>
      ${invite.message ? `<p class="mk-person-msg">“${escHtml(invite.message)}”</p>` : ''}
      ${
        allowed.length
          ? `<div class="mk-preview-grid">
              ${allowed
                .map(
                  (m) => `<article class="mk-preview-item">
                    ${
                      m.video
                        ? `<video controls playsinline src="${escHtml(safeMediaUrl(m.media))}"></video>`
                        : `<img alt="${escHtml(m.title)}" src="${escHtml(safeMediaUrl(m.media))}">`
                    }
                    <div class="mk-preview-item-body">
                      <strong>${escHtml(m.title)}</strong>
                      <small>${escHtml(m.place || 'Personal page')} · ${escHtml(m.trip || 'Journal')}</small>
                      ${m.voice ? `<audio controls src="${escHtml(safeMediaUrl(m.voice))}"></audio>` : '<small>No voice note</small>'}
                    </div>
                  </article>`
                )
                .join('')}
            </div>`
          : `<div class="mk-iac-empty"><strong>Nothing visible right now</strong><p>No memories match this invite.</p></div>`
      }
    `;

    dialog.querySelector('#mkPreviewBack').onclick = onBack;
  }

  async function openFriendAccessDialog(targetMemoryId = null, editingInviteId = null) {
    const dialog = document.querySelector('dialog');
    if (!dialog) return;

    const state = window.__MUSAFIR_MEMORIES__?.() || { items: [], cloud: false, demo: true };
    const allItems = state.items || [];
    const trips = [...new Set(allItems.map((m) => m.trip || 'Journal'))];

    if (currentUser && state.demo) {
      alert('Open your own journal to manage access. Sample memories cannot be shared.');
      return;
    }
    let invites;
    let grants = [];
    if (currentUser) {
      try {
        const [inviteList, grantList] = await Promise.all([apiFetch('/api/invites'), apiFetch('/api/media-grants')]);
        invites = inviteList.items;
        grants = grantList.items.filter((grant) => grant.owner === currentUser.id);
      } catch (err) {
        alert(`Could not load sharing permissions: ${err.message}`);
        return;
      }
    } else {
      invites = loadInvites();
    }
    const editingInvite = editingInviteId
      ? invites.find((i) => i.id === editingInviteId) || null
      : null;

    let draft = editingInvite
      ? {
          email: editingInvite.email,
          displayName: editingInvite.displayName || '',
          scope: editingInvite.scope || 'all',
          trips: new Set(editingInvite.trips || []),
          mediaIds: new Set(editingInvite.mediaIds || []),
          message: editingInvite.message || DEFAULT_INVITE_MSG,
        }
      : {
          email: '',
          displayName: '',
          scope: targetMemoryId ? 'media' : 'all',
          trips: new Set(),
          mediaIds: new Set(targetMemoryId ? [targetMemoryId] : []),
          message: DEFAULT_INVITE_MSG,
        };

    let formStatus = null; // { type: 'error' | 'success', text: string }

    const renderDashboard = () => {
      dialog.classList.remove('reader', 'theater');
      dialog.classList.add('mk-invite-modal');

      const pickerSection =
        draft.scope === 'trips'
          ? trips.length
            ? `<div class="mk-picker-box" role="group" aria-label="Choose trips">
                ${trips
                  .map((t) => {
                    const count = allItems.filter((m) => (m.trip || 'Journal') === t).length;
                    return `<label class="mk-pick-item">
                      <input type="checkbox" data-pick-trip="${escHtml(t)}" ${draft.trips.has(t) ? 'checked' : ''} />
                      <span class="mk-pick-meta"><strong>${escHtml(t)}</strong><small>${count} memor${count === 1 ? 'y' : 'ies'}</small></span>
                    </label>`;
                  })
                  .join('')}
              </div>`
            : '<p class="mk-iac-sub">No trips saved yet.</p>'
          : draft.scope === 'media'
            ? allItems.length
              ? `<div class="mk-picker-box" role="group" aria-label="Choose photos or videos">
                  ${allItems
                    .map(
                      (m) => `<label class="mk-pick-item">
                        <input type="checkbox" data-pick-media="${escHtml(m.id)}" ${draft.mediaIds.has(m.id) ? 'checked' : ''} />
                        ${
                          m.video
                            ? `<video class="mk-pick-thumb" muted playsinline src="${escHtml(safeMediaUrl(m.media))}"></video>`
                            : `<img class="mk-pick-thumb" alt="" src="${escHtml(safeMediaUrl(m.media))}">`
                        }
                        <span class="mk-pick-meta"><strong>${escHtml(m.title)}</strong><small>${escHtml(m.trip || 'Journal')} · ${m.video ? 'Video' : 'Photo'}${m.voice ? ' + Voice' : ''}</small></span>
                      </label>`
                    )
                    .join('')}
                </div>`
              : '<p class="mk-iac-sub">Add a photo or video memory first.</p>'
            : `<p class="mk-iac-sub">They can view &amp; listen to all ${allItems.length} photo${allItems.length === 1 ? '' : 's'}, video${allItems.length === 1 ? '' : 's'} &amp; voice notes in listen-only mode.</p>`;

      const peopleHtml = invites.length
        ? `<div class="mk-people-list">
            ${invites
              .map((inv) => {
                const label = inv.displayName || inv.email.split('@')[0];
                const initial = (label || '?').trim()[0] || '?';
                const count = resolveInviteMemories(inv, allItems).length;
                return `<div class="mk-person-card" data-invite-id="${escHtml(inv.id)}">
                  <div class="mk-person-top">
                    <div class="mk-person-avatar" aria-hidden="true">${escHtml(initial)}</div>
                    <div class="mk-person-info">
                      <strong>${escHtml(label)}</strong>
                      <small>${escHtml(inv.email)}</small>
                    </div>
                  </div>
                  <div class="mk-person-badges">
                    <span class="mk-scope-badge">${escHtml(inviteScopeLabel(inv))} (${count})</span>
                    <span class="mk-badge">Listen-only</span>
                    ${inv.cloudSynced ? '<span class="mk-badge">Cloud synced</span>' : ''}
                  </div>
                  ${inv.message ? `<p class="mk-person-msg">“${escHtml(inv.message)}”</p>` : ''}
                  <div class="mk-person-actions">
                    <button type="button" class="outline" data-iac-preview="${escHtml(inv.id)}">Preview</button>
                    ${inv.cloudSynced && currentUser ? `<button type="button" class="outline" data-iac-copy="${escHtml(inv.id)}">Copy link</button>
                    <button type="button" class="outline" data-iac-resend="${escHtml(inv.id)}">Resend email</button>` : ''}
                    <button type="button" class="outline" data-iac-edit="${escHtml(inv.id)}">Edit</button>
                    <button type="button" class="mk-btn-danger" data-iac-revoke="${escHtml(inv.id)}">Revoke</button>
                  </div>
                </div>`;
              })
              .join('')}
          </div>`
        : `<div class="mk-iac-empty">
            <strong>No invites yet</strong>
            <p>Add a friend's email on the left to choose what they can watch &amp; hear.</p>
          </div>`;

      dialog.innerHTML = `
        <div class="mk-iac-header">
          <div class="mk-iac-header-text">
            <h2 id="dialogTitle">Invite &amp; Access Control</h2>
            <p>Grant listen-only access by email ID, pick the exact trips or photos/videos they can see, and send them an invite email or link.</p>
          </div>
          <div class="mk-iac-header-right">
            <span class="mk-owner-pill">Owner Controls Only</span>
            <button type="button" data-a="close" aria-label="Close" title="Close">✕</button>
          </div>
        </div>
        <div class="mk-iac-grid">
          <section class="mk-iac-card">
            <div>
              <h3>Grant Access by Email</h3>
              <p class="mk-iac-sub">Choose what this person is allowed to view &amp; hear</p>
            </div>
            ${
              editingInvite
                ? `<div class="mk-edit-banner"><span>Editing permissions for <strong>${escHtml(editingInvite.email)}</strong></span><button type="button" class="outline" id="mkCancelEdit">Cancel</button></div>`
                : ''
            }
            <form class="mk-iac-form" id="mkIacForm" novalidate>
              <label>Friend's Email ID *
                <input type="email" name="email" required placeholder="friend@gmail.com" value="${escHtml(draft.email)}" ${editingInvite ? 'readonly' : ''} autocomplete="email" />
              </label>
              <label>Display Name (optional)
                <input type="text" name="displayName" placeholder="e.g. Rahul" maxlength="80" value="${escHtml(draft.displayName)}" />
              </label>
              <label>What can they see &amp; listen to?
                <div class="mk-scope-tabs" role="group" aria-label="Access scope">
                  <button type="button" data-scope="all" aria-pressed="${draft.scope === 'all'}">All</button>
                  <button type="button" data-scope="trips" aria-pressed="${draft.scope === 'trips'}">Trips</button>
                  <button type="button" data-scope="media" aria-pressed="${draft.scope === 'media'}">Photos/Videos</button>
                </div>
              </label>
              ${pickerSection}
              <label>Invite Message
                <textarea name="message" maxlength="400">${escHtml(draft.message)}</textarea>
              </label>
              <button type="submit" class="orange">${editingInvite ? 'Save Changes & Update Invite' : 'Grant Access & Create Invite'}</button>
              ${
                formStatus
                  ? `<p class="mk-auth-status ${formStatus.type}" role="alert">${escHtml(formStatus.text)}</p>`
                  : ''
              }
            </form>
          </section>
          <section class="mk-iac-card">
            <div>
              <h3>People With Access</h3>
              <p class="mk-iac-sub">Preview exactly what each person sees, resend invite email, edit permissions, or revoke access anytime.</p>
            </div>
            ${peopleHtml}
            ${grants.length ? `<h3>Separate media links</h3>
              <p>Older invites may also have created individual links. Revoke them separately to remove that access.</p>
              ${grants.map(g => `<div class="mk-person-card">
                <strong>${escHtml(g.recipient)}</strong>
                <small>${escHtml(allItems.find(m => m.id === g.source)?.title || g.source)}</small>
                <button type="button" data-grant-revoke="${escHtml(g.id)}">Revoke link</button>
              </div>`).join('')}` : ''}
          </section>
        </div>
        ${
          !currentUser
            ? '<p class="mk-backend-note">Preview only. Sign in to share memories from your account. Local previews stay on this device.</p>'
            : ''
        }
      `;

      if (!dialog.open) dialog.showModal();

      const form = dialog.querySelector('#mkIacForm');
      const syncDraftFromInputs = () => {
        draft.email = form.elements.email.value.trim().toLowerCase();
        draft.displayName = form.elements.displayName.value.trim();
        draft.message = form.elements.message.value.trim();
      };

      const cancelEditBtn = dialog.querySelector('#mkCancelEdit');
      if (cancelEditBtn) {
        cancelEditBtn.onclick = () => openFriendAccessDialog(null, null);
      }

      dialog.querySelectorAll('[data-scope]').forEach((btn) => {
        btn.onclick = () => {
          syncDraftFromInputs();
          draft.scope = btn.dataset.scope;
          formStatus = null;
          renderDashboard();
        };
      });

      dialog.querySelectorAll('[data-pick-trip]').forEach((cb) => {
        cb.onchange = () => {
          if (cb.checked) draft.trips.add(cb.dataset.pickTrip);
          else draft.trips.delete(cb.dataset.pickTrip);
        };
      });

      dialog.querySelectorAll('[data-pick-media]').forEach((cb) => {
        cb.onchange = () => {
          if (cb.checked) draft.mediaIds.add(cb.dataset.pickMedia);
          else draft.mediaIds.delete(cb.dataset.pickMedia);
        };
      });

      form.onsubmit = async (ev) => {
        ev.preventDefault();
        syncDraftFromInputs();
        if (!EMAIL_RE.test(draft.email)) {
          formStatus = { type: 'error', text: "Please enter a valid friend's email ID (e.g. friend@gmail.com)." };
          renderDashboard();
          return;
        }
        if (currentUser && currentUser.email && draft.email === currentUser.email.toLowerCase()) {
          formStatus = { type: 'error', text: 'You already own this journal.' };
          renderDashboard();
          return;
        }
        if (draft.scope === 'trips' && draft.trips.size === 0) {
          formStatus = { type: 'error', text: 'Select at least one trip to share.' };
          renderDashboard();
          return;
        }
        if (draft.scope === 'media' && draft.mediaIds.size === 0) {
          formStatus = { type: 'error', text: 'Select at least one photo or video to share.' };
          renderDashboard();
          return;
        }

        const submitBtn = form.querySelector('button[type="submit"]');
        submitBtn.disabled = true;
        submitBtn.textContent = editingInvite ? 'Saving…' : 'Creating invite…';

        const list = invites.slice();
        const existingIdx = editingInvite
          ? list.findIndex((x) => x.id === editingInvite.id)
          : list.findIndex((x) => x.email === draft.email);

        let inviteObj = {
          id: existingIdx >= 0 ? list[existingIdx].id : (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())),
          email: draft.email,
          displayName: draft.displayName,
          scope: draft.scope,
          trips: [...draft.trips],
          mediaIds: [...draft.mediaIds],
          message: draft.message || DEFAULT_INVITE_MSG,
          permission: 'listen-only',
          createdAt: existingIdx >= 0 ? list[existingIdx].createdAt : new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          cloudSynced: false,
        };

        try {
          // The invite itself authorizes media reads. Duplicating it as one grant
          // per photo leaves access behind after an edit or revocation.
          if (currentUser) {
            const res = await apiFetch('/api/invites', { method: 'POST', body: inviteObj });
            if (!res?.item) throw new Error('No saved invite was returned.');
            inviteObj = res.item;
          }
          if (existingIdx >= 0) list[existingIdx] = inviteObj;
          else list.unshift(inviteObj);
          if (!currentUser) saveInvites(list);
          invites = list;
        } catch (err) {
          formStatus = { type: 'error', text: `Could not save invite: ${err.message}` };
          renderDashboard();
          return;
        }

        if (editingInvite) {
          openFriendAccessDialog(null, null);
          return;
        }

        draft = {
          email: '',
          displayName: '',
          scope: 'all',
          trips: new Set(),
          mediaIds: new Set(),
          message: DEFAULT_INVITE_MSG,
        };
        formStatus = {
          type: 'success',
          text: currentUser
            ? `Invite saved for ${inviteObj.email}. Use "Copy link" or "Resend email" to share it.`
            : 'Preview saved on this device. Sign in to share.',
        };
        renderDashboard();
      };

      dialog.querySelectorAll('[data-iac-preview]').forEach((btn) => {
        btn.onclick = () => {
          const inv = invites.find((i) => i.id === btn.dataset.iacPreview);
          if (inv) renderFriendPreviewDialog(dialog, inv, allItems, renderDashboard);
        };
      });

      dialog.querySelectorAll('[data-iac-copy]').forEach((btn) => {
        btn.onclick = async () => {
          const inv = invites.find((i) => i.id === btn.dataset.iacCopy);
          if (!inv) return;
          const url = buildInviteLink(inv);
          try {
            await navigator.clipboard.writeText(url);
            btn.textContent = 'Copied!';
            setTimeout(() => { if (btn.isConnected) btn.textContent = 'Copy link'; }, 2000);
          } catch {
            prompt('Copy invite link:', url);
          }
        };
      });

      dialog.querySelectorAll('[data-iac-resend]').forEach((btn) => {
        btn.onclick = async () => {
          const inv = invites.find((i) => i.id === btn.dataset.iacResend);
          if (!inv) return;
          if (currentUser && /^[0-9a-f-]{36}$/i.test(inv.id) && cachedConfig?.emailEnabled) {
            btn.disabled = true;
            btn.textContent = 'Sending…';
            try {
              const res = await apiFetch(`/api/invites/${encodeURIComponent(inv.id)}/resend`, { method: 'POST' });
              if (res?.emailDelivery?.sent) {
                btn.textContent = 'Sent!';
                setTimeout(() => { if (btn.isConnected) btn.textContent = 'Resend email'; btn.disabled = false; }, 2200);
                return;
              }
            } catch {}
            btn.disabled = false;
            btn.textContent = 'Resend email';
          }
          openInviteEmailDraft(inv);
        };
      });

      dialog.querySelectorAll('[data-iac-edit]').forEach((btn) => {
        btn.onclick = () => openFriendAccessDialog(null, btn.dataset.iacEdit);
      });

      dialog.querySelectorAll('[data-iac-revoke], [data-grant-revoke]').forEach((btn) => {
        btn.onclick = async () => {
          const grant = grants.find((g) => g.id === btn.dataset.grantRevoke);
          const inv = invites.find((i) => i.id === btn.dataset.iacRevoke);
          if (!grant && !inv) return;
          const email = grant?.recipient || inv.email;
          if (!confirm(`Revoke this ${grant ? 'link' : 'invite'} for ${email}?`)) return;
          btn.disabled = true;
          try {
            if (currentUser) {
              const path = grant ? 'media-grants' : 'invites';
              await apiFetch(`/api/${path}/${encodeURIComponent((grant || inv).id)}`, { method: 'DELETE' });
            }
            if (grant) grants = grants.filter((g) => g !== grant);
            else invites = invites.filter((i) => i !== inv);
            if (!currentUser) saveInvites(invites);
            formStatus = { type: 'success', text: `Revoked ${grant ? 'link' : 'invite'} for ${email}.` };
          } catch (err) {
            formStatus = { type: 'error', text: `Could not revoke access: ${err.message}` };
          }
          renderDashboard();
        };
      });
    };

    renderDashboard();
  }

  // Open the rich Invite & Access Control dashboard for Friends & card Share buttons.
  document.addEventListener(
    'click',
    (ev) => {
      const btn = ev.target.closest?.('[data-a]');
      if (!btn) return;
      const action = btn.dataset.a || '';
      if (action !== 'friends' && !action.startsWith('share:')) return;
      ev.preventDefault();
      ev.stopPropagation();
      const targetId = action.startsWith('share:') ? action.slice('share:'.length) : null;
      openFriendAccessDialog(targetId, null);
    },
    true
  );

  // Intercept storage:, gdrive:, and local: URLs in <img>, <audio>, <video> elements.
  const ready = loadConfig();
  startDialogObserver();

  // Supabase sends a single-use recovery code. Remove it before the journal
  // starts, and never fall back to changing an unrelated signed-in account.
  const recoveryUrl = new URL(location.href);
  if (recoveryUrl.searchParams.get('reset') === '1') {
    const recoveryCode = recoveryUrl.searchParams.get('code');
    history.replaceState(null, '', location.pathname);
    document.addEventListener('DOMContentLoaded', () => {
      const dialog = document.querySelector('dialog');
      dialog.classList.add('mk-auth-modal');
      dialog.innerHTML = `
        <div class="row"><h2 id="dialogTitle">Reset password</h2>
          <button type="button" data-a="close" aria-label="Close">✕</button></div>
        <form class="mk-auth-form" id="mkRecovery">
          <label>New password<input name="password" autocomplete="new-password" type="password" required minlength="10" maxlength="128"></label>
          <label>Confirm password<input name="confirmPassword" autocomplete="new-password" type="password" required></label>
          <button class="orange" type="submit">Update password</button>
        </form>`;
      const form = dialog.querySelector('form');
      if (!recoveryCode) {
        form.remove();
        showStatus(dialog, 'This link is incomplete or expired. Request another reset link.');
      }
      form.onsubmit = async (ev) => {
        ev.preventDefault();
        const password = form.elements.password.value;
        if (password !== form.elements.confirmPassword.value) {
          return showStatus(form, 'Passwords do not match.');
        }
        const submit = form.querySelector('button');
        submit.disabled = true;
        try {
          await apiFetch('/api/auth/update-password', { method: 'POST', body: { recoveryCode, password } });
          form.reset();
          form.remove();
          if (dialog.open) showStatus(dialog, 'Password updated. Sign in with your new password.', 'success');
        } catch (err) {
          showStatus(form, err.message);
          submit.disabled = false;
        }
      };
      dialog.showModal();
    }, { once: true });
  }

  // Surface Google Drive callback status once.
  const driveMsgMap = {
    connected: 'Google Drive connected! New uploads can be saved to your Drive.',
    cancelled: 'Google Drive connection was cancelled.',
    invalid_state: 'Google Drive connection failed security check. Please retry.',
    failed: 'Could not connect Google Drive. Please try again.',
    missing_refresh_token: 'Google did not grant offline access. Please reconnect and approve access.',
    token_failed: 'Could not exchange Google Drive token. Please retry.',
  };
  const initParams = new URLSearchParams(location.search);
  const driveStatusParam = initParams.get('drive');
  if (driveStatusParam && driveMsgMap[driveStatusParam]) {
    initParams.delete('drive');
    const clean = initParams.toString();
    history.replaceState(null, '', `${location.pathname}${clean ? `?${clean}` : ''}${location.hash}`);
    document.addEventListener('DOMContentLoaded', () => {
      const out = document.querySelector('body > output');
      if (out) out.textContent = driveMsgMap[driveStatusParam];
    }, { once: true });
  }

  window.__MUSAFIR_AUTH__ = {
    ready,
    openSharedInvite,
    safeMediaUrl,
    apiFetch,
    uploadMedia,
    uploadToDrive,
    fetchDriveStatus,
    resolveMediaUrl,
    isConfigured: () => Boolean(cachedConfig?.configured),
    isDriveEnabled: () => Boolean(cachedConfig?.googleDriveEnabled),
    getUser: () => currentUser,
    createClient: createBackendClient,
    async init() {
      const cfg = await loadConfig();
      if (!cfg.configured) return null;
      return createBackendClient();
    },
  };
})();
